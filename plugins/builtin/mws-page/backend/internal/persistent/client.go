// Package persistent drives the mws-page backend's persistent RCI session: it
// keeps the session alive, collects target diagnostics, and tracks radio
// power state for the page API.
package persistent

import (
	"context"
	"errors"
	"net"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"mndw.local/eventsock"
	"mndw.local/rcisock"
)

const maxRecentTargetDiagnostics = 64
const defaultSessionRetention = 3 * time.Minute
const maxConsecutiveCallTimeouts = 3
const minimumEventProbeInterval = 5 * time.Second

var ErrNoSession = errors.New("persistent RCI session unavailable")
var errPollTargetPaused = errors.New("persistent target poll paused")

type Target struct {
	Identity        string `json:"identity"`
	Name            string `json:"name"`
	MAC             string `json:"mac"`
	Firmware        string `json:"firmware,omitempty"`
	SessionEligible bool   `json:"sessionEligible,omitempty"`
}

type Session struct {
	Identity string     `json:"-"`
	Mac      string     `json:"mac"`
	Live     bool       `json:"live"`
	Power2G  PowerState `json:"power2g"`
	Power5G  PowerState `json:"power5g"`
}

type Request struct {
	Method string
	Path   string
	Body   []byte
}

type Response struct {
	Status int
	Body   []byte
}

type Requester interface {
	Do(context.Context, Request) (Response, error)
}

type TelemetryPoll func(context.Context, Target, Requester) error

type Config struct {
	Path             string
	EventSocket      string
	PluginID         string
	PollInterval     time.Duration
	RetryDelay       time.Duration
	IOTimeout        time.Duration
	SessionRetention time.Duration
	MaxInflight      int
	Pace             Pace
	Dial             func(context.Context) (net.Conn, error)
	TelemetryPoll    TelemetryPoll
	// OnMeshEvent is called for each event that changes who is in the mesh or how it is connected. It runs on the poll
	// loop and must return at once.
	OnMeshEvent func()
	Now         Clock
	eventRunner eventStreamRunner
}

type Client struct {
	config Config
	now    Clock
	pace   Pace

	store               *targetStore
	dispatch            *dispatcher
	callResultMu        sync.Mutex
	callResultRPC       *rcisock.Client
	consecutiveTimeouts int
}

type sessionState struct {
	misses      int
	live        bool
	lastSeenAt  time.Time
	power2G     PowerState
	power5G     PowerState
	powerReadAt time.Time
}

type pollingRequester struct {
	requester Requester
	store     *targetStore
	identity  string
}

func (requester pollingRequester) Do(ctx context.Context, request Request) (Response, error) {
	if requester.store.paused(requester.identity) {
		return Response{}, errPollTargetPaused
	}

	response, err := requester.requester.Do(ctx, request)

	if requester.store.paused(requester.identity) {
		return Response{}, errPollTargetPaused
	}

	return response, err
}

func (state sessionState) visible() bool {
	return state.live || state.misses >= 2
}

func New(config Config) *Client {
	if config.EventSocket == "" {
		config.EventSocket = os.Getenv("MNDW_EVENTS_SOCKET")
	}

	if config.Now == nil {
		config.Now = WallClock
	}

	if config.PollInterval <= 0 {
		config.PollInterval = 30 * time.Second
	}

	if config.Pace == nil {
		config.Pace = fixedPace{interval: config.PollInterval}
	}

	if config.RetryDelay <= 0 {
		config.RetryDelay = time.Second
	}

	if config.IOTimeout <= 0 {
		config.IOTimeout = 5 * time.Second
	}

	if config.SessionRetention <= 0 {
		config.SessionRetention = defaultSessionRetention
	}

	if config.MaxInflight <= 0 {
		config.MaxInflight = 8
	}

	client := &Client{
		config: config,
		now:    config.Now,
		pace:   config.Pace,
	}
	client.store = newTargetStore(config.Now, config.SessionRetention, Diagnostics{
		Configured:           config.Path != "",
		PluginIDPresent:      config.PluginID != "",
		TelemetryPollEnabled: config.TelemetryPoll != nil,
		SocketPath:           config.Path,
		IOTimeout:            config.IOTimeout.String(),
		SessionRetention:     config.SessionRetention.String(),
	})
	client.dispatch = newDispatcher(config.MaxInflight, client.store, config.IOTimeout)
	client.dispatch.onCallResult = client.recordCallResult

	return client
}

func (c *Client) HasTarget(identity string) bool {
	if c == nil || identity == "" {
		return false
	}

	return c.store.has(identity)
}

func (c *Client) Send(ctx context.Context, nodeID string, request Request) (Response, error) {
	if c == nil {
		return Response{}, ErrNoSession
	}

	return c.dispatch.send(ctx, nodeID, request)
}

func (c *Client) Diagnostics() Diagnostics {
	diagnostics := c.store.diagnostics()

	diagnostics.PollInterval = c.pace.Interval().String()

	return diagnostics
}

func (c *Client) Run(ctx context.Context) {
	if c == nil || c.config.PluginID == "" {
		if c != nil {
			c.recordError(DiagnosticError{Phase: "configuration", Code: "PLUGIN_ID_MISSING", Message: "plugin identity unavailable"})
		}

		return
	}

	for {
		if ctx.Err() != nil {
			c.clear()

			return
		}

		c.store.expireStaleSessions()

		if err := c.runConnection(ctx); err != nil && ctx.Err() == nil {
			c.wait(ctx, c.config.RetryDelay)
		}
	}
}

func (c *Client) Snapshot() []Session {
	return c.store.snapshot()
}

func (c *Client) runConnection(ctx context.Context) error {
	c.recordConnectionAttempt()

	connection, err := c.dial(ctx)
	if err != nil {
		if ctx.Err() == nil {
			c.recordError(DiagnosticError{Phase: "connection", Code: "SOCKET_UNAVAILABLE", Message: "persistent session socket unavailable"})
		}

		c.recordDisconnected("dial-failed")

		return err
	}

	rpc := rcisock.NewClient(
		connection,
		rcisock.WithIOTimeout(c.config.IOTimeout),
		rcisock.WithHandshakeTimeout(c.config.IOTimeout),
	)

	defer rpc.Close()

	defer c.dispatch.clearRPC(rpc)

	var runErr error

	defer func() {
		c.markDisconnected("connection-reset")

		reason := "connection-closed"

		if ctx.Err() != nil {
			reason = "context-canceled"
		} else if runErr != nil {
			reason = "connection-error"
		}

		c.recordDisconnected(reason)
	}()

	if err := rpc.Handshake(ctx, rcisock.ClientHello{PluginID: c.config.PluginID, Proto: rcisock.ProtocolVersion}); err != nil {
		if ctx.Err() == nil {
			c.recordError(DiagnosticError{Phase: "handshake", Code: "HANDSHAKE_FAILED", Message: "persistent session handshake failed"})
		}

		runErr = err

		return err
	}

	c.dispatch.setRPC(rpc)
	c.recordConnected()

	runErr = c.pollLoop(ctx, rpc)

	return runErr
}

func (c *Client) dial(ctx context.Context) (net.Conn, error) {
	if c.config.Dial != nil {
		return c.config.Dial(ctx)
	}

	if c.config.Path == "" {
		return nil, errors.New("persistent session socket disabled")
	}

	return (&net.Dialer{Timeout: c.config.IOTimeout}).DialContext(ctx, "unix", c.config.Path)
}

func convertTargets(targets []rcisock.Target) []Target {
	converted := make([]Target, len(targets))

	for index, target := range targets {
		converted[index] = Target{
			Identity:        target.Identity,
			Name:            target.Name,
			MAC:             target.MAC,
			Firmware:        target.Firmware,
			SessionEligible: target.SessionEligible,
		}
	}

	return converted
}

func (c *Client) updateTargets(targets []Target) error {
	return c.store.updateTargets(targets)
}

func (c *Client) pollLoop(ctx context.Context, rpc *rcisock.Client) error {
	pollCtx, cancel := context.WithCancel(ctx)
	var workers sync.WaitGroup
	eventUpdates := make(chan eventSignal, 256)
	var eventCancel context.CancelFunc
	var eventDone <-chan struct{}

	if c.config.EventSocket != "" {
		eventCtx, stopEventContext := context.WithCancel(pollCtx)
		eventCancel = stopEventContext
		done := make(chan struct{})
		eventDone = done
		runner := c.config.eventRunner

		if runner == nil {
			runner = runEventStream
		}

		callbacks := eventStreamCallbacks{
			onEvent: func(event eventsock.Event) {
				select {
				case eventUpdates <- eventSignal{kind: eventSignalEvent, event: event}:
				case <-eventCtx.Done():
				}
			},
			onResync: func() {
				select {
				case eventUpdates <- eventSignal{kind: eventSignalResync}:
				case <-eventCtx.Done():
				}
			},
			onState: func(connected bool) {
				if connected {
					return
				}

				select {
				case eventUpdates <- eventSignal{kind: eventSignalStopped}:
				case <-eventCtx.Done():
				}
			},
		}

		go func() {
			defer close(done)

			defer callbacks.onState(false)

			runner(eventCtx, c.config.EventSocket, callbacks)
		}()
	}

	defer func() {
		cancel()

		if eventCancel != nil {
			eventCancel()
			<-eventDone
		}

		workers.Wait()
	}()

	var runningMu sync.Mutex
	running := make(map[string]bool)
	failures := make(chan error, 1)
	workerFinished := make(chan struct{}, 1)
	var rr roundRobin
	var round []Target
	eventTimer := time.NewTimer(time.Hour)

	eventTimer.Stop()

	var eventTicks <-chan time.Time
	pendingEventPolls := make(map[string]time.Time)
	lastEventPoll := make(map[string]time.Time)
	refreshTargetsPending := false

	stopEventTimer := func() {
		if !eventTimer.Stop() {
			select {
			case <-eventTimer.C:
			default:
			}
		}

		eventTicks = nil
	}

	defer stopEventTimer()

	startPoll := func(target Target) bool {
		runningMu.Lock()

		if running[target.Identity] || c.store.paused(target.Identity) {
			runningMu.Unlock()

			return false
		}

		running[target.Identity] = true

		workers.Add(1)
		runningMu.Unlock()

		go func(target Target, slotAt time.Time) {
			defer workers.Done()

			defer func() {
				runningMu.Lock()
				delete(running, target.Identity)
				runningMu.Unlock()

				select {
				case workerFinished <- struct{}{}:
				default:
				}
			}()

			if err := c.pollTarget(pollCtx, rpc, target, slotAt); err != nil {
				select {
				case failures <- err:
				default:
				}
			}
		}(target, c.now())

		return true
	}

	queueEventPoll := func(identity string) {
		if _, ok := c.store.eventTarget(identity); !ok {
			return
		}

		due := c.now()

		if last := lastEventPoll[identity]; !last.IsZero() {
			next := last.Add(minimumEventProbeInterval)

			if next.After(due) {
				due = next
			}
		}

		if pending, ok := pendingEventPolls[identity]; !ok || due.Before(pending) {
			pendingEventPolls[identity] = due
		}
	}

	resetEventTimer := func() {
		stopEventTimer()

		var next time.Time

		for identity, due := range pendingEventPolls {
			runningMu.Lock()

			isRunning := running[identity]

			runningMu.Unlock()

			if isRunning {
				continue
			}

			if next.IsZero() || due.Before(next) {
				next = due
			}
		}

		if next.IsZero() {
			return
		}

		wait := next.Sub(c.now())

		if wait < 0 {
			wait = 0
		}

		eventTimer.Reset(wait)

		eventTicks = eventTimer.C
	}

	dispatchEventPolls := func() {
		identities := make([]string, 0, len(pendingEventPolls))

		for identity := range pendingEventPolls {
			identities = append(identities, identity)
		}

		sort.Strings(identities)

		now := c.now()

		for _, identity := range identities {
			due := pendingEventPolls[identity]

			if due.After(now) {
				continue
			}

			target, ok := c.store.eventTarget(identity)

			if !ok {
				delete(pendingEventPolls, identity)

				continue
			}

			if startPoll(target) {
				delete(pendingEventPolls, identity)

				lastEventPoll[identity] = now
			}
		}

		resetEventTimer()
	}

	refreshTargetList := func(updateRound, prioritizeNew bool) error {
		before := c.store.targetIdentities()
		frame, err := c.dispatch.callFrame(pollCtx, rpc, rcisock.RequestFrame{Op: "targets"})

		if err != nil {
			if pollCtx.Err() == nil {
				c.recordError(DiagnosticError{Phase: "targets", Code: "TARGETS_REQUEST_FAILED", Message: "target enumeration request failed"})
			}

			return err
		}

		if err := c.updateTargets(convertTargets(frame.Targets)); err != nil {
			c.recordError(DiagnosticError{Phase: "targets", Code: "INVALID_TARGETS", Message: "target enumeration response invalid"})

			return err
		}

		c.recordTargets()

		if prioritizeNew {
			identities := c.store.targetIdentities()
			added := make([]string, 0)

			for identity := range identities {
				if _, existed := before[identity]; !existed {
					added = append(added, identity)
				}
			}

			sort.Strings(added)

			for _, identity := range added {
				queueEventPoll(identity)
			}
		}

		if updateRound {
			round = c.store.roundTargets()

			sort.Slice(round, func(left, right int) bool {
				return round[left].Identity < round[right].Identity
			})
		}

		return nil
	}

	handleSignal := func(signal eventSignal) {
		switch signal.kind {
		case eventSignalStopped:
			c.store.resumeAll()

			clear(pendingEventPolls)

			refreshTargetsPending = false

			stopEventTimer()
		case eventSignalResync:
			for _, identity := range c.store.resumeAll() {
				queueEventPoll(identity)
			}
		case eventSignalEvent:
			effect := applyMwsEvent(c.store, signal.event)

			if effect.meshChanged && c.config.OnMeshEvent != nil {
				c.config.OnMeshEvent()
			}

			if effect.refresh {
				refreshTargetsPending = true
			}

			for _, identity := range effect.identities {
				queueEventPoll(identity)
			}
		}
	}
	drainSignals := func() {

		for {
			select {
			case signal := <-eventUpdates:
				handleSignal(signal)
			default:
				return
			}
		}
	}

	for {
		if pollCtx.Err() != nil {
			return pollCtx.Err()
		}

		drainSignals()

		regularRoundStart := rr.atRoundStart()

		if refreshTargetsPending || regularRoundStart {
			prioritizeNew := refreshTargetsPending
			refreshTargetsPending = false

			if err := refreshTargetList(regularRoundStart, prioritizeNew); err != nil {
				return err
			}
		}

		dispatchEventPolls()

		index, delay, ok := rr.next(len(round), c.pace.Interval())

		if ok {
			startPoll(round[index])
		}

		slotWait := newSlotWait(time.Now(), delay)
		timer := time.NewTimer(delay)
		waiting := true

		for waiting {
			select {
			case <-pollCtx.Done():
				timer.Stop()

				return pollCtx.Err()
			case <-rpc.Done():
				timer.Stop()
				c.recordError(DiagnosticError{Phase: "connection", Code: "SOCKET_CLOSED", Message: "persistent session socket closed"})
				workers.Wait()

				return rcisock.ErrClosed
			case err := <-failures:
				timer.Stop()

				return err
			case <-timer.C:
				waiting = false
			case signal := <-eventUpdates:
				handleSignal(signal)
				drainSignals()

				if refreshTargetsPending {
					timer.Stop()

					prioritizeNew := refreshTargetsPending
					refreshTargetsPending = false

					if err := refreshTargetList(rr.atRoundStart(), prioritizeNew); err != nil {
						return err
					}

					timer.Reset(slotWait.reschedule(time.Now(), slotFor(c.pace.Interval(), len(round))))
				}

				dispatchEventPolls()
			case <-eventTicks:
				dispatchEventPolls()
			case <-workerFinished:
				dispatchEventPolls()
			case <-c.pace.Wake():
				timer.Reset(slotWait.reschedule(time.Now(), slotFor(c.pace.Interval(), len(round))))
			}
		}
	}
}

func (c *Client) pollTarget(ctx context.Context, rpc *rcisock.Client, target Target, slotAt time.Time) error {
	if c.store.paused(target.Identity) {
		return nil
	}

	requester := pollingRequester{
		requester: rpcRequester{dispatch: c.dispatch, rpc: rpc, target: target.Identity},
		store:     c.store,
		identity:  target.Identity,
	}
	response, err := requester.Do(ctx, Request{Method: "GET", Path: "rci/show/version"})

	if c.store.paused(target.Identity) {
		return nil
	}

	if ctx.Err() != nil {
		return nil
	}

	if err != nil {
		// A node removed under the poll is not a probe failure.
		if !errors.Is(err, ErrNoSession) {
			c.recordTargetError(target, rcisock.ResponseFrame{Status: response.Status, Body: response.Body}, err)
		}
	} else if response.Status != 200 {
		c.recordTargetError(target, rcisock.ResponseFrame{Status: response.Status, Body: response.Body}, nil)
	}

	c.applyResult(target, rcisock.ResponseFrame{Status: response.Status, Body: response.Body}, err)

	if isConnectionFailure(err) {
		return err
	}

	if err != nil || response.Status != 200 {
		return nil
	}

	if c.config.TelemetryPoll != nil {
		err := c.config.TelemetryPoll(ctx, target, requester)

		if c.store.paused(target.Identity) {
			return nil
		}

		if ctx.Err() != nil {
			return nil
		}

		if err != nil {
			diagnostic := DiagnosticError{
				Phase: "telemetry", Identity: target.Identity, Code: "TELEMETRY_FAILED",
				Message: "telemetry polling failed", At: c.now(),
			}

			c.recordTargetTelemetryError(target, diagnostic)
			c.recordError(diagnostic)

			if isConnectionFailure(err) {
				return err
			}
		} else {
			c.recordTargetTelemetrySuccess(target)
			c.recordTelemetrySuccess()
		}
	}

	if ctx.Err() != nil {
		return nil
	}

	if c.store.paused(target.Identity) {
		return nil
	}

	if c.store.powerDue(target.Identity, slotAt, powerReadInterval) {
		c.pollInterfacePower(ctx, requester, target, slotAt)
	}

	return nil
}

func (c *Client) RefreshPower(ctx context.Context, identity string) {
	if c == nil {
		return
	}

	at := c.now()

	if !c.store.has(identity) {
		return
	}

	if c.store.paused(identity) {
		return
	}

	requester := pollingRequester{
		requester: sendRequester{dispatch: c.dispatch, target: identity},
		store:     c.store,
		identity:  identity,
	}

	c.pollInterfacePower(ctx, requester, Target{Identity: identity}, at)
}

func isConnectionFailure(err error) bool {
	if err == nil {
		return false
	}

	var remote *rcisock.RemoteError

	if errors.As(err, &remote) {
		return false
	}

	return errors.Is(err, rcisock.ErrClosed)
}

func (c *Client) recordCallResult(rpc *rcisock.Client, err error) {
	c.callResultMu.Lock()

	if c.callResultRPC != rpc {
		c.callResultRPC = rpc
		c.consecutiveTimeouts = 0
	}

	var remote *rcisock.RemoteError

	if err == nil || errors.As(err, &remote) {
		c.consecutiveTimeouts = 0
	} else if errors.Is(err, context.DeadlineExceeded) {
		c.consecutiveTimeouts++
	}

	closeConnection := c.consecutiveTimeouts >= maxConsecutiveCallTimeouts

	c.callResultMu.Unlock()

	if closeConnection {
		_ = rpc.Close()
	}
}

func (c *Client) applyResult(target Target, response rcisock.ResponseFrame, err error) {
	c.store.applyResult(target, response, err)
}

func (c *Client) clear(reasons ...string) {
	reason := "connection-reset"

	if len(reasons) > 0 && reasons[0] != "" {
		reason = reasons[0]
	}

	c.store.clear(reason)
}

func (c *Client) markDisconnected(reason string) {
	c.store.markDisconnected(reason)
}

func (c *Client) recordConnectionAttempt() {
	c.store.record((*diagnosticsRecorder).connectionAttempt)
}

func (c *Client) recordConnected() {
	c.store.record((*diagnosticsRecorder).connected)
}

func (c *Client) recordDisconnected(reason string) {
	c.store.record(func(events *diagnosticsRecorder) { events.disconnected(reason) })
}

func (c *Client) recordTargets() {
	c.store.record((*diagnosticsRecorder).enumerated)
}

func (c *Client) recordTelemetrySuccess() {
	c.store.record((*diagnosticsRecorder).telemetrySuccess)
}

func (c *Client) recordTargetTelemetrySuccess(target Target) {
	c.store.record(func(events *diagnosticsRecorder) { events.targetTelemetrySuccess(target.Identity) })
}

func (c *Client) recordTargetTelemetryError(target Target, diagnostic DiagnosticError) {
	c.store.record(func(events *diagnosticsRecorder) { events.targetTelemetryError(target.Identity, diagnostic) })
}

// RecordTelemetryPhase records one persistent telemetry request without exposing response bodies or transport errors.
func (c *Client) RecordTelemetryPhase(identity, phase string, status int, err error) {
	c.store.record(func(events *diagnosticsRecorder) { events.telemetryPhase(identity, phase, status, err) })
}

func (c *Client) recordTargetError(target Target, response rcisock.ResponseFrame, err error) {
	c.store.record(func(events *diagnosticsRecorder) { events.targetError(target.Identity, response.Status, err) })
}

func (c *Client) recordError(diagnostic DiagnosticError) {
	c.store.record(func(events *diagnosticsRecorder) { events.lastError(diagnostic) })
}

type diagnosticMessages struct {
	phase          string
	failureMessage string
	timeoutMessage string
	statusMessage  string
}

var targetDiagnosticMessages = diagnosticMessages{
	phase:          "target-probe",
	failureMessage: "target probe failed",
	timeoutMessage: "target probe timed out",
	statusMessage:  "target probe returned unexpected status",
}

func newTelemetryDiagnosticMessages(phase string) diagnosticMessages {
	return diagnosticMessages{
		phase:          "telemetry:" + phase,
		failureMessage: "telemetry request failed",
		timeoutMessage: "telemetry request timed out",
		statusMessage:  "telemetry request returned unexpected status",
	}
}

func newDiagnosticError(
	identity string,
	status int,
	err error,
	at time.Time,
	messages diagnosticMessages,
) *DiagnosticError {
	diagnostic := &DiagnosticError{Phase: messages.phase, Identity: identity, Status: status, At: at}
	var remote *rcisock.RemoteError

	if errors.As(err, &remote) {
		diagnostic.Code = upperSnake(remote.Code)
		diagnostic.Message = remote.Code

		return diagnostic
	}

	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			diagnostic.Code = "REQUEST_TIMEOUT"
			diagnostic.Message = messages.timeoutMessage

			return diagnostic
		}

		if errors.Is(err, rcisock.ErrClosed) {
			diagnostic.Code = "SOCKET_CLOSED"
			diagnostic.Message = "persistent session socket closed"

			return diagnostic
		}

		diagnostic.Code = "PROBE_FAILED"
		diagnostic.Message = messages.failureMessage

		if messages.phase != "target-probe" {
			diagnostic.Code = "REQUEST_FAILED"
		}

		return diagnostic
	}

	diagnostic.Code = "UNEXPECTED_STATUS"
	diagnostic.Message = messages.statusMessage

	return diagnostic
}

func upperSnake(value string) string {
	return strings.ToUpper(strings.ReplaceAll(value, "-", "_"))
}

func (c *Client) wait(ctx context.Context, duration time.Duration) error {
	timer := time.NewTimer(duration)

	defer timer.Stop()

	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// normalizeMAC applies the shared MAC rule from
// contracts/mws-member/mac-addresses.json: net.ParseMAC, six bytes, canonical
// lowercase colon form. The daemon applies the same rule, so a target keeps
// one address on every path.
func normalizeMAC(value string) (string, bool) {
	address, err := net.ParseMAC(value)
	if err != nil || len(address) != 6 {
		return "", false
	}

	return address.String(), true
}
