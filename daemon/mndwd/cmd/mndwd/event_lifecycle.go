package main

import (
	"context"
	"errors"
	"log/slog"
	"sort"
	"sync"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	rci "mndw.local/rci"
	"mndwd/internal/events"
	"mndwd/internal/eventsocket"
	"mndwd/internal/rcisession"
	"mndwd/internal/registry"
	"mndwd/internal/selfupdate"
	"mndwd/internal/state"
)

type selfUpdateStatusReader interface {
	Status() (selfupdate.Status, error)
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
	rciClient          *rci.Client
	session            *rcisession.Service
	reg                *registry.Registry
	store              *state.Store
	logger             *slog.Logger
	startedAt          time.Time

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

func publishActivePluginEvents(reg *registry.Registry, store *state.Store, publisher *events.InternalPublisher, logger *slog.Logger) {
	if reg == nil || store == nil || publisher == nil {
		return
	}

	snapshot := store.Snapshot()
	names := make([]string, 0, len(snapshot.Plugins))

	for name, plugin := range snapshot.Plugins {
		if plugin != nil && plugin.Approval == state.ApprovalApproved && plugin.Enabled && !plugin.RemovalPending {
			names = append(names, name)
		}
	}

	sort.Strings(names)

	for _, name := range names {
		plugin, ok := reg.Resolve(name)

		if !ok || plugin.Manifest == nil {
			continue
		}

		if err := publisher.PublishPluginInstalled(contractEvents.PluginInstalledPayload{Name: name, Version: plugin.Manifest.Version}); err != nil {
			logger.Warn("plugin.installed publish failed", "plugin", name, "error", err)
		}
	}

	builtins, err := reg.ListBuiltins()
	if err != nil {
		logger.Warn("builtin plugin discovery failed", "error", err)

		return
	}

	for _, plugin := range builtins {
		if _, reserved := snapshot.Plugins[plugin.Name]; reserved || plugin.Manifest == nil {
			continue
		}

		if err := publisher.PublishPluginInstalled(contractEvents.PluginInstalledPayload{Name: plugin.Name, Version: plugin.Manifest.Version}); err != nil {
			logger.Warn("plugin.installed publish failed", "plugin", plugin.Name, "error", err)
		}
	}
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

	if l.session == nil {
		l.logger.Warn("event log poller disabled: no background RCI session available")
	} else {
		parser := events.NewLogParser(l.normalizer, time.UTC, nil, l.logger)
		portLabels := events.NewPortLabelReader(l.session.Do, "controller")

		parser.SetPortLabelReader(portLabels)

		pollTicker := time.NewTicker(events.LogReadInterval)
		wake := make(chan struct{}, 1)
		unsubscribe := l.session.SubscribeMutations(func() {
			select {
			case wake <- struct{}{}:
			default:
			}
		})

		poller := events.NewLogPoller(events.LogPollerConfig{
			Source:         events.NewRCILogProcess(l.session.Do),
			Parser:         parser,
			Publisher:      l.ingest,
			Ticker:         pollTicker.C,
			StopTicker:     pollTicker.Stop,
			Wake:           wake,
			SessionPresent: sessionPresentFunc(l.session),
			OnSessionAvailable: func(ctx context.Context) {
				parser.ResetPendingPorts()

				portLabels.Reset()

				parser.SetLocation(events.QueryDeviceTimezone(ctx, l.rciClient))
			},
			Logger: l.logger,
		})

		l.logPollerDone = make(chan struct{})

		go func() {
			defer close(l.logPollerDone)

			defer unsubscribe()

			poller.Run(eventCtx)
		}()
	}

	storage := events.NewStorageMonitor("/opt", nil, l.internal, l.logger)

	go storage.Run(eventCtx)

	publishActivePluginEvents(l.reg, l.store, l.internal, l.logger)

	_ = l.internal.PublishDaemonStarted(contractEvents.DaemonStartedPayload{
		Version:  version,
		UptimeMs: time.Since(l.startedAt).Milliseconds(),
	})
	l.started = true

	return nil
}

// sessionPresentFunc returns nil when no session exists, avoiding a method value on a nil *Service.
func sessionPresentFunc(session *rcisession.Service) func() bool {
	if session == nil {
		return nil
	}

	return session.SessionPresent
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
	if l.cancel != nil {
		l.cancel()

		l.cancel = nil
	}

	l.waitForLogPoller()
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
