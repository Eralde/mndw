package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"terminal-page/internal/ttyd"
)

func shortSocketDir(t *testing.T) string {
	t.Helper()

	dir, err := os.MkdirTemp("", "ttyd-")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	return dir
}

func newSpawnTestServer(t *testing.T, ttydBin string) *Server {
	t.Helper()

	values := map[string]string{
		"MNDW_BACKEND_SOCKET":     filepath.Join(t.TempDir(), "backend.sock"),
		"MNDW_PLUGIN_RUNTIME_DIR": shortSocketDir(t),
		"MNDW_TTYD_BIN":           ttydBin,
	}
	server, err := New(func(name string) string { return values[name] })
	if err != nil {
		t.Fatalf("New() error = %v", err)
	}

	t.Cleanup(func() { _ = server.manager.Shutdown(context.Background()) })

	return server
}

func captureBackendStderr(t *testing.T, run func()) string {
	t.Helper()

	file, err := os.CreateTemp(t.TempDir(), "backend-stderr-")
	if err != nil {
		t.Fatalf("CreateTemp() error = %v", err)
	}

	previous := os.Stderr
	os.Stderr = file

	run()

	os.Stderr = previous

	if err := file.Close(); err != nil {
		t.Fatalf("Close() error = %v", err)
	}

	contents, err := os.ReadFile(file.Name())
	if err != nil {
		t.Fatalf("ReadFile() error = %v", err)
	}

	return string(contents)
}

func spawnRequest(server *Server) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, "/spawn", strings.NewReader(`{"console":"router"}`))
	response := httptest.NewRecorder()

	server.spawn(response, request)

	return response
}

func decodeSpawnError(t *testing.T, response *httptest.ResponseRecorder) (string, string) {
	t.Helper()

	var body struct {
		Error   string `json:"error"`
		Message string `json:"message"`
	}

	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatalf("Unmarshal() error = %v, body = %q", err, response.Body.String())
	}

	return body.Error, body.Message
}

func TestSpawnMissingTtydReturnsInstallErrorAndLogsUnderlyingError(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing-ttyd")
	server := newSpawnTestServer(t, missing)

	var response *httptest.ResponseRecorder
	stderr := captureBackendStderr(t, func() { response = spawnRequest(server) })

	if response.Code != http.StatusBadGateway {
		t.Fatalf("spawn status = %d, want %d", response.Code, http.StatusBadGateway)
	}

	code, message := decodeSpawnError(t, response)

	if code != "TTYD_NOT_INSTALLED" || message != "ttyd is not installed" {
		t.Fatalf("spawn error = (%q, %q), want (TTYD_NOT_INSTALLED, ttyd is not installed)", code, message)
	}

	if !strings.Contains(stderr, missing) || strings.Contains(stderr, "[terminal-page]") {
		t.Fatalf("backend stderr = %q, want the underlying missing binary error %q without a plugin prefix", stderr, missing)
	}
}

func TestSpawnOtherTtydStartErrorKeepsGenericCodeAndLogsUnderlyingError(t *testing.T) {
	notExecutable := filepath.Join(t.TempDir(), "not-executable-ttyd")

	if err := os.WriteFile(notExecutable, []byte("not executable"), 0o600); err != nil {
		t.Fatal(err)
	}

	server := newSpawnTestServer(t, notExecutable)

	var response *httptest.ResponseRecorder
	stderr := captureBackendStderr(t, func() { response = spawnRequest(server) })

	if response.Code != http.StatusBadGateway {
		t.Fatalf("spawn status = %d, want %d", response.Code, http.StatusBadGateway)
	}

	code, message := decodeSpawnError(t, response)

	if code != "TTYD_START_FAILED" || message != "failed to start terminal" {
		t.Fatalf("spawn error = (%q, %q), want (TTYD_START_FAILED, failed to start terminal)", code, message)
	}

	if !strings.Contains(stderr, notExecutable) || !strings.Contains(strings.ToLower(stderr), "permission") {
		t.Fatalf("backend stderr = %q, want underlying executable permission error", stderr)
	}
}

func TestNewRequiresRuntimeDir(t *testing.T) {
	_, err := New(func(name string) string {
		if name == "MNDW_BACKEND_SOCKET" {
			return filepath.Join(t.TempDir(), "backend.sock")
		}

		return ""
	})
	if err == nil || !strings.Contains(err.Error(), "MNDW_PLUGIN_RUNTIME_DIR") {
		t.Fatalf("New() error = %v, want required MNDW_PLUGIN_RUNTIME_DIR", err)
	}
}

func TestSpawnStartFailureReturnsStderr(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "ttyd")

	if err := os.WriteFile(bin, []byte("#!/bin/sh\necho 'lws: ERROR on binding' >&2; exit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	server := newSpawnTestServer(t, bin)

	var response *httptest.ResponseRecorder
	stderr := captureBackendStderr(t, func() { response = spawnRequest(server) })

	if response.Code != http.StatusBadGateway {
		t.Fatalf("spawn status = %d, want %d", response.Code, http.StatusBadGateway)
	}

	var body struct {
		Error   string `json:"error"`
		Message string `json:"message"`
		Detail  string `json:"detail"`
	}

	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatalf("Unmarshal() error = %v, body = %q", err, response.Body.String())
	}

	if body.Error != "TTYD_START_FAILED" || body.Message != "failed to start terminal" ||
		!strings.Contains(body.Detail, "lws: ERROR on binding") {
		t.Fatalf("spawn error = %#v, want TTYD_START_FAILED with stderr detail", body)
	}

	if !strings.Contains(stderr, "lws: ERROR on binding") {
		t.Fatalf("backend stderr = %q, want ttyd stderr", stderr)
	}
}

func TestSpawnStartFailureWritesOneLineWithoutPrefix(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "ttyd")
	script := "#!/bin/sh\necho 'first' >&2; echo 'second' >&2; echo 'lws: ERROR on binding' >&2; exit 1\n"

	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	server := newSpawnTestServer(t, bin)

	var response *httptest.ResponseRecorder
	stderr := captureBackendStderr(t, func() { response = spawnRequest(server) })

	var body struct {
		Detail string `json:"detail"`
	}

	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatalf("Unmarshal() error = %v, body = %q", err, response.Body.String())
	}

	if body.Detail != "first\nsecond\nlws: ERROR on binding" {
		t.Fatalf("detail = %q, want the whole stderr tail", body.Detail)
	}

	// The three ttyd lines are relayed as "ttyd: ..." lines; the backend's own report is the single other line.
	var own []string

	for _, line := range strings.Split(strings.TrimSuffix(stderr, "\n"), "\n") {
		if !strings.HasPrefix(line, "ttyd: ") {
			own = append(own, line)
		}
	}

	if len(own) != 1 || own[0] != "ttyd exited before it was ready: lws: ERROR on binding" {
		t.Fatalf("backend's own stderr lines = %q, want one line carrying the last ttyd line", own)
	}
}

func TestTtydDialOptionsRequestTTYProtocol(t *testing.T) {
	options := ttydDialOptions(filepath.Join(t.TempDir(), "ttyd.sock"))

	if len(options.Subprotocols) != 1 || options.Subprotocols[0] != "tty" {
		t.Fatalf("ttyd subprotocols = %#v, want [tty]", options.Subprotocols)
	}

	if options.HTTPClient == nil || options.HTTPClient.Timeout != 0 {
		t.Fatalf("ttyd HTTP client = %#v, want custom transport without a global timeout", options.HTTPClient)
	}
}

func TestConsoleForRequestPrefersPathThenQueryThenRoute(t *testing.T) {
	tests := []struct {
		name    string
		target  string
		routeID string
		want    ttyd.Console
		wantOK  bool
	}{
		{name: "default", target: "/terminal", want: ttyd.ConsoleNDMC, wantOK: true},
		{name: "query ndmc", target: "/terminal?console=ndmc", want: ttyd.ConsoleNDMC, wantOK: true},
		{name: "query legacy router", target: "/terminal?console=router", want: ttyd.ConsoleNDMC, wantOK: true},
		{name: "query entware", target: "/terminal?console=entware", want: ttyd.ConsoleEntware, wantOK: true},
		{name: "entware path", target: "/terminal-entware", want: ttyd.ConsoleEntware, wantOK: true},
		{name: "entware path wins over query", target: "/terminal-entware?console=ndmc", want: ttyd.ConsoleEntware, wantOK: true},
		{name: "entware header fallback", target: "/terminal", routeID: "terminal-entware", want: ttyd.ConsoleEntware, wantOK: true},
		{name: "unknown query", target: "/terminal?console=serial", wantOK: false},
	}

	for _, test := range tests {
		request := httptest.NewRequest(http.MethodGet, test.target, nil)

		if test.routeID != "" {
			request.Header.Set("X-Mndw-Route-Id", test.routeID)
		}

		got, ok := consoleForRequest(request)

		if ok != test.wantOK || got != test.want {
			t.Fatalf("%s: consoleForRequest() = (%q, %v), want (%q, %v)", test.name, got, ok, test.want, test.wantOK)
		}
	}
}

func testTTYDBinary(t *testing.T) string {
	t.Helper()

	bin := filepath.Join(t.TempDir(), "ttyd")
	script := "#!/bin/sh\ntrap 'exit 0' TERM\nwhile true; do sleep 1; done\n"

	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	return bin
}

func killRequest(server *Server, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, "/kill", strings.NewReader(body))
	response := httptest.NewRecorder()

	server.kill(response, request)

	return response
}

func TestKillLeavesConsoleRunningWhileConnectionsExist(t *testing.T) {
	server := newSpawnTestServer(t, testTTYDBinary(t))

	if err := server.manager.Start(context.Background(), ttyd.ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	if !server.manager.Acquire(ttyd.ConsoleNDMC) {
		t.Fatal("Acquire() = false, want true")
	}

	response := killRequest(server, `{"console":"router"}`)

	if response.Code != http.StatusOK {
		t.Fatalf("kill status = %d, want %d", response.Code, http.StatusOK)
	}

	if !server.manager.Running(ttyd.ConsoleNDMC) {
		t.Fatal("kill stopped a console with a live connection")
	}

	server.manager.Release(ttyd.ConsoleNDMC)
}

func TestKillStopsIdleConsole(t *testing.T) {
	server := newSpawnTestServer(t, testTTYDBinary(t))

	if err := server.manager.Start(context.Background(), ttyd.ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	response := killRequest(server, `{"console":"router"}`)

	if response.Code != http.StatusOK {
		t.Fatalf("kill status = %d, want %d", response.Code, http.StatusOK)
	}

	if server.manager.Running(ttyd.ConsoleNDMC) {
		t.Fatal("kill left an idle console running")
	}
}

func TestKillWithoutConsoleIsNoOp(t *testing.T) {
	server := newSpawnTestServer(t, testTTYDBinary(t))
	ctx := context.Background()

	if err := server.manager.Start(ctx, ttyd.ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	if err := server.manager.Start(ctx, ttyd.ConsoleEntware); err != nil {
		t.Fatal(err)
	}

	response := killRequest(server, "")

	if response.Code != http.StatusOK {
		t.Fatalf("kill status = %d, want %d", response.Code, http.StatusOK)
	}

	if !server.manager.Running(ttyd.ConsoleNDMC) || !server.manager.Running(ttyd.ConsoleEntware) {
		t.Fatal("body-less kill stopped a console")
	}
}

func TestSpawnRejectsUnknownConsole(t *testing.T) {
	server := newSpawnTestServer(t, testTTYDBinary(t))
	request := httptest.NewRequest(http.MethodPost, "/spawn", strings.NewReader(`{"console":"serial"}`))
	response := httptest.NewRecorder()

	server.spawn(response, request)

	if response.Code != http.StatusBadRequest {
		t.Fatalf("spawn status = %d, want %d", response.Code, http.StatusBadRequest)
	}
}

type serverTestTimer struct {
	clock    *serverTestClock
	duration time.Duration
	callback func()
	stopped  bool
}

func (timer *serverTestTimer) Stop() bool {
	timer.clock.mu.Lock()

	defer timer.clock.mu.Unlock()

	if timer.stopped {
		return false
	}

	timer.stopped = true

	return true
}

type serverTestClock struct {
	mu     sync.Mutex
	timers []*serverTestTimer
}

func (clock *serverTestClock) AfterFunc(duration time.Duration, callback func()) ttyd.Timer {
	clock.mu.Lock()

	defer clock.mu.Unlock()

	timer := &serverTestTimer{clock: clock, duration: duration, callback: callback}
	clock.timers = append(clock.timers, timer)

	return timer
}

func (clock *serverTestClock) pending(duration time.Duration) int {
	clock.mu.Lock()

	defer clock.mu.Unlock()

	count := 0

	for _, timer := range clock.timers {
		if !timer.stopped && timer.duration == duration {
			count++
		}
	}

	return count
}

func useTestManager(server *Server) *serverTestClock {
	clock := &serverTestClock{}

	server.manager = ttyd.NewManager(server.getenv, server.getenv("MNDW_PLUGIN_RUNTIME_DIR"), ttyd.ManagerOptions{
		AfterFunc: clock.AfterFunc,
	})

	return clock
}

func echoWebSocketServer(t *testing.T, socketPath string) (*httptest.Server, <-chan string) {
	t.Helper()

	requestPaths := make(chan string, 8)
	handler := http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		requestPaths <- request.URL.Path
		connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{Subprotocols: []string{"tty"}})
		if err != nil {
			return
		}

		defer connection.CloseNow()

		for {
			typ, message, err := connection.Read(request.Context())
			if err != nil {
				return
			}

			if err := connection.Write(request.Context(), typ, message); err != nil {
				return
			}
		}
	})

	return serveTTYDSocket(t, socketPath, handler), requestPaths
}

func serveTTYDSocket(t *testing.T, socketPath string, handler http.Handler) *httptest.Server {
	t.Helper()

	listener, err := net.Listen("unix", socketPath)
	if err != nil {
		t.Fatalf("net.Listen(unix, %q) error = %v", socketPath, err)
	}

	upstream := httptest.NewUnstartedServer(handler)
	upstream.Listener = listener

	upstream.Start()

	t.Cleanup(upstream.Close)

	return upstream
}

// startTerminalProxyForTest connects a browser through the real /terminal
// handler to a fake ttyd and returns both test-side ends.
func startTerminalProxyForTest(t *testing.T, readLimit int64) (*websocket.Conn, *websocket.Conn) {
	t.Helper()

	server := newSpawnTestServer(t, testTTYDBinary(t))
	server.readLimit = readLimit

	if err := server.manager.Start(context.Background(), ttyd.ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	peers := make(chan *websocket.Conn, 1)

	serveTTYDSocket(t, server.manager.SocketPath(ttyd.ConsoleNDMC), http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{Subprotocols: []string{"tty"}})
		if err != nil {
			return
		}

		peers <- connection
	}))

	backend := httptest.NewServer(server.handler())

	t.Cleanup(backend.Close)

	browser := dialBackendTerminal(t, backend, "/terminal")

	t.Cleanup(func() { _ = browser.CloseNow() })

	select {
	case peer := <-peers:
		t.Cleanup(func() { _ = peer.CloseNow() })

		browser.SetReadLimit(readLimit * 2)
		peer.SetReadLimit(readLimit * 2)

		return browser, peer
	case <-time.After(2 * time.Second):
		t.Fatal("fake ttyd did not accept the proxied connection")
	}

	return nil, nil
}

func TestTerminalProxyForwardsBeforeSenderFinishesMessage(t *testing.T) {
	const chunkSize = 48 << 10
	const forwardedPrefixSize = 8 << 10

	for _, test := range []struct {
		name     string
		fromTTYD bool
	}{
		{name: "browser paste to ttyd"},
		{name: "ttyd output to browser", fromTTYD: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			browser, peer := startTerminalProxyForTest(t, 1<<20)
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

			defer cancel()

			sender, receiver := browser, peer

			if test.fromTTYD {
				sender, receiver = peer, browser
			}

			payload := make([]byte, 2*chunkSize)

			for index := range payload {
				payload[index] = byte(index)
			}

			writer, err := sender.Writer(ctx, websocket.MessageBinary)
			if err != nil {
				t.Fatalf("open streaming message writer: %v", err)
			}

			if _, err := writer.Write(payload[:chunkSize]); err != nil {
				t.Fatalf("write first message bytes: %v", err)
			}

			if _, err := writer.Write(payload[chunkSize:]); err != nil {
				t.Fatalf("write second message bytes: %v", err)
			}

			messageType, reader, err := receiver.Reader(ctx)
			if err != nil {
				t.Fatalf("open forwarded message reader before sender finishes: %v", err)
			}

			gotPrefix := make([]byte, forwardedPrefixSize)

			// Non-final frames are not flushed on their own, so only a prefix is guaranteed before Close.
			if _, err := io.ReadFull(reader, gotPrefix); err != nil {
				t.Fatalf("read forwarded prefix before sender finishes: %v", err)
			}

			if messageType != websocket.MessageBinary || !bytes.Equal(gotPrefix, payload[:forwardedPrefixSize]) {
				t.Fatalf("forwarded prefix type = %v, bytes match = %v; want binary and exact bytes", messageType, bytes.Equal(gotPrefix, payload[:forwardedPrefixSize]))
			}

			if err := writer.Close(); err != nil {
				t.Fatalf("finish streaming message: %v", err)
			}

			gotRest, err := io.ReadAll(reader)
			if err != nil {
				t.Fatalf("read rest of forwarded message: %v", err)
			}

			if !bytes.Equal(gotRest, payload[forwardedPrefixSize:]) {
				t.Fatalf("forwarded remainder matches = false (got %d bytes, want %d)", len(gotRest), len(payload)-forwardedPrefixSize)
			}
		})
	}
}

func TestTerminalProxyOverLimitClosesSenderWith1009(t *testing.T) {
	const readLimit = 1024

	for _, test := range []struct {
		name     string
		fromTTYD bool
	}{
		{name: "browser to ttyd"},
		{name: "ttyd to browser", fromTTYD: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			browser, peer := startTerminalProxyForTest(t, readLimit)
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

			defer cancel()

			sender, receiver := browser, peer

			if test.fromTTYD {
				sender, receiver = peer, browser
			}

			writer, err := sender.Writer(ctx, websocket.MessageBinary)
			if err != nil {
				t.Fatalf("open oversized message writer: %v", err)
			}

			_, _ = writer.Write(bytes.Repeat([]byte("x"), readLimit+1))
			_ = writer.Close()

			_, reader, err := receiver.Reader(ctx)
			if err == nil {
				_, err = io.Copy(io.Discard, reader)
			}

			if err == nil {
				t.Fatal("receiver got a completed oversized message")
			}

			if _, _, err := sender.Read(ctx); websocket.CloseStatus(err) != websocket.StatusMessageTooBig {
				t.Fatalf("sender read error = %v, want close 1009", err)
			}
		})
	}
}

func dialBackendTerminal(t *testing.T, backend *httptest.Server, path string) *websocket.Conn {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(
		ctx,
		"ws"+strings.TrimPrefix(backend.URL, "http")+path,
		&websocket.DialOptions{Subprotocols: []string{"tty"}},
	)
	if err != nil {
		t.Fatalf("websocket.Dial(%s) error = %v", path, err)
	}

	return connection
}

func waitFor(t *testing.T, description string, condition func() bool) {
	t.Helper()

	deadline := time.Now().Add(2 * time.Second)

	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", description)
		}

		time.Sleep(5 * time.Millisecond)
	}
}

func TestTerminalHandlerCountsConnectionsAndSchedulesGrace(t *testing.T) {
	tests := []struct {
		name    string
		path    string
		console ttyd.Console
	}{
		{name: "ndmc route", path: "/terminal", console: ttyd.ConsoleNDMC},
		{name: "entware route", path: "/terminal-entware", console: ttyd.ConsoleEntware},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			server := newSpawnTestServer(t, testTTYDBinary(t))
			clock := useTestManager(server)

			if err := server.manager.Start(context.Background(), test.console); err != nil {
				t.Fatal(err)
			}

			_, requestPaths := echoWebSocketServer(t, server.manager.SocketPath(test.console))

			backend := httptest.NewServer(server.handler())

			t.Cleanup(backend.Close)

			client := dialBackendTerminal(t, backend, test.path)

			if got := server.manager.Connections(test.console); got != 1 {
				t.Fatalf("connections after dial = %d, want 1", got)
			}

			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

			defer cancel()

			if err := client.Write(ctx, websocket.MessageText, []byte("hello")); err != nil {
				t.Fatal(err)
			}

			messageType, message, err := client.Read(ctx)
			if err != nil {
				t.Fatal(err)
			}

			if messageType != websocket.MessageText || string(message) != "hello" {
				t.Fatalf("echo message = (%v, %q), want (text, hello)", messageType, message)
			}

			select {
			case path := <-requestPaths:
				if path != "/ws" {
					t.Fatalf("upstream request path = %q, want /ws", path)
				}
			case <-ctx.Done():
				t.Fatal("timed out waiting for upstream websocket request")
			}

			if err := client.Close(websocket.StatusNormalClosure, "done"); err != nil {
				t.Fatal(err)
			}

			waitFor(t, "connection release", func() bool {
				return server.manager.Connections(test.console) == 0
			})

			if pending := clock.pending(ttyd.GracePeriod); pending != 1 {
				t.Fatalf("pending grace timers = %d, want 1", pending)
			}
		})
	}
}

func TestTerminalHandlerDialFailureDoesNotCount(t *testing.T) {
	server := newSpawnTestServer(t, testTTYDBinary(t))
	clock := useTestManager(server)

	if err := server.manager.Start(context.Background(), ttyd.ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	backend := httptest.NewServer(server.handler())

	t.Cleanup(backend.Close)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(
		ctx,
		"ws"+strings.TrimPrefix(backend.URL, "http")+"/terminal",
		&websocket.DialOptions{Subprotocols: []string{"tty"}},
	)
	if err == nil {
		connection.CloseNow()

		t.Fatal("websocket.Dial() succeeded with an unavailable ttyd")
	}

	if got := server.manager.Connections(ttyd.ConsoleNDMC); got != 0 {
		t.Fatalf("connections after failed dial = %d, want 0", got)
	}

	if pending := clock.pending(ttyd.GracePeriod); pending != 0 {
		t.Fatalf("pending grace timers = %d, want 0", pending)
	}
}
