package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"mndw.local/httpsocket"
)

const (
	defaultRequestTimeout = 30 * time.Second
	defaultAcceptTimeout  = 5 * time.Second
	maxRequestBodyBytes   = 1 << 20
	shutdownTimeout       = 1500 * time.Millisecond
	readyPath             = "/_mndw/ready"
)

// Host provides non-blocking operations to a guest binding. Run calls every method
// that mutates guest-visible state from its event loop.
type Host struct {
	ctx              context.Context
	config           Config
	logProcessStarts bool
	events           chan internalEvent
	nextHandle       atomic.Uint64
	loaded           atomic.Bool
	stopping         atomic.Bool
	serverCancel     context.CancelFunc
	outboundBudget   *byteBudget
	readBudget       *byteBudget
	counters         hostCounters

	routeMu     sync.RWMutex
	httpRoutes  map[string]map[string]int
	bodyLimits  map[string]map[string]int64
	socketRoute map[string]socketRoute
	requestMu   sync.Mutex
	requests    map[Handle]requestState

	socketMu sync.Mutex
	sockets  map[Handle]*socketConn

	processMu sync.Mutex
	processes map[Handle]*managedProcess

	timerMu sync.Mutex
	timers  map[Handle]*managedTimer

	logQueue chan string
	stopOnce sync.Once
}

type synchronizedWriter struct {
	mu     sync.Mutex
	writer io.Writer
}

func (writer *synchronizedWriter) Write(value []byte) (int, error) {
	writer.mu.Lock()

	defer writer.mu.Unlock()

	return writer.writer.Write(value)
}

type socketRoute struct {
	id              int
	maxMessageBytes int64
	acceptHook      bool
}

type requestState struct {
	requestCtx context.Context
	request    Request
	response   chan Response
}

type routeMatch struct {
	id         int
	socket     bool
	maxBytes   int64
	bodyLimit  int64
	acceptHook bool
	knownPath  bool
	allow      string
}

// Run loads guest routes, serves HTTP over the configured Unix socket, and dispatches
// all guest calls on one goroutine until ctx is canceled.
func Run(ctx context.Context, config Config, guest Guest) error {
	if ctx == nil {
		return errors.New("core: context is required")
	}

	if guest == nil {
		return errors.New("core: guest is required")
	}

	if strings.TrimSpace(config.SocketPath) == "" {
		return errors.New("core: socket path is required")
	}

	config = hostDefaults(processDefaults(config))

	if config.LogWriter == nil {
		config.LogWriter = io.Discard
	}

	config.LogWriter = &synchronizedWriter{writer: config.LogWriter}

	hostCtx, cancel := context.WithCancel(ctx)
	watchDone := make(chan struct{})
	var logDone <-chan struct{}

	defer func() {
		close(watchDone)
		cancel()

		if logDone != nil {
			<-logDone
		}
	}()

	host := &Host{
		ctx:              hostCtx,
		config:           config,
		logProcessStarts: config.LogProcessStarts,
		outboundBudget:   newByteBudget(pluginMessageBudgetBytes),
		readBudget:       newByteBudget(pluginMessageBudgetBytes),
		events:           make(chan internalEvent),
		httpRoutes:       make(map[string]map[string]int),
		bodyLimits:       make(map[string]map[string]int64),
		socketRoute:      make(map[string]socketRoute),
		requests:         make(map[Handle]requestState),
		sockets:          make(map[Handle]*socketConn),
		processes:        make(map[Handle]*managedProcess),
		timers:           make(map[Handle]*managedTimer),
		logQueue:         make(chan string, 64),
	}
	serverCtx, serverCancel := context.WithCancel(hostCtx)
	host.serverCancel = serverCancel
	writeLogsDone := make(chan struct{})
	logDone = writeLogsDone

	go host.writeLogs(writeLogsDone)

	go func() {
		select {
		case <-ctx.Done():
			host.shutdown()
		case <-watchDone:
		}
	}()

	// Remove stale sockets before loading, when no listener exists yet.
	_ = os.Remove(config.SocketPath)

	if err := guest.Load(host); err != nil {
		serverCancel()
		host.shutdown()

		return err
	}

	host.loaded.Store(true)

	serverDone := make(chan error, 1)

	go func() {
		err := httpsocket.Serve(serverCtx, config.SocketPath, http.HandlerFunc(host.serveHTTP))
		if err != nil && hostCtx.Err() == nil {
			host.Log("core: socket server: " + err.Error())
		}

		serverDone <- err
	}()

	for {
		select {
		case event := <-host.events:
			host.dispatch(guest, event)
		case err := <-serverDone:
			if hostCtx.Err() != nil {
				host.shutdown()

				return nil
			}

			serverCancel()
			host.shutdown()

			return err
		case <-hostCtx.Done():
			host.shutdown()

			return nil
		}
	}
}

func hostDefaults(config Config) Config {
	if config.RequestTimeout <= 0 {
		config.RequestTimeout = defaultRequestTimeout
	}

	if config.AcceptTimeout <= 0 {
		config.AcceptTimeout = defaultAcceptTimeout
	}

	return config
}

func (host *Host) writeLogs(done chan<- struct{}) {
	defer close(done)

	for {
		select {
		case message := <-host.logQueue:
			_, _ = fmt.Fprintln(host.config.LogWriter, message)
		case <-host.ctx.Done():
			for {
				select {
				case message := <-host.logQueue:
					_, _ = fmt.Fprintln(host.config.LogWriter, message)
				default:
					return
				}
			}
		}
	}
}

func (host *Host) dispatch(guest Guest, event internalEvent) {
	switch event.kind {
	case internalRequest:
		if event.requestCtx.Err() != nil {
			return
		}

		host.requestMu.Lock()

		host.requests[event.handle] = requestState{requestCtx: event.requestCtx, request: event.request, response: event.response}

		host.requestMu.Unlock()

		guest.Request(event.route, event.handle)
	case internalSocketOpened:
		guest.Opened(event.route, event.handle)
	case internalSocketMessage:
		if host.socketExists(event.handle) {
			host.finishReceive(event.handle)
			guest.Event(Event{Kind: EventSocketMessage, Handle: event.handle, MessageType: event.messageType, Data: event.data})
		}

		host.completeSocketRead(event.handle)
	case internalSocketClosed:
		host.removeSocket(event.handle)
		guest.Event(Event{Kind: EventSocketClosed, Handle: event.handle, CloseCode: event.closeCode, Err: event.err})
	case internalProcessLine:
		if process := host.process(event.handle); process != nil {
			process.pendingRead = false
		}

		guest.Event(Event{Kind: EventProcessLine, Handle: event.handle, Line: event.line})
	case internalProcessEnd:
		if process := host.process(event.handle); process != nil {
			process.pendingRead = false
			process.outputEnded = true
		}

		guest.Event(Event{Kind: EventProcessEnd, Handle: event.handle})
	case internalProcessExited:
		host.dispatchProcessExit(guest, event)
	case internalTimer:
		if host.consumeTimerEvent(event.handle) {
			guest.Event(Event{Kind: EventTimer, Handle: event.handle, At: event.at})
		}
	case internalCompletion:
		guest.Event(Event{Kind: EventCompletion, Handle: event.handle, Result: event.completion})
	}
}

func (host *Host) dispatchProcessExit(guest Guest, event internalEvent) {
	host.processMu.Lock()

	process := host.processes[event.handle]

	if process == nil {
		host.processMu.Unlock()

		return
	}

	if process.takeWait() {
		delete(host.processes, event.handle)
		host.processMu.Unlock()
		guest.Event(toProcessExitEvent(event.handle, event.exit))

		return
	}

	host.processMu.Unlock()
}

func toProcessExitEvent(handle Handle, result processExit) Event {
	return Event{Kind: EventProcessExited, Handle: handle, Reason: result.reason, ExitCode: result.code, Signal: result.signal, Dropped: result.dropped, Stderr: append([]byte(nil), result.stderr...), Err: result.err}
}

func (host *Host) serveHTTP(writer http.ResponseWriter, request *http.Request) {
	if request.URL.Path == readyPath {
		host.serveReady(writer, request)

		return
	}

	if !host.loaded.Load() {
		http.Error(writer, "not ready", http.StatusServiceUnavailable)

		return
	}

	match := host.matchRoute(request.URL.Path, request.Method)

	if match.socket {
		if request.Method != http.MethodGet {
			writer.Header().Set("Allow", "GET")
			http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)

			return
		}

		host.serveWebSocket(writer, request, match)

		return
	}

	if match.id == 0 {
		if match.knownPath {
			writer.Header().Set("Allow", match.allow)
			http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)

			return
		}

		http.NotFound(writer, request)

		return
	}

	descriptorPermit, err := host.config.Limiter.AcquireDescriptors(1)
	if err != nil {
		http.Error(writer, "HTTP descriptor limit reached", http.StatusServiceUnavailable)

		return
	}

	defer descriptorPermit()

	requestCtx, cancel := context.WithTimeout(request.Context(), host.config.RequestTimeout)

	defer cancel()

	bodyLimit := match.bodyLimit

	if bodyLimit <= 0 {
		bodyLimit = maxRequestBodyBytes
	}

	body, err := io.ReadAll(http.MaxBytesReader(writer, request.Body, bodyLimit))
	if err != nil {
		var maxBytesError *http.MaxBytesError

		if errors.As(err, &maxBytesError) {
			http.Error(writer, "request body too large", http.StatusRequestEntityTooLarge)

			return
		}

		http.Error(writer, "invalid request body", http.StatusBadRequest)

		return
	}

	handle := host.newHandle()

	defer host.expireRequest(handle)

	response := make(chan Response, 1)
	guestRequest := Request{Method: request.Method, Path: request.URL.Path, RawQuery: request.URL.RawQuery, Headers: request.Header.Clone(), Body: body}
	event := internalEvent{kind: internalRequest, handle: handle, route: match.id, request: guestRequest, requestCtx: requestCtx, response: response}

	if !host.send(event, requestCtx) {
		if request.Context().Err() == nil && host.ctx.Err() == nil {
			http.Error(writer, "request timed out", http.StatusGatewayTimeout)
		}

		return
	}

	select {
	case result := <-response:
		host.writeResponse(writer, result)
	case <-requestCtx.Done():
		if request.Context().Err() == nil && host.ctx.Err() == nil {
			http.Error(writer, "request timed out", http.StatusGatewayTimeout)
		}
	case <-host.ctx.Done():
	}
}

func (host *Host) serveReady(writer http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodGet && request.Method != http.MethodHead {
		writer.Header().Set("Allow", "GET, HEAD")
		http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)

		return
	}

	if !host.loaded.Load() {
		http.Error(writer, "not ready", http.StatusServiceUnavailable)

		return
	}

	writer.Header().Set("Content-Type", "application/json")

	body, err := json.Marshal(struct {
		PluginID        string `json:"pluginId"`
		ProtocolVersion int    `json:"protocolVersion"`
	}{PluginID: host.config.PluginID, ProtocolVersion: host.config.ProtocolVersion})
	if err != nil {
		http.Error(writer, "internal error", http.StatusInternalServerError)

		return
	}

	writer.WriteHeader(http.StatusOK)

	_, _ = writer.Write(body)
}

func (host *Host) writeResponse(writer http.ResponseWriter, response Response) {
	for name, values := range response.Headers {
		for _, value := range values {
			writer.Header().Add(name, value)
		}
	}

	status := response.Status

	if status < 100 || status > 999 {
		status = http.StatusOK
	}

	writer.WriteHeader(status)

	_, _ = writer.Write(response.Body)
}

func (host *Host) matchRoute(path, method string) routeMatch {
	host.routeMu.RLock()

	defer host.routeMu.RUnlock()

	if route, ok := host.socketRoute[path]; ok {
		return routeMatch{id: route.id, socket: true, knownPath: true, maxBytes: route.maxMessageBytes, acceptHook: route.acceptHook, allow: "GET"}
	}

	routes, known := host.httpRoutes[path]

	if !known {
		return routeMatch{}
	}

	routeID, ok := routes[method]
	selectedMethod := method

	if !ok && method == http.MethodHead {
		routeID, ok = routes[http.MethodGet]
		selectedMethod = http.MethodGet
	}

	if ok {
		return routeMatch{id: routeID, bodyLimit: host.bodyLimits[path][selectedMethod], knownPath: true}
	}

	methods := make([]string, 0, len(routes)+1)

	for registered := range routes {
		methods = append(methods, registered)

		if registered == http.MethodGet {
			methods = append(methods, http.MethodHead)
		}
	}

	sort.Strings(methods)

	return routeMatch{knownPath: true, allow: strings.Join(uniqueStrings(methods), ", ")}
}

func uniqueStrings(values []string) []string {
	if len(values) < 2 {
		return values
	}

	unique := values[:1]

	for _, value := range values[1:] {
		if value != unique[len(unique)-1] {
			unique = append(unique, value)
		}
	}

	return unique
}

func (host *Host) send(event internalEvent, contexts ...context.Context) bool {
	var requestDone <-chan struct{}

	if len(contexts) > 0 && contexts[0] != nil {
		requestDone = contexts[0].Done()
	}

	select {
	case host.events <- event:
		return true
	case <-host.ctx.Done():
		return false
	case <-requestDone:
		return false
	}
}

func (host *Host) newHandle() Handle {
	return Handle(host.nextHandle.Add(1))
}

// NewCompletionHandle allocates a host-wide unique token for one asynchronous operation.
func (host *Host) NewCompletionHandle() Handle {
	return host.newHandle()
}

// Complete posts the result of one asynchronous host operation to the guest event loop.
func (host *Host) Complete(handle Handle, result any) bool {
	if handle == 0 {
		return false
	}

	return host.send(internalEvent{kind: internalCompletion, handle: handle, completion: result})
}

// SocketCloseCode reports the close code for a socket that has closed but whose close event has not yet been dispatched.
func (host *Host) SocketCloseCode(handle Handle) (int, bool) {
	socket, ok := host.socket(handle)

	if !ok {
		return 1006, true
	}

	if !socket.closed.Load() {
		return 0, false
	}

	code := int(socket.closeCode.Load())

	if code <= 0 {
		code = 1006
	}

	return code, true
}

// Route registers an HTTP route while the guest is loading.
func (host *Host) Route(method, path string, route int, options RouteOptions) error {
	if host.loaded.Load() || host.stopping.Load() {
		return errors.New("core: routes can only be registered during load")
	}

	bodyLimit := options.MaxBodyBytes

	if bodyLimit == 0 {
		bodyLimit = maxRequestBodyBytes
	}

	if method == "" || strings.ContainsAny(method, " \t\r\n") || !strings.HasPrefix(path, "/") || path == readyPath || route <= 0 || bodyLimit <= 0 || bodyLimit > maxRequestBodyBytes {
		return errors.New("core: invalid route")
	}

	host.routeMu.Lock()

	defer host.routeMu.Unlock()

	if _, exists := host.socketRoute[path]; exists {
		return fmt.Errorf("core: duplicate route %s", path)
	}

	routes := host.httpRoutes[path]

	if routes == nil {
		routes = make(map[string]int)
		host.httpRoutes[path] = routes
	}

	if _, exists := routes[method]; exists {
		return fmt.Errorf("core: duplicate route %s %s", method, path)
	}

	routes[method] = route

	if host.bodyLimits == nil {
		host.bodyLimits = make(map[string]map[string]int64)
	}

	limits := host.bodyLimits[path]

	if limits == nil {
		limits = make(map[string]int64)
		host.bodyLimits[path] = limits
	}

	limits[method] = bodyLimit

	return nil
}

// SocketRoute registers a WebSocket route while the guest is loading.
func (host *Host) SocketRoute(path string, route int, options SocketRouteOptions) error {
	if host.loaded.Load() || host.stopping.Load() {
		return errors.New("core: routes can only be registered during load")
	}

	if !strings.HasPrefix(path, "/") || path == readyPath || route <= 0 || options.MaxMessageBytes <= 0 {
		return errors.New("core: invalid WebSocket route")
	}

	if options.MaxMessageBytes > pluginMessageBudgetBytes {
		return &ProcessError{Code: ErrorLimit, Message: "WebSocket message limit exceeds plugin budget"}
	}

	host.routeMu.Lock()

	defer host.routeMu.Unlock()

	if _, exists := host.socketRoute[path]; exists || host.httpRoutes[path] != nil {
		return fmt.Errorf("core: duplicate route %s", path)
	}

	host.socketRoute[path] = socketRoute{id: route, maxMessageBytes: options.MaxMessageBytes, acceptHook: options.AcceptHook}

	return nil
}

// Request returns the HTTP request associated with a live request handle.
func (host *Host) Request(handle Handle) (Request, bool) {
	host.requestMu.Lock()

	defer host.requestMu.Unlock()

	state, ok := host.requests[handle]

	if !ok || state.requestCtx.Err() != nil {
		return Request{}, false
	}

	request := state.request
	request.Headers = request.Headers.Clone()
	request.Body = append([]byte(nil), request.Body...)

	return request, true
}

// Respond completes a live HTTP request once. A late response is discarded.
func (host *Host) Respond(handle Handle, response Response) bool {
	host.requestMu.Lock()

	defer host.requestMu.Unlock()

	state, ok := host.requests[handle]

	if !ok {
		return false
	}

	delete(host.requests, handle)

	if state.requestCtx.Err() != nil {
		return false
	}

	response.Headers = response.Headers.Clone()
	response.Body = append([]byte(nil), response.Body...)

	select {
	case state.response <- response:
		return true
	default:
		return false
	}
}

func (host *Host) expireRequest(handle Handle) {
	host.requestMu.Lock()
	delete(host.requests, handle)
	host.requestMu.Unlock()
}

// Args returns a copy of the runner's script arguments.
func (host *Host) Args() []string {
	return append([]string(nil), host.config.Args...)
}

// Plugin returns the configured plugin identity and directory.
func (host *Host) Plugin() Plugin {
	return Plugin{ID: host.config.PluginID, Dir: host.config.PluginDir}
}

// Now returns the current time, including monotonic clock data when available.
func (host *Host) Now() time.Time {
	return time.Now()
}

// RSSKb reports the current process RSS in KiB when procfs is available.
func (host *Host) RSSKb() (int64, bool) {
	data, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return 0, false
	}

	for _, line := range strings.Split(string(data), "\n") {
		if strings.HasPrefix(line, "VmRSS:") {
			fields := strings.Fields(line)

			if len(fields) >= 2 {
				value, parseErr := strconv.ParseInt(fields[1], 10, 64)

				return value, parseErr == nil
			}
		}
	}

	return 0, false
}

// Log queues a diagnostic message without blocking the event loop.
func (host *Host) Log(message string) {
	select {
	case host.logQueue <- message:
	default:
	}
}

func (host *Host) shutdown() {
	host.stopOnce.Do(func() {
		host.stopping.Store(true)

		if host.serverCancel != nil {
			host.serverCancel()
		}

		host.socketMu.Lock()

		sockets := make([]*socketConn, 0, len(host.sockets))

		for _, socket := range host.sockets {
			sockets = append(sockets, socket)
		}

		host.socketMu.Unlock()

		for _, socket := range sockets {
			socket.closeNow()
		}

		host.stopTimers()
		host.stopProcesses(shutdownTimeout)

		if host.config.ShutdownDone != nil {
			close(host.config.ShutdownDone)
		}
	})
}
