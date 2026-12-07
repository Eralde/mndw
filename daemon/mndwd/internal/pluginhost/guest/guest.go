package guest

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"mndw.local/contracts/manifest"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
	"mndwd/internal/pluginhost/services"
)

const (
	protocolVersion                = 1
	maxCalls                       = 16
	maxCallPayload                 = 1 << 20
	maxRouteMessageBytes           = core.MaxSocketMessageBytes
	maxRouteBodyBytes              = 1 << 20
	maxProcessLine                 = 1 << 20
	maxSocketRead                  = 64 << 10
	defaultReady                   = 5 * time.Second
	defaultDiagnosticsTimeout      = 2 * time.Second
	defaultLivenessPingAfter       = 5 * time.Second
	defaultLivenessResponseTimeout = 10 * time.Second
	defaultWriteTimeout            = 10 * time.Second
	defaultShutdownTimeout         = 5 * time.Second
)

// DefaultReadyTimeout is the startup bound used by the backend host.
func DefaultReadyTimeout() time.Duration { return defaultReady }

// Config contains the daemon-owned values sent to one native plugin guest.
type Config struct {
	Path                    string
	Args                    []string
	PluginID                string
	PluginDir               string
	DataDir                 string
	RuntimeDir              string
	Storage                 *services.Storage
	RCI                     *services.RCI
	GateService             func(string) error
	HostClock               bool
	Capabilities            []string
	Routes                  []manifest.BackendRoute
	LogWriter               io.Writer
	ReadyTimeout            time.Duration
	DiagnosticsTimeout      time.Duration
	LivenessPingAfter       time.Duration
	LivenessResponseTimeout time.Duration
	WriteTimeout            time.Duration
	ShutdownTimeout         time.Duration

	// launch replaces startGuestProcess so a test can play the guest's side of the socket itself.
	launch func(path string, args []string, output io.Writer, environment []string, directory string) (net.Conn, *exec.Cmd, error)
}

// Guest bridges the host event loop to a native guest process.
type Guest struct {
	config Config

	mu           sync.Mutex
	host         *core.Host
	connection   net.Conn
	reader       *bufio.Reader
	writer       *laneWriter
	liveness     *liveness
	command      *exec.Cmd
	waitDone     chan struct{}
	closeOnce    sync.Once
	shutdownOnce sync.Once
	shutdownDone chan struct{}
	closing      atomic.Bool
	failed       error
	failureOnce  sync.Once
	failure      func(error)
	pending      map[uint64]pendingCall
	ignored      map[uint64]struct{}
	budget       *core.Budget
	nextCallID   atomic.Uint64
	nextStreamID atomic.Uint64
	routeIDs     map[int]string
	readyRoutes  map[string]readyRouteLimits
	readyTypes   []string

	streamMu       sync.Mutex
	processStartMu sync.Mutex
	// processEventWaiting is a test barrier for deterministic process-start race coverage.
	processEventWaiting func()
	streams             map[uint64]*guestStream
	streamsByHandle     map[core.Handle]*guestStream
	hostCallMu          sync.Mutex
	hostCalls           map[uint64]context.CancelFunc
	timerMu             sync.Mutex
	timers              map[uint64]guestTimer
	timerIDs            map[core.Handle]uint64

	logWriter io.Writer
}

type readyRouteLimits struct {
	maxMessageBytes int64
	maxBodyBytes    int64
}

// New creates a guest adapter. Load starts the process and waits for ready.
func New(config Config) *Guest {
	if config.ReadyTimeout <= 0 {
		config.ReadyTimeout = defaultReady
	}

	if config.DiagnosticsTimeout <= 0 {
		config.DiagnosticsTimeout = defaultDiagnosticsTimeout
	}

	if config.LivenessPingAfter <= 0 {
		config.LivenessPingAfter = defaultLivenessPingAfter
	}

	if config.LivenessResponseTimeout <= 0 {
		config.LivenessResponseTimeout = defaultLivenessResponseTimeout
	}

	if config.WriteTimeout <= 0 {
		config.WriteTimeout = defaultWriteTimeout
	}

	if config.ShutdownTimeout <= 0 {
		config.ShutdownTimeout = defaultShutdownTimeout
	}

	if config.LogWriter == nil {
		config.LogWriter = io.Discard
	}

	guest := &Guest{
		config:          config,
		waitDone:        make(chan struct{}),
		shutdownDone:    make(chan struct{}),
		pending:         make(map[uint64]pendingCall),
		ignored:         make(map[uint64]struct{}),
		routeIDs:        make(map[int]string, len(config.Routes)),
		streams:         make(map[uint64]*guestStream),
		streamsByHandle: make(map[core.Handle]*guestStream),
		hostCalls:       make(map[uint64]context.CancelFunc),
		timers:          make(map[uint64]guestTimer),
		timerIDs:        make(map[core.Handle]uint64),
		logWriter:       &lockedWriter{writer: config.LogWriter},
	}

	for index, route := range config.Routes {
		guest.routeIDs[index+1] = route.ID
	}

	return guest
}

func (guest *Guest) childEnvironment() []string {
	environment := []string{"MNDW_HOST_FD=3", "MNDW_HOST_PROTOCOL=1"}
	values := []struct {
		name  string
		value string
	}{
		{name: "MNDW_PLUGIN_ID", value: guest.config.PluginID},
		{name: "MNDW_PLUGIN_DIR", value: guest.config.PluginDir},
		{name: "MNDW_PLUGIN_DATA_DIR", value: guest.config.DataDir},
		{name: "MNDW_PLUGIN_RUNTIME_DIR", value: guest.config.RuntimeDir},
	}

	for _, value := range values {
		if value.value != "" {
			environment = append(environment, value.name+"="+value.value)
		}
	}

	return environment
}

// SetFailureHandler installs a callback for guest death or protocol failure after ready. It runs synchronously on
// the writer, liveness, or read goroutine, so the handler must not block or call Close.
func (guest *Guest) SetFailureHandler(handler func(error)) {
	guest.mu.Lock()

	guest.failure = handler
	failed := guest.failed

	guest.mu.Unlock()

	if failed != nil && handler != nil {
		handler(failed)
	}
}

func (guest *Guest) newProtocolWriter(connection net.Conn) *laneWriter {
	return newLaneWriter(connection, laneWriterOptions{
		writeTimeout: guest.config.WriteTimeout,
		beforeWrite:  guest.beforeWrite,
		onFailure:    guest.fail,
	})
}

// Err returns the first fatal guest error, if one occurred.
func (guest *Guest) Err() error {
	guest.mu.Lock()

	defer guest.mu.Unlock()

	return guest.failed
}

// Kill requests an immediate guest-process kill and never waits for it.
func (guest *Guest) Kill() {
	guest.mu.Lock()

	command := guest.command

	guest.mu.Unlock()

	if command != nil && command.Process != nil {
		_ = command.Process.Kill()
	}
}

// Load starts the guest, exchanges hello/ready, and registers its declared routes.
func (guest *Guest) Load(host *core.Host) error {
	guest.host = host
	guest.budget = host.Budget()

	launch := guest.config.launch

	if launch == nil {
		launch = startGuestProcess
	}

	connection, command, err := launch(guest.config.Path, guest.config.Args, guest.logWriter, guest.childEnvironment(), guest.config.PluginDir)
	if err != nil {
		return fmt.Errorf("start guest: %w", err)
	}

	guest.mu.Lock()

	guest.connection = connection
	guest.reader = bufio.NewReaderSize(connection, 64<<10)
	guest.command = command

	guest.mu.Unlock()

	go func() {
		err := command.Wait()

		close(guest.waitDone)

		if !guest.closing.Load() {
			if err == nil {
				err = errors.New("guest exited unexpectedly")
			}

			guest.fail(fmt.Errorf("guest process ended: %w", err))
		}
	}()

	guest.writer = guest.newProtocolWriter(connection)

	if err := guest.writer.writeControl(guest.helloFrame()); err != nil {
		guest.stopProcess()

		return fmt.Errorf("send hello: %w", err)
	}

	if err := connection.SetReadDeadline(time.Now().Add(guest.config.ReadyTimeout)); err != nil {
		guest.stopProcess()

		return fmt.Errorf("set ready deadline: %w", err)
	}

	ready, err := frame.DecodeFrame(guest.reader)
	if err != nil {
		guest.stopProcess()

		return fmt.Errorf("guest did not become ready: %w", err)
	}

	readyTypes, readyRoutes, err := validateReady(ready, guest.config.Routes)
	if err != nil {
		guest.stopProcess()

		return err
	}

	guest.readyTypes = readyTypes
	guest.readyRoutes = readyRoutes

	if err := connection.SetReadDeadline(time.Time{}); err != nil {
		guest.stopProcess()

		return fmt.Errorf("clear ready deadline: %w", err)
	}

	if err := guest.registerRoutes(host); err != nil {
		guest.stopProcess()

		return err
	}

	guest.liveness = newLiveness(guest, guest.config.LivenessPingAfter, guest.config.LivenessResponseTimeout)

	guest.liveness.start()

	go guest.readLoop()

	return nil
}

func (guest *Guest) helloFrame() frame.Frame {
	clock := "local"

	if guest.config.HostClock {
		clock = "host"
	}

	return makeFrame("hello", map[string]any{
		"proto": protocolVersion,
		"plugin": map[string]string{
			"id":      guest.config.PluginID,
			"dir":     guest.config.PluginDir,
			"dataDir": guest.config.DataDir,
		},
		"args":         append(make([]string, 0, len(guest.config.Args)), guest.config.Args...),
		"limits":       map[string]int{"frame": frame.MaxPayloadBytes, "calls": maxCalls},
		"services":     services.Versions(),
		"capabilities": append(make([]string, 0, len(guest.config.Capabilities)), guest.config.Capabilities...),
		"clock":        clock,
		"types":        []string{},
	}, nil)
}

func validateReady(value frame.Frame, routes []manifest.BackendRoute) ([]string, map[string]readyRouteLimits, error) {
	if messageType(value) != "ready" {
		return nil, nil, fmt.Errorf("guest protocol: expected ready, received %q", messageType(value))
	}

	var ready struct {
		Proto  int             `json:"proto"`
		Types  json.RawMessage `json:"types"`
		Routes json.RawMessage `json:"routes"`
	}

	if err := decodeHeader(value.Header, &ready); err != nil {
		return nil, nil, fmt.Errorf("guest protocol: invalid ready: %w", err)
	}

	if ready.Proto != protocolVersion {
		return nil, nil, fmt.Errorf("guest protocol: ready protocol %d, want %d", ready.Proto, protocolVersion)
	}

	if len(ready.Types) == 0 || string(ready.Types) == "null" {
		return nil, nil, errors.New("guest protocol: ready.types must be an array of strings")
	}

	var values []any

	if err := json.Unmarshal(ready.Types, &values); err != nil {
		return nil, nil, fmt.Errorf("guest protocol: invalid ready.types: %w", err)
	}

	types := make([]string, len(values))

	for index, value := range values {
		typeName, ok := value.(string)

		if !ok {
			return nil, nil, errors.New("guest protocol: ready.types must contain only strings")
		}

		types[index] = typeName
	}

	limits, err := validateReadyRoutes(ready.Routes, routes)
	if err != nil {
		return nil, nil, err
	}

	return types, limits, nil
}

func validateReadyRoutes(value json.RawMessage, routes []manifest.BackendRoute) (map[string]readyRouteLimits, error) {
	limits := make(map[string]readyRouteLimits)

	if len(value) == 0 {
		return limits, nil
	}

	var configured map[string]json.RawMessage

	if err := json.Unmarshal(value, &configured); err != nil || configured == nil {
		return nil, errors.New("guest protocol: ready.routes must be an object")
	}

	transports := make(map[string]string, len(routes))

	for _, route := range routes {
		transports[route.ID] = route.Transport
	}

	for id, routeValue := range configured {
		transport, ok := transports[id]

		if !ok {
			return nil, fmt.Errorf("guest protocol: ready.routes route %q is unknown (maxMessageBytes ceiling %d; maxBodyBytes ceiling %d)", id, maxRouteMessageBytes, maxRouteBodyBytes)
		}

		var fields map[string]json.RawMessage

		if err := json.Unmarshal(routeValue, &fields); err != nil || fields == nil {
			return nil, fmt.Errorf("guest protocol: ready.routes route %q must be an object (maxMessageBytes ceiling %d; maxBodyBytes ceiling %d)", id, maxRouteMessageBytes, maxRouteBodyBytes)
		}

		var routeLimits readyRouteLimits

		if raw, exists := fields["maxMessageBytes"]; exists {
			if transport != "websocket" {
				return nil, fmt.Errorf("guest protocol: ready.routes route %q maxMessageBytes requires a WebSocket route (ceiling %d bytes)", id, maxRouteMessageBytes)
			}

			maxBytes, err := parseReadyRouteLimit(id, "maxMessageBytes", raw, maxRouteMessageBytes)
			if err != nil {
				return nil, err
			}

			routeLimits.maxMessageBytes = maxBytes
		}

		if raw, exists := fields["maxBodyBytes"]; exists {
			if transport != "http" {
				return nil, fmt.Errorf("guest protocol: ready.routes route %q maxBodyBytes requires an HTTP route (ceiling %d bytes)", id, maxRouteBodyBytes)
			}

			maxBytes, err := parseReadyRouteLimit(id, "maxBodyBytes", raw, maxRouteBodyBytes)
			if err != nil {
				return nil, err
			}

			routeLimits.maxBodyBytes = maxBytes
		}

		limits[id] = routeLimits
	}

	return limits, nil
}

func parseReadyRouteLimit(routeID, field string, value json.RawMessage, ceiling int64) (int64, error) {
	var maxBytes int64

	if err := json.Unmarshal(value, &maxBytes); err != nil {
		return 0, fmt.Errorf("guest protocol: ready.routes route %q %s must be an integer from 1 to %d bytes", routeID, field, ceiling)
	}

	if maxBytes < 1 || maxBytes > ceiling {
		return 0, fmt.Errorf("guest protocol: ready.routes route %q %s must be from 1 to %d bytes", routeID, field, ceiling)
	}

	return maxBytes, nil
}

func (guest *Guest) registerRoutes(host *core.Host) error {
	for index, route := range guest.config.Routes {
		routeID := index + 1
		path := "/" + strings.TrimPrefix(route.Path, "/")
		limits := guest.readyRoutes[route.ID]

		switch route.Transport {
		case "http":
			if err := host.Route(route.Method, path, routeID, core.RouteOptions{MaxBodyBytes: limits.maxBodyBytes}); err != nil {
				return fmt.Errorf("register guest route %s %s: %w", route.Method, path, err)
			}
		case "websocket":
			maxMessageBytes := limits.maxMessageBytes

			if maxMessageBytes == 0 {
				maxMessageBytes = maxSocketRead
			}

			if err := host.SocketRoute(path, routeID, core.SocketRouteOptions{MaxMessageBytes: maxMessageBytes, AcceptHook: true}); err != nil {
				return fmt.Errorf("register guest WebSocket route %s: %w", path, err)
			}
		default:
			return fmt.Errorf("guest route %q has unsupported transport %q", route.ID, route.Transport)
		}
	}

	return nil
}

// Request sends one HTTP request to the guest.
func (guest *Guest) Request(route int, handle core.Handle) {
	request, ok := guest.host.Request(handle)

	if !ok {
		return
	}

	routeID, exists := guest.routeIDs[route]

	if !exists {
		guest.host.Respond(handle, core.Response{Status: 500, Body: []byte("backend route is unavailable\n")})

		return
	}

	id := guest.nextCallID.Add(1)
	scope := core.NewScope()

	pending := pendingCall{handle: handle, op: "http.request", scope: scope, finished: make(chan struct{})}

	if !guest.addPending(id, pending) {
		scope.End()
		guest.host.Respond(handle, core.Response{Status: http.StatusServiceUnavailable, Body: []byte("backend is busy\n")})

		return
	}

	fields := map[string]any{
		"route":   routeID,
		"method":  request.Method,
		"query":   request.RawQuery,
		"headers": wireHeaders(request.Headers, nil),
	}

	value, err := callFrame("call", id, "http.request", fields, request.Body)
	if err == nil {
		_, err = guest.writer.queueControl(value)
	}

	if err == nil && request.Context != nil {
		go guest.watchRequestCancellation(id, request.Context)
	}

	if err != nil {
		pending, _ := guest.removePending(id)

		if pending.scope != nil {
			pending.scope.End()
		}

		guest.host.Respond(handle, core.Response{Status: 500, Body: []byte("backend request failed\n")})
		guest.fail(fmt.Errorf("send HTTP request to guest: %w", err))
	}
}

func (guest *Guest) watchRequestCancellation(id uint64, ctx context.Context) {
	guest.mu.Lock()

	pending, ok := guest.pending[id]

	guest.mu.Unlock()

	if !ok || pending.finished == nil {
		return
	}

	select {
	case <-pending.finished:
		return
	case <-ctx.Done():
	}

	pending, ok = guest.cancelPending(id)

	if !ok {
		return
	}

	if pending.scope != nil {
		pending.scope.End()
	}

	_, _ = guest.writer.queueControl(makeFrame("cancel", map[string]any{"id": id}, nil))
}

// Opened asks the guest whether to accept a declared WebSocket route.
func (guest *Guest) Opened(route int, handle core.Handle) {
	request, ok := guest.host.SocketRequest(handle)

	if !ok {
		return
	}

	routeID, exists := guest.routeIDs[route]

	if !exists {
		guest.host.RefuseSocket(handle, 503, "backend route is unavailable")

		return
	}

	id := guest.nextCallID.Add(1)
	streamID := guest.nextStreamID.Add(1)
	scope := core.NewScope()
	stream := newGuestStream(streamID, streamWebSocket, handle, scope, "lines", nil)

	guest.addStream(stream)

	if !guest.addPending(id, pendingCall{handle: handle, op: "ws.open", scope: scope, streamID: streamID}) {
		guest.removeStream(stream)
		scope.End()
		guest.host.RefuseSocket(handle, http.StatusServiceUnavailable, "backend is busy")

		return
	}

	fields := map[string]any{
		"sid":      streamID,
		"route":    routeID,
		"query":    request.RawQuery,
		"headers":  wireHeaders(request.Headers, handshakeHeaders),
		"protocol": request.Protocol,
	}
	value, err := callFrame("call", id, "ws.open", fields, nil)
	if err == nil {
		_, err = guest.writer.queueControl(value)
	}

	if err != nil {
		pending, _ := guest.removePending(id)

		if pending.scope != nil {
			pending.scope.End()
		}

		guest.host.RefuseSocket(handle, 503, "backend request failed")
		guest.removeStream(stream)
		guest.fail(fmt.Errorf("send WebSocket open to guest: %w", err))
	}
}

// Event bridges core stream events to the native guest without blocking the host loop.
func (guest *Guest) Event(event core.Event) { guest.handleEvent(event) }

// DiagnosticsJSON asks the guest for its optional plugin diagnostics.
func (guest *Guest) DiagnosticsJSON() json.RawMessage {
	id := guest.nextCallID.Add(1)
	result := make(chan json.RawMessage, 1)

	if !guest.addPending(id, pendingCall{op: "diagnostics", diagnostics: result}) {
		return json.RawMessage(`{}`)
	}

	value, err := callFrame("call", id, "diagnostics", nil, nil)
	if err == nil {
		err = guest.writer.writeControl(value)
	}

	if err != nil {
		guest.removePending(id)

		return json.RawMessage(`{}`)
	}

	timer := time.NewTimer(guest.config.DiagnosticsTimeout)

	defer timer.Stop()

	select {
	case value := <-result:
		if len(value) == 0 {
			return json.RawMessage(`{}`)
		}

		return value
	case <-timer.C:
		if _, ok := guest.cancelPending(id); ok {
			_ = guest.writer.writeControl(makeFrame("cancel", map[string]any{"id": id}, nil))
		}

		return json.RawMessage(`{}`)
	}
}

// Close kills and reaps the guest after the host stops.
func (guest *Guest) Close() error {
	var closeErr error

	guest.closeOnce.Do(func() {
		guest.closing.Store(true)

		if guest.liveness != nil {
			guest.liveness.stopMonitoring()
		}

		guest.closeStreams()
		guest.cancelHostCalls()

		if guest.writer != nil {
			guest.writer.close()
		}

		closeErr = guest.stopProcess()
	})

	return closeErr
}

// CancelRequests tells the guest to stop host calls whose client work was refused during shutdown.
func (guest *Guest) CancelRequests() {
	guest.mu.Lock()

	ids := make([]uint64, 0, len(guest.pending))

	for id, pending := range guest.pending {
		if pending.op != "diagnostics" {
			ids = append(ids, id)
		}
	}

	guest.mu.Unlock()

	for _, id := range ids {
		pending, ok := guest.cancelPending(id)

		if !ok {
			continue
		}

		if pending.scope != nil {
			pending.scope.End()
		}

		switch pending.op {
		case "http.request":
			guest.host.Respond(pending.handle, core.Response{Status: http.StatusServiceUnavailable})
		case "ws.open":
			guest.host.RefuseSocket(pending.handle, http.StatusServiceUnavailable, "host is shutting down")
		}

		if guest.writer != nil {
			if _, err := guest.writer.queueControl(makeFrame("cancel", map[string]any{"id": id}, nil)); err != nil {
				guest.fail(fmt.Errorf("cancel guest call during shutdown: %w", err))
			}
		}
	}
}

// Shutdown sends the protocol stop after WebSocket close frames have reached the guest.
func (guest *Guest) Shutdown() {
	guest.shutdownOnce.Do(func() { go guest.shutdownGuestProcess() })
}

// ShutdownDone closes after the guest exits or is killed at its configured shutdown deadline.
func (guest *Guest) ShutdownDone() <-chan struct{} { return guest.shutdownDone }

func (guest *Guest) shutdownGuestProcess() {
	defer close(guest.shutdownDone)

	guest.closing.Store(true)

	if guest.liveness != nil {
		guest.liveness.stopMonitoring()
	}

	if guest.command == nil || guest.command.Process == nil || guest.writer == nil {
		_ = guest.stopProcess()

		return
	}

	if !guest.waitForWebSocketCloseFrames() {
		_ = guest.stopProcess()

		return
	}

	deadlineMS := int(guest.config.ShutdownTimeout / time.Millisecond)

	if deadlineMS < 1 {
		deadlineMS = 1
	}

	if err := guest.writer.writeControl(makeFrame("shutdown", map[string]any{"deadlineMs": deadlineMS}, nil)); err != nil {
		_ = guest.stopProcess()

		return
	}

	timer := time.NewTimer(guest.config.ShutdownTimeout)

	defer timer.Stop()

	select {
	case <-guest.waitDone:
	case <-timer.C:
		_ = guest.stopProcess()
	}
}

func (guest *Guest) waitForWebSocketCloseFrames() bool {
	timer := time.NewTimer(guest.config.WriteTimeout)

	defer timer.Stop()

	guest.streamMu.Lock()

	closeFrames := make([]<-chan struct{}, 0, len(guest.streams))

	for _, stream := range guest.streams {
		if stream.kind != streamWebSocket {
			continue
		}

		select {
		case <-stream.done:
			closeFrames = append(closeFrames, stream.closeSent)
		default:
		}
	}

	guest.streamMu.Unlock()

	for _, done := range closeFrames {
		select {
		case <-done:
		case <-guest.waitDone:
			return false
		case <-timer.C:
			return false
		}
	}

	return true
}

func (guest *Guest) beforeWrite(value frame.Frame) {
	if guest.liveness != nil {
		guest.liveness.hostFrameWriting(value)
	}
}

func (guest *Guest) stopProcess() error {
	guest.closing.Store(true)

	if guest.writer != nil {
		guest.writer.close()
	}

	if guest.connection != nil {
		_ = guest.connection.Close()
	}

	if guest.command == nil || guest.command.Process == nil {
		return nil
	}

	guest.Kill()

	<-guest.waitDone

	return nil
}

func (guest *Guest) framePayloadLimit(header map[string]json.RawMessage) int64 {
	var typeName string
	_ = json.Unmarshal(header["t"], &typeName)

	switch typeName {
	case "call", "ok", "err":
		return maxCallPayload
	case "data":
		var streamID uint64

		if json.Unmarshal(header["sid"], &streamID) == nil {
			stream, ok := guest.stream(streamID)

			if !ok && guest.streamIDIssued(streamID) {
				return 0
			}

			if ok && stream.isEnded() {
				return 0
			}
		}
	}

	return frame.MaxPayloadBytes
}

func (guest *Guest) handleOversizedFrame(oversized *frame.PayloadTooLargeError) error {
	var header struct {
		Type string `json:"t"`
		ID   uint64 `json:"id"`
		SID  uint64 `json:"sid"`
	}

	if err := decodeHeader(oversized.Header, &header); err != nil {
		return fmt.Errorf("guest protocol: invalid oversized frame header: %w", err)
	}

	switch header.Type {
	case "call":
		if header.ID == 0 {
			return errors.New("guest protocol: oversized call has no positive call id")
		}

		var call struct {
			Op string `json:"op"`
		}

		if err := decodeHeader(oversized.Header, &call); err != nil {
			return fmt.Errorf("guest protocol: invalid oversized call header: %w", err)
		}

		if call.Op == "storage.put" {
			if preflightErr := guest.preflightStoragePut(oversized.PayloadBytes); preflightErr != nil {
				return guest.writeError(header.ID, string(services.CodeOf(preflightErr)), preflightErr.Error())
			}
		}

		return guest.writeError(header.ID, "limit", fmt.Sprintf("call payload exceeds %d bytes", maxCallPayload))
	case "ok", "err":
		if header.ID == 0 {
			return fmt.Errorf("guest protocol: oversized %s has no positive call id", header.Type)
		}

		guest.completeOversizedAnswer(header.ID, oversizedAnswerPayloadLimit)

		return nil
	case "data":
		if header.SID == 0 {
			return errors.New("guest protocol: oversized data has no positive stream id")
		}

		stream, ok := guest.stream(header.SID)

		if !ok {
			if guest.streamIDIssued(header.SID) {
				return nil
			}

			return fmt.Errorf("guest protocol: oversized data for unknown WebSocket stream %d", header.SID)
		}

		if stream.isEnded() {
			return nil
		}

		if stream.kind != streamWebSocket {
			return fmt.Errorf("guest protocol: oversized data for unknown WebSocket stream %d", header.SID)
		}

		guest.host.CloseSocketForBudget(stream.handle, "message exceeds 4 MiB frame limit")

		return nil
	default:
		return fmt.Errorf("guest protocol: %s payload exceeds limit %d", header.Type, oversized.Limit)
	}
}

func (guest *Guest) readLoop() {
	for {
		value, err := frame.DecodeFrameWithPayloadLimit(guest.reader, guest.framePayloadLimit)
		if err != nil {
			var oversized *frame.PayloadTooLargeError

			if errors.As(err, &oversized) {
				guest.liveness.guestFrameReceived()

				recoverErr := guest.handleOversizedFrame(oversized)

				if recoverErr == nil {
					continue
				}

				err = recoverErr
			}

			if !guest.closing.Load() {
				guest.fail(fmt.Errorf("guest connection ended: %w", err))
			}

			return
		}

		guest.liveness.guestFrameReceived()

		if err := guest.handleFrame(value); err != nil {
			guest.fail(err)

			return
		}
	}
}

func (guest *Guest) handleFrame(value frame.Frame) error {
	typeName := messageType(value)

	if !knownType(typeName) {
		return fmt.Errorf("guest protocol: unknown message type %q", typeName)
	}

	switch typeName {
	case "call", "ok":
		return guest.handleCallOrAnswer(value)
	case "err":
		return guest.handleError(value)
	case "cancel":
		return guest.handleCancel(value)
	case "data":
		return guest.handleData(value)
	case "credit":
		return guest.handleCredit(value)
	case "close":
		return guest.handleClose(value)
	default:
		return fmt.Errorf("guest protocol: unexpected message type %q", typeName)
	}
}

func knownType(typeName string) bool {
	switch typeName {
	case "hello", "ready", "call", "ok", "err", "cancel", "data", "credit", "close", "shutdown":
		return true
	default:
		return false
	}
}

// handshakeHeaders are the browser's WebSocket upgrade headers. The handshake is the host's, and a guest cannot
// act on them; the subprotocol offer reaches the guest as ws.open's protocol field.
var handshakeHeaders = map[string]bool{
	"connection": true, "upgrade": true, "sec-websocket-key": true, "sec-websocket-version": true,
	"sec-websocket-extensions": true, "sec-websocket-protocol": true,
}

// wireHeaders lowercases the header names for the guest, so a guest in any language looks a header up the same
// way, and leaves out the names in skip. The values stay as they are. Names that differ only in case (net/http
// does not produce them) join into one array, in the order of the sorted names.
func wireHeaders(headers http.Header, skip map[string]bool) map[string][]string {
	names := make([]string, 0, len(headers))

	for name := range headers {
		names = append(names, name)
	}

	slices.Sort(names)

	lowered := make(map[string][]string, len(headers))

	for _, name := range names {
		key := strings.ToLower(name)

		if !skip[key] {
			lowered[key] = append(lowered[key], headers[name]...)
		}
	}

	return lowered
}

func messageType(value frame.Frame) string {
	var typeName string
	_ = json.Unmarshal(value.Header["t"], &typeName)

	return typeName
}

func decodeHeader(header map[string]json.RawMessage, target any) error {
	value, err := json.Marshal(header)
	if err != nil {
		return err
	}

	return json.Unmarshal(value, target)
}

func makeFrame(typeName string, fields map[string]any, payload []byte) frame.Frame {
	header := make(map[string]json.RawMessage, len(fields)+1)
	header["t"] = json.RawMessage(`"` + typeName + `"`)

	for name, value := range fields {
		encoded, err := json.Marshal(value)
		if err != nil {
			continue
		}

		header[name] = encoded
	}

	return frame.Frame{Header: header, Payload: payload}
}

func (guest *Guest) fail(err error) {
	if err == nil || guest.closing.Load() {
		return
	}

	guest.failureOnce.Do(func() {
		guest.mu.Lock()

		guest.failed = err
		handler := guest.failure
		pending := make([]pendingCall, 0, len(guest.pending))
		pendingIDs := make([]uint64, 0, len(guest.pending))

		for id, call := range guest.pending {
			pendingIDs = append(pendingIDs, id)
			pending = append(pending, call)

			if call.finished != nil {
				close(call.finished)
			}

			delete(guest.pending, id)
		}

		guest.mu.Unlock()

		if guest.liveness != nil {
			guest.liveness.stopMonitoring()

			for _, id := range pendingIDs {
				guest.liveness.callFinished(id)
			}
		}

		guest.streamMu.Lock()

		streams := make([]*guestStream, 0, len(guest.streams))

		for _, stream := range guest.streams {
			streams = append(streams, stream)
		}

		guest.streamMu.Unlock()

		for _, stream := range streams {
			if stream.kind == streamWebSocket && guest.host != nil {
				guest.host.CloseSocket(stream.handle, int(websocket.StatusInternalError), "backend guest failed")
			}
		}

		for _, call := range pending {
			if call.scope != nil {
				call.scope.End()
			}

			switch call.op {
			case "http.request":
				if guest.host != nil {
					guest.host.Respond(call.handle, core.Response{Status: http.StatusBadGateway, Body: []byte("backend guest failed\n")})
				}
			case "ws.open":
				if guest.host != nil {
					guest.host.RefuseSocket(call.handle, http.StatusBadGateway, "backend guest failed")
				}
			case "diagnostics":
				if call.diagnostics != nil {
					call.diagnostics <- json.RawMessage(`{}`)
				}
			}
		}

		guest.cancelHostCalls()
		guest.closeStreams()

		if guest.writer != nil {
			guest.writer.abort()
		}

		if guest.connection != nil {
			_ = guest.connection.Close()
		}

		if guest.command != nil && guest.command.Process != nil {
			_ = guest.command.Process.Kill()
		}

		if handler != nil {
			handler(err)
		}
	})
}

type lockedWriter struct {
	mu     sync.Mutex
	writer io.Writer
}

func (writer *lockedWriter) Write(value []byte) (int, error) {
	writer.mu.Lock()

	defer writer.mu.Unlock()

	return writer.writer.Write(value)
}
