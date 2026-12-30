package core

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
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
	diagnosticsPath       = "/_mndw/diagnostics"
)

// Host provides non-blocking operations to a guest binding. Run calls every method
// that mutates guest-visible state from its event loop.
type Host struct {
	ctx                 context.Context
	config              Config
	logProcessStarts    bool
	events              chan internalEvent
	nextHandle          atomic.Uint64
	loaded              atomic.Bool
	stopping            atomic.Bool
	shutdownHooksActive atomic.Bool
	serverCancel        context.CancelFunc
	budget              *Budget
	counters            hostCounters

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

	logQueue  chan string
	logMu     sync.Mutex
	logSealed bool
	stopOnce  sync.Once
}

// Stopping reports whether shutdown has begun: the host refuses new work and has asked every browser WebSocket
// to close.
func (host *Host) Stopping() bool {
	return host.stopping.Load()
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
	requestCtx  context.Context
	request     Request
	response    chan Response
	releaseBody func()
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

	hostCtx, cancel := context.WithCancel(context.Background())
	watchDone := make(chan struct{})
	var logDone <-chan struct{}

	defer func() {
		close(watchDone)
		cancel()

		if logDone != nil {
			waitFor(logDone, shutdownLogWait)
		}
	}()

	host := &Host{
		ctx:              hostCtx,
		config:           config,
		logProcessStarts: config.LogProcessStarts,
		budget:           NewBudget(PluginBudgetBytes),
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

	shutdownState := newRunShutdownState()
	var serverMu sync.Mutex
	serverStarted := false
	serverDone := make(chan struct{})
	var serverErr error
	var serverDoneCase <-chan struct{}

	requestShutdown := func() {
		if !shutdownState.requestShutdown(func() {
			serverMu.Lock()
			host.beginShutdown()
			serverMu.Unlock()
		}) {
			return
		}

		if interruptor, ok := guest.(guestInterruptor); ok {
			go shutdownState.interruptIfLoopStuck(interruptor)
		}
	}
	serverStartedSnapshot := func() bool {
		serverMu.Lock()

		defer serverMu.Unlock()

		return serverStarted
	}
	serverErrorSnapshot := func() error {
		serverMu.Lock()

		defer serverMu.Unlock()

		return serverErr
	}

	go func() {
		select {
		case <-ctx.Done():
			requestShutdown()
		case <-watchDone:
		}
	}()

	go runShutdownCoordinator(
		host,
		shutdownState,
		serverStartedSnapshot,
		serverDone,
		writeLogsDone,
		cancel,
		config.ShutdownDone,
		config.ShutdownResult,
	)

	// Remove stale sockets before loading, when no listener exists yet.
	_ = os.Remove(config.SocketPath)

	if err := guest.Load(host); err != nil {
		requestShutdown()
		shutdownState.skipHooks()
		<-shutdownState.complete

		return err
	}

	host.loaded.Store(true)

	serverMu.Lock()

	if !host.stopping.Load() {
		serverStarted = true
		serverDoneCase = serverDone

		go func() {
			err := httpsocket.ServeWithShutdownTimeout(serverCtx, config.SocketPath, http.HandlerFunc(host.serveHTTP), serverShutdownGrace)
			if err != nil && hostCtx.Err() == nil {
				host.Log("core: socket server: " + err.Error())
			}

			if hostCtx.Err() != nil && errors.Is(err, context.DeadlineExceeded) {
				err = nil
			}

			serverMu.Lock()

			serverErr = err

			serverMu.Unlock()

			close(serverDone)
		}()
	}

	serverMu.Unlock()

	shutdownRequestCase := (<-chan struct{})(shutdownState.request)

	for {
		select {
		case event := <-host.events:
			if event.kind == internalRequest && host.stopping.Load() {
				select {
				case event.response <- Response{Status: http.StatusServiceUnavailable}:
				default:
				}

				continue
			}

			// A socket registered just before the stop can still deliver its opening; no guest gets it after
			// shutdown has begun.
			if event.kind == internalSocketOpened && host.stopping.Load() {
				host.refuseOpening(event.handle)

				continue
			}

			host.dispatch(guest, event)
		case <-shutdownRequestCase:
			shutdownRequestCase = nil

			host.startShutdownHooks(guest, shutdownState)
		case <-serverDoneCase:
			serverDoneCase = nil

			if serverErrorSnapshot() != nil {
				requestShutdown()
			}
		case <-shutdownState.complete:
			return serverErrorSnapshot()
		case <-hostCtx.Done():
			<-shutdownState.complete

			return serverErrorSnapshot()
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
		// The check and the insert share the lock with expireRequest: a request is either dropped here or
		// found there, so its end is never missed.
		host.requestMu.Lock()

		if event.requestCtx.Err() != nil {
			host.requestMu.Unlock()

			return
		}

		host.requests[event.handle] = requestState{requestCtx: event.requestCtx, request: event.request, response: event.response, releaseBody: event.releaseBody}

		host.requestMu.Unlock()

		guest.Request(event.route, event.handle)
	case internalRequestCanceled:
		guest.Event(Event{Kind: EventRequestCanceled, Handle: event.handle})
	case internalSocketOpened:
		guest.Opened(event.route, event.handle)
	case internalSocketMessage:
		deferredReadCompletion := false

		if host.socketExists(event.handle) {
			host.finishReceive(event.handle)

			socketEvent := Event{Kind: EventSocketMessage, Handle: event.handle, MessageType: event.messageType, Data: event.data}

			if handler, ok := guest.(SocketMessageHandler); ok {
				deferredReadCompletion = handler.SocketMessage(socketEvent)
			} else {
				guest.Event(socketEvent)
			}
		}

		if !deferredReadCompletion {
			host.completeSocketRead(event.handle)
		}
	case internalSocketClosed:
		host.removeSocket(event.handle)
		guest.Event(Event{Kind: EventSocketClosed, Handle: event.handle, CloseCode: event.closeCode, Err: event.err})
	case internalProcessLine:
		if process := host.process(event.handle); process != nil {
			process.readMu.Lock()

			process.pendingRead = false

			process.readMu.Unlock()
		}

		guest.Event(Event{Kind: EventProcessLine, Handle: event.handle, Line: event.line})
	case internalProcessBytes:
		if process := host.process(event.handle); process != nil {
			process.readMu.Lock()

			process.pendingRead = false

			process.readMu.Unlock()
		}

		guest.Event(Event{Kind: EventProcessBytes, Handle: event.handle, Data: event.data})
	case internalProcessEnd:
		if process := host.process(event.handle); process != nil {
			process.readMu.Lock()

			process.pendingRead = false
			process.outputEnded = true

			process.readMu.Unlock()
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
	case internalDiagnostics:
		if host.stopping.Load() {
			event.diagnostics <- nil

			return
		}

		event.diagnostics <- host.diagnosticsJSON(guest)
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
	if host.stopping.Load() {
		http.Error(writer, "host is stopping", http.StatusServiceUnavailable)

		return
	}

	if request.URL.Path == readyPath {
		host.serveReady(writer, request)

		return
	}

	if request.URL.Path == diagnosticsPath {
		host.serveDiagnostics(writer, request)

		return
	}

	if !host.loaded.Load() {
		http.Error(writer, "not ready", http.StatusServiceUnavailable)

		return
	}

	if host.isTestControlPath(request.URL.Path) && host.config.TestControlHandler != nil {
		host.config.TestControlHandler.ServeHTTP(writer, request)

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

	// The body counts against the plugin budget while the guest handles the request, whichever runtime it is.
	releaseBody, held := host.budget.Hold(int64(len(body)))

	if !held {
		host.counters.recordBudgetRefusedAnswer()
		http.Error(writer, "request body exceeds host buffer budget", http.StatusServiceUnavailable)

		return
	}

	defer releaseBody()

	handle := host.newHandle()
	response := make(chan Response, 1)

	defer drainResponse(response)

	defer host.expireRequest(handle)

	guestRequest := Request{Method: request.Method, Path: request.URL.Path, RawQuery: request.URL.RawQuery, Headers: request.Header.Clone(), Body: body}
	event := internalEvent{kind: internalRequest, handle: handle, route: match.id, request: guestRequest, requestCtx: requestCtx, response: response, releaseBody: releaseBody}

	if !host.send(event, requestCtx) {
		if request.Context().Err() == nil {
			if host.writeStoppingError(writer, request) {
				return
			}

			http.Error(writer, "request timed out", http.StatusGatewayTimeout)
		}

		return
	}

	select {
	case result := <-response:
		host.writeResponse(writer, result)
	case <-requestCtx.Done():
		if request.Context().Err() == nil {
			if host.writeStoppingError(writer, request) {
				return
			}

			http.Error(writer, "request timed out", http.StatusGatewayTimeout)
		}
	case <-host.ctx.Done():
		host.writeStoppingError(writer, request)
	}
}

func (host *Host) isTestControlPath(path string) bool {
	for _, reserved := range host.config.TestControlPaths {
		if path == reserved {
			return true
		}
	}

	return false
}

func (host *Host) writeStoppingError(writer http.ResponseWriter, request *http.Request) bool {
	if request.Context().Err() != nil || (!host.stopping.Load() && host.ctx.Err() == nil) {
		return false
	}

	http.Error(writer, "host is stopping", http.StatusServiceUnavailable)

	return true
}

func (host *Host) serveReady(writer http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodGet && request.Method != http.MethodHead {
		writer.Header().Set("Allow", "GET, HEAD")
		http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)

		return
	}

	if !host.loaded.Load() || host.stopping.Load() {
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

func (host *Host) serveDiagnostics(writer http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodGet && request.Method != http.MethodHead {
		writer.Header().Set("Allow", "GET, HEAD")
		http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)

		return
	}

	response := make(chan []byte, 1)

	if !host.send(internalEvent{kind: internalDiagnostics, diagnostics: response}, request.Context()) {
		if request.Context().Err() == nil {
			if !host.writeStoppingError(writer, request) {
				http.Error(writer, "host is not available", http.StatusServiceUnavailable)
			}
		}

		return
	}

	select {
	case body := <-response:
		if body == nil {
			http.Error(writer, "host is stopping", http.StatusServiceUnavailable)

			return
		}

		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(http.StatusOK)

		if request.Method != http.MethodHead {
			_, _ = writer.Write(body)
		}
	case <-request.Context().Done():
		host.writeStoppingError(writer, request)
	case <-host.ctx.Done():
		host.writeStoppingError(writer, request)
	}
}

func (host *Host) diagnosticsJSON(guest Guest) []byte {
	var memory runtime.MemStats

	runtime.ReadMemStats(&memory)

	rssKb, rssAvailable := host.RSSKb()
	var rss *int64

	if rssAvailable {
		rss = &rssKb
	}

	plugin := json.RawMessage(`{}`)

	if provider, ok := guest.(interface{ DiagnosticsJSON() json.RawMessage }); ok {
		if value := provider.DiagnosticsJSON(); len(value) != 0 {
			plugin = value
		}
	}

	result := struct {
		Memory struct {
			RSSKb          *int64 `json:"rss_kb,omitempty"`
			HeapAllocBytes uint64 `json:"heap_alloc_bytes"`
			HeapSysBytes   uint64 `json:"heap_sys_bytes"`
			NumGC          uint32 `json:"num_gc"`
		} `json:"memory"`
		Goroutines int             `json:"goroutines"`
		Counters   counterSnapshot `json:"counters"`
		Plugin     json.RawMessage `json:"plugin"`
	}{}
	result.Memory.RSSKb = rss
	result.Memory.HeapAllocBytes = memory.HeapAlloc
	result.Memory.HeapSysBytes = memory.HeapSys
	result.Memory.NumGC = memory.NumGC
	result.Goroutines = runtime.NumGoroutine()
	result.Counters = host.counters.snapshot()
	result.Counters.BudgetUsedBytes = host.budget.Used()
	result.Counters.BudgetLimitBytes = PluginBudgetBytes
	result.Counters.BudgetReleaseMismatches = host.budget.Mismatches()
	result.Plugin = plugin

	body, err := json.Marshal(result)
	if err != nil {
		host.Log("core: encode diagnostics: " + err.Error())

		return []byte(`{}`)
	}

	return body
}

func (host *Host) writeResponse(writer http.ResponseWriter, response Response) {
	if response.Release != nil {
		defer response.Release()
	}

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

func drainResponse(response <-chan Response) {
	select {
	case queued := <-response:
		if queued.Release != nil {
			queued.Release()
		}
	default:
	}
}

// RecordBudgetRefusedAnswer records an answer refused because the host buffer budget is exhausted.
func (host *Host) RecordBudgetRefusedAnswer() {
	host.counters.recordBudgetRefusedAnswer()
}

// Budget returns the plugin's one byte budget. Calls, browser messages, process lines and messages toward
// browsers are all charged to it.
func (host *Host) Budget() *Budget {
	return host.budget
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

// CompleteSocketRead releases what is still charged to the plugin budget for a browser message
// and allows the socket reader to receive its next message.
func (host *Host) CompleteSocketRead(handle Handle) {
	host.completeSocketRead(handle)
}

// TakeSocketReadCharge hands the bytes charged for the browser message just read to the caller, and
// returns them. The caller must release them to Budget; CompleteSocketRead then releases nothing.
func (host *Host) TakeSocketReadCharge(handle Handle) int64 {
	host.socketMu.Lock()

	socket := host.sockets[handle]

	host.socketMu.Unlock()

	if socket == nil {
		return 0
	}

	return socket.takeReadCharge()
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

	if method == "" || strings.ContainsAny(method, " \t\r\n") || !strings.HasPrefix(path, "/") || path == readyPath || path == diagnosticsPath || host.isTestControlPath(path) || route <= 0 || bodyLimit <= 0 || bodyLimit > maxRequestBodyBytes {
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

	if !strings.HasPrefix(path, "/") || path == readyPath || path == diagnosticsPath || host.isTestControlPath(path) || route <= 0 || options.MaxMessageBytes <= 0 {
		return errors.New("core: invalid WebSocket route")
	}

	if options.MaxMessageBytes > MaxSocketMessageBytes {
		return &ProcessError{Code: ErrorLimit, Message: fmt.Sprintf("WebSocket message limit exceeds %d bytes, the plugin budget less one message cost", MaxSocketMessageBytes)}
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
	request.Context = state.requestCtx
	request.Headers = request.Headers.Clone()
	request.Body = append([]byte(nil), request.Body...)

	return request, true
}

// ReleaseRequestBody gives back the budget held for a request's body. A guest calls it when its answer to the
// request arrives, before it reserves the answer, so the two never count together. serveHTTP releases the body
// again when the request ends; the second release does nothing.
func (host *Host) ReleaseRequestBody(handle Handle) {
	host.requestMu.Lock()

	state := host.requests[handle]

	host.requestMu.Unlock()

	if state.releaseBody != nil {
		state.releaseBody()
	}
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

// expireRequest runs when serveHTTP returns. A request still listed was given to the guest and never answered,
// so the guest is told to stop its work for it.
func (host *Host) expireRequest(handle Handle) {
	host.requestMu.Lock()

	_, unanswered := host.requests[handle]

	delete(host.requests, handle)

	host.requestMu.Unlock()

	if !unanswered {
		return
	}

	event := internalEvent{kind: internalRequestCanceled, handle: handle}

	// A busy event loop must not hold back the 504 already written: when the loop cannot take the event now, a
	// goroutine waits for it.
	select {
	case host.events <- event:
	default:
		go host.send(event)
	}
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
	return host.clock().Now()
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
	host.logMu.Lock()

	defer host.logMu.Unlock()

	if host.logSealed {
		return
	}

	select {
	case host.logQueue <- message:
	default:
		host.counters.recordLogLineDropped()
	}
}

func (host *Host) sealLogs() {
	host.logMu.Lock()

	host.logSealed = true

	host.logMu.Unlock()
}
