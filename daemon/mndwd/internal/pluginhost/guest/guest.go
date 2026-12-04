package guest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"mndw.local/contracts/manifest"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
	"mndwd/internal/pluginhost/services"
)

const (
	protocolVersion = 1
	maxCalls        = 16
	maxCallPayload  = 1 << 20
	maxHeldBytes    = 4 << 20
	maxProcessLine  = 1 << 20
	maxSocketRead   = 64 << 10
	defaultReady    = 5 * time.Second
)

// DefaultReadyTimeout is the startup bound used by the backend host.
func DefaultReadyTimeout() time.Duration { return defaultReady }

// Config contains the daemon-owned values sent to one native plugin guest.
type Config struct {
	Path         string
	Args         []string
	PluginID     string
	PluginDir    string
	DataDir      string
	Capabilities []string
	Routes       []manifest.BackendRoute
	LogWriter    io.Writer
	ReadyTimeout time.Duration
}

// Guest bridges the host event loop to a framed native guest process.
type Guest struct {
	config Config

	mu           sync.Mutex
	host         *core.Host
	connection   net.Conn
	writer       *laneWriter
	command      *exec.Cmd
	waitDone     chan struct{}
	closeOnce    sync.Once
	closing      atomic.Bool
	failed       error
	failureOnce  sync.Once
	failure      func(error)
	pending      map[uint64]pendingCall
	ignored      map[uint64]struct{}
	inboundMu    sync.Mutex
	inbound      map[callKey]*partialCall
	callBudget   byteBudget
	nextCallID   atomic.Uint64
	nextStreamID atomic.Uint64
	routeIDs     map[int]string
	readyTypes   []string

	streamMu       sync.Mutex
	processStartMu sync.Mutex
	// processEventWaiting is a test barrier for deterministic process-start race coverage.
	processEventWaiting func()
	streams             map[uint64]*guestStream
	streamsByHandle     map[core.Handle]*guestStream
	hostCallMu          sync.Mutex
	hostCalls           map[uint64]context.CancelFunc

	logWriter io.Writer
}

// New creates a guest adapter. Load starts the process and waits for ready.
func New(config Config) *Guest {
	if config.ReadyTimeout <= 0 {
		config.ReadyTimeout = defaultReady
	}

	if config.LogWriter == nil {
		config.LogWriter = io.Discard
	}

	guest := &Guest{
		config:          config,
		waitDone:        make(chan struct{}),
		pending:         make(map[uint64]pendingCall),
		ignored:         make(map[uint64]struct{}),
		inbound:         make(map[callKey]*partialCall),
		callBudget:      byteBudget{limit: maxHeldBytes},
		routeIDs:        make(map[int]string, len(config.Routes)),
		streams:         make(map[uint64]*guestStream),
		streamsByHandle: make(map[core.Handle]*guestStream),
		hostCalls:       make(map[uint64]context.CancelFunc),
		logWriter:       &lockedWriter{writer: config.LogWriter},
	}

	for index, route := range config.Routes {
		guest.routeIDs[index+1] = route.ID
	}

	return guest
}

func childEnvironment() []string {
	return []string{"MNDW_HOST_FD=3", "MNDW_HOST_PROTOCOL=1"}
}

// SetFailureHandler installs a callback for guest death or protocol failure after ready.
func (guest *Guest) SetFailureHandler(handler func(error)) {
	guest.mu.Lock()

	guest.failure = handler
	failed := guest.failed

	guest.mu.Unlock()

	if failed != nil && handler != nil {
		handler(failed)
	}
}

// Err returns the first fatal guest error, if one occurred.
func (guest *Guest) Err() error {
	guest.mu.Lock()

	defer guest.mu.Unlock()

	return guest.failed
}

// Load starts the guest, exchanges hello/ready, and registers its declared routes.
func (guest *Guest) Load(host *core.Host) error {
	guest.host = host

	connection, command, err := startGuestProcess(guest.config.Path, guest.config.Args, guest.logWriter)
	if err != nil {
		return fmt.Errorf("start guest: %w", err)
	}

	guest.connection = connection
	guest.command = command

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

	guest.writer = newLaneWriter(connection)

	if err := guest.writer.writeControl(guest.helloFrame()); err != nil {
		guest.stopProcess()

		return fmt.Errorf("send hello: %w", err)
	}

	if err := connection.SetReadDeadline(time.Now().Add(guest.config.ReadyTimeout)); err != nil {
		guest.stopProcess()

		return fmt.Errorf("set ready deadline: %w", err)
	}

	ready, err := frame.DecodeFrame(connection)
	if err != nil {
		guest.stopProcess()

		return fmt.Errorf("guest did not become ready: %w", err)
	}

	readyTypes, err := validateReady(ready)
	if err != nil {
		guest.stopProcess()

		return err
	}

	guest.readyTypes = readyTypes

	if err := connection.SetReadDeadline(time.Time{}); err != nil {
		guest.stopProcess()

		return fmt.Errorf("clear ready deadline: %w", err)
	}

	if err := guest.registerRoutes(host); err != nil {
		guest.stopProcess()

		return err
	}

	go guest.readLoop()

	return nil
}

func (guest *Guest) helloFrame() frame.Frame {
	return makeFrame("hello", map[string]any{
		"proto": protocolVersion,
		"plugin": map[string]string{
			"id":      guest.config.PluginID,
			"dir":     guest.config.PluginDir,
			"dataDir": guest.config.DataDir,
		},
		"args":         append(make([]string, 0, len(guest.config.Args)), guest.config.Args...),
		"limits":       map[string]int{"frame": frame.MaxPayloadBytes, "calls": maxCalls, "reassembly": maxHeldBytes},
		"services":     services.Versions(),
		"capabilities": append(make([]string, 0, len(guest.config.Capabilities)), guest.config.Capabilities...),
		"clock":        "local",
		"types":        []string{},
	}, nil)
}

func validateReady(value frame.Frame) ([]string, error) {
	if messageType(value) != "ready" {
		return nil, fmt.Errorf("guest protocol: expected ready, received %q", messageType(value))
	}

	var ready struct {
		Proto int             `json:"proto"`
		Types json.RawMessage `json:"types"`
	}

	if err := decodeHeader(value.Header, &ready); err != nil {
		return nil, fmt.Errorf("guest protocol: invalid ready: %w", err)
	}

	if ready.Proto != protocolVersion {
		return nil, fmt.Errorf("guest protocol: ready protocol %d, want %d", ready.Proto, protocolVersion)
	}

	if len(ready.Types) == 0 || string(ready.Types) == "null" {
		return nil, errors.New("guest protocol: ready.types must be an array of strings")
	}

	var values []any

	if err := json.Unmarshal(ready.Types, &values); err != nil {
		return nil, fmt.Errorf("guest protocol: invalid ready.types: %w", err)
	}

	types := make([]string, len(values))

	for index, value := range values {
		typeName, ok := value.(string)

		if !ok {
			return nil, errors.New("guest protocol: ready.types must contain only strings")
		}

		types[index] = typeName
	}

	return types, nil
}

func (guest *Guest) registerRoutes(host *core.Host) error {
	for index, route := range guest.config.Routes {
		routeID := index + 1
		path := "/" + strings.TrimPrefix(route.Path, "/")

		switch route.Transport {
		case "http":
			if err := host.Route(route.Method, path, routeID, core.RouteOptions{}); err != nil {
				return fmt.Errorf("register guest route %s %s: %w", route.Method, path, err)
			}
		case "websocket":
			if err := host.SocketRoute(path, routeID, core.SocketRouteOptions{MaxMessageBytes: maxSocketRead, AcceptHook: true}); err != nil {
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
		"headers": request.Headers,
	}

	frames, err := callFrames("call", id, "http.request", fields, request.Body)
	if err == nil {
		_, err = guest.writer.queueControl(frames...)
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
		"headers":  request.Headers,
		"protocol": request.Protocol,
	}
	frames, err := callFrames("call", id, "ws.open", fields, nil)
	if err == nil {
		_, err = guest.writer.queueControl(frames...)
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

// Event bridges core stream events to the framed guest without blocking the host loop.
func (guest *Guest) Event(event core.Event) { guest.handleEvent(event) }

// DiagnosticsJSON asks the guest for its optional plugin diagnostics.
func (guest *Guest) DiagnosticsJSON() json.RawMessage {
	id := guest.nextCallID.Add(1)
	result := make(chan json.RawMessage, 1)

	if !guest.addPending(id, pendingCall{op: "diagnostics", diagnostics: result}) {
		return json.RawMessage(`{}`)
	}

	frames, err := callFrames("call", id, "diagnostics", nil, nil)
	if err == nil {
		err = guest.writer.writeControl(frames...)
	}

	if err != nil {
		guest.removePending(id)

		return json.RawMessage(`{}`)
	}

	timer := time.NewTimer(2 * time.Second)

	defer timer.Stop()

	select {
	case value := <-result:
		if len(value) == 0 {
			return json.RawMessage(`{}`)
		}

		return value
	case <-timer.C:
		guest.mu.Lock()
		delete(guest.pending, id)

		guest.ignored[id] = struct{}{}

		guest.mu.Unlock()

		_ = guest.writer.writeControl(makeFrame("cancel", map[string]any{"id": id}, nil))

		return json.RawMessage(`{}`)
	}
}

// Close kills and reaps the guest after the host stops.
func (guest *Guest) Close() error {
	var closeErr error

	guest.closeOnce.Do(func() {
		guest.closing.Store(true)
		guest.closeStreams()
		guest.cancelHostCalls()

		if guest.writer != nil {
			guest.writer.close()
		}

		closeErr = guest.stopProcess()
	})

	return closeErr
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

	_ = guest.command.Process.Kill()

	<-guest.waitDone

	return nil
}

func (guest *Guest) readLoop() {
	for {
		value, err := frame.DecodeFrame(guest.connection)
		if err != nil {
			guest.releasePartials()

			if !guest.closing.Load() {
				guest.fail(fmt.Errorf("guest connection ended: %w", err))
			}

			return
		}

		if err := guest.handleFrame(value); err != nil {
			guest.releasePartials()
			guest.fail(err)

			return
		}
	}
}

func (guest *Guest) releasePartials() {
	guest.inboundMu.Lock()

	defer guest.inboundMu.Unlock()

	for key, partial := range guest.inbound {
		if partial.release != nil {
			partial.release()
		}

		delete(guest.inbound, key)
	}
}

func (guest *Guest) handleFrame(value frame.Frame) error {
	typeName := messageType(value)

	if !knownType(typeName) {
		return fmt.Errorf("guest protocol: unknown message type %q", typeName)
	}

	switch typeName {
	case "call", "ok":
		return guest.handlePiece(value)
	case "err":
		return guest.handleError(value)
	case "cancel":
		return guest.handleCancel(value)
	case "data":
		return guest.handleDataPiece(value)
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

		guest.mu.Unlock()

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
