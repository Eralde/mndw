package backend

import (
	"bufio"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	contractprotocol "mndw.local/contracts/protocol"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

const (
	// This caps one message only. Messages stream, so it does not bound daemon memory. 32 MiB matches terminal-page.
	websocketProxyReadLimit                = 32 << 20
	websocketProxyBufferSize               = 8 << 10
	websocketUpstreamWriteWatchdogInterval = 5 * time.Second
	// A backend that closes a connection mid-message also makes the write toward it fail. This bounds how long the
	// proxy waits for the backend's own close before it falls back to 1011.
	websocketUpstreamCloseGrace = 250 * time.Millisecond
)

type GatewayConfig struct {
	BodyIntake                *httpx.BodyIntake
	MaxRequestBytes           int64
	BodyReadTimeout           time.Duration
	ServiceHTTPTimeout        time.Duration
	ServiceHTTPIdleTimeout    time.Duration
	ServiceHTTPMaxDuration    time.Duration
	AllowSymlinkedBuiltinRoot bool
	ActivationGates           *ActivationGateRegistry
}

type Authenticator interface {
	Authenticate(*http.Request) *httpx.APIError
}

type transportKind int

const (
	transportHTTP transportKind = iota
	transportWebSocket
)

type routeDecision struct {
	plugin *registry.Plugin
	route  manifest.BackendRoute
}

type Gateway struct {
	cfg             GatewayConfig
	registry        *registry.Registry
	auth            Authenticator
	runtime         *Runtime
	activationGates *ActivationGateRegistry
	logger          *slog.Logger
}

func (cfg GatewayConfig) withDefaults() GatewayConfig {
	if cfg.BodyIntake == nil {
		cfg.BodyIntake = httpx.NewBodyIntake(httpx.DefaultBodyIntakeLimit)
	}

	if cfg.MaxRequestBytes <= 0 {
		cfg.MaxRequestBytes = DefaultMaxRequestBytes
	}

	if cfg.BodyReadTimeout <= 0 {
		cfg.BodyReadTimeout = DefaultBackendBodyReadTimeout
	}

	if cfg.ServiceHTTPTimeout <= 0 {
		cfg.ServiceHTTPTimeout = DefaultServiceHTTPTimeout
	}

	if cfg.ServiceHTTPIdleTimeout <= 0 {
		cfg.ServiceHTTPIdleTimeout = DefaultServiceHTTPIdleTimeout
	}

	if cfg.ServiceHTTPMaxDuration <= 0 {
		cfg.ServiceHTTPMaxDuration = DefaultServiceHTTPMaxDuration
	}

	return cfg
}

// NewGateway requires a non-nil Runtime.
func NewGateway(cfg GatewayConfig, registry *registry.Registry, auth Authenticator, runtime *Runtime, logger *slog.Logger) *Gateway {
	cfg = cfg.withDefaults()

	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	return &Gateway{
		cfg:             cfg,
		registry:        registry,
		auth:            auth,
		runtime:         runtime,
		activationGates: cfg.ActivationGates,
		logger:          logger,
	}
}

func (g *Gateway) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/plugins/{name}/_mndw/status", g.handleStatus)
	mux.HandleFunc("/api/plugins/{name}/{path...}", g.handle)
	mux.HandleFunc("/ws/plugins/{name}/{path...}", g.handleWebSocket)
}

// resolveAuthorizedRoute runs the HTTP prelude and the WebSocket route/authentication
// checks. The WebSocket handler defers the shared backend-state check until after
// body and subprotocol validation so it can report those states in a close frame.
// It writes any error response itself and returns ok=false when the caller must stop.
//
// Non-disclosure invariant: an unauthenticated caller must receive the same
// response whether or not a route exists. Every not-found branch therefore
// authenticates FIRST and returns the authentication error on failure; only an
// authenticated caller is ever told a route is missing (404). Per-plugin gates
// also run after authentication, so an unauthenticated caller cannot learn a
// plugin's lifecycle or activation state; public routes are the deliberate
// exception. Do not reorder these checks or discard the authenticate() result.
func (g *Gateway) resolveAuthorizedRoute(writer http.ResponseWriter, request *http.Request, kind transportKind) (routeDecision, bool) {
	return g.resolveAuthorizedRouteWithStateCheck(writer, request, kind, true)
}

func (g *Gateway) resolveAuthorizedWebSocketRoute(writer http.ResponseWriter, request *http.Request) (routeDecision, bool) {
	return g.resolveAuthorizedRouteWithStateCheck(writer, request, transportWebSocket, false)
}

func (g *Gateway) resolveAuthorizedRouteWithStateCheck(
	writer http.ResponseWriter,
	request *http.Request,
	kind transportKind,
	checkBackendState bool,
) (routeDecision, bool) {
	path, canonical := CanonicalRoutePath(request.PathValue("path"))

	if !canonical {
		if kind == transportWebSocket {
			g.writeError(writer, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "invalid websocket path"))
		} else {
			g.writeError(writer, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "non-canonical backend path"))
		}

		return routeDecision{}, false
	}

	if kind == transportWebSocket && !ValidWebSocketOrigin(request) {
		g.writeError(writer, httpx.NewError(http.StatusForbidden, httpx.CodeUnauthorized, "invalid websocket origin"))

		return routeDecision{}, false
	}

	// HTTP keeps platform maintenance ahead of route lookup and authentication.
	// WebSocket requests run the same state check after route authentication and
	// request validation, before accepting a close frame.
	if checkBackendState {
		if apiErr, blockers := g.backendStateError(nil); apiErr != nil {
			g.writeBackendStateError(writer, apiErr, blockers)

			return routeDecision{}, false
		}
	}

	plugin, found := g.registry.Resolve(request.PathValue("name"))

	if !found || plugin.Manifest == nil || plugin.Manifest.Backend.Kind == manifest.BackendKindNone {
		if !g.authenticate(writer, request) {
			return routeDecision{}, false
		}

		g.writeError(writer, httpx.NewError(http.StatusNotFound, httpx.CodeRouteNotFound, "no such backend route"))

		return routeDecision{}, false
	}

	route, matched := g.matchRoute(plugin.Manifest, request, kind, path)

	if !matched {
		if !g.authenticate(writer, request) {
			return routeDecision{}, false
		}

		g.writeError(writer, httpx.NewError(http.StatusNotFound, httpx.CodeRouteNotFound, noRouteMessage(kind)))

		return routeDecision{}, false
	}

	if route.Access != manifest.BackendAccessPublic && !g.authenticate(writer, request) {
		return routeDecision{}, false
	}

	if !checkBackendState {
		return routeDecision{plugin: plugin, route: route}, true
	}

	if apiErr, blockers := g.backendStateError(plugin); apiErr != nil {
		g.writeBackendStateError(writer, apiErr, blockers)

		return routeDecision{}, false
	}

	return routeDecision{plugin: plugin, route: route}, true
}

func (g *Gateway) matchRoute(m *manifest.Manifest, request *http.Request, kind transportKind, path string) (manifest.BackendRoute, bool) {
	if kind == transportWebSocket {
		return resolveWebSocketRoute(m, path)
	}

	return resolveRoute(m, request.Method, path)
}

func noRouteMessage(kind transportKind) string {
	if kind == transportWebSocket {
		return "no websocket route matches request"
	}

	return "no backend route matches request"
}

func (g *Gateway) handle(writer http.ResponseWriter, request *http.Request) {
	writer = httpx.NewNoCORSResponseWriter(writer)

	writer.Header().Set("Cache-Control", "no-store")

	decision, ok := g.resolveAuthorizedRoute(writer, request, transportHTTP)

	if !ok {
		return
	}

	plugin, route := decision.plugin, decision.route

	if route.Transport == manifest.BackendTransportHTTP && route.Access != manifest.BackendAccessPublic && request.Method != http.MethodGet && request.Method != http.MethodHead {
		if !httpx.RequireCSRF(writer, g.logger, request) {
			return
		}
	}

	kind := plugin.Manifest.Backend.Kind

	switch kind {
	case manifest.BackendKindExec:
		g.serveExec(writer, request, plugin, route)
	case manifest.BackendKindService:
		g.serveService(writer, request, plugin, route)
	default:
		g.writeError(writer, httpx.NewError(http.StatusNotFound, httpx.CodeRouteNotFound, "unsupported backend kind"))
	}
}

func (g *Gateway) authenticate(writer http.ResponseWriter, request *http.Request) bool {
	if g.auth == nil {
		return true
	}

	if apiErr := g.auth.Authenticate(request); apiErr != nil {
		g.writeError(writer, apiErr)

		return false
	}

	return true
}

func (g *Gateway) serveExec(writer http.ResponseWriter, request *http.Request, plugin *registry.Plugin, route manifest.BackendRoute) {
	if (request.Method == http.MethodGet || request.Method == http.MethodHead) && request.ContentLength != 0 {
		g.writeError(writer, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "GET and HEAD requests must not have a body"))

		return
	}

	if g.runtime.exec == nil {
		g.writeError(writer, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "exec backend is not configured"))

		return
	}

	reservation, admitted := g.runtime.TryAcquireExec(plugin.Name)

	if !admitted {
		g.writeError(writer, httpx.NewError(http.StatusTooManyRequests, httpx.CodeBackendBusy, "backend execution capacity is busy"))

		return
	}

	defer reservation.Release()

	// A delete waits for the plugin's reservations after closing its traffic gate. A request that passed the gate
	// before the close but reserved after the wait ended must not start the command, or it would recreate the
	// plugin's data folder.
	if g.pluginTrafficBlocked(plugin.Name) {
		g.writeMaintenance(writer)

		return
	}

	if apiErr := g.cfg.BodyIntake.Read(writer, request, httpx.BodyLimit{
		MaxBytes:     g.bodyLimit(route),
		Timeout:      g.cfg.BodyReadTimeout,
		TooLargeCode: httpx.CodeBackendBodyTooLarge,
	}); apiErr != nil {
		g.writeError(writer, apiErr)

		return
	}

	body, err := io.ReadAll(request.Body)
	if err != nil {
		g.writeError(writer, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "request body is unreadable"))

		return
	}

	validated, err := g.validateCommand(plugin, route.Command)
	if err != nil {
		g.writeError(writer, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "backend command is invalid"))

		return
	}

	apiErr := g.runtime.ServeExec(request.Context(), ExecRequest{
		PluginID: plugin.Name,
		RouteID:  route.ID,
		Dir:      plugin.Dir,
		Command:  validated.Path,
		Method:   request.Method,
		Query:    request.URL.RawQuery,
		Body:     body,
		Type:     request.Header.Get("Content-Type"),
	}, writer, reservation)

	if apiErr != nil {
		g.writeError(writer, apiErr)
	}
}

// browserMessageLimit is the largest message the gateway takes from a browser on a WebSocket route. A plugin host
// enforces the route's maxMessageBytes itself, and the guest sees its close, so the gateway leaves those routes at
// its own read limit. A standalone backend has no host, so the gateway applies the manifest's limit.
func browserMessageLimit(backend manifest.Backend, route manifest.BackendRoute) int64 {
	standalone := backend.Runtime == "" || backend.Runtime == manifest.BackendRuntimeNativeStandalone

	if standalone && route.MaxMessageBytes > 0 && route.MaxMessageBytes < websocketProxyReadLimit {
		return route.MaxMessageBytes
	}

	return websocketProxyReadLimit
}

// bodyLimit is the largest request body the route takes: the manifest's limit for the route, but never above the
// daemon-wide one.
func (g *Gateway) bodyLimit(route manifest.BackendRoute) int64 {
	if route.MaxBodyBytes > 0 && route.MaxBodyBytes < g.cfg.MaxRequestBytes {
		return route.MaxBodyBytes
	}

	return g.cfg.MaxRequestBytes
}

func (g *Gateway) validateCommand(plugin *registry.Plugin, relative string) (ValidatedCommand, error) {
	if plugin.Source == state.SourceBuiltin && g.cfg.AllowSymlinkedBuiltinRoot {
		return validateBuiltinCommand(plugin.Dir, relative)
	}

	return ValidateCommand(plugin.Dir, relative)
}

// incompatibility says whether this mndwd cannot run a service backend, and why, in words for the error body. The
// protocol and the host service versions are the checks of one start path; the supervisor does not start such
// a plugin and the status reports it incompatible.
func (g *Gateway) incompatibility(backend manifest.Backend) (string, bool) {
	if backend.ProtocolVersion <= 0 || !g.runtime.SupportsProtocol(backend.ProtocolVersion) {
		return "service backend protocol is unsupported", true
	}

	if len(g.runtime.MissingHost(backend.HostServices)) > 0 {
		return "service backend needs a host service version this mndwd lacks", true
	}

	return "", false
}

func (g *Gateway) serveService(writer http.ResponseWriter, request *http.Request, plugin *registry.Plugin, route manifest.BackendRoute) {
	if message, incompatible := g.incompatibility(plugin.Manifest.Backend); incompatible {
		g.writeError(writer, httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendIncompatible, message))

		return
	}

	status := g.runtime.Status(plugin.Name)

	if status.State != StateReady {
		if status.State == StateStarting || status.State == StateBackoff {
			if status.NextAttemptAt != nil {
				seconds := int(status.NextAttemptAt.Sub(g.runtime.Now()).Seconds())

				if seconds < 1 {
					seconds = 1
				}

				writer.Header().Set("Retry-After", strconv.Itoa(seconds))
			}

			g.writeError(writer, httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendStarting, "service backend is starting"))

			return
		}

		g.writeError(writer, httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendUnavailable, "service backend is unavailable"))

		return
	}

	socketPath, ok := g.runtime.SocketPath(plugin.Name)

	if !ok {
		g.writeError(writer, httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendUnavailable, "service backend is unavailable"))

		return
	}

	if apiErr := g.cfg.BodyIntake.Read(writer, request, httpx.BodyLimit{
		MaxBytes:     g.bodyLimit(route),
		Timeout:      g.cfg.BodyReadTimeout,
		TooLargeCode: httpx.CodeBackendBodyTooLarge,
	}); apiErr != nil {
		g.writeError(writer, apiErr)

		return
	}

	if err := proxyServiceHTTP(request.Context(), writer, request, socketPath, plugin.Name, route.ID, route.Path,
		g.cfg.ServiceHTTPTimeout, g.cfg.ServiceHTTPIdleTimeout, g.cfg.ServiceHTTPMaxDuration); err != nil {
		if serviceProxyResponseCommitted(err) {
			if request.Context().Err() != nil {
				return
			}

			g.logger.Error("service proxy response aborted", "plugin", plugin.Name, "route", route.ID,
				"cause", serviceProxyResponseAbortCause(err))

			panic(http.ErrAbortHandler)
		}

		g.writeError(writer, httpx.NewError(http.StatusBadGateway, httpx.CodeBadGateway, "service backend is unavailable"))
	}
}

// Keep the hijacked socket so the watchdog can check browser liveness during a blocked WebSocket read.
type webSocketCaptureResponseWriter struct {
	http.ResponseWriter
	connection net.Conn
}

func (writer *webSocketCaptureResponseWriter) Unwrap() http.ResponseWriter {
	return writer.ResponseWriter
}

func (writer *webSocketCaptureResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	connection, buffered, err := http.NewResponseController(writer.ResponseWriter).Hijack()
	if err == nil {
		writer.connection = connection
	}

	return connection, buffered, err
}

func (g *Gateway) handleWebSocket(writer http.ResponseWriter, request *http.Request) {
	writer = httpx.NewNoCORSResponseWriter(writer)

	writer.Header().Set("Cache-Control", "no-store")

	decision, ok := g.resolveAuthorizedWebSocketRoute(writer, request)

	if !ok {
		return
	}

	plugin, route := decision.plugin, decision.route

	if request.ContentLength != 0 {
		writer.Header().Set("Connection", "close")
		g.writeError(writer, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "websocket requests must not have a body"))

		return
	}

	protocol, acceptable := negotiateWebSocketProtocol(route.Protocols, request.Header.Values("Sec-WebSocket-Protocol"))

	if !acceptable {
		g.writeError(writer, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "no acceptable websocket subprotocol"))

		return
	}

	if apiErr, blockers := g.backendStateError(plugin); apiErr != nil {
		g.closeWebSocketWithBackendError(writer, request, protocol, apiErr, blockers)

		return
	}

	if message, incompatible := g.incompatibility(plugin.Manifest.Backend); incompatible {
		g.closeWebSocketWithBackendError(writer, request, protocol,
			httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendIncompatible, message), nil)

		return
	}

	status := g.runtime.Status(plugin.Name)

	if status.State != StateReady {
		code := httpx.CodeBackendUnavailable
		message := "service backend is unavailable"

		if status.State == StateStarting || status.State == StateBackoff {
			code = httpx.CodeBackendStarting
			message = "service backend is starting"
		}

		g.closeWebSocketWithBackendError(writer, request, protocol,
			httpx.NewError(http.StatusServiceUnavailable, code, message), nil)

		return
	}

	socketPath, ok := g.runtime.SocketPath(plugin.Name)

	if !ok {
		g.closeWebSocketWithBackendError(writer, request, protocol,
			httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendUnavailable, "service backend is unavailable"), nil)

		return
	}

	client, transport := newUnixSocketHTTPClient(socketPath, g.cfg.ServiceHTTPTimeout, nil)

	defer transport.CloseIdleConnections()

	upstreamURL := &url.URL{Scheme: "ws", Host: "mndw", Path: "/" + strings.TrimPrefix(route.Path, "/"), RawQuery: request.URL.RawQuery}
	dialOptions := &websocket.DialOptions{HTTPClient: client, Host: "mndw", HTTPHeader: http.Header{
		"X-Mndw-Plugin-Id": []string{plugin.Name},
		"X-Mndw-Route-Id":  []string{route.ID},
	}, OnPingReceived: dropBackendPing}

	if protocol != "" {
		dialOptions.Subprotocols = []string{protocol}
	}

	upstream, response, err := websocket.Dial(request.Context(), upstreamURL.String(), dialOptions)
	if err != nil {
		if response == nil || response.StatusCode < http.StatusBadRequest || response.StatusCode >= 600 {
			g.closeWebSocketWithBackendError(writer, request, protocol,
				httpx.NewError(http.StatusBadGateway, httpx.CodeBadGateway, "service websocket is unavailable"), nil)

			return
		}

		for _, key := range []string{"Content-Type", "Retry-After"} {
			for _, value := range response.Header.Values(key) {
				writer.Header().Add(key, value)
			}
		}

		writer.WriteHeader(response.StatusCode)

		if response.Body != nil {
			_, _ = io.Copy(writer, response.Body)
		}

		return
	}

	defer func() {
		_ = upstream.CloseNow()
	}()

	acceptOptions := &websocket.AcceptOptions{}

	if protocol != "" {
		acceptOptions.Subprotocols = []string{protocol}
	}

	captureWriter := &webSocketCaptureResponseWriter{ResponseWriter: writer}
	clientConn, err := websocket.Accept(captureWriter, request, acceptOptions)
	if err != nil {
		return
	}

	defer func() {
		_ = clientConn.CloseNow()
	}()

	untrack, admitted := g.admitWebSocket(clientConn, plugin.Name)

	if !admitted {
		return
	}

	defer untrack()

	clientConn.SetReadLimit(browserMessageLimit(plugin.Manifest.Backend, route))
	upstream.SetReadLimit(websocketProxyReadLimit)
	proxyWebSocketWithBrowserConn(request.Context(), clientConn, upstream, captureWriter.connection,
		g.logger, plugin.Name, route.ID, nil)
}

// backendStateError centralizes the state order shared by HTTP and WebSocket
// routes: platform maintenance, steady servability, activation blockers, then
// the transient per-plugin traffic gate. A nil plugin checks only platform
// maintenance so HTTP can preserve its global maintenance response ordering.
func (g *Gateway) backendStateError(plugin *registry.Plugin) (*httpx.APIError, []ActivationBlocker) {
	if g.isPlatformMaintenance() {
		return httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendMaintenance, "backend is under maintenance"), nil
	}

	if plugin == nil {
		return nil, nil
	}

	if apiErr := plugin.BackendServable(); apiErr != nil {
		return apiErr, nil
	}

	if blockers := g.activationBlockers(plugin); len(blockers) > 0 {
		return httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendBlocked,
			"backend is blocked on an unmet activation prerequisite"), blockers
	}

	if g.pluginTrafficBlocked(plugin.Name) {
		return httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendMaintenance, "backend is under maintenance"), nil
	}

	return nil, nil
}

func (g *Gateway) writeBackendStateError(writer http.ResponseWriter, apiErr *httpx.APIError, blockers []ActivationBlocker) {
	if apiErr.Code == httpx.CodeBackendMaintenance {
		g.writeMaintenance(writer)

		return
	}

	if len(blockers) > 0 {
		g.writeBlocked(writer, blockers)

		return
	}

	g.writeError(writer, apiErr)
}

func websocketCloseCodeForBackendError(errorCode string) (websocket.StatusCode, bool) {
	closeCode, ok := contractprotocol.BackendSocketCloseCodes[errorCode]

	return websocket.StatusCode(closeCode), ok
}

func (g *Gateway) closeWebSocketWithBackendError(
	writer http.ResponseWriter,
	request *http.Request,
	protocol string,
	apiErr *httpx.APIError,
	blockers []ActivationBlocker,
) {
	if !isWebSocketUpgradeRequest(request) {
		g.writeBackendStateError(writer, apiErr, blockers)

		return
	}

	closeCode, ok := websocketCloseCodeForBackendError(apiErr.Code)

	if !ok {
		g.writeError(writer, apiErr)

		return
	}

	acceptOptions := &websocket.AcceptOptions{}

	if protocol != "" {
		acceptOptions.Subprotocols = []string{protocol}
	}

	connection, err := websocket.Accept(writer, request, acceptOptions)
	if err != nil {
		return
	}

	defer func() {
		_ = connection.CloseNow()
	}()

	_ = connection.Close(closeCode, apiErr.Code)
}

func isWebSocketUpgradeRequest(request *http.Request) bool {
	if !strings.EqualFold(strings.TrimSpace(request.Header.Get("Upgrade")), "websocket") {
		return false
	}

	for _, value := range request.Header.Values("Connection") {
		for _, token := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(token), "upgrade") {
				return true
			}
		}
	}

	return false
}

func (g *Gateway) isMaintenance(pluginID string) bool {
	return g.isPlatformMaintenance() || g.pluginTrafficBlocked(pluginID)
}

// isPlatformMaintenance reports the coarse gate applied to every backend during
// daemon shutdown or package replacement.
func (g *Gateway) isPlatformMaintenance() bool {
	return g.runtime.supervisor.platformMaintenanceActive()
}

// pluginTrafficBlocked reports the per-plugin lifecycle traffic gate: held during
// an exclusive operation and for as long as the plugin's intent is stop or
// remove, which outlives the operation for a disabled plugin.
func (g *Gateway) pluginTrafficBlocked(pluginID string) bool {
	return g.runtime.BlocksTraffic(pluginID)
}

// activationBlockers returns the unmet activation prerequisites for a plugin's
// declared capabilities, in manifest order, or nil when all are satisfied.
func (g *Gateway) activationBlockers(plugin *registry.Plugin) []ActivationBlocker {
	if g.activationGates == nil || plugin == nil {
		return nil
	}

	return g.activationGates.EvaluateManifest(plugin.Name, plugin.Manifest)
}

func (g *Gateway) admitWebSocket(connection socketCloser, pluginID string) (func(), bool) {
	untrack, ok := g.runtime.supervisor.trackSocket(connection, pluginID)

	if !ok || g.pluginTrafficBlocked(pluginID) {
		untrack()

		_ = connection.Close(websocket.StatusServiceRestart, "mndw updating")

		return func() {}, false
	}

	return untrack, true
}

// dropBackendPing takes a ping from the backend without a pong. A plugin host pings a WebSocket stream that it is
// not reading, to find out if the gateway has closed it; only the write matters to it. It reads no pong while it
// waits, so pongs would pile up in backend.sock until the gateway's pong write blocked and killed the stream.
func dropBackendPing(context.Context, []byte) bool {
	return false
}

func proxyWebSocketWithBrowserConn(
	ctx context.Context,
	client, upstream *websocket.Conn,
	browserConn net.Conn,
	logger *slog.Logger,
	pluginID, routeID string,
	ticks <-chan time.Time,
) {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	watchdogTicks := ticks
	var ticker *time.Ticker

	if watchdogTicks == nil {
		ticker = time.NewTicker(websocketUpstreamWriteWatchdogInterval)
		watchdogTicks = ticker.C

		defer ticker.Stop()
	}

	proxyContext, cancel := context.WithCancel(ctx)

	defer cancel()

	// Odd means a write is in progress; unchanged odd means stalled. A live browser may be applying backpressure.
	var upstreamWriteCounter atomic.Uint32
	watchdogDone := make(chan struct{})

	go func() {
		defer close(watchdogDone)

		var previousCounter uint32

		for {
			select {
			case <-proxyContext.Done():
				return
			case _, ok := <-watchdogTicks:
				if !ok {
					return
				}

				counter := upstreamWriteCounter.Load()

				if counter == previousCounter && counter%2 == 1 && browserSocketGone(browserConn) {
					logger.Warn("upstream write stalled, browser gone", "plugin", pluginID, "route", routeID)

					_ = upstream.CloseNow()

					return
				}

				previousCounter = counter
			}
		}
	}()

	type copyResult struct {
		source      *websocket.Conn
		destination *websocket.Conn
		err         error
		fromRead    bool
	}

	results := make(chan copyResult, 2)
	copyWebSocket := func(source, destination *websocket.Conn) {
		writeUpstream := func(write func() error) error {
			if destination != upstream {
				return write()
			}

			upstreamWriteCounter.Add(1)

			defer upstreamWriteCounter.Add(1)

			return write()
		}

		buffer := make([]byte, websocketProxyBufferSize+1)

		for {
			typ, reader, err := source.Reader(proxyContext)
			if err != nil {
				results <- copyResult{source: source, destination: destination, err: err, fromRead: true}

				return
			}

			readBytes := 0
			messageComplete := false
			var readErr error

			for readBytes < len(buffer) {
				count, chunkErr := reader.Read(buffer[readBytes:])
				readBytes += count

				if chunkErr == io.EOF {
					messageComplete = true

					break
				}

				if chunkErr != nil {
					readErr = chunkErr

					break
				}
			}

			if messageComplete && readBytes <= websocketProxyBufferSize {
				if writeErr := writeUpstream(func() error {
					return destination.Write(proxyContext, typ, buffer[:readBytes])
				}); writeErr != nil {
					results <- copyResult{source: source, destination: destination, err: writeErr}

					return
				}

				continue
			}

			writer, err := destination.Writer(proxyContext, typ)
			if err != nil {
				results <- copyResult{source: source, destination: destination, err: err}

				return
			}

			if readBytes > 0 {
				var writtenBytes int
				writeErr := writeUpstream(func() error {
					var err error
					writtenBytes, err = writer.Write(buffer[:readBytes])

					return err
				})

				if writeErr != nil {
					results <- copyResult{source: source, destination: destination, err: writeErr}

					return
				}

				if writtenBytes != readBytes {
					results <- copyResult{source: source, destination: destination, err: io.ErrShortWrite}

					return
				}
			}

			if readErr != nil {
				results <- copyResult{source: source, destination: destination, err: readErr, fromRead: true}

				return
			}

			for !messageComplete {
				readBytes, readErr := reader.Read(buffer)

				if readBytes > 0 {
					var writtenBytes int
					writeErr := writeUpstream(func() error {
						var err error
						writtenBytes, err = writer.Write(buffer[:readBytes])

						return err
					})

					if writeErr != nil {
						results <- copyResult{source: source, destination: destination, err: writeErr}

						return
					}

					if writtenBytes != readBytes {
						results <- copyResult{source: source, destination: destination, err: io.ErrShortWrite}

						return
					}
				}

				if readErr == nil {
					continue
				}

				if readErr == io.EOF {
					// coder/websocket maps boundary TCP EOF to io.EOF; closing here can complete a prefix.
					// Conn.Read/io.ReadAll did the same before streaming; other mid-payload cuts error.
					messageComplete = true

					break
				}

				// Leave the message unfinished so the close path cannot turn its prefix into a complete message.
				results <- copyResult{source: source, destination: destination, err: readErr, fromRead: true}

				return
			}

			if err := writeUpstream(func() error {
				return writer.Close()
			}); err != nil {
				results <- copyResult{source: source, destination: destination, err: err}

				return
			}
		}
	}

	go copyWebSocket(client, upstream)

	// A backend drop between frames can surface as EOF and complete the forwarded prefix.
	go copyWebSocket(upstream, client)

	result := <-results
	pending := 1
	var closeErr websocket.CloseError

	if result.fromRead && errors.As(result.err, &closeErr) {
		// Keep the opposite read loop alive while Close waits for its peer's reply.
		_ = result.destination.Close(closeErr.Code, closeErr.Reason)
	} else if ctx.Err() == nil {
		failed := result.source

		if !result.fromRead {
			failed = result.destination
		}

		if failed == client {
			_ = upstream.CloseNow()
		} else {
			code, reason := websocket.StatusInternalError, ""

			// The backend can close mid-message (for example 1009). Its close frame stops writes toward it, so the
			// copy toward the backend can fail before the copy reading it reports that close.
			if result.destination == upstream {
				timer := time.NewTimer(websocketUpstreamCloseGrace)

				select {
				case second := <-results:
					pending = 0

					if second.fromRead && errors.As(second.err, &closeErr) {
						code, reason = closeErr.Code, closeErr.Reason
					}
				case <-timer.C:
				case <-proxyContext.Done():
				}

				timer.Stop()
			}

			_ = client.Close(code, reason)
		}
	}

	cancel()
	<-watchdogDone

	_ = client.CloseNow()
	_ = upstream.CloseNow()

	if pending > 0 {
		<-results
	}
}

func (g *Gateway) writeError(writer http.ResponseWriter, apiErr *httpx.APIError) {
	if writer == nil {
		return
	}

	httpx.WriteError(writer, g.logger, apiErr)
}

func (g *Gateway) writeMaintenance(writer http.ResponseWriter) {
	writer.Header().Set("Retry-After", "2")
	g.writeError(writer, httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendMaintenance, "backend is under maintenance"))
}

func (g *Gateway) writeBlocked(writer http.ResponseWriter, blockers []ActivationBlocker) {
	detail := make([]backendStatusBlocker, 0, len(blockers))

	for _, blocker := range blockers {
		detail = append(detail, backendStatusBlocker{
			Capability:   blocker.Capability,
			Reason:       string(blocker.Reason),
			Prerequisite: string(blocker.Prerequisite),
		})
	}

	g.writeError(writer, httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendBlocked,
		"backend is blocked on an unmet activation prerequisite").WithDetail(detail))
}

func resolveRoute(m *manifest.Manifest, method, path string) (manifest.BackendRoute, bool) {
	if m == nil || m.Backend.Kind == manifest.BackendKindNone {
		return manifest.BackendRoute{}, false
	}

	for _, route := range m.Backend.Routes {
		if route.Path != path || route.Transport != manifest.BackendTransportHTTP || !strings.EqualFold(route.Method, method) {
			continue
		}

		return route, true
	}

	return manifest.BackendRoute{}, false
}

func resolveWebSocketRoute(m *manifest.Manifest, path string) (manifest.BackendRoute, bool) {
	if m == nil || m.Backend.Kind == manifest.BackendKindNone {
		return manifest.BackendRoute{}, false
	}

	for _, route := range m.Backend.Routes {
		if route.Transport == manifest.BackendTransportWebSocket && route.Path == path {
			return route, true
		}
	}

	return manifest.BackendRoute{}, false
}

func negotiateWebSocketProtocol(allowed []string, requested []string) (string, bool) {
	if len(allowed) == 0 {
		return "", true
	}

	requestedProtocols := make([]string, 0)

	for _, header := range requested {
		requestedProtocols = append(requestedProtocols, strings.Split(header, ",")...)
	}

	for _, candidate := range requestedProtocols {
		candidate = strings.TrimSpace(candidate)

		for _, permitted := range allowed {
			if candidate == permitted {
				return candidate, true
			}
		}
	}

	return "", false
}
