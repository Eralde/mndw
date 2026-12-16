package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"mndwd/internal/httpx"
	"mndwd/internal/state"
)

func TestServiceProxyAbortsDownstreamAfterPartialResponse(t *testing.T) {
	partial := bytes.Repeat([]byte("x"), 16<<10)
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Length", "20000")
		writer.WriteHeader(http.StatusOK)

		_, _ = writer.Write(partial)
	}))

	logs := &synchronizedProxyLogBuffer{logged: make(chan struct{})}
	gateway := proxyTestGateway(t, socketPath, slog.New(slog.NewTextHandler(logs, nil)))
	frontDoor := httptest.NewServer(gateway)

	t.Cleanup(frontDoor.Close)

	response, err := frontDoor.Client().Get(frontDoor.URL + "/api/plugins/demo/health")
	if err != nil {
		t.Fatalf("GET service route: %v", err)
	}

	defer response.Body.Close()

	body, err := io.ReadAll(response.Body)
	if err == nil {
		t.Fatal("reading truncated service response succeeded")
	}

	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want %d", response.StatusCode, http.StatusOK)
	}

	if len(body) == 0 {
		t.Fatal("client received no partial response body")
	}

	if bytes.Contains(body, []byte(`"error"`)) {
		t.Fatalf("partial response contains appended JSON error: %q", body)
	}

	select {
	case <-logs.logged:
	case <-time.After(time.Second):
		t.Fatal("abort was not logged")
	}

	logOutput := logs.String()

	if strings.Contains(logOutput, string(partial)) {
		t.Fatal("proxy log contains response body")
	}

	if !strings.Contains(logOutput, "cause=") {
		t.Fatalf("abort log has no cause: %s", logOutput)
	}
}

type synchronizedProxyLogBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
	logged chan struct{}
	once   sync.Once
}

func (buffer *synchronizedProxyLogBuffer) Write(value []byte) (int, error) {
	buffer.mu.Lock()

	defer buffer.mu.Unlock()

	written, err := buffer.buffer.Write(value)

	if bytes.Contains(value, []byte("service proxy response aborted")) {
		buffer.once.Do(func() {
			close(buffer.logged)
		})
	}

	return written, err
}

func (buffer *synchronizedProxyLogBuffer) String() string {
	buffer.mu.Lock()

	defer buffer.mu.Unlock()

	return buffer.buffer.String()
}

func TestServiceProxyReturnsBadGatewayBeforeResponseCommit(t *testing.T) {
	t.Run("unavailable backend", testServiceProxyReturnsBadGatewayBeforeResponseCommit)
	t.Run("response headers timeout", testServiceProxyReturnsBadGatewayWhenHeadersTimeout)
}

func testServiceProxyReturnsBadGatewayBeforeResponseCommit(t *testing.T) {
	socketPath := shortUnixSocketPath(t, "missing.sock")
	gateway := proxyTestGateway(t, socketPath, nil)
	frontDoor := httptest.NewServer(gateway)

	t.Cleanup(frontDoor.Close)

	response, err := frontDoor.Client().Get(frontDoor.URL + "/api/plugins/demo/health")
	if err != nil {
		t.Fatalf("GET service route: %v", err)
	}

	defer response.Body.Close()

	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("read gateway error response: %v", err)
	}

	if response.StatusCode != http.StatusBadGateway {
		t.Fatalf("status = %d, want %d", response.StatusCode, http.StatusBadGateway)
	}

	if got := response.Header.Get(httpx.HeaderErrorMarker); got != "1" {
		t.Fatalf("%s = %q, want 1", httpx.HeaderErrorMarker, got)
	}

	if !bytes.Contains(body, []byte(`"error"`)) || !bytes.Contains(body, []byte(httpx.CodeBadGateway)) {
		t.Fatalf("body = %q, want 502 JSON error envelope", body)
	}
}

func TestServiceProxyStreamsResponseThatOutlastsHeaderTimeout(t *testing.T) {
	wantBody := "abcdefgh"
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Length", fmt.Sprint(len(wantBody)))
		writer.WriteHeader(http.StatusOK)
		writer.(http.Flusher).Flush()

		for i := 0; i < len(wantBody); i++ {
			<-time.After(20 * time.Millisecond)

			if _, err := writer.Write([]byte{wantBody[i]}); err != nil {
				return
			}

			writer.(http.Flusher).Flush()
		}
	}))
	cfg := GatewayConfig{
		ServiceHTTPTimeout:     50 * time.Millisecond,
		ServiceHTTPIdleTimeout: 50 * time.Millisecond,
		ServiceHTTPMaxDuration: time.Second,
	}
	frontDoor := httptest.NewServer(proxyTestGatewayWithConfig(t, socketPath, slog.New(slog.DiscardHandler), cfg))

	t.Cleanup(frontDoor.Close)

	client := frontDoor.Client()
	client.Timeout = 2 * time.Second
	response, err := client.Get(frontDoor.URL + "/api/plugins/demo/health")
	if err != nil {
		t.Fatalf("GET service route: %v", err)
	}

	defer response.Body.Close()

	body, err := io.ReadAll(response.Body)
	if err != nil || string(body) != wantBody {
		t.Fatalf("service body = %q, err=%v; want %q", body, err, wantBody)
	}

	if got, want := response.Header.Get("Content-Length"), fmt.Sprint(len(wantBody)); got != want {
		t.Fatalf("Content-Length = %q, want %q", got, want)
	}
}

func TestServiceProxyFlushesHeadersBeforeBackendBody(t *testing.T) {
	backendStarted := make(chan struct{})
	releaseBody := make(chan struct{})
	var releaseBodyOnce sync.Once
	releaseBackendBody := func() {
		releaseBodyOnce.Do(func() {
			close(releaseBody)
		})
	}

	defer releaseBackendBody()

	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusOK)
		writer.(http.Flusher).Flush()
		close(backendStarted)
		<-releaseBody

		_, _ = writer.Write([]byte("ready"))
	}))
	frontDoor := httptest.NewServer(proxyTestGatewayWithConfig(t, socketPath, nil, GatewayConfig{}))

	t.Cleanup(frontDoor.Close)

	result := make(chan struct {
		response *http.Response
		err      error
	}, 1)

	go func() {
		response, err := frontDoor.Client().Get(frontDoor.URL + "/api/plugins/demo/health")
		result <- struct {
			response *http.Response
			err      error
		}{response: response, err: err}
	}()

	select {
	case <-backendStarted:
	case <-time.After(time.Second):
		t.Fatal("backend did not start response")
	}

	var response *http.Response

	select {
	case outcome := <-result:
		if outcome.err != nil {
			t.Fatalf("GET service route before backend body: %v", outcome.err)
		}

		response = outcome.response
	case <-time.After(time.Second):
		t.Fatal("service headers were held until the backend sent body bytes")
	}

	releaseBackendBody()

	defer response.Body.Close()

	body, err := io.ReadAll(response.Body)
	if err != nil || string(body) != "ready" {
		t.Fatalf("service body = %q, err=%v; want ready", body, err)
	}
}

func TestServiceProxyAbortsResponseAfterIdleGap(t *testing.T) {
	canceled := make(chan struct{})
	partial := bytes.Repeat([]byte("x"), 8<<10)
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		defer close(canceled)

		writer.Header().Set("Content-Length", fmt.Sprint(len(partial)+100))
		writer.WriteHeader(http.StatusOK)

		_, _ = writer.Write(partial)

		writer.(http.Flusher).Flush()
		<-request.Context().Done()
	}))
	cfg := GatewayConfig{
		ServiceHTTPTimeout:     200 * time.Millisecond,
		ServiceHTTPIdleTimeout: 50 * time.Millisecond,
		ServiceHTTPMaxDuration: time.Second,
	}
	frontDoor := httptest.NewServer(proxyTestGatewayWithConfig(t, socketPath, slog.New(slog.DiscardHandler), cfg))

	t.Cleanup(frontDoor.Close)

	client := frontDoor.Client()
	client.Timeout = 2 * time.Second
	startedAt := time.Now()
	response, err := client.Get(frontDoor.URL + "/api/plugins/demo/health")
	if err != nil {
		t.Fatalf("GET service route: %v", err)
	}

	defer response.Body.Close()

	body, err := io.ReadAll(response.Body)
	if err == nil || !bytes.Equal(body, partial) {
		t.Fatalf("service body = %q, err=%v; want truncated body after idle timeout", body, err)
	}

	if elapsed := time.Since(startedAt); elapsed >= cfg.ServiceHTTPTimeout {
		t.Fatalf("idle abort took %s, want less than header timeout %s", elapsed, cfg.ServiceHTTPTimeout)
	}

	if response.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want %d", response.StatusCode, http.StatusOK)
	}

	waitForProxyBackendCancellation(t, canceled, time.Second)
}

func testServiceProxyReturnsBadGatewayWhenHeadersTimeout(t *testing.T) {
	started := make(chan struct{}, 1)
	canceled := make(chan struct{})
	socketPath := startProxyTestService(t, http.HandlerFunc(func(_ http.ResponseWriter, request *http.Request) {
		defer close(canceled)

		started <- struct{}{}

		<-request.Context().Done()
	}))
	cfg := GatewayConfig{
		ServiceHTTPTimeout:     50 * time.Millisecond,
		ServiceHTTPIdleTimeout: 50 * time.Millisecond,
		ServiceHTTPMaxDuration: time.Second,
	}
	frontDoor := httptest.NewServer(proxyTestGatewayWithConfig(t, socketPath, nil, cfg))

	t.Cleanup(frontDoor.Close)

	client := frontDoor.Client()
	client.Timeout = 2 * time.Second
	startedAt := time.Now()
	response, err := client.Get(frontDoor.URL + "/api/plugins/demo/health")
	if err != nil {
		t.Fatalf("GET service route: %v", err)
	}

	defer response.Body.Close()

	if response.StatusCode != http.StatusBadGateway || response.Header.Get(httpx.HeaderErrorMarker) != "1" {
		t.Fatalf("response = %d with marker %q, want marked 502", response.StatusCode,
			response.Header.Get(httpx.HeaderErrorMarker))
	}

	if elapsed := time.Since(startedAt); elapsed >= 500*time.Millisecond {
		t.Fatalf("header timeout took %s, want less than 500ms", elapsed)
	}

	if _, err := io.ReadAll(response.Body); err != nil {
		t.Fatalf("read gateway error response: %v", err)
	}

	select {
	case <-started:
	default:
		t.Fatal("backend did not receive request")
	}

	waitForProxyBackendCancellation(t, canceled, time.Second)
}

func TestServiceProxyCancelsBackendWhenBrowserStopsReading(t *testing.T) {
	canceled := make(chan struct{})
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		defer close(canceled)

		writer.Header().Set("Content-Length", fmt.Sprint(1<<30))
		writer.WriteHeader(http.StatusOK)
		writer.(http.Flusher).Flush()

		chunk := make([]byte, 32<<10)

		for {
			if _, err := writer.Write(chunk); err != nil {
				return
			}

			writer.(http.Flusher).Flush()

			select {
			case <-request.Context().Done():
				return
			default:
			}
		}
	}))
	cfg := GatewayConfig{
		ServiceHTTPTimeout:     200 * time.Millisecond,
		ServiceHTTPIdleTimeout: 50 * time.Millisecond,
		ServiceHTTPMaxDuration: 2 * time.Second,
	}
	frontDoor := httptest.NewServer(proxyTestGatewayWithConfig(t, socketPath, slog.New(slog.DiscardHandler), cfg))

	t.Cleanup(frontDoor.Close)

	client := frontDoor.Client()
	client.Timeout = 3 * time.Second
	response, err := client.Get(frontDoor.URL + "/api/plugins/demo/health")
	if err != nil {
		t.Fatalf("GET service route: %v", err)
	}

	defer response.Body.Close()

	waitForProxyBackendCancellation(t, canceled, 750*time.Millisecond)
}

func TestServiceProxyAbortsChunkedResponseAtMaximumDuration(t *testing.T) {
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.WriteHeader(http.StatusOK)

		for {
			select {
			case <-time.After(20 * time.Millisecond):
			case <-request.Context().Done():
				return
			}

			if _, err := writer.Write([]byte("x")); err != nil {
				return
			}

			writer.(http.Flusher).Flush()
		}
	}))
	cfg := GatewayConfig{
		ServiceHTTPTimeout:     200 * time.Millisecond,
		ServiceHTTPIdleTimeout: 75 * time.Millisecond,
		ServiceHTTPMaxDuration: 120 * time.Millisecond,
	}
	frontDoor := httptest.NewServer(proxyTestGatewayWithConfig(t, socketPath, slog.New(slog.DiscardHandler), cfg))

	t.Cleanup(frontDoor.Close)

	client := frontDoor.Client()
	client.Timeout = 2 * time.Second
	startedAt := time.Now()
	response, err := client.Get(frontDoor.URL + "/api/plugins/demo/health")
	if err == nil {
		defer response.Body.Close()

		_, err = io.ReadAll(response.Body)
	}

	if elapsed := time.Since(startedAt); err == nil || elapsed >= 500*time.Millisecond {
		t.Fatalf("err=%v elapsed=%s; want abort near the cap", err, elapsed)
	}

}

func TestServiceProxyWriteDeadlineClosesBrowserConnection(t *testing.T) {
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.WriteHeader(http.StatusOK)

		chunk := make([]byte, 32<<10)

		for request.Context().Err() == nil {
			if _, err := writer.Write(chunk); err != nil {
				return
			}
		}
	}))
	closed := make(chan struct{}, 1)
	cfg := GatewayConfig{ServiceHTTPTimeout: 200 * time.Millisecond, ServiceHTTPIdleTimeout: 50 * time.Millisecond, ServiceHTTPMaxDuration: 5 * time.Second}
	frontDoor := httptest.NewUnstartedServer(proxyTestGatewayWithConfig(t, socketPath, slog.New(slog.DiscardHandler), cfg))
	frontDoor.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateClosed {
			select {
			case closed <- struct{}{}:
			default:
			}
		}
	}

	frontDoor.Start()

	t.Cleanup(frontDoor.Close)

	response, err := frontDoor.Client().Get(frontDoor.URL + "/api/plugins/demo/health")
	if err != nil {
		t.Fatal(err)
	}

	defer response.Body.Close()

	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("gateway still writing to a browser that stopped reading")
	}
}

func TestServiceProxyFlushesAtEOFBeforeReset(t *testing.T) {
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = writer.Write([]byte("ready"))
	}))
	writer := &deadlineFlushResponseWriter{response: httptest.NewRecorder()}
	request := httptest.NewRequest(http.MethodGet, "http://mndw/api/plugins/demo/health", nil)

	err := proxyServiceHTTP(context.Background(), writer, request, socketPath, "demo", "health", "/health",
		time.Second, 100*time.Millisecond, time.Second)
	if err != nil {
		t.Fatalf("proxy service response: %v", err)
	}

	if len(writer.events) < 2 || writer.events[0] != "header" || writer.events[1] != "flush" {
		t.Fatalf("initial response events = %v; want header, flush", writer.events)
	}

	if got := writer.events[len(writer.events)-3:]; strings.Join(got, ",") != "deadline,flush,reset" {
		t.Fatalf("final response events = %v; want fresh deadline, flush, reset", got)
	}
}

func TestServiceProxyStreamsWhenFlushIsUnsupported(t *testing.T) {
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		_, _ = writer.Write([]byte("ready"))
	}))
	recorder := httptest.NewRecorder()
	writer := responseWriterWithoutFlush{recorder: recorder}
	request := httptest.NewRequest(http.MethodGet, "http://mndw/api/plugins/demo/health", nil)

	err := proxyServiceHTTP(context.Background(), writer, request, socketPath, "demo", "health", "/health",
		time.Second, 100*time.Millisecond, time.Second)
	if err != nil {
		t.Fatalf("proxy service response: %v", err)
	}

	if recorder.Code != http.StatusOK || recorder.Body.String() != "ready" {
		t.Fatalf("response = %d %q; want 200 ready", recorder.Code, recorder.Body.String())
	}
}

type responseWriterWithoutFlush struct {
	recorder *httptest.ResponseRecorder
}

func (writer responseWriterWithoutFlush) Header() http.Header {
	return writer.recorder.Header()
}

func (writer responseWriterWithoutFlush) WriteHeader(statusCode int) {
	writer.recorder.WriteHeader(statusCode)
}

func (writer responseWriterWithoutFlush) Write(value []byte) (int, error) {
	return writer.recorder.Write(value)
}

type deadlineFlushResponseWriter struct {
	response *httptest.ResponseRecorder
	events   []string
}

func (writer *deadlineFlushResponseWriter) Header() http.Header {
	return writer.response.Header()
}

func (writer *deadlineFlushResponseWriter) WriteHeader(statusCode int) {
	writer.events = append(writer.events, "header")

	writer.response.WriteHeader(statusCode)
}

func (writer *deadlineFlushResponseWriter) Write(value []byte) (int, error) {
	return writer.response.Write(value)
}

func (writer *deadlineFlushResponseWriter) FlushError() error {
	writer.events = append(writer.events, "flush")

	writer.response.Flush()

	return nil
}

func (writer *deadlineFlushResponseWriter) SetWriteDeadline(deadline time.Time) error {
	if deadline.IsZero() {
		writer.events = append(writer.events, "reset")
	} else {
		writer.events = append(writer.events, "deadline")
	}

	return nil
}

func waitForProxyBackendCancellation(t *testing.T, canceled <-chan struct{}, timeout time.Duration) {
	t.Helper()

	select {
	case <-canceled:
	case <-time.After(timeout):
		t.Fatalf("backend request context was not canceled within %s", timeout)
	}
}

func TestServiceProxyStripsPluginErrorMarker(t *testing.T) {
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set(httpx.HeaderErrorMarker, "1")
		writer.WriteHeader(http.StatusUnprocessableEntity)

		_, _ = io.WriteString(writer, `{"error":{"code":"BAD_REQUEST"}}`)
	}))
	gateway := proxyTestGateway(t, socketPath, nil)
	frontDoor := httptest.NewServer(gateway)

	t.Cleanup(frontDoor.Close)

	response, err := frontDoor.Client().Get(frontDoor.URL + "/api/plugins/demo/health")
	if err != nil {
		t.Fatalf("GET service route: %v", err)
	}

	defer response.Body.Close()

	if response.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("status = %d, want %d", response.StatusCode, http.StatusUnprocessableEntity)
	}

	if got := response.Header.Get(httpx.HeaderErrorMarker); got != "" {
		t.Fatalf("plugin %s = %q, want absent", httpx.HeaderErrorMarker, got)
	}
}

func TestWebSocketUpgradeDoesNotForwardPluginErrorMarker(t *testing.T) {
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set(httpx.HeaderErrorMarker, "1")

		connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{})
		if err != nil {
			return
		}

		_ = connection.Close(websocket.StatusNormalClosure, "")
	}))
	gateway := proxyTestGateway(t, socketPath, nil)
	frontDoor := httptest.NewServer(gateway)

	t.Cleanup(frontDoor.Close)

	connection, response, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/demo/terminal", &websocket.DialOptions{
		Subprotocols: []string{"tty"},
	})
	if err != nil {
		var body []byte

		if response != nil && response.Body != nil {
			body, _ = io.ReadAll(response.Body)
		}

		t.Fatalf("dial plugin websocket route: %v (response %v, body %q)", err, response, body)
	}

	defer connection.CloseNow()

	if got := response.Header.Get(httpx.HeaderErrorMarker); got != "" {
		t.Fatalf("plugin websocket %s = %q, want absent", httpx.HeaderErrorMarker, got)
	}
}

func TestWebSocketGatewayErrorIsMarked(t *testing.T) {
	socketPath := shortUnixSocketPath(t, "missing.sock")
	gateway := proxyTestGateway(t, socketPath, nil)
	frontDoor := httptest.NewServer(gateway)

	t.Cleanup(frontDoor.Close)

	_, response, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/demo/missing", &websocket.DialOptions{
		Subprotocols: []string{"tty"},
	})
	if err == nil {
		t.Fatal("dial unknown plugin websocket route succeeded")
	}

	if response == nil {
		t.Fatalf("dial unknown plugin websocket route: %v (no HTTP response)", err)
	}

	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want %d", response.StatusCode, http.StatusNotFound)
	}

	if got := response.Header.Get(httpx.HeaderErrorMarker); got != "1" {
		t.Fatalf("%s = %q, want 1", httpx.HeaderErrorMarker, got)
	}
}

func proxyTestGateway(t *testing.T, socketPath string, logger *slog.Logger) http.Handler {
	return proxyTestGatewayWithConfig(t, socketPath, logger, GatewayConfig{})
}

func proxyTestGatewayWithConfig(t *testing.T, socketPath string, logger *slog.Logger, cfg GatewayConfig) http.Handler {
	t.Helper()

	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	setSupervisorServiceRecordForTest(runtime.supervisor, "demo", &serviceRecord{
		paths:  RuntimePaths{BackendSocket: socketPath},
		status: RuntimeStatus{State: StateReady},
	})

	gateway := newPreludeGatewayWithConfig(t, authPass(), cfg, runtime)
	gateway.logger = logger

	mux := http.NewServeMux()

	gateway.Register(mux)

	return mux
}

func startProxyTestService(t *testing.T, handler http.Handler) string {
	t.Helper()

	socketPath := shortUnixSocketPath(t, "backend.sock")
	listener := listenUnixForTest(t, socketPath)
	server := &http.Server{Handler: handler}

	go func() { _ = server.Serve(listener) }()

	t.Cleanup(func() {
		_ = server.Close()
		_ = listener.Close()
	})

	return socketPath
}

func TestServiceRequestHeadersUseAllowlist(t *testing.T) {
	request, err := http.NewRequest(http.MethodPost, "http://mndw/status?q=1", nil)
	if err != nil {
		t.Fatal(err)
	}

	request.Header.Set("Cookie", "secret")
	request.Header.Set("Authorization", "secret")
	request.Header.Set("X-Mndw-Csrf", "1")
	request.Header.Set("Content-Type", "application/json")

	filtered := filteredServiceHeaders(request.Header)

	if filtered.Get("Cookie") != "" || filtered.Get("Authorization") != "" || filtered.Get("X-Mndw-Csrf") != "" {
		t.Fatalf("sensitive headers survived: %#v", filtered)
	}

	if filtered.Get("Content-Type") != "application/json" {
		t.Fatalf("content type removed: %#v", filtered)
	}
}

// proxyLimitGateway is a gateway in front of a service on socketPath whose demo manifest has its route lines changed
// by edit.
func proxyLimitGateway(t *testing.T, socketPath string, cfg GatewayConfig, edit func(string) string) http.Handler {
	t.Helper()

	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	setSupervisorServiceRecordForTest(runtime.supervisor, "demo", &serviceRecord{
		paths:  RuntimePaths{BackendSocket: socketPath},
		status: RuntimeStatus{State: StateReady},
	})

	gateway, store := newPreludeGatewayWithStore(t, authPass(), cfg, runtime)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["demo"].Manifest = json.RawMessage(edit(demoManifest))

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()

	gateway.Register(mux)

	return mux
}

func TestServiceRouteBodyLimitRefusesBeforeTheBackendSeesTheRequest(t *testing.T) {
	for _, test := range []struct {
		name        string
		routeLimit  int
		globalLimit int64
		body        string
		wantStatus  int
	}{
		{name: "at the route limit", routeLimit: 8, body: "12345678", wantStatus: http.StatusNoContent},
		{name: "above the route limit", routeLimit: 8, body: "123456789", wantStatus: http.StatusRequestEntityTooLarge},
		{name: "a lower daemon-wide limit wins", routeLimit: 16, globalLimit: 8, body: "1234567890", wantStatus: http.StatusRequestEntityTooLarge},
	} {
		t.Run(test.name, func(t *testing.T) {
			var reached atomic.Int32

			socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				reached.Add(1)
				writer.WriteHeader(http.StatusNoContent)
			}))
			mux := proxyLimitGateway(t, socketPath, GatewayConfig{MaxRequestBytes: test.globalLimit}, func(manifestJSON string) string {
				return strings.Replace(manifestJSON, `"path":"mutate"`, fmt.Sprintf(`"path":"mutate","maxBodyBytes":%d`, test.routeLimit), 1)
			})
			request := httptest.NewRequest(http.MethodPost, "/api/plugins/demo/mutate", strings.NewReader(test.body))

			request.Header.Set("X-Mndw-Csrf", "1")

			recorder := httptest.NewRecorder()

			mux.ServeHTTP(recorder, request)

			wantReached := int32(0)

			if test.wantStatus == http.StatusNoContent {
				wantReached = 1
			}

			if recorder.Code != test.wantStatus || reached.Load() != wantReached {
				t.Fatalf("%d-byte body: status %d with %d requests at the backend, want %d with %d", len(test.body), recorder.Code, reached.Load(), test.wantStatus, wantReached)
			}

			if test.wantStatus == http.StatusRequestEntityTooLarge && !strings.Contains(recorder.Body.String(), httpx.CodeBackendBodyTooLarge) {
				t.Fatalf("refusal body = %s, want code %s", recorder.Body.String(), httpx.CodeBackendBodyTooLarge)
			}
		})
	}
}

func TestStandaloneWebSocketRouteLimitClosesTheBrowserWith1009(t *testing.T) {
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{Subprotocols: []string{"tty"}})
		if err != nil {
			return
		}

		defer connection.CloseNow()

		for {
			kind, data, err := connection.Read(request.Context())
			if err != nil {
				return
			}

			if connection.Write(request.Context(), kind, data) != nil {
				return
			}
		}
	}))
	frontDoor := httptest.NewServer(proxyLimitGateway(t, socketPath, GatewayConfig{}, func(manifestJSON string) string {
		return strings.Replace(manifestJSON, `"path":"terminal"`, `"path":"terminal","maxMessageBytes":1024`, 1)
	}))

	t.Cleanup(frontDoor.Close)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/demo/terminal", &websocket.DialOptions{
		Subprotocols: []string{"tty"},
	})
	if err != nil {
		t.Fatalf("dial plugin websocket route: %v", err)
	}

	defer connection.CloseNow()

	if err := connection.Write(ctx, websocket.MessageBinary, make([]byte, 1024)); err != nil {
		t.Fatal(err)
	}

	if _, data, err := connection.Read(ctx); err != nil || len(data) != 1024 {
		t.Fatalf("message at the limit: %d bytes, %v; want it echoed", len(data), err)
	}

	if err := connection.Write(ctx, websocket.MessageBinary, make([]byte, 1025)); err != nil {
		t.Fatal(err)
	}

	if _, _, err := connection.Read(ctx); websocket.CloseStatus(err) != websocket.StatusMessageTooBig {
		t.Fatalf("message above the limit: close = %d, err = %v; want 1009", websocket.CloseStatus(err), err)
	}
}
