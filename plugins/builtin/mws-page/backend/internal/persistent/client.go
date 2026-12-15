package persistent

import (
	"context"
	"errors"
	"net"
	"sort"
	"sync"
	"time"

	"mndw.local/rcisock"
)

const maxRecentTargetDiagnostics = 64
const defaultSessionRetention = 3 * time.Minute

var ErrNoSession = errors.New("persistent RCI session unavailable")

type Target struct {
	Identity string `json:"identity"`
	Name     string `json:"name"`
	MAC      string `json:"mac"`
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
	PluginID         string
	PollInterval     time.Duration
	RetryDelay       time.Duration
	IOTimeout        time.Duration
	SessionRetention time.Duration
	MaxInflight      int
	Pace             Pace
	Dial             func(context.Context) (net.Conn, error)
	TelemetryPoll    TelemetryPoll
	Now              Clock
}

type Client struct {
	config Config
	now    Clock
	pace   Pace

	mu       sync.Mutex
	diag     *diagnosticsRecorder
	store    *targetStore
	dispatch *dispatcher
}

type sessionState struct {
	misses      int
	live        bool
	lastSeenAt  time.Time
	power2G     PowerState
	power5G     PowerState
	powerReadAt time.Time
}

func (state sessionState) visible() bool {
	return state.live || state.misses >= 2
}

func New(config Config) *Client {
	if config.Now == nil {
		config.Now = wallClockUTC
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
	client.diag = newDiagnosticsRecorder(&client.mu, config.Now, Diagnostics{
		Configured:           config.Path != "",
		PluginIDPresent:      config.PluginID != "",
		TelemetryPollEnabled: config.TelemetryPoll != nil,
		SocketPath:           config.Path,
		PollInterval:         config.PollInterval.String(),
		IOTimeout:            config.IOTimeout.String(),
		SessionRetention:     config.SessionRetention.String(),
	})
	client.store = newTargetStore(&client.mu, config.Now, client.diag, config.SessionRetention)
	client.dispatch = newDispatcher(&client.mu, config.MaxInflight, client.store, config.IOTimeout)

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
	c.mu.Lock()

	diagnostics := c.diag.snapshotLocked()

	c.mu.Unlock()

	diagnostics.PollInterval = c.pace.Interval().String()

	return diagnostics
}

func (c *Client) Run(ctx context.Context) {
	if c == nil || c.config.PluginID == "" {
		if c != nil {
			c.recordError(DiagnosticError{Phase: "configuration", Code: "plugin-id-missing", Message: "plugin identity unavailable"})
		}

		return
	}

	for {
		if ctx.Err() != nil {
			c.clear()

			return
		}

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
			c.recordError(DiagnosticError{Phase: "connection", Code: "socket-unavailable", Message: "persistent session socket unavailable"})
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
			c.recordError(DiagnosticError{Phase: "handshake", Code: "handshake-failed", Message: "persistent session handshake failed"})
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
		converted[index] = Target{Identity: target.Identity, Name: target.Name, MAC: target.MAC}
	}

	return converted
}

func (c *Client) updateTargets(targets []Target) error {
	return c.store.updateTargets(targets)
}

func (c *Client) pollLoop(ctx context.Context, rpc *rcisock.Client) error {
	pollCtx, cancel := context.WithCancel(ctx)
	var workers sync.WaitGroup

	defer func() {
		cancel()
		workers.Wait()
	}()

	var runningMu sync.Mutex
	running := make(map[string]bool)
	failures := make(chan error, 1)
	var rr roundRobin
	var round []Target

	for {
		if pollCtx.Err() != nil {
			return pollCtx.Err()
		}

		if rr.atRoundStart() {
			frame, err := rpc.Call(pollCtx, rcisock.RequestFrame{Op: "targets"})
			if err != nil {
				if pollCtx.Err() == nil {
					c.recordError(DiagnosticError{Phase: "targets", Code: "targets-request-failed", Message: "target enumeration request failed"})
				}

				return err
			}

			if err := c.updateTargets(convertTargets(frame.Targets)); err != nil {
				c.recordError(DiagnosticError{Phase: "targets", Code: "invalid-targets", Message: "target enumeration response invalid"})

				return err
			}

			c.recordTargets()

			round = c.store.identities()

			sort.Slice(round, func(left, right int) bool {
				return round[left].Identity < round[right].Identity
			})
		}

		index, delay, ok := rr.next(len(round), c.pace.Interval())
		slotAt := c.now()

		if ok {
			target := round[index]

			runningMu.Lock()

			alreadyRunning := running[target.Identity]

			if !alreadyRunning {
				running[target.Identity] = true

				workers.Add(1)
			}

			runningMu.Unlock()

			if !alreadyRunning {
				go func() {
					defer workers.Done()

					defer func() {
						runningMu.Lock()
						delete(running, target.Identity)
						runningMu.Unlock()
					}()

					if err := c.pollTarget(pollCtx, rpc, target, slotAt); err != nil {
						select {
						case failures <- err:
						default:
						}
					}
				}()
			}
		}

		tick := time.Now()
		timer := time.NewTimer(delay)
		waiting := true

		for waiting {
			select {
			case <-pollCtx.Done():
				timer.Stop()

				return pollCtx.Err()
			case <-rpc.Done():
				timer.Stop()
				c.recordError(DiagnosticError{Phase: "connection", Code: "socket-closed", Message: "persistent session socket closed"})
				workers.Wait()

				return rcisock.ErrClosed
			case err := <-failures:
				timer.Stop()

				return err
			case <-timer.C:
				waiting = false
			case <-c.pace.Wake():
				elapsed := time.Since(tick)

				timer.Reset(rescheduledWait(delay-elapsed, elapsed, slotFor(c.pace.Interval(), len(round))))
			}
		}
	}
}

func (c *Client) pollTarget(ctx context.Context, rpc *rcisock.Client, target Target, slotAt time.Time) error {
	response, err := c.dispatch.call(ctx, rpc, target.Identity, Request{Method: "GET", Path: "rci/show/version"})

	if ctx.Err() != nil {
		return nil
	}

	if err != nil {
		c.recordTargetError(target, rcisock.ResponseFrame{Status: response.Status, Body: response.Body}, err)
	} else if response.Status != 200 {
		c.recordTargetError(target, rcisock.ResponseFrame{Status: response.Status, Body: response.Body}, nil)
	}

	c.applyResult(target, rcisock.ResponseFrame{Status: response.Status, Body: response.Body}, err)
	c.recordSessionCount()

	if isConnectionFailure(err) {
		return err
	}

	if err != nil || response.Status != 200 {
		return nil
	}

	requester := rpcRequester{dispatch: c.dispatch, rpc: rpc, target: target.Identity}

	if c.config.TelemetryPoll != nil {
		err := c.config.TelemetryPoll(ctx, target, requester)

		if ctx.Err() != nil {
			return nil
		}

		if err != nil {
			diagnostic := DiagnosticError{
				Phase: "telemetry", Identity: target.Identity, Code: "telemetry-failed",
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

	c.pollInterfacePower(ctx, sendRequester{dispatch: c.dispatch, target: identity}, Target{Identity: identity}, at)
}

func isConnectionFailure(err error) bool {
	if err == nil {
		return false
	}

	var remote *rcisock.RemoteError

	if errors.As(err, &remote) {
		return false
	}

	return errors.Is(err, context.DeadlineExceeded) || errors.Is(err, rcisock.ErrClosed)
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
	c.mu.Lock()

	defer c.mu.Unlock()

	c.diag.recordConnectionAttemptLocked()
}

func (c *Client) recordConnected() {
	c.mu.Lock()

	defer c.mu.Unlock()

	c.diag.recordConnectedLocked()
}

func (c *Client) recordDisconnected(reason string) {
	c.mu.Lock()

	defer c.mu.Unlock()

	c.diag.recordDisconnectedLocked(reason)
}

func (c *Client) recordTargets() {
	c.mu.Lock()

	defer c.mu.Unlock()

	targetCount, sessionCount := c.store.countsLocked()

	c.diag.recordTargetsLocked(targetCount, sessionCount)
}

func (c *Client) recordSessionCount() {
	c.mu.Lock()

	defer c.mu.Unlock()

	_, sessionCount := c.store.countsLocked()

	c.diag.recordSessionCountLocked(sessionCount)
}

func (c *Client) recordTelemetrySuccess() {
	c.mu.Lock()

	defer c.mu.Unlock()

	c.diag.recordTelemetrySuccessLocked()
}

func (c *Client) recordTargetTelemetrySuccess(target Target) {
	c.mu.Lock()

	defer c.mu.Unlock()

	c.diag.recordTargetTelemetrySuccessLocked(target.Identity)
}

func (c *Client) recordTargetTelemetryError(target Target, diagnostic DiagnosticError) {
	c.mu.Lock()

	defer c.mu.Unlock()

	c.diag.recordTargetTelemetryErrorLocked(target.Identity, diagnostic)
}

// RecordTelemetryPhase records one persistent telemetry request without exposing response bodies or transport errors.
func (c *Client) RecordTelemetryPhase(identity, phase string, status int, err error) {
	c.mu.Lock()

	defer c.mu.Unlock()

	c.diag.recordTelemetryPhaseLocked(identity, phase, status, err)
}

func (c *Client) recordTargetError(target Target, response rcisock.ResponseFrame, err error) {
	c.mu.Lock()

	defer c.mu.Unlock()

	c.diag.recordTargetErrorLocked(target.Identity, response.Status, err)
}

func (c *Client) recordError(diagnostic DiagnosticError) {
	c.mu.Lock()

	defer c.mu.Unlock()

	c.diag.recordErrorLocked(diagnostic)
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

func persistentDiagnosticError(
	identity string,
	status int,
	err error,
	at time.Time,
	messages diagnosticMessages,
) *DiagnosticError {
	diagnostic := &DiagnosticError{Phase: messages.phase, Identity: identity, Status: status, At: at}
	var remote *rcisock.RemoteError

	if errors.As(err, &remote) {
		diagnostic.Code = remote.Code
		diagnostic.Message = remote.Code

		return diagnostic
	}

	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			diagnostic.Code = "request-timeout"
			diagnostic.Message = messages.timeoutMessage

			return diagnostic
		}

		if errors.Is(err, rcisock.ErrClosed) {
			diagnostic.Code = "socket-closed"
			diagnostic.Message = "persistent session socket closed"

			return diagnostic
		}

		diagnostic.Code = "probe-failed"
		diagnostic.Message = messages.failureMessage

		if messages.phase != "target-probe" {
			diagnostic.Code = "request-failed"
		}

		return diagnostic
	}

	diagnostic.Code = "unexpected-status"
	diagnostic.Message = messages.statusMessage

	return diagnostic
}

func telemetryPhase(diagnostics *TelemetryDiagnostics, phase string) *TelemetryPhaseDiagnostics {
	switch phase {
	case "system":
		return &diagnostics.System
	case "cpuRrd":
		return &diagnostics.CPURRD
	case "memoryRrd":
		return &diagnostics.MemoryRRD
	default:
		return nil
	}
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
