package main

import (
	"context"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	rci "mndw.local/rci"
	"mndwd/internal/backend"
	"mndwd/internal/events"
	"mndwd/internal/eventsocket"
	"mndwd/internal/mwsevents"
	"mndwd/internal/pluginnotice"
	"mndwd/internal/rcisession"
	"mndwd/internal/rcisession/coordinator"
	"mndwd/internal/rcisession/enumeration"
	"mndwd/internal/rcisession/sessionmanager"
	"mndwd/internal/registry"
	"mndwd/internal/selfupdate"
	telemetrysystem "mndwd/internal/telemetry/system"
)

type selfUpdateStatusReader interface {
	Status() (selfupdate.Status, error)
}

type pluginLifecycleResolver interface {
	Resolve(string) (*registry.Plugin, bool)
}

type backendLifecyclePublisher struct {
	publisher *events.InternalPublisher
	registry  pluginLifecycleResolver
	mu        sync.Mutex
	labels    map[string]string
}

func newBackendLifecyclePublisher(publisher *events.InternalPublisher, reg pluginLifecycleResolver) *backendLifecyclePublisher {
	return &backendLifecyclePublisher{publisher: publisher, registry: reg, labels: make(map[string]string)}
}

func (p *backendLifecyclePublisher) Publish(event backend.LifecycleEvent) {
	if p == nil || p.publisher == nil {
		return
	}

	label := pluginnotice.LabelForManifest(event.Plugin, "", nil)
	resolved := false

	if p.registry != nil {
		if plugin, exists := p.registry.Resolve(event.Plugin); exists && plugin != nil {
			label = pluginnotice.LabelForManifest(event.Plugin, plugin.Dir, plugin.Manifest)
			resolved = true
		}
	}

	p.mu.Lock()

	if resolved {
		p.labels[event.Plugin] = label
	} else if cached, exists := p.labels[event.Plugin]; exists {
		label = cached
	}

	if event.State == backend.LifecycleStopped && event.Reason == backend.LifecycleReasonRemoved {
		delete(p.labels, event.Plugin)
	}

	p.mu.Unlock()

	if event.State == backend.LifecycleStarted {
		_ = p.publisher.PublishPluginStarted(contractEvents.PluginStartedPayload{Name: event.Plugin, Label: &label})

		return
	}

	var lastExit *string

	if event.Error != "" {
		lastExit = &event.Error
	}

	_ = p.publisher.PublishPluginStopped(contractEvents.PluginStoppedPayload{
		Name: event.Plugin, Label: &label, Reason: string(event.Reason), Error: lastExit,
	})
}

// eventLifecycle owns the daemon's event producers and lifecycle announcements.
// run drives it from one goroutine, so it is not safe for concurrent use.
type eventLifecycle struct {
	bus                *events.Bus
	normalizer         *events.Normalizer
	internal           *events.InternalPublisher
	ingest             events.Publisher
	selfUpdate         selfUpdateStatusReader
	selfUpdateStateDir string
	dataDir            string
	deviceBootID       func() (string, error)
	rciClient          *rci.Client
	session            *rcisession.Service
	logger             *slog.Logger
	startSession       func(func(coordinator.EnumerationResult))
	requestEnumeration func()
	snapshotMembers    func(uint64) []enumeration.Member
	mws                *mwsevents.Runtime
	mwsMu              sync.RWMutex
	controllerDone     chan struct{}
	unsubscribeSession func()
	unsubscribeMutate  func()
	unsubscribeDiscard func()

	cancel  context.CancelFunc
	started bool

	logPollerDone   chan struct{}
	logPollerWaited bool
}

// pluginEventSockets keeps one event socket per plugin that may hold one, matching the registry. It does not depend
// on the persistent RCI session, so it works when that service could not be built.
type pluginEventSockets struct {
	reg        *registry.Registry
	reconciler *eventsocket.Reconciler
	// mu keeps the registry read and the reconcile together: two management requests that interleave them could
	// otherwise apply the older plugin list last.
	mu sync.Mutex
	// afterList runs between the registry read and the reconcile; tests use it to hold one pass there.
	afterList func()
}

func newPluginEventSockets(reg *registry.Registry, runtimeRoot string, bus *events.Bus, logger *slog.Logger) *pluginEventSockets {
	return &pluginEventSockets{reg: reg, reconciler: eventsocket.NewReconciler(runtimeRoot, bus, logger)}
}

// ReconcileEventSockets opens the sockets of plugins that gained one, closes the others, and reopens a socket whose
// grant changed. A call after Close does nothing.
func (s *pluginEventSockets) ReconcileEventSockets() {
	if s == nil {
		return
	}

	s.mu.Lock()

	defer s.mu.Unlock()

	plugins := s.reg.AllBackendPlugins()

	if s.afterList != nil {
		s.afterList()
	}

	s.reconciler.Reconcile(plugins)
}

// Close closes every socket, so subscribers get close code 1001, and keeps later reconciles from opening one.
func (s *pluginEventSockets) Close() {
	if s == nil {
		return
	}

	s.reconciler.Close()
}

// Start launches the producers under a child of ctx and announces
// daemon.started. A second call is a no-op.
func (l *eventLifecycle) Start(ctx context.Context) error {
	if l.started {
		return nil
	}

	eventCtx, cancel := context.WithCancel(ctx)
	l.cancel = cancel

	if _, err := l.selfUpdate.Status(); err != nil {
		l.logger.Warn("self-update startup status unavailable", "error", err)
	}

	completion, completionErr := selfupdate.NewStateStore(l.selfUpdateStateDir).ConsumeCompletion()

	if completionErr == nil {
		_ = l.internal.PublishDaemonUpdated(contractEvents.DaemonUpdatedPayload{Version: completion.TargetVersion})
	} else if !errors.Is(completionErr, selfupdate.ErrNoIntent) {
		l.logger.Warn("self-update completion record unavailable", "error", completionErr)
	}

	_ = l.internal.PublishDaemonStarted(contractEvents.DaemonStartedPayload{
		Version:        version,
		DeviceUptimeMs: readDeviceUptimeMs(),
		DeviceRebooted: l.readDeviceRebooted(),
	})
	l.started = true

	if l.session == nil {
		l.logger.Warn("event log poller disabled: no background RCI session available")
	} else {
		parser := events.NewLogParser(l.normalizer, time.UTC, nil, l.logger)
		portLabels := events.NewPortLabelReader(l.session.Do, "controller")

		l.normalizer.SetPortLabelReader(portLabels)
		l.normalizer.SetPortLabelRefreshContext(eventCtx)

		parser.SetPortLabelReader(portLabels)

		l.mws = mwsevents.NewRuntime(mwsevents.RuntimeConfig{
			Do:         l.session.Do,
			Publisher:  l.ingest,
			Normalizer: l.normalizer,
			Logger:     l.logger,
			RequestEnumeration: func() {
				if l.requestEnumeration != nil {
					l.requestEnumeration()
				}
			},
			SessionSnapshot: func() []mwsevents.SessionSignal {
				return l.snapshotLiveSessions()
			},
			MembersSnapshot: func(epoch uint64) []mwsevents.Member {
				if l.snapshotMembers == nil {
					return nil
				}

				members := l.snapshotMembers(epoch)

				if members == nil {
					return nil
				}

				return trackerMembers(members)
			},
			OnClientHealth: func(status string, _ time.Time) {
				parser.SetWiFiClientExtractorEnabled(status != mwsevents.ClientLogHealthy)
			},
		})

		l.mws.Start(eventCtx)

		controllerWake := make(chan bool, 1)
		logWake := make(chan struct{}, 1)
		l.unsubscribeSession = l.session.SubscribeSessionTransitions(func(transition rcisession.SessionTransition) {
			l.submitSession(mwsevents.SessionSignal{
				Epoch: l.session.ControllerEpoch(),
				CID:   transition.CID, MAC: transition.MAC, Name: transition.Name,
				From: string(transition.From), To: string(transition.To), Reason: transition.Reason, At: transition.At,
			})
		})
		l.unsubscribeDiscard = l.session.SubscribeBeforeSessionDiscard(func(reason string) {
			l.prepareMWSDiscard(reason)
		})
		l.unsubscribeMutate = l.session.SubscribeMutations(func() {
			select {
			case controllerWake <- true:
			default:
			}
		})

		l.syncController(false)

		l.controllerDone = make(chan struct{})

		go func() {
			defer close(l.controllerDone)

			l.watchController(eventCtx, controllerWake, logWake)
		}()

		pollTicker := time.NewTicker(events.LogReadInterval)

		poller := events.NewLogPoller(events.LogPollerConfig{
			Source:         events.NewRCILogProcess(l.session.Do),
			Parser:         parser,
			Publisher:      l.ingest,
			Ticker:         pollTicker.C,
			StopTicker:     pollTicker.Stop,
			Wake:           logWake,
			SessionPresent: sessionPresentFunc(l.session),
			OnSessionAvailable: func(ctx context.Context) {
				location := events.QueryDeviceTimezone(ctx, l.rciClient)

				parser.ResetPendingPorts()
				parser.SetLocation(location)
				portLabels.Reset()
				l.controllerLogReady(location, portLabels)
				portLabels.RefreshIfDueAsync(ctx, time.Now())
			},
			OnSessionUnavailable: portLabels.Reset,
			OnBackhaul: func(line events.BackhaulLine) {
				l.submitBackhaul(mwsevents.BackhaulSignal{
					Epoch: l.session.ControllerEpoch(), MAC: line.MAC, Connected: line.Connected,
					Iface: line.Iface, Band: line.Band, At: line.At,
				})
			},
			Logger: l.logger,
		})

		l.logPollerDone = make(chan struct{})

		go func() {
			defer close(l.logPollerDone)

			poller.Run(eventCtx)
		}()

	}

	storage := events.NewStorageMonitor("/opt", nil, l.internal, l.logger)

	go storage.Run(eventCtx)

	if l.startSession != nil {
		l.startSession(func(result coordinator.EnumerationResult) {
			members := trackerMembers(result.Members)
			signal := mwsevents.MembersSignal{Epoch: result.Epoch, At: result.At, Members: members, Skipped: result.Skipped, Err: result.Err}

			l.submitMembers(signal)
		})
	}

	return nil
}

func (l *eventLifecycle) readDeviceRebooted() *bool {
	readBootID := l.deviceBootID

	if readBootID == nil {
		readBootID = readDeviceBootID
	}

	bootID, err := readBootID()
	if err != nil {
		return nil
	}

	return persistAndCompareDeviceBootID(l.dataDir, bootID)
}

func readDeviceBootID() (string, error) {
	clock, err := telemetrysystem.NewOSClock()
	if err != nil {
		return "", err
	}

	bootID := clock.BootID()

	return hex.EncodeToString(bootID[:]), nil
}

func persistAndCompareDeviceBootID(dataDir string, currentID string) *bool {
	return persistAndCompareDeviceBootIDWithWriter(dataDir, currentID, writeDeviceBootID)
}

func persistAndCompareDeviceBootIDWithWriter(dataDir string, currentID string, write func(path string, value string) error) *bool {
	if dataDir == "" || !validDeviceBootID(currentID) {
		return nil
	}

	path := filepath.Join(dataDir, "device-boot-id")
	previous, readErr := os.ReadFile(path)
	previousID := strings.TrimSpace(string(previous))
	known := readErr == nil && validDeviceBootID(previousID)

	if known && previousID == currentID {
		rebooted := false

		return &rebooted
	}

	if err := write(path, currentID); err != nil || !known {
		return nil
	}

	rebooted := true

	return &rebooted
}

func validDeviceBootID(value string) bool {
	decoded, err := hex.DecodeString(value)

	return err == nil && len(decoded) == 16 && value == strings.ToLower(value)
}

func writeDeviceBootID(path string, value string) error {
	dir := filepath.Dir(path)

	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}

	file, err := os.CreateTemp(dir, ".device-boot-id-*")
	if err != nil {
		return err
	}

	tempPath := file.Name()

	defer func() {
		_ = os.Remove(tempPath)
	}()

	if err := file.Chmod(0o600); err != nil {
		_ = file.Close()

		return err
	}

	if _, err := io.WriteString(file, value+"\n"); err != nil {
		_ = file.Close()

		return err
	}

	if err := file.Sync(); err != nil {
		_ = file.Close()

		return err
	}

	if err := file.Close(); err != nil {
		return err
	}

	return os.Rename(tempPath, path)
}

func readDeviceUptimeMs() *int64 {
	clock, err := telemetrysystem.NewOSClock()
	if err != nil {
		return nil
	}

	return optionalDeviceUptimeMs(func() (int64, error) {
		reading, readErr := clock.Read()

		return reading.BootMs, readErr
	})
}

func optionalDeviceUptimeMs(read func() (int64, error)) *int64 {
	uptimeMs, err := read()
	if err != nil || uptimeMs < 0 {
		return nil
	}

	return &uptimeMs
}

func (l *eventLifecycle) submitSession(signal mwsevents.SessionSignal) bool {
	l.mwsMu.RLock()

	defer l.mwsMu.RUnlock()

	if l.mws == nil {
		return false
	}

	return l.mws.Session(signal)
}

func (l *eventLifecycle) submitMembers(signal mwsevents.MembersSignal) bool {
	l.mwsMu.RLock()

	defer l.mwsMu.RUnlock()

	if l.mws == nil {
		return false
	}

	return l.mws.Members(signal)
}

// sessionPresentFunc returns nil when no session exists, avoiding a method value on a nil *Service.
func sessionPresentFunc(session *rcisession.Service) func() bool {
	if session == nil {
		return nil
	}

	return session.SessionPresent
}

func (l *eventLifecycle) watchController(ctx context.Context, controllerWake chan bool, logWake chan struct{}) {
	ticker := time.NewTicker(time.Second)

	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case mutation := <-controllerWake:
			if l.syncController(mutation) {
				select {
				case logWake <- struct{}{}:
				default:
				}
			}
		case <-ticker.C:
			if l.syncController(false) {
				select {
				case logWake <- struct{}{}:
				default:
				}
			}
		}
	}
}

func (l *eventLifecycle) syncController(mutation bool) bool {
	controller := l.session.CaptureController()

	return l.updateMWSController(mwsevents.ControllerState{
		Active: controller.Active, FeaturesOn: l.session.Enabled(), MWSAllowed: l.session.ControllerOnlyAllowed(),
		Epoch: controller.Epoch, Mutation: mutation,
	})
}

func (l *eventLifecycle) updateMWSController(state mwsevents.ControllerState) bool {
	l.mwsMu.RLock()

	defer l.mwsMu.RUnlock()

	return l.mws != nil && l.mws.UpdateController(state)
}

func (l *eventLifecycle) controllerLogReady(location *time.Location, labels *events.PortLabelReader) {
	l.mwsMu.RLock()

	defer l.mwsMu.RUnlock()

	if l.mws != nil {
		l.mws.ControllerLogReady(location, labels)
	}
}

func (l *eventLifecycle) submitBackhaul(signal mwsevents.BackhaulSignal) bool {
	l.mwsMu.RLock()

	defer l.mwsMu.RUnlock()

	if l.mws == nil {
		return false
	}

	return l.mws.Backhaul(signal)
}

func (l *eventLifecycle) snapshotLiveSessions() []mwsevents.SessionSignal {
	if l.session == nil || l.session.SessionManager() == nil {
		return nil
	}

	epoch := l.session.ControllerEpoch()
	liveSessions := make([]mwsevents.SessionSignal, 0)

	for _, member := range l.session.SessionManager().Snapshot().Members {
		if member.State == sessionmanager.StateLive {
			liveSessions = append(liveSessions, mwsevents.SessionSignal{
				Epoch: epoch, CID: member.Identity, MAC: member.MAC, Name: member.Name,
				From: string(sessionmanager.StateOffline), To: string(sessionmanager.StateLive), At: time.Now(),
			})
		}
	}

	return liveSessions
}

func (l *eventLifecycle) prepareMWSDiscard(reason string) {
	l.mwsMu.RLock()

	defer l.mwsMu.RUnlock()

	if l.mws != nil {
		l.mws.PrepareSessionDiscard(reason)
	}
}

func trackerMembers(members []enumeration.Member) []mwsevents.Member {
	result := make([]mwsevents.Member, 0, len(members))

	for _, member := range members {
		result = append(result, mwsevents.Member{
			CID: member.Identity, MAC: member.MAC, Name: member.Name, IP: member.IP, Link: member.LinkType,
			HasBackhaul: member.HasBackhaul, SystemUptime: member.SystemUptime, HasUptime: member.HasSystemUptime,
		})
	}

	return result
}

// Stop announces daemon.stopping and cancels the producers. It does nothing
// before Start.
func (l *eventLifecycle) Stop(reason string) {
	if !l.started {
		return
	}

	_ = l.internal.PublishDaemonStopping(contractEvents.DaemonStoppingPayload{Reason: reason})

	if l.cancel != nil {
		l.cancel()
	}
}

// Close cancels the producers. It is safe without Start and safe to call twice.
func (l *eventLifecycle) Close() {
	if l.unsubscribeSession != nil {
		l.unsubscribeSession()

		l.unsubscribeSession = nil
	}

	if l.unsubscribeMutate != nil {
		l.unsubscribeMutate()

		l.unsubscribeMutate = nil
	}

	if l.unsubscribeDiscard != nil {
		l.unsubscribeDiscard()

		l.unsubscribeDiscard = nil
	}

	if l.cancel != nil {
		l.cancel()

		l.cancel = nil
	}

	if l.controllerDone != nil {
		<-l.controllerDone

		l.controllerDone = nil
	}

	l.waitForLogPoller()

	l.mwsMu.Lock()

	mws := l.mws
	l.mws = nil

	l.mwsMu.Unlock()

	if mws != nil {
		mws.Close()
	}
}

func (l *eventLifecycle) waitForLogPoller() {
	if l.logPollerDone == nil || l.logPollerWaited {
		return
	}

	l.logPollerWaited = true
	timer := time.NewTimer(events.LogStopTimeout)

	defer timer.Stop()

	select {
	case <-l.logPollerDone:
	case <-timer.C:
		l.logger.Warn("event log poller shutdown timed out")
	}
}
