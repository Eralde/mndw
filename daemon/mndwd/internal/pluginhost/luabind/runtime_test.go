package luabind

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	lua "github.com/yuin/gopher-lua"
	"mndw.local/rcisock"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginhost/testhost"
)

type runtimeHarness struct {
	t         *testing.T
	dir       string
	socket    string
	client    *http.Client
	transport *http.Transport
	cancel    context.CancelFunc
	done      chan error
	binding   *Binding
	stderr    *os.File
	oldStderr *os.File
	logMu     sync.Mutex
	logs      strings.Builder
	logDone   chan struct{}
}

type blockingRuntimeLogWriter struct {
	started     chan struct{}
	release     chan struct{}
	startedOnce sync.Once
	releaseOnce sync.Once
	mu          sync.Mutex
	lines       int
}

func TestBindingLoadReturnsCanceledContextBeforeCreatingState(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	binding := New(Config{Context: ctx})

	cancel()

	err := binding.Load(nil)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Load error = %v, want context.Canceled", err)
	}

	if binding.state != nil {
		t.Fatal("Load created a Lua state after its context was canceled")
	}
}

func (writer *blockingRuntimeLogWriter) Write(value []byte) (int, error) {
	writer.startedOnce.Do(func() { close(writer.started) })
	<-writer.release

	writer.mu.Lock()

	writer.lines += strings.Count(string(value), "\n")

	writer.mu.Unlock()

	return len(value), nil
}

func (writer *blockingRuntimeLogWriter) unblock() {
	writer.releaseOnce.Do(func() { close(writer.release) })
}

func (writer *blockingRuntimeLogWriter) lineCount() int {
	writer.mu.Lock()

	defer writer.mu.Unlock()

	return writer.lines
}

func startRuntime(t *testing.T, source string, files map[string]string, args ...string) *runtimeHarness {
	return startRuntimeWith(t, source, files, args, nil)
}

func startRuntimeWith(t *testing.T, source string, files map[string]string, args []string, configure func(*Binding), configureHost ...func(*core.Config)) *runtimeHarness {
	return startRuntimeWithGuest(t, source, files, args, configure, nil, configureHost...)
}

func startRuntimeWithGuest(t *testing.T, source string, files map[string]string, args []string, configure func(*Binding), wrapGuest func(core.Guest) core.Guest, configureHost ...func(*core.Config)) *runtimeHarness {
	t.Helper()

	dir, err := os.MkdirTemp("", "lua3")
	if err != nil {
		t.Fatalf("make runtime directory: %v", err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	scriptPath := filepath.Join(dir, "main.lua")

	if err := os.WriteFile(scriptPath, []byte(source), 0o600); err != nil {
		t.Fatalf("write script: %v", err)
	}

	for name, contents := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(contents), 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}

	readEnd, writeEnd, err := os.Pipe()
	if err != nil {
		t.Fatalf("capture stderr: %v", err)
	}

	harness := &runtimeHarness{
		t:         t,
		dir:       dir,
		socket:    filepath.Join(dir, "s"),
		stderr:    writeEnd,
		oldStderr: os.Stderr,
		logDone:   make(chan struct{}),
	}
	os.Stderr = writeEnd

	go func() {
		defer close(harness.logDone)

		buffer := make([]byte, 1024)

		for {
			count, readErr := readEnd.Read(buffer)

			if count > 0 {
				harness.logMu.Lock()

				_, _ = harness.logs.Write(buffer[:count])

				harness.logMu.Unlock()
			}

			if readErr != nil {
				break
			}
		}

		_ = readEnd.Close()
	}()

	ctx, cancel := context.WithCancel(context.Background())
	harness.cancel = cancel
	harness.done = make(chan error, 1)
	harness.binding = New(Config{ScriptPath: scriptPath, Args: args, PluginID: "test.plugin", PluginDir: dir, DataDir: dir, RuntimeDir: dir})

	if configure != nil {
		configure(harness.binding)
	}

	hostConfig := core.Config{
		SocketPath:      harness.socket,
		PluginID:        "test.plugin",
		ProtocolVersion: 1,
		PluginDir:       dir,
		Args:            args,
		RequestTimeout:  time.Second,
		LogWriter:       harness.stderr,
		ProcessRunner:   runner.NewLocal(os.Environ()),
	}

	for _, configure := range configureHost {
		configure(&hostConfig)
	}

	var guest core.Guest = harness.binding

	if wrapGuest != nil {
		guest = wrapGuest(guest)
	}

	go func() {
		harness.done <- core.Run(ctx, hostConfig, guest)
	}()

	// The dial gets the same bound as the whole request: under -race on a loaded CI runner, 200 concurrent dials
	// (TestTwoHundredWebSocketTasksSuspendAndResume) took over 100 ms to connect. A missing or closed socket still
	// fails at once, so no test waits on this bound.
	const requestTimeout = 2 * time.Second

	harness.transport = &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: requestTimeout}).DialContext(ctx, "unix", harness.socket)
		},
	}
	harness.client = &http.Client{Transport: harness.transport, Timeout: requestTimeout}

	t.Cleanup(harness.close)
	harness.waitReady()

	return harness
}

func (harness *runtimeHarness) waitReady() {
	harness.t.Helper()

	deadline := time.NewTimer(2 * time.Second)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		select {
		case runErr := <-harness.done:
			harness.done <- runErr

			harness.t.Fatalf("runner exited before readiness: %v", runErr)
		default:
		}

		request, err := http.NewRequest(http.MethodGet, "http://unix/_mndw/ready", nil)
		lastResult := "request could not be built"

		if err == nil {
			response, requestErr := harness.client.Do(request)

			if requestErr == nil {
				lastResult = response.Status
				_ = response.Body.Close()

				if response.StatusCode == http.StatusOK {
					return
				}
			} else {
				lastResult = requestErr.Error()
			}
		} else {
			lastResult = err.Error()
		}

		select {
		case <-deadline.C:
			harness.t.Fatalf("runner did not become ready; last result: %s; logs: %s", lastResult, harness.logText())
		case <-ticker.C:
		}
	}
}

func (harness *runtimeHarness) close() {
	harness.cancel()

	select {
	case <-harness.done:
	case <-time.After(2 * time.Second):
		harness.t.Errorf("runner did not stop")
	}

	harness.binding.Close()
	harness.transport.CloseIdleConnections()

	_ = harness.stderr.Close()
	os.Stderr = harness.oldStderr

	select {
	case <-harness.logDone:
	case <-time.After(time.Second):
		harness.t.Errorf("stderr reader did not stop")
	}
}

func (harness *runtimeHarness) logText() string {
	harness.logMu.Lock()

	defer harness.logMu.Unlock()

	return harness.logs.String()
}

func (harness *runtimeHarness) waitForLog(want string) bool {
	deadline := time.NewTimer(time.Second)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		if strings.Contains(harness.logText(), want) {
			return true
		}

		select {
		case <-deadline.C:
			return false
		case <-ticker.C:
		}
	}
}

func TestLuaLogDropIsCounted(t *testing.T) {
	writer := &blockingRuntimeLogWriter{started: make(chan struct{}), release: make(chan struct{})}

	defer writer.unblock()

	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.http("GET", "/drop", function()
  for index = 1, 100 do mndw.log("line-" .. index) end
  return {body = "logged"}
end)
`, nil, nil, nil, func(config *core.Config) {
		config.LogWriter = writer
	})

	response, err := harness.client.Get("http://unix/drop")
	if err != nil {
		t.Fatalf("GET /drop: %v", err)
	}

	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET /drop status = %d, want 200", response.StatusCode)
	}

	select {
	case <-writer.started:
	case <-time.After(time.Second):
		t.Fatal("log writer did not block on its first line")
	}

	writer.unblock()

	deadline := time.NewTimer(2 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	var dropped *uint64

	for {
		response, requestErr := harness.client.Get("http://unix/_mndw/diagnostics")

		if requestErr != nil {
			t.Fatalf("GET diagnostics: %v", requestErr)
		}

		var diagnostics struct {
			Counters struct {
				LogLinesDropped *uint64 `json:"log_lines_dropped"`
			} `json:"counters"`
		}
		decodeErr := json.NewDecoder(response.Body).Decode(&diagnostics)
		_ = response.Body.Close()

		if decodeErr != nil {
			t.Fatalf("decode diagnostics: %v", decodeErr)
		}

		dropped = diagnostics.Counters.LogLinesDropped

		if dropped != nil && writer.lineCount()+int(*dropped) == 100 {
			break
		}

		select {
		case <-deadline.C:
			var droppedCount uint64

			if dropped != nil {
				droppedCount = *dropped
			}

			t.Fatalf("log accounting did not settle: written=%d dropped=%d", writer.lineCount(), droppedCount)
		case <-ticker.C:
		}
	}

	if dropped == nil || *dropped == 0 {
		t.Fatalf("log_lines_dropped = %v, want at least one dropped log line", dropped)
	}

	if total := writer.lineCount() + int(*dropped); total != 100 {
		t.Fatalf("written logs + dropped logs = %d, want 100 (written=%d dropped=%d)", total, writer.lineCount(), *dropped)
	}
}

func TestHTTPRouteEncodesJSONAndBody(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/json", function(request)
  return {status = 201, headers = {['X-Test'] = 'yes'}, json = {path = request.path}}
end)
mndw.http("GET", "/body", function()
  return {status = 202, body = "raw body"}
end)
`, nil)

	response, err := harness.client.Get("http://unix/json")
	if err != nil {
		t.Fatalf("GET JSON route: %v", err)
	}

	jsonBody, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil {
		t.Fatalf("read JSON response: %v", err)
	}

	if response.StatusCode != http.StatusCreated || response.Header.Get("X-Test") != "yes" || string(jsonBody) != `{"path":"/json"}` {
		t.Fatalf("JSON response = %d, headers %v, body %s", response.StatusCode, response.Header, jsonBody)
	}

	response, err = harness.client.Get("http://unix/body")
	if err != nil {
		t.Fatalf("GET body route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil {
		t.Fatalf("read body response: %v", err)
	}

	if response.StatusCode != http.StatusAccepted || string(body) != "raw body" {
		t.Fatalf("body response = %d %q, want 202 raw body", response.StatusCode, body)
	}
}

func TestHTTPRequestFieldsAndBodyLimit(t *testing.T) {
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.http("POST", "/request-fields", function(request)
  return {json = {
    method = request.method,
    path = request.path,
    query = request.query,
    headers = request.headers,
    body = request.body
  }}
end)
`, nil, nil, func(binding *Binding) {
		binding.config.Routes = []manifest.BackendRoute{{ID: "fields", Transport: "http", Method: "POST", Path: "request-fields", MaxBodyBytes: 32}}
	})

	request, err := http.NewRequest(http.MethodPost, "http://unix/request-fields?tag=one&tag=two", strings.NewReader("payload"))
	if err != nil {
		t.Fatalf("build request: %v", err)
	}

	request.Header.Add("X-Multi", "first")
	request.Header.Add("X-Multi", "second")

	response, err := harness.client.Do(request)
	if err != nil {
		t.Fatalf("POST request fields: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("request fields response = %d %q err=%v", response.StatusCode, body, err)
	}

	var got map[string]any

	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("decode request fields: %v; body=%s", err, body)
	}

	if got["body"] != "payload" || got["method"] != "POST" || got["path"] != "/request-fields" {
		t.Fatalf("request fields = %#v", got)
	}

	query, ok := got["query"].(map[string]any)

	if !ok || fmt.Sprint(query["tag"]) != "[one two]" {
		t.Fatalf("query values = %#v", got["query"])
	}

	headers, ok := got["headers"].(map[string]any)

	if !ok || fmt.Sprint(headers["X-Multi"]) != "[first second]" {
		t.Fatalf("header values = %#v", got["headers"])
	}

	tooLarge, err := http.NewRequest(http.MethodPost, "http://unix/request-fields", strings.NewReader(strings.Repeat("x", 33)))
	if err != nil {
		t.Fatalf("build oversized request: %v", err)
	}

	largeResponse, err := harness.client.Do(tooLarge)
	if err != nil {
		t.Fatalf("POST oversized request: %v", err)
	}

	_ = largeResponse.Body.Close()

	if largeResponse.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized request status = %d, want %d", largeResponse.StatusCode, http.StatusRequestEntityTooLarge)
	}
}

func TestWebSocketAcceptProtocolBinaryCloseAndReceiveEnd(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.websocket("/accepted", {
  accept = function(request)
    assert(request.path == "/accepted")
    return true
  end
}, function(ws, request)
  assert(request.protocol == "trace.v1")
  local data, kind = ws:receive()
  assert(data == "binary input" and kind == "binary")
  assert(ws:send("binary output", "binary"))
  ws:close(4001, "finished")
end)
mndw.websocket("/rejected", {
  accept = function() return false, 429, "too many runs" end
}, function() error("rejected route handler must not run") end)
mndw.websocket("/closed-by-client", {}, function(ws)
  local data, code, reason = ws:receive()
  assert(data == nil)
  mndw.log("closed:" .. tostring(code) .. ":" .. tostring(reason))
  local again, againCode = ws:receive()
  assert(again == nil and againCode == code)
  mndw.log("closed-again:" .. tostring(againCode))
end)
mndw.websocket("/abnormal-close", {}, function(ws)
  mndw.log("abnormal-close-handler-started")
  local data, code = ws:receive()
  assert(data == nil)
  mndw.log("abnormal-close:" .. tostring(code))
  local again, againCode = ws:receive()
  assert(again == nil and againCode == code)
end)
`, nil)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	connection, response, err := websocket.Dial(ctx, "ws://unix/accepted", &websocket.DialOptions{HTTPClient: harness.client, Subprotocols: []string{"trace.v1", "trace.v2"}})
	if err != nil {
		cancel()
		t.Fatalf("dial accepted route: %v (response=%v)", err, response)
	}

	if connection.Subprotocol() != "trace.v1" {
		cancel()
		t.Fatalf("selected subprotocol = %q", connection.Subprotocol())
	}

	if err := connection.Write(ctx, websocket.MessageBinary, []byte("binary input")); err != nil {
		cancel()
		t.Fatalf("write binary input: %v", err)
	}

	kind, data, err := connection.Read(ctx)
	if err != nil || kind != websocket.MessageBinary || string(data) != "binary output" {
		cancel()
		t.Fatalf("binary response = %q %q err=%v", kind, data, err)
	}

	_, _, err = connection.Read(ctx)
	if websocket.CloseStatus(err) != 4001 {
		cancel()
		t.Fatalf("server close = %v, want code 4001", err)
	}

	var closeErr websocket.CloseError

	if !errors.As(err, &closeErr) || closeErr.Reason != "finished" {
		cancel()
		t.Fatalf("server close reason = %#v, want finished", err)
	}

	cancel()

	ctx, cancel = context.WithTimeout(context.Background(), time.Second)
	peer, _, err := websocket.Dial(ctx, "ws://unix/closed-by-client", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		cancel()
		t.Fatalf("dial peer-close route: %v", err)
	}

	if err := peer.Close(websocket.StatusNormalClosure, "client done"); err != nil {
		cancel()
		t.Fatalf("close peer: %v", err)
	}

	cancel()

	if !harness.waitForLog("closed:1000:client done") {
		t.Fatalf("receive end did not expose close code and reason: %s", harness.logText())
	}

	if !harness.waitForLog("closed-again:1000") {
		t.Fatalf("receive on a closed handle lost its close code: %s", harness.logText())
	}

	ctx, cancel = context.WithTimeout(context.Background(), time.Second)
	_, response, err = websocket.Dial(ctx, "ws://unix/rejected", &websocket.DialOptions{HTTPClient: harness.client})

	cancel()

	if err == nil || response == nil || response.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("rejected upgrade = response %v err %v, want HTTP 429", response, err)
	}

	refusalBody, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()
	var refusal struct {
		Error string `json:"error"`
	}

	if readErr != nil || json.Unmarshal(refusalBody, &refusal) != nil || refusal.Error != "too many runs" {
		t.Fatalf("rejected upgrade body = %q err=%v, want error too many runs", refusalBody, readErr)
	}

	ctx, cancel = context.WithTimeout(context.Background(), time.Second)
	abnormal, _, err := websocket.Dial(ctx, "ws://unix/abnormal-close", &websocket.DialOptions{HTTPClient: harness.client})

	cancel()

	if err != nil {
		t.Fatalf("dial abnormal-close route: %v", err)
	}

	if !harness.waitForLog("abnormal-close-handler-started") {
		t.Fatalf("abnormal-close handler did not start: %s", harness.logText())
	}

	abnormal.CloseNow()

	if !harness.waitForLog("abnormal-close:1006") {
		t.Fatalf("abnormal close did not report code 1006: %s", harness.logText())
	}
}

func TestClosedSocketEventsReachPluginReaderWithoutCachingAfterHandlerEnds(t *testing.T) {
	pluginScope := core.NewScope()
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.websocket("/closed-cache", {}, function(ws)
  mndw.spawn(function()
    mndw.log("plugin-reader-waiting")
    local data, code, reason = ws:receive()
    mndw.log("plugin-reader-closed:" .. tostring(data) .. ":" .. tostring(code) .. ":" .. tostring(reason))
  end, {scope = "plugin"})
  mndw.log("handler-ended")
end)
`, nil, nil, func(binding *Binding) { binding.config.PluginScope = pluginScope }, func(config *core.Config) { config.PluginScope = pluginScope })

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	connection, _, err := websocket.Dial(ctx, "ws://unix/closed-cache", &websocket.DialOptions{HTTPClient: harness.client})

	cancel()

	if err != nil {
		t.Fatalf("dial closed-cache socket: %v", err)
	}

	defer connection.CloseNow()

	if !harness.waitForLog("handler-ended") || !harness.waitForLog("plugin-reader-waiting") {
		t.Fatalf("handler and plugin reader did not reach their wait states: %s", harness.logText())
	}

	closeContext, closeCancel := context.WithTimeout(context.Background(), time.Second)

	defer closeCancel()

	_, _, closeErr := connection.Read(closeContext)

	if websocket.CloseStatus(closeErr) != websocket.StatusNormalClosure {
		t.Fatalf("read host close = %v, want normal close", closeErr)
	}

	const closePrefix = "plugin-reader-closed:nil:"

	if !harness.waitForLog(closePrefix) {
		t.Fatalf("plugin-scope reader did not receive the close event: %s", harness.logText())
	}

	logs := harness.logText()
	closeLine := logs[strings.Index(logs, closePrefix):]
	codeText, _, found := strings.Cut(strings.TrimPrefix(closeLine, closePrefix), ":")
	closeCode, codeErr := strconv.Atoi(codeText)

	// The write loop can send 1000 just before its close races the read loop's 1006 network error.
	if !found || codeErr != nil || (closeCode != int(websocket.StatusNormalClosure) && closeCode != int(websocket.StatusAbnormalClosure)) {
		t.Fatalf("plugin-scope reader got unexpected close values: %s", logs)
	}

	harness.cancel()

	runErr := <-harness.done
	harness.done <- runErr

	if runErr != nil {
		t.Fatalf("core.Run after socket close cleanup = %v", runErr)
	}

	if count := len(harness.binding.closedSockets); count != 0 {
		t.Fatalf("closed socket cache retained %d entries after handler ended", count)
	}
}

// A send may exceed the route's inbound limit; one above the plugin's message cap is refused with "limit" and leaves
// the socket open, and one of exactly the cap goes out on an empty budget. The cap-sized message is the only one
// sent: it holds the whole budget until written, so a send after it could find the budget full.
func TestWebSocketSendLimits(t *testing.T) {
	const messageSize = 4194240
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.websocket("/large", {}, function(ws)
  local ok, code, message = ws:send(string.rep("x", 4194241))
  assert(ok == false and code == "limit" and message == "message above 4194240 bytes", tostring(code))
  assert(ws:send(string.rep("x", 4194240)))
end)
`, nil, nil, func(binding *Binding) {
		binding.config.Routes = []manifest.BackendRoute{{ID: "large", Transport: "websocket", Path: "/large", MaxMessageBytes: 65536}}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://unix/large", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		t.Fatalf("dial large WebSocket route: %v", err)
	}

	defer connection.CloseNow()

	connection.SetReadLimit(4 << 20)

	kind, data, err := connection.Read(ctx)
	if err != nil {
		t.Fatalf("read guest message above route limit: %v", err)
	}

	if kind != websocket.MessageText || len(data) != messageSize || string(data) != strings.Repeat("x", messageSize) {
		t.Fatalf("guest message = kind %d and %d bytes, want text with %d bytes", kind, len(data), messageSize)
	}
}

func TestWebSocketMessageLimitComesFromTheManifest(t *testing.T) {
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.websocket("/limited", {}, function(ws)
  repeat local data = ws:receive() until data == nil
end)
`, nil, nil, func(binding *Binding) {
		binding.config.Routes = []manifest.BackendRoute{{ID: "limited", Transport: "websocket", Path: "limited", MaxMessageBytes: 4096}}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://unix/limited", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		t.Fatalf("dial limited WebSocket route: %v", err)
	}

	defer connection.CloseNow()

	if err := connection.Write(ctx, websocket.MessageBinary, make([]byte, 5000)); err != nil {
		t.Fatal(err)
	}

	if _, _, err := connection.Read(ctx); websocket.CloseStatus(err) != websocket.StatusMessageTooBig {
		t.Fatalf("message above the manifest limit: close = %d, err = %v; want 1009", websocket.CloseStatus(err), err)
	}
}

func TestWebSocketEchoReturnsNormalClose(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.websocket("/echo", {}, function(ws)
  local data, kind = ws:receive()
  if data ~= nil then
    assert(ws:send(kind .. ":" .. data))
  end
end)
`, nil)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://unix/echo", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		t.Fatalf("dial WebSocket: %v", err)
	}

	defer connection.CloseNow()

	if err := connection.Write(ctx, websocket.MessageText, []byte("hello")); err != nil {
		t.Fatalf("write WebSocket message: %v", err)
	}

	kind, data, err := connection.Read(ctx)
	if err != nil {
		t.Fatalf("read WebSocket response: %v", err)
	}

	if kind != websocket.MessageText || string(data) != "text:hello" {
		t.Fatalf("WebSocket response = %q %q, want text hello", kind, data)
	}

	_, _, err = connection.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
		t.Fatalf("WebSocket close = %v, want 1000", err)
	}
}

func TestAcceptRefusalDrainsNotifiedTask(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local event = mndw.event()
mndw.spawn(function()
  mndw.log("accept-waiter-armed")
  local result = event:wait()
  mndw.log("accept-notify-resumed:" .. tostring(result))
end, {scope = "plugin"})
mndw.http("GET", "/arm-accept-waiter", function() return {body = "armed"} end)
mndw.websocket("/refuse-after-notify", {
  accept = function()
    assert(event:notify())
    return false, 429, "refused"
  end
}, function() error("refused handler ran") end)
`, nil)
	response, err := harness.client.Get("http://unix/arm-accept-waiter")
	if err != nil {
		t.Fatalf("arm accept waiter: %v", err)
	}

	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	if !harness.waitForLog("accept-waiter-armed") {
		t.Fatalf("accept waiter was not armed: %s", harness.logText())
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	_, refusal, err := websocket.Dial(ctx, "ws://unix/refuse-after-notify", &websocket.DialOptions{HTTPClient: harness.client})

	cancel()

	if err == nil || refusal == nil || refusal.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("refusal response = %v err=%v", refusal, err)
	}

	refusal.Body.Close()

	if !harness.waitForLog("accept-notify-resumed:true") {
		t.Fatalf("notified task stayed queued after accept refusal: %s", harness.logText())
	}
}

func TestConcurrentWebSocketReceiveReturnsBusy(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.websocket("/concurrent-receive", {}, function(ws)
  mndw.spawn(function()
    local data, code, reason = ws:receive()
    assert(data == nil and code == "busy" and reason == "socket is already receiving")
    mndw.log("second-receive:" .. code .. ":" .. reason)
  end)
  local data, kind = ws:receive()
  assert(data == "payload" and kind == "text")
  assert(ws:send("received"))
end)
`, nil)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://unix/concurrent-receive", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		t.Fatalf("dial concurrent receive route: %v", err)
	}

	defer connection.CloseNow()

	if !harness.waitForLog("second-receive:busy:socket is already receiving") {
		t.Fatalf("second receive did not return the documented reason: %s", harness.logText())
	}

	if err := connection.Write(ctx, websocket.MessageText, []byte("payload")); err != nil {
		t.Fatalf("write concurrent receive payload: %v", err)
	}

	kind, data, err := connection.Read(ctx)
	if err != nil || kind != websocket.MessageText || string(data) != "received" {
		t.Fatalf("first receive response = %q %q err=%v", kind, data, err)
	}
}

func TestBlockingMisuseIsRefusedBeforeSuspending(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.websocket("/misuse", {}, function(ws)
  local case = ws:receive()
  local event = mndw.event()
  local process
  if case == "proc read" or case == "proc wait" then
    process = mndw.process.start({path = "/bin/sh", args = {"-c", "printf 'ready\\n'; exec sleep 10"}})
  end
  local function blocked()
    if case == "sleep" then return mndw.sleep(0.001) end
    if case == "event wait" then return event:wait(1) end
    if case == "proc read" then return process:read_line() end
    if case == "proc wait" then return process:wait() end
    if case == "storage read" then return mndw.storage.read("state") end
    if case == "rci targets" then return mndw.rci.targets() end
    return ws:receive()
  end
  local function assertRefused(name, ok, message)
    if ok or not string.find(tostring(message), "cannot be called inside", 1, true) then
      error(name .. " was not refused at the call")
    end
    assert(ws:send(name .. ":refused"))
    ws:receive()
  end

  if case == "pcall" then
    local outer, ok, message = pcall(function() return pcall(blocked) end)
    assert(outer, "outer pcall must continue")
    assertRefused(case, ok, message)
  elseif case == "xpcall" then
    local outer, ok, message = pcall(function() return xpcall(blocked, function(err) return err end) end)
    assert(outer, "outer xpcall must continue")
    assertRefused(case, ok, message)
  elseif case == "sort" then
    local ok, message = pcall(function() table.sort({2, 1}, function() return blocked() end) end)
    assertRefused(case, ok, message)
  elseif case == "gsub" then
    local ok, message = pcall(function() return string.gsub("a", ".", function() return blocked() end) end)
    assertRefused(case, ok, message)
  elseif case == "tail helper" then
    local ok, message = pcall(function() return blocked() end)
    assertRefused(case, ok, message)
  elseif case == "iterator method" then
    local ok, message = pcall(function() for line in ws.receive, ws do break end end)
    assertRefused(case, ok, message)
  elseif case == "iterator closure" then
    local ok, message = pcall(function() for line in function() return blocked() end do break end end)
    assertRefused(case, ok, message)
  elseif case == "index" then
    local ok, message = pcall(function()
      local value = setmetatable({}, {__index = function() return blocked() end})
      return value.missing
    end)
    assertRefused(case, ok, message)
  elseif case == "add" then
    local ok, message = pcall(function()
      local mt = {__add = function() return blocked() end}
      return setmetatable({}, mt) + setmetatable({}, mt)
    end)
    assertRefused(case, ok, message)
  elseif case == "equal" then
    local ok, message = pcall(function()
      local mt = {__eq = function() return blocked() end}
      return setmetatable({}, mt) == setmetatable({}, mt)
    end)
    assertRefused(case, ok, message)
  elseif case == "script coroutine" then
    local co = coroutine.create(blocked)
    local ok, message = coroutine.resume(co)
    if ok or not string.find(tostring(message), "host task", 1, true) then
      error("script coroutine blocking call was not refused at the host-task check")
    end
    assert(ws:send(case .. ":refused"))
    ws:receive()
  elseif case == "resume host task" then
    local ok, message = coroutine.resume(coroutine.running())
    if ok or message ~= "coroutine.resume cannot resume a host task" then
      error("coroutine.resume did not refuse a host task")
    end
    assert(ws:send(case .. ":refused"))
    ws:receive()
  elseif case == "sleep" or case == "event wait" or case == "proc read" or case == "proc wait" or case == "storage read" or case == "rci targets" then
    local ok, message = pcall(blocked)
    assertRefused(case, ok, message)
  end
end)
`, nil)

	cases := []string{"pcall", "xpcall", "sort", "gsub", "tail helper", "iterator method", "iterator closure", "index", "add", "equal", "script coroutine", "resume host task", "sleep", "event wait", "proc read", "proc wait", "storage read", "rci targets"}

	for _, name := range cases {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		connection, _, err := websocket.Dial(ctx, "ws://unix/misuse", &websocket.DialOptions{HTTPClient: harness.client})
		if err != nil {
			cancel()
			t.Fatalf("dial %s case: %v", name, err)
		}

		if err := connection.Write(ctx, websocket.MessageText, []byte(name)); err != nil {
			cancel()
			t.Fatalf("write %s case: %v", name, err)
		}

		kind, data, err := connection.Read(ctx)
		if err != nil {
			cancel()
			t.Fatalf("read %s result: %v; logs: %s", name, err, harness.logText())
		}

		if kind != websocket.MessageText || string(data) != name+":refused" {
			cancel()
			t.Fatalf("case %s returned %q, want refusal", name, data)
		}

		if err := connection.Write(ctx, websocket.MessageText, []byte("continue")); err != nil {
			cancel()
			t.Fatalf("acknowledge %s case: %v", name, err)
		}

		_, _, err = connection.Read(ctx)
		if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
			cancel()
			t.Fatalf("case %s close = %v, want normal", name, err)
		}

		cancel()
		connection.CloseNow()
	}
}

func TestGoStackGuardRefusesInvisibleF1Cases(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.websocket("/go-stack", {}, function(ws)
  local case = ws:receive()
  local function blocked() return ws:receive() end
  if case == "iterator" then
    for line in ws.receive, ws do break end
  elseif case == "closure iterator" then
    for line in function() return blocked() end do break end
  elseif case == "index" then
    local proxy = setmetatable({}, {__index = function() return blocked() end})
    local _ = proxy.value
  elseif case == "add" then
    local mt = {__add = function() return blocked() end}
    local _ = setmetatable({}, mt) + setmetatable({}, mt)
  end
end)
`, nil)
	cases := []string{"iterator", "closure iterator", "index", "add"}

	for _, name := range cases {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		connection, _, err := websocket.Dial(ctx, "ws://unix/go-stack", &websocket.DialOptions{HTTPClient: harness.client})
		if err != nil {
			cancel()
			t.Fatalf("dial %s case: %v", name, err)
		}

		if err := connection.Write(ctx, websocket.MessageText, []byte(name)); err != nil {
			cancel()
			t.Fatalf("write %s case: %v", name, err)
		}

		_, _, err = connection.Read(ctx)
		if websocket.CloseStatus(err) != websocket.StatusInternalError {
			cancel()
			t.Fatalf("case %s close = %v, want 1011", name, err)
		}

		cancel()
		connection.CloseNow()
	}

	want := "ws:receive cannot be called inside pcall, a library callback, a for-in iterator or a metamethod"
	deadline := time.NewTimer(time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		logs := harness.logText()

		if strings.Count(logs, want) == len(cases) {
			return
		}

		select {
		case <-deadline.C:
			t.Fatalf("Go-stack refusals logged %d/%d named call errors: %s", strings.Count(logs, want), len(cases), logs)
		case <-ticker.C:
		}
	}
}

func TestGuardBackstopContainsInvisibleF1CasesAndSentinel(t *testing.T) {
	type observation struct {
		before      int
		after       int
		currentMain bool
		recovered   bool
	}

	observed := make(chan observation, 16)
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.websocket("/guard", {}, function(ws)
  local case = ws:receive()
  if case == "iterator" or case == "sentinel" then
    for line in ws.receive, ws do
      if case == "sentinel" then ws:send("should-not-send") end
      break
    end
  elseif case == "index" then
    local proxy = setmetatable({}, {__index = function() return ws:receive() end})
    local _ = proxy.value
  elseif case == "healthy" then
    local data, kind = ws:receive()
    assert(ws:send(kind .. ":" .. data))
    ws:receive()
  end
end)
`, nil, nil, func(binding *Binding) {
		binding.disableGoStackCheck = true
		binding.resumeObserver = func(before, after int, currentMain, recovered bool) {
			observed <- observation{before: before, after: after, currentMain: currentMain, recovered: recovered}
		}
	})

	// CurrentThread reset is not observable here: gopher-lua restores the main state, and Go task bodies are refused.
	for _, name := range []string{"iterator", "index", "sentinel"} {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		connection, _, err := websocket.Dial(ctx, "ws://unix/guard", &websocket.DialOptions{HTTPClient: harness.client})
		if err != nil {
			cancel()
			t.Fatalf("dial %s case: %v", name, err)
		}

		if err := connection.Write(ctx, websocket.MessageText, []byte(name)); err != nil {
			cancel()
			t.Fatalf("write %s case: %v", name, err)
		}

		_, _, err = connection.Read(ctx)
		if websocket.CloseStatus(err) != websocket.StatusInternalError {
			cancel()
			t.Fatalf("%s close = %v, want 1011", name, err)
		}

		if name == "sentinel" && websocket.CloseStatus(err) == websocket.StatusNormalClosure {
			cancel()
			t.Fatalf("sentinel case returned normally after the iterator call")
		}

		cancel()
		connection.CloseNow()
	}

	if !harness.waitForLog(f1Message) {
		t.Fatalf("F1 backstop log missing: %s", harness.logText())
	}

	recoveredCount := 0

	for index := 0; index < 6; index++ {
		select {
		case state := <-observed:
			if state.before != state.after || !state.currentMain {
				t.Errorf("resume restored top/current thread = %+v", state)
			}

			if state.recovered {
				recoveredCount++
			}
		case <-time.After(time.Second):
			t.Fatalf("missing resume restoration observation %d", index+1)
		}
	}

	if recoveredCount != 1 {
		t.Fatalf("recovered panic resumes = %d, want only the sentinel case", recoveredCount)
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://unix/guard", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		t.Fatalf("dial healthy connection after F1 failures: %v", err)
	}

	defer connection.CloseNow()

	if err := connection.Write(ctx, websocket.MessageText, []byte("healthy")); err != nil {
		t.Fatalf("write healthy route: %v", err)
	}

	if err := connection.Write(ctx, websocket.MessageText, []byte("after-failure")); err != nil {
		t.Fatalf("write healthy payload: %v", err)
	}

	kind, data, err := connection.Read(ctx)
	if err != nil || kind != websocket.MessageText || string(data) != "text:after-failure" {
		t.Fatalf("healthy connection after F1 failure = %q %q err=%v", kind, data, err)
	}

	if err := connection.Write(ctx, websocket.MessageText, []byte("done")); err != nil {
		t.Fatalf("acknowledge healthy connection: %v", err)
	}

	for index := 0; index < 2; index++ {
		select {
		case state := <-observed:
			// gopher-lua also restores CurrentThread, so this cannot observe M1 while Go task bodies are refused.
			if state.before != state.after || !state.currentMain || state.recovered {
				t.Errorf("healthy resume state = %+v", state)
			}
		case <-time.After(time.Second):
			t.Fatalf("missing healthy resume observation %d", index+1)
		}
	}
}

func TestLuaFrameGuardFindsNestedGoFramesWhenStackGuardIsDisabled(t *testing.T) {
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.websocket("/lua-frame", {}, function(ws)
  local mode = ws:receive()
  if mode == "nested" then
    local function helper() return ws:receive() end
    local ok, message = pcall(function() return helper() end)
    if ok or not string.find(tostring(message), "cannot be called inside", 1, true) then
      error("Lua frame guard did not refuse nested blocking call")
    end
    assert(ws:send("nested-refused"))
  elseif mode == "plain" then
    local data, kind = ws:receive()
    assert(ws:send(kind .. ":" .. data))
  end
  ws:receive()
end)
`, nil, nil, func(binding *Binding) {
		binding.disableGoStackCheck = true
	})

	for _, test := range []struct {
		mode    string
		payload string
		want    string
	}{
		{mode: "nested", want: "nested-refused"},
		{mode: "plain", payload: "still-works", want: "text:still-works"},
	} {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		connection, _, err := websocket.Dial(ctx, "ws://unix/lua-frame", &websocket.DialOptions{HTTPClient: harness.client})
		if err != nil {
			cancel()
			t.Fatalf("dial %s case: %v", test.mode, err)
		}

		if err := connection.Write(ctx, websocket.MessageText, []byte(test.mode)); err != nil {
			cancel()
			t.Fatalf("write %s mode: %v", test.mode, err)
		}

		if test.payload != "" {
			if err := connection.Write(ctx, websocket.MessageText, []byte(test.payload)); err != nil {
				cancel()
				t.Fatalf("write %s payload: %v", test.mode, err)
			}
		}

		kind, data, err := connection.Read(ctx)
		if err != nil || kind != websocket.MessageText || string(data) != test.want {
			cancel()
			t.Fatalf("%s result = %q %q err=%v, want %q", test.mode, kind, data, err, test.want)
		}

		if err := connection.Write(ctx, websocket.MessageText, []byte("done")); err != nil {
			cancel()
			t.Fatalf("finish %s: %v", test.mode, err)
		}

		_, _, err = connection.Read(ctx)
		if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
			cancel()
			t.Fatalf("%s close = %v, want 1000", test.mode, err)
		}

		cancel()
		connection.CloseNow()
	}
}

func TestReceiveShimReturnsOnlyLuaValuesForShortAssignments(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.websocket("/short", {}, function(ws)
  local data, kind, extra = ws:receive()
  assert(data == "payload" and kind == "text" and extra == nil)
  assert(ws:send(tostring(extra)))
			local closed, code, reason = ws:receive()
			assert(closed == nil and type(code) == "number" and type(reason) == "string")
			mndw.log("short-close:" .. tostring(closed) .. ":" .. type(code) .. ":" .. type(reason))
end)
`, nil)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	connection, _, err := websocket.Dial(ctx, "ws://unix/short", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		cancel()
		t.Fatalf("dial short result route: %v", err)
	}

	if err := connection.Write(ctx, websocket.MessageText, []byte("payload")); err != nil {
		cancel()
		t.Fatalf("write short result payload: %v", err)
	}

	kind, data, err := connection.Read(ctx)
	if err != nil || kind != websocket.MessageText || string(data) != "nil" {
		cancel()
		t.Fatalf("short result = %q %q err=%v", kind, data, err)
	}

	connection.CloseNow()

	if !harness.waitForLog("short-close:nil:number:string") {
		cancel()
		t.Fatalf("closed receive values were not Lua nils: %s", harness.logText())
	}

	cancel()
}

func TestArgumentsPluginFieldsTimeRSSAndLogging(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/config", function()
  local now = mndw.now()
  local rss = mndw.rss_kb()
  mndw.log("api-log")
  print("printed", "line")
  return {json = {
    args = mndw.args,
    id = mndw.plugin.id,
    dir = mndw.plugin.dir,
    dataDir = mndw.plugin.data_dir,
    runtimeDir = mndw.plugin.runtime_dir,
    nowOK = now >= 0,
    rssOK = rss == nil or type(rss) == "number"
  }}
end)
`, nil, "arg one", "second")

	response, err := harness.client.Get("http://unix/config")
	if err != nil {
		t.Fatalf("GET config route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("config response status=%d err=%v body=%s", response.StatusCode, err, body)
	}

	var got struct {
		Args       []string `json:"args"`
		ID         string   `json:"id"`
		Dir        string   `json:"dir"`
		DataDir    string   `json:"dataDir"`
		RuntimeDir string   `json:"runtimeDir"`
		NowOK      bool     `json:"nowOK"`
		RSSOK      bool     `json:"rssOK"`
	}

	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("decode config response %q: %v", body, err)
	}

	if len(got.Args) != 2 || got.Args[0] != "arg one" || got.Args[1] != "second" {
		t.Errorf("script arguments = %q", got.Args)
	}

	if got.ID != "test.plugin" || got.Dir != harness.dir || got.DataDir != harness.dir || got.RuntimeDir != harness.dir {
		t.Errorf("plugin metadata = %+v, want test plugin and %q directories", got, harness.dir)
	}

	if !got.NowOK || !got.RSSOK {
		t.Errorf("time/RSS values not exposed: %+v", got)
	}

	if !harness.waitForLog("api-log") || !harness.waitForLog("printed\tline") {
		t.Errorf("log and print output missing: %s", harness.logText())
	}
}

func TestTwoHundredWebSocketTasksSuspendAndResume(t *testing.T) {
	const count = 200

	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.websocket("/many", {}, function(ws)
  local data = ws:receive()
  if data ~= nil then
    assert(ws:send(data))
    ws:receive()
  end
end)
`, nil, nil, nil, func(config *core.Config) {
		config.Limiter = core.NewLimiter(core.DefaultProcessLimit, count)
	})

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)

	defer cancel()

	ready := sync.WaitGroup{}

	ready.Add(count)

	clients := sync.WaitGroup{}

	clients.Add(count)

	release := make(chan struct{})
	errors := make(chan error, count)
	var before runtime.MemStats

	runtime.ReadMemStats(&before)

	for index := 0; index < count; index++ {
		go func(index int) {
			defer clients.Done()

			connection, _, err := websocket.Dial(ctx, "ws://unix/many", &websocket.DialOptions{HTTPClient: harness.client})
			if err != nil {
				errors <- fmt.Errorf("dial task %d: %w", index, err)

				ready.Done()

				return
			}

			defer connection.CloseNow()

			payload := strconv.Itoa(index)

			if err := connection.Write(ctx, websocket.MessageText, []byte(payload)); err != nil {
				errors <- fmt.Errorf("write task %d: %w", index, err)

				ready.Done()

				return
			}

			kind, data, err := connection.Read(ctx)
			if err != nil || kind != websocket.MessageText || string(data) != payload {
				errors <- fmt.Errorf("task %d echo = %q %q, err=%v", index, kind, data, err)

				ready.Done()

				return
			}

			ready.Done()
			<-release

			if err := connection.Write(ctx, websocket.MessageText, []byte("done")); err != nil {
				errors <- fmt.Errorf("finish task %d: %w", index, err)

				return
			}

			_, _, err = connection.Read(ctx)
			if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
				errors <- fmt.Errorf("task %d close = %v, want 1000", index, err)
			}
		}(index)
	}

	ready.Wait()

	var after runtime.MemStats

	runtime.ReadMemStats(&after)

	delta := int64(after.Alloc) - int64(before.Alloc)

	t.Logf("approximate allocation while %d WebSocket tasks waited: %d bytes/task", count, delta/count)
	close(release)
	clients.Wait()
	close(errors)

	for err := range errors {
		t.Error(err)
	}
}

func TestHTTPHandlerErrorsHaveTracebackAndDoNotBreakNextRequest(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local function inner_error() error("boom") end
local function middle_error() local result = inner_error(); return result end
local function outer_error() local result = middle_error(); return result end
local function inner_index() local value = nil; return value.missing end
local function middle_index() local result = inner_index(); return result end
local function outer_index() local result = middle_index(); return result end
mndw.http("GET", "/boom", function() local result = outer_error(); return result end)
mndw.http("GET", "/nested-index", function() local result = outer_index(); return result end)
mndw.http("GET", "/bottom-index", function() local value = nil; return value.missing end)
mndw.http("GET", "/ok", function() return {json = {healthy = true}} end)
`, nil)

	for _, test := range []struct {
		path      string
		logNeedle string
	}{
		{path: "/boom", logNeedle: "lua http route=1:"},
		{path: "/nested-index", logNeedle: "lua http route=2:"},
		{path: "/bottom-index", logNeedle: "lua http route=3:"},
	} {
		response, err := harness.client.Get("http://unix" + test.path)
		if err != nil {
			t.Fatalf("GET %s: %v", test.path, err)
		}

		body, err := io.ReadAll(response.Body)
		_ = response.Body.Close()

		if err != nil {
			t.Fatalf("read %s: %v", test.path, err)
		}

		if response.StatusCode != http.StatusInternalServerError || string(body) != `{"error":"internal error"}` {
			t.Fatalf("%s response = %d %q, want fixed 500 body", test.path, response.StatusCode, body)
		}

		if !harness.waitForLog(test.logNeedle) {
			t.Fatalf("log for %s missing; logs: %s", test.path, harness.logText())
		}
	}

	logs := harness.logText()

	if strings.Count(logs, "lua http route=") != 3 || !strings.Contains(logs, "main.lua:") {
		t.Fatalf("handler errors did not produce one source trace each: %s", logs)
	}

	for _, frame := range []string{"middle_error", "outer_error", "outer_index"} {
		if !strings.Contains(logs, frame) {
			t.Errorf("traceback is missing frame %q: %s", frame, logs)
		}
	}

	response, err := harness.client.Get("http://unix/ok")
	if err != nil {
		t.Fatalf("GET healthy route after errors: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"healthy":true}` {
		t.Fatalf("healthy response after errors = %d %q err=%v", response.StatusCode, body, err)
	}
}

func TestJSONModuleAndRequireExposeDocumentedValues(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local json = mndw.json
local rules = require("rules")
local rulesAgain = require("rules")
local net = require("mndw.net")
local netAgain = require("mndw.net")
local unknownBuiltinOk, unknownBuiltinMessage = pcall(require, "mndw.unknown")
local decoded = json.decode('{"same":1,"same":2,"items":[null,30.0,2.5,"30"]}')
local bad, badMessage = json.decode('{} {}')
local invalidNameOk, invalidNameMessage = pcall(require, "../x")
local nestedNameOk, nestedNameMessage = pcall(require, "a/b")
local mixedOk = pcall(json.encode, {1, name = "mixed"})
local nanOk = pcall(json.encode, 0 / 0)
local retainedBaseFunctions = type(load) == "function" and type(loadstring) == "function"
  and type(getfenv) == "function" and type(setfenv) == "function" and type(newproxy) == "function"
local safe = io == nil and os == nil and debug == nil and package == nil
  and dofile == nil and loadfile == nil and module == nil and _printregs == nil
mndw.http("GET", "/values", function()
  return {json = {
    rulesValue = rules.value,
    cached = rules == rulesAgain,
    moduleRuns = rules.runs,
    builtInCached = net == netAgain,
    builtInNetwork = net.valid_host("router.example") and net.is_ip("192.0.2.1"),
    unknownBuiltInRefused = not unknownBuiltinOk and string.find(tostring(unknownBuiltinMessage), "module", 1, true) ~= nil,
    safe = safe,
    retainedBaseFunctions = retainedBaseFunctions,
    invalidNameRefused = not invalidNameOk and string.find(tostring(invalidNameMessage), "invalid module name", 1, true) ~= nil,
    nestedNameRefused = not nestedNameOk and string.find(tostring(nestedNameMessage), "invalid module name", 1, true) ~= nil,
    badDecode = bad == nil and type(badMessage) == "string",
    duplicate = decoded.same,
    null = decoded.items[1] == json.null,
    numberTypes = type(decoded.items[2]) == "number" and type(decoded.items[3]) == "number" and decoded.items[4] == "30",
    mixedRefused = not mixedOk,
    nanRefused = not nanOk,
    encoded = json.encode({empty = {}, marked = json.array({}), list = {1, 2}})
  }}
end)
`, map[string]string{
		"rules.lua": `runs = (runs or 0) + 1; return {value = 7, runs = runs}`,
	})
	response, err := harness.client.Get("http://unix/values")
	if err != nil {
		t.Fatalf("GET values: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("values response status=%d err=%v body=%s", response.StatusCode, err, body)
	}

	want := `{"badDecode":true,"builtInCached":true,"builtInNetwork":true,"cached":true,"duplicate":2,"encoded":"{\"empty\":{},\"list\":[1,2],\"marked\":[]}","invalidNameRefused":true,"mixedRefused":true,"moduleRuns":1,"nanRefused":true,"nestedNameRefused":true,"null":true,"numberTypes":true,"retainedBaseFunctions":true,"rulesValue":7,"safe":true,"unknownBuiltInRefused":true}`

	if string(body) != want {
		t.Fatalf("values JSON = %s, want %s", body, want)
	}
}

func TestWebSocketHandlerErrorClosesOnlyItsConnection(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.websocket("/fail", {}, function() error("socket boom") end)
mndw.websocket("/ok", {}, function(ws)
  local data, kind = ws:receive()
  assert(ws:send(kind .. ":" .. data))
  ws:receive()
end)
`, nil)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	failed, _, err := websocket.Dial(ctx, "ws://unix/fail", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		cancel()
		t.Fatalf("dial failing route: %v", err)
	}

	_, _, err = failed.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusInternalError {
		cancel()
		t.Fatalf("failing route close = %v, want 1011", err)
	}

	failed.CloseNow()

	if !harness.waitForLog("socket boom") {
		cancel()
		t.Fatalf("WebSocket error was not logged: %s", harness.logText())
	}

	healthy, _, err := websocket.Dial(ctx, "ws://unix/ok", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		cancel()
		t.Fatalf("dial healthy route after failure: %v", err)
	}

	defer healthy.CloseNow()

	if err := healthy.Write(ctx, websocket.MessageText, []byte("still healthy")); err != nil {
		cancel()
		t.Fatalf("write healthy route: %v", err)
	}

	kind, data, err := healthy.Read(ctx)
	if err != nil || kind != websocket.MessageText || string(data) != "text:still healthy" {
		cancel()
		t.Fatalf("healthy route response = %q %q err=%v", kind, data, err)
	}

	if err := healthy.Write(ctx, websocket.MessageText, []byte("done")); err != nil {
		cancel()
		t.Fatalf("finish healthy route: %v", err)
	}

	cancel()
}

func TestCoroutineYieldIsGuardedOnlyForHostTasks(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.websocket("/yield", {}, function(ws)
  local mode = ws:receive()
  if mode == "bare" then
    coroutine.yield()
  elseif mode == "pcall" then
    local ok, message = pcall(coroutine.yield)
    assert(not ok and string.find(message, "coroutine.yield", 1, true))
    assert(ws:send("pcall-refused"))
    ws:receive()
  elseif mode == "iterator" then
    local ok, message = pcall(function() for value in coroutine.yield do break end end)
    assert(not ok and string.find(message, "coroutine.yield", 1, true))
    assert(ws:send("iterator-refused"))
    ws:receive()
  elseif mode == "script coroutine" then
    local co = coroutine.create(function()
      coroutine.yield("inner-yield")
      return "inner-return"
    end)
    local first, yielded = coroutine.resume(co)
    local second, returned = coroutine.resume(co)
    assert(first and yielded == "inner-yield" and second and returned == "inner-return")
    assert(ws:send("script-coroutine-ok"))
    ws:receive()
  end
end)
`, nil)

	for _, test := range []struct {
		mode      string
		want      string
		closeCode websocket.StatusCode
	}{
		{mode: "bare", closeCode: websocket.StatusInternalError},
		{mode: "pcall", want: "pcall-refused", closeCode: websocket.StatusNormalClosure},
		{mode: "iterator", want: "iterator-refused", closeCode: websocket.StatusNormalClosure},
		{mode: "script coroutine", want: "script-coroutine-ok", closeCode: websocket.StatusNormalClosure},
	} {
		t.Run(test.mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)

			defer cancel()

			connection, _, err := websocket.Dial(ctx, "ws://unix/yield", &websocket.DialOptions{HTTPClient: harness.client})
			if err != nil {
				t.Fatalf("dial: %v", err)
			}

			defer connection.CloseNow()

			if err := connection.Write(ctx, websocket.MessageText, []byte(test.mode)); err != nil {
				t.Fatalf("write mode: %v", err)
			}

			if test.want != "" {
				kind, data, readErr := connection.Read(ctx)

				if readErr != nil || kind != websocket.MessageText || string(data) != test.want {
					t.Fatalf("response = %q %q err=%v", kind, data, readErr)
				}

				if err := connection.Write(ctx, websocket.MessageText, []byte("done")); err != nil {
					t.Fatalf("finish handler: %v", err)
				}
			}

			_, _, readErr := connection.Read(ctx)

			if websocket.CloseStatus(readErr) != test.closeCode {
				t.Fatalf("close = %v, want %d", readErr, test.closeCode)
			}
		})
	}
}

func TestCoroutineResumeRefusesHostTaskThread(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local ownerThread
mndw.websocket("/resume-owner", {}, function(ws)
  ownerThread = coroutine.running()
  mndw.log("host-task-ready-to-resume")
  assert(ws:receive() == "continue")
end)
mndw.websocket("/resume-attacker", {}, function(ws)
  local ok, message = coroutine.resume(ownerThread, "forged")
  assert(not ok and type(message) == "string" and string.find(message, "cannot resume a host task", 1, true))
  assert(ws:send(message))
end)
`, nil)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	owner, _, err := websocket.Dial(ctx, "ws://unix/resume-owner", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		cancel()
		t.Fatalf("dial owner: %v", err)
	}

	defer owner.CloseNow()

	if !harness.waitForLog("host-task-ready-to-resume") {
		cancel()
		t.Fatalf("host task did not suspend: %s", harness.logText())
	}

	attacker, _, err := websocket.Dial(ctx, "ws://unix/resume-attacker", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		cancel()
		t.Fatalf("dial attacker: %v", err)
	}

	defer attacker.CloseNow()

	if err := attacker.Write(ctx, websocket.MessageText, []byte("try-resume")); err != nil {
		cancel()
		t.Fatalf("write attacker message: %v", err)
	}

	kind, data, err := attacker.Read(ctx)
	if err != nil || kind != websocket.MessageText || string(data) != "coroutine.resume cannot resume a host task" {
		cancel()
		t.Fatalf("host task resume response = %q %q err=%v", kind, data, err)
	}

	_, _, err = attacker.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
		cancel()
		t.Fatalf("attacker close = %v, want 1000", err)
	}

	if err := owner.Write(ctx, websocket.MessageText, []byte("continue")); err != nil {
		cancel()
		t.Fatalf("resume owner through its socket event: %v", err)
	}

	_, _, err = owner.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
		cancel()
		t.Fatalf("owner close = %v, want 1000", err)
	}

	cancel()
}

func TestLateHTTPRouteRegistrationIsRejected(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/late-check", function()
  local ok, message = pcall(function() mndw.http("GET", "/late", function() end) end)
  return {json = {registered = ok, message = string.find(tostring(message), "mndw.http can only be called while loading", 1, true) ~= nil}}
end)
`, nil)
	response, err := harness.client.Get("http://unix/late-check")
	if err != nil {
		t.Fatalf("GET route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"message":true,"registered":false}` {
		t.Fatalf("late registration response = %d %q err=%v", response.StatusCode, body, err)
	}
}

func TestProcessStartReadWaitKillAndErrorsWithUnterminatedLine(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/process", function()
  local startOk, proc = pcall(mndw.process.start, {path = "/bin/sh", args = {"-c", "printf 'a\\nb'; printf 'captured stderr\\n' >&2"}})
  local first = proc:read_line()
  local second = proc:read_line()
  local eof = proc:read_line()
  local exit = proc:wait()
  local secondWait, secondWaitCode, secondWaitError = proc:wait()
  local killed = mndw.process.start({path = "/bin/sh", args = {"-c", "trap '' TERM; printf 'ready\\n'; exec sleep 30"}})
  local killReady = killed:read_line()
  local killStarted = mndw.time()
  local killSent = killed:kill()
  local killedExit = killed:wait()
  assert(mndw.time() - killStarted < 0.5, "proc:kill did not send KILL immediately")
  local missing, missingCode, message = mndw.process.start({path = "/lua-task-162-missing-program"})
  return {json = {
    pcallStart = startOk,
    first = first,
    second = second,
    endIsNil = eof == nil,
    exitCode = exit.code,
    dropped = exit.dropped,
    stderr = exit.stderr,
    secondWaitUnavailable = secondWait == nil and secondWaitCode == "not_found" and secondWaitError == "process is unavailable",
    killSent = killSent,
    killReady = killReady,
    killReason = killedExit.reason,
    killSignal = killedExit.signal,
    missing = missing == nil and missingCode == "not_found" and type(message) == "string"
  }}
end)
`, nil)
	response, err := harness.client.Get("http://unix/process")
	if err != nil {
		t.Fatalf("GET process route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("process response status=%d err=%v body=%s logs=%s", response.StatusCode, err, body, harness.logText())
	}

	want := `{"dropped":0,"endIsNil":true,"exitCode":0,"first":"a","killReady":"ready","killReason":"canceled","killSent":true,"killSignal":9,"missing":true,"pcallStart":true,"second":"b","secondWaitUnavailable":true,"stderr":"captured stderr\n"}`

	if string(body) != want {
		t.Fatalf("process result = %s, want %s", body, want)
	}
}

func TestProcessOptionsCapturePIDAndStop(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/process-options", function()
  local proc, code, message = mndw.process.start({
    path = "/bin/sh",
    args = {"-c", "printf '%s\\n' \"$MNDW_TEST_VALUE\"; printf 'stderr\\n' >&2"},
    env = {MNDW_TEST_VALUE = "configured"},
    timeout = 2,
    max_line_bytes = 128
  })
  assert(proc ~= nil, tostring(code) .. ":" .. tostring(message))
  local pid = proc.pid
  local line = proc:read_line()
  local exit = proc:wait()
  local captured, captureCode, captureMessage = mndw.process.capture({
    path = "/bin/sh",
    args = {"-c", "printf '%s' \"$MNDW_TEST_VALUE\"; printf stderr >&2"},
    env = {MNDW_TEST_VALUE = "capture"},
    timeout = 2,
    max_stdout_bytes = 32,
    max_stderr_bytes = 32
  })
  assert(captured ~= nil, tostring(captureCode) .. ":" .. tostring(captureMessage))
  local timedCapture, timedCode, timedMessage = mndw.process.capture({
    path = "/bin/sleep", args = {"3"}, timeout = 0.02
  })
  local captureSignal = mndw.process.capture({path = "/bin/sh", args = {"-c", "kill -TERM $$"}})
  local captureBadStdout, badStdoutCode = mndw.process.capture({path = "/bin/echo", args = {"ignored"}, stdout = "discard"})
  local captureBadLine, badLineCode = mndw.process.capture({path = "/bin/echo", args = {"ignored"}, max_line_bytes = 128})
  local discarded = mndw.process.start({
    path = "/bin/sh", args = {"-c", "printf 'discard me\\n'"}, stdout = "discard"
  })
  local discardLine = discarded:read_line()
  local discardExit = discarded:wait()
  local capped, capCode, capMessage = mndw.process.capture({
    path = "/bin/sh",
    args = {"-c", "printf 12345"},
    max_stdout_bytes = 3
  })
  local stopped = mndw.process.start({path = "/bin/sh", args = {"-c", "trap '' TERM; printf 'ready\\n'; exec sleep 30"}, scope = "plugin"})
  local stopReady = stopped:read_line()
  local stoppedPid = stopped.pid
  local stopStarted = mndw.time()
  local stopSent = stopped:stop(0)
  local stoppedExit = stopped:wait()
  local stopElapsed = mndw.time() - stopStarted
  local graceStopped = mndw.process.start({path = "/bin/sh", args = {"-c", "trap '' TERM; printf 'ready\\n'; exec sleep 30"}})
  local graceReady = graceStopped:read_line()
  local graceStarted = mndw.time()
  local graceSent = graceStopped:stop(0.05)
  local graceExit = graceStopped:wait()
  local graceElapsed = mndw.time() - graceStarted
  local timed = mndw.process.start({path = "/bin/sleep", args = {"10"}, timeout = 0.02, stdout = "discard"})
  local timedExit = timed:wait()
  local signaled = mndw.process.start({path = "/bin/sh", args = {"-c", "trap '' TERM; printf 'ready\\n'; exec sleep 30"}})
  local signalReady = signaled:read_line()
  local signalStarted = mndw.time()
  local signalSent = signaled:signal("kill")
  local signalExit = signaled:wait()
  assert(mndw.time() - signalStarted < 0.5, "proc:signal('kill') did not send KILL immediately")
  local termSignaled = mndw.process.start({
    path = "/bin/sh",
    args = {"-c", "printf 'ready\\n'; exec sleep 30"}
  })
  local termReady = termSignaled:read_line()
  local termSent = termSignaled:signal("term")
  local termExit = termSignaled:wait()
  return {json = {
    line = line,
    reason = exit.reason,
    dropped = exit.dropped,
    pid = pid,
    stdout = captured.stdout,
    stderr = captured.stderr,
    captureCode = captured.code,
    timedCapture = timedCapture == nil and timedCode == "timeout" and type(timedMessage) == "string",
    captureSignal = captureSignal.signal == 15 and captureSignal.code == nil,
    captureRejectsUnsupportedOptions = captureBadStdout == nil and badStdoutCode == "bad_request" and captureBadLine == nil and badLineCode == "bad_request",
    discard = discardLine == nil and discardExit.reason == "exit",
    captureLimit = capped == nil and capCode == "output_limit" and type(capMessage) == "string",
    capturePid = stoppedPid,
    stopSent = stopSent,
    stopReady = stopReady,
    stopReason = stoppedExit.reason,
    stopSignal = stoppedExit.signal,
    stopElapsed = stopElapsed,
    graceSent = graceSent,
    graceReady = graceReady,
    graceReason = graceExit.reason,
    graceSignal = graceExit.signal,
    graceElapsed = graceElapsed,
    timeoutReason = timedExit.reason,
    signalSent = signalSent,
    signalReady = signalReady,
    signalReason = signalExit.reason,
    signalNumber = signalExit.signal,
    termSent = termSent,
    termReady = termReady,
    termSignal = termExit.signal,
    termReason = termExit.reason
  }}
end)
`, nil)
	response, err := harness.client.Get("http://unix/process-options")
	if err != nil {
		t.Fatalf("GET process options: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("process options response = %d %q err=%v logs=%s", response.StatusCode, body, err, harness.logText())
	}

	var got map[string]any

	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("decode process options: %v; body=%s", err, body)
	}

	if got["line"] != "configured" || got["reason"] != "exit" || got["stdout"] != "capture" || got["stderr"] != "stderr" || got["captureCode"] != float64(0) || got["timedCapture"] != true || got["captureSignal"] != true || got["captureRejectsUnsupportedOptions"] != true || got["discard"] != true || got["captureLimit"] != true || got["stopSent"] != true || got["stopReady"] != "ready" || got["stopReason"] != "canceled" || got["stopSignal"] != float64(9) || got["timeoutReason"] != "timeout" || got["graceSent"] != true || got["graceReady"] != "ready" || got["graceReason"] != "canceled" || got["graceSignal"] != float64(9) || got["signalSent"] != true || got["signalReady"] != "ready" || got["signalReason"] != "exit" || got["signalNumber"] != float64(9) || got["termSent"] != true || got["termReady"] != "ready" || got["termSignal"] != float64(15) || got["termReason"] != "exit" {
		t.Fatalf("process options result = %#v", got)
	}

	if got["stopElapsed"].(float64) > 0.5 || got["graceElapsed"].(float64) < 0.03 || got["graceElapsed"].(float64) > 0.5 {
		t.Fatalf("stop elapsed times = zero %.3f, grace %.3f; want immediate KILL and a 50 ms grace", got["stopElapsed"], got["graceElapsed"])
	}

	for _, key := range []string{"pid", "capturePid"} {
		if value, ok := got[key].(float64); !ok || value <= 0 {
			t.Fatalf("%s = %#v, want positive process id", key, got[key])
		}
	}
}

func TestProcessWaitReportsDroppedLines(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/dropped-lines", function()
  local proc = mndw.process.start({
    path = "/bin/sh",
    args = {"-c", "printf '%0200d\\nshort\\n' 1"},
    max_line_bytes = 128
  })
  local line = proc:read_line()
  local eof = proc:read_line()
  local exit = proc:wait()
  return {json = {line = line, eof = eof == nil, dropped = exit.dropped}}
end)
`, nil)
	response, err := harness.client.Get("http://unix/dropped-lines")
	if err != nil {
		t.Fatalf("GET dropped-lines route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"dropped":1,"eof":true,"line":"short"}` {
		t.Fatalf("dropped-lines response = %d %q err=%v", response.StatusCode, body, err)
	}
}

func TestProcessMaxLineBytesSupportsOneMiB(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/large-line", function()
  local proc = mndw.process.start({
    path = "/bin/sh", args = {"-c", "printf '%0100000d\\n' 1"}, max_line_bytes = 100000
  })
  local line = proc:read_line()
  local exit = proc:wait()
  return {json = {length = line and #line or 0, dropped = exit.dropped}}
end)
`, nil)
	response, err := harness.client.Get("http://unix/large-line")
	if err != nil {
		t.Fatalf("GET large-line route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"dropped":0,"length":100000}` {
		t.Fatalf("large-line response = %d %q err=%v", response.StatusCode, body, err)
	}
}

func TestProcessDefaultMaxLineBytesIs64KiB(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/default-line", function()
  local proc = mndw.process.start({
    path = "/bin/sh", args = {"-c", "printf '%0100000d\\nshort\\n' 1"}
  })
  local line = proc:read_line()
  local eof = proc:read_line()
  local exit = proc:wait()
  return {json = {line = line, eof = eof == nil, dropped = exit.dropped}}
end)
`, nil)
	response, err := harness.client.Get("http://unix/default-line")
	if err != nil {
		t.Fatalf("GET default-line route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"dropped":1,"eof":true,"line":"short"}` {
		t.Fatalf("default-line response = %d %q err=%v", response.StatusCode, body, err)
	}
}

func TestProcessWaitAllowsOnlyOneWaiter(t *testing.T) {
	pluginScope := core.NewScope()
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.http("GET", "/two-waiters", function()
  local proc = mndw.process.start({path = "/bin/sleep", args = {"0.1"}, stdout = "discard", scope = "plugin"})
  mndw.spawn(function()
    local exit, code = proc:wait()
    mndw.log("waiter-a:" .. tostring(exit and exit.reason or code))
  end, {scope = "plugin"})
  mndw.spawn(function()
    local exit, code, message = proc:wait()
    mndw.log("waiter-b:" .. tostring(exit and exit.reason or code) .. ":" .. tostring(message))
  end, {scope = "plugin"})
  return {body = "started"}
end)
`, nil, nil, func(binding *Binding) { binding.config.PluginScope = pluginScope }, func(config *core.Config) { config.PluginScope = pluginScope })
	response, err := harness.client.Get("http://unix/two-waiters")
	if err != nil {
		t.Fatalf("GET two-waiters route: %v", err)
	}

	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("two-waiters status = %d", response.StatusCode)
	}

	if !harness.waitForLog("waiter-a:exit") || !harness.waitForLog("waiter-b:busy:process already has a waiter") {
		t.Fatalf("process waiter results are wrong: %s", harness.logText())
	}
}

func TestScopeEndResumesQueuedAndPendingTasks(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/scope-queue", function()
  local event = mndw.event()
  mndw.spawn(function()
    local result, code = event:wait()
    mndw.log("queued-notify:" .. tostring(result) .. ":" .. tostring(code))
  end)
  mndw.spawn(function()
    local result, code = mndw.sleep(5)
    mndw.log("pending-sleep:" .. tostring(result) .. ":" .. tostring(code))
  end)
  mndw.sleep(0.01)
  assert(event:notify())
  mndw.spawn(function()
    local result, code = mndw.sleep(5)
    mndw.log("queued-sleep:" .. tostring(result) .. ":" .. tostring(code))
    local timer, timerCode, timerMessage = mndw.after(1, function() end)
    mndw.log("closing-timer:" .. tostring(timer) .. ":" .. tostring(timerCode) .. ":" .. tostring(type(timerMessage) == "string"))
  end)
  mndw.after(0.1, function() error("timer in closed scope ran") end)
  return {body = "done"}
end)
`, nil)
	response, err := harness.client.Get("http://unix/scope-queue")
	if err != nil {
		t.Fatalf("GET scope-queue route: %v", err)
	}

	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("scope-queue status = %d", response.StatusCode)
	}

	for _, marker := range []string{"queued-notify:true:nil", "pending-sleep:nil:canceled", "queued-sleep:nil:canceled", "closing-timer:nil:canceled:true"} {
		if !harness.waitForLog(marker) {
			t.Errorf("missing scope completion %q: %s", marker, harness.logText())
		}
	}

	if strings.Contains(harness.logText(), "timer in closed scope ran") {
		t.Fatalf("timer callback ran after request scope closed: %s", harness.logText())
	}
}

func TestSleepAndEventWaitNotify(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/tasks", function()
  local event = mndw.event()
  local notified = false
  mndw.spawn(function()
    notified = event:wait(1)
  end)
  mndw.spawn(function()
    assert(event:notify())
  end)
  local sleepStarted = mndw.time()
  mndw.sleep(0.03)
  local sleepElapsed = mndw.time() - sleepStarted
  local timeoutEvent = mndw.event()
  local timedOut = timeoutEvent:wait(0.001)
  return {json = {notified = notified, timedOut = timedOut, sleepElapsed = sleepElapsed}}
end)
`, nil)
	response, err := harness.client.Get("http://unix/tasks")
	if err != nil {
		t.Fatalf("GET task primitives: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("task primitives response = %d %q err=%v logs=%s", response.StatusCode, body, err, harness.logText())
	}

	var got map[string]any

	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("decode task primitives response: %v; body=%s", err, body)
	}

	if got["notified"] != true || got["timedOut"] != false || got["sleepElapsed"].(float64) < 0.02 || got["sleepElapsed"].(float64) > 0.5 {
		t.Fatalf("task primitives result = %#v", got)
	}
}

func TestSpawnAcceptsPluginScopeOption(t *testing.T) {
	pluginScope := core.NewScope()
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.http("GET", "/spawn-scope", function()
  mndw.spawn(function()
    local result, code = mndw.sleep(0.05)
    assert(result == true, tostring(code))
    mndw.log("plugin-scope-spawn-completed")
  end, {scope = "plugin"})
  return {body = "handler returned"}
end)
`, nil, nil, func(binding *Binding) { binding.config.PluginScope = pluginScope }, func(config *core.Config) { config.PluginScope = pluginScope })
	response, err := harness.client.Get("http://unix/spawn-scope")
	if err != nil {
		t.Fatalf("GET spawn scope: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != "handler returned" {
		t.Fatalf("spawn scope response = %d %q err=%v logs=%s", response.StatusCode, body, err, harness.logText())
	}

	if !harness.waitForLog("plugin-scope-spawn-completed") {
		t.Fatalf("plugin-scoped spawn did not finish after its handler returned: %s", harness.logText())
	}
}

func TestCancelWithoutShutdownHooksReturnsQuickly(t *testing.T) {
	harness := startRuntime(t, `local mndw = require("mndw")
mndw.http("GET", "/ready", function() return {body = "ready"} end)
`, nil)

	canceledAt := time.Now()

	harness.cancel()

	select {
	case err := <-harness.done:
		harness.done <- err

		if err != nil {
			t.Fatalf("runner error after cancel: %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("runner waited for a shutdown hook or cleanup bound despite having no shutdown hooks")
	}

	if elapsed := time.Since(canceledAt); elapsed >= 500*time.Millisecond {
		t.Fatalf("runner stopped after %s with no shutdown hooks, want under 500 ms", elapsed)
	}

	if _, err := os.Stat(harness.socket); !os.IsNotExist(err) {
		t.Fatalf("socket exists after runner stopped: stat error %v", err)
	}
}

func TestPluginScopedProcessOutlivesHTTPRequest(t *testing.T) {
	pluginScope := core.NewScope()
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.http("GET", "/plugin-process", function()
  local marker = mndw.plugin.data_dir .. "/scope-marker"
  local command = "sleep 0.2; printf alive > " .. marker
  local proc, code, message = mndw.process.start({path = "/bin/sh", args = {"-c", command}, stdout = "discard", scope = "plugin"})
  assert(proc ~= nil, tostring(code) .. ":" .. tostring(message))
  return {json = {started = proc.pid > 0}}
end)
`, nil, nil, func(binding *Binding) { binding.config.PluginScope = pluginScope }, func(config *core.Config) { config.PluginScope = pluginScope })
	response, err := harness.client.Get("http://unix/plugin-process")
	if err != nil {
		t.Fatalf("GET plugin process: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"started":true}` {
		t.Fatalf("plugin process response = %d %q err=%v", response.StatusCode, body, err)
	}

	marker := filepath.Join(harness.dir, "scope-marker")
	deadline := time.NewTimer(time.Second)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		if data, readErr := os.ReadFile(marker); readErr == nil && string(data) == "alive" {
			return
		}

		select {
		case <-deadline.C:
			t.Fatalf("plugin-scoped process ended with its HTTP request; logs=%s", harness.logText())
		case <-ticker.C:
		}
	}
}

func TestPluginScopeTimerCancellationStaysOnEventLoop(t *testing.T) {
	for cycle := 1; cycle <= 20; cycle++ {
		t.Run(fmt.Sprintf("cycle-%02d", cycle), func(t *testing.T) {
			pluginScope := core.NewScope()
			harness := startRuntimeWith(t, `
local mndw = require("mndw")
local callbacks = 0
local announced = false
mndw.http("GET", "/arm-timers", function()
  for index = 1, 50 do
    mndw.spawn(function()
      mndw.after(0.001, function()
        callbacks = callbacks + 1
        if callbacks >= 50 and not announced then
          announced = true
          mndw.log("plugin-timers-ready")
        end
      end)
    end, {scope = "plugin"})
  end
  return {body = "armed"}
end)
`, nil, nil, func(binding *Binding) { binding.config.PluginScope = pluginScope }, func(config *core.Config) { config.PluginScope = pluginScope })
			response, err := harness.client.Get("http://unix/arm-timers")
			if err != nil {
				t.Fatalf("GET arm-timers route: %v", err)
			}

			_, _ = io.Copy(io.Discard, response.Body)
			_ = response.Body.Close()

			if response.StatusCode != http.StatusOK {
				t.Fatalf("arm-timers status = %d", response.StatusCode)
			}

			if !harness.waitForLog("plugin-timers-ready") {
				t.Fatalf("plugin timers did not fire: %s", harness.logText())
			}

			harness.cancel()

			runErr := <-harness.done
			harness.done <- runErr

			if runErr != nil {
				t.Fatalf("core.Run after plugin scope cancellation = %v", runErr)
			}
		})
	}
}

func TestRequestScopeCancelsProcessAfterHandlerReturns(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/request-process", function()
  local proc = mndw.process.start({path = "/bin/sleep", args = {"10"}, stdout = "discard"})
  mndw.spawn(function()
    local exit = proc:wait()
    mndw.log("request-process:" .. tostring(exit and exit.reason))
  end)
  return {body = "returned"}
end)
`, nil)
	response, err := harness.client.Get("http://unix/request-process")
	if err != nil {
		t.Fatalf("GET request-process route: %v", err)
	}

	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("request-process status = %d", response.StatusCode)
	}

	if !harness.waitForLog("request-process:canceled") {
		t.Fatalf("request-scoped process survived its handler: %s", harness.logText())
	}
}

func TestRequestTimeoutEndsHandlerScope(t *testing.T) {
	// The sleep runs on a clock the test never steps, so only the end of the scope can wake it.
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.http("POST", "/slow", function()
  local proc = mndw.process.start({path = "/bin/sleep", args = {"10"}, stdout = "discard"})
  mndw.spawn(function()
    local exit = proc:wait()
    mndw.log("program:" .. tostring(exit and exit.reason))
  end)
  local ok, code = mndw.sleep(60)
  mndw.log("sleep:" .. tostring(ok) .. ":" .. tostring(code))
  return {body = "late"}
end)
mndw.http("GET", "/fast", function()
  return {body = "fast"}
end)
`, nil, nil, nil, func(config *core.Config) {
		config.RequestTimeout = 200 * time.Millisecond
		config.Clock = testhost.NewClock()
	})
	response, err := harness.client.Post("http://unix/slow", "text/plain", strings.NewReader(strings.Repeat("x", 4096)))
	if err != nil {
		t.Fatalf("POST slow route: %v", err)
	}

	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	if response.StatusCode != http.StatusGatewayTimeout {
		t.Fatalf("slow route status = %d, want 504", response.StatusCode)
	}

	if !harness.waitForLog("sleep:nil:canceled") || !harness.waitForLog("program:canceled") {
		t.Fatalf("the timed-out handler's scope stayed open: %s", harness.logText())
	}

	response, err = harness.client.Get("http://unix/fast")
	if err != nil {
		t.Fatalf("GET fast route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != "fast" {
		t.Fatalf("request after the late answer = %d %q err=%v", response.StatusCode, body, err)
	}

	response, err = harness.client.Get("http://unix/_mndw/diagnostics")
	if err != nil {
		t.Fatalf("GET diagnostics: %v", err)
	}

	var diagnostics struct {
		Counters struct {
			BudgetUsedBytes         int64 `json:"budget_used_bytes"`
			BudgetReleaseMismatches int64 `json:"budget_release_mismatches"`
		} `json:"counters"`
	}

	err = json.NewDecoder(response.Body).Decode(&diagnostics)
	_ = response.Body.Close()

	if err != nil || diagnostics.Counters.BudgetUsedBytes != 0 || diagnostics.Counters.BudgetReleaseMismatches != 0 {
		t.Fatalf("diagnostics after the timed-out request = %+v err=%v", diagnostics.Counters, err)
	}
}

func TestConnectionScopeCancelsPendingWork(t *testing.T) {
	dialStarted := make(chan struct{}, 1)
	releaseDial := make(chan struct{})

	defer close(releaseDial)

	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.websocket("/connection-scope", {}, function(ws)
  local proc = mndw.process.start({path = "/bin/sleep", args = {"10"}, stdout = "discard"})
  mndw.spawn(function()
    local exit = proc:wait()
    mndw.log("connection-process:" .. tostring(exit and exit.reason))
  end)
  mndw.spawn(function()
    local value, code = mndw.sleep(5)
    mndw.log("connection-sleep:" .. tostring(value) .. ":" .. tostring(code))
  end)
  mndw.spawn(function()
    local value, code = mndw.event():wait()
    mndw.log("connection-event:" .. tostring(value) .. ":" .. tostring(code))
  end)
  mndw.spawn(function()
    local value, code = mndw.rci.targets()
    mndw.log("connection-rci:" .. tostring(value) .. ":" .. tostring(code))
  end)
  local value = ws:receive()
  assert(value == nil)
  local slept, code = mndw.sleep(5)
  mndw.log("connection-handler:" .. tostring(slept) .. ":" .. tostring(code))
end)
`, nil, nil, func(binding *Binding) {
		binding.config.RCI = services.NewRCI(services.RCIConfig{
			PluginID: "test.plugin",
			Timeout:  time.Second,
			Dial: func(context.Context) (net.Conn, error) {
				dialStarted <- struct{}{}

				<-releaseDial

				return nil, context.Canceled
			},
		})
	})
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	connection, _, err := websocket.Dial(ctx, "ws://unix/connection-scope", &websocket.DialOptions{HTTPClient: harness.client})

	cancel()

	if err != nil {
		t.Fatalf("dial connection-scope route: %v", err)
	}

	select {
	case <-dialStarted:
	case <-time.After(time.Second):
		connection.CloseNow()
		t.Fatalf("RCI dial did not start: %s", harness.logText())
	}

	connection.CloseNow()

	for _, marker := range []string{
		"connection-process:canceled", "connection-sleep:nil:canceled", "connection-event:nil:canceled",
		"connection-rci:nil:canceled", "connection-handler:nil:canceled",
	} {
		if !harness.waitForLog(marker) {
			t.Errorf("connection scope did not cancel %q: %s", marker, harness.logText())
		}
	}
}

func TestWebSocketTaskEndEndsConnectionScope(t *testing.T) {
	state := lua.NewState()

	defer state.Close()

	binding := New(Config{})
	binding.state = state
	scope := core.NewScope()
	ended := false

	release, accepted := scope.Add(func() { ended = true })

	if !accepted {
		t.Fatal("new connection scope refused a cleanup callback")
	}

	thread, cancel := state.NewThread()
	current := &task{
		thread:       thread,
		threadCancel: cancel,
		kind:         taskWebSocket,
		scope:        scope,
		endScope:     true,
		timers:       make(map[core.Handle]struct{}),
		processes:    make(map[core.Handle]struct{}),
	}
	binding.tasks[thread] = current

	binding.endTask(current, nil, false)
	release()

	if !ended || scope.State() != core.ScopeClosed {
		t.Fatalf("WebSocket task ended with cleanup=%v scope=%v", ended, scope.State())
	}
}

func TestStorageClockRandomAndLifecycleHooks(t *testing.T) {
	startedAt := time.Now()
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
local wall = mndw.time()
local utc = mndw.utc(wall)
local random = mndw.random_bytes(32)
assert(#random == 32)
assert(string.find(utc, "Z", 1, true) ~= nil)
mndw.on_diagnostics(function() return {active = 2, label = "test"} end)
mndw.http("GET", "/storage", function()
  local missing, missingCode = mndw.storage.read("missing")
  assert(missing == nil and missingCode == "not_found")
  assert(mndw.storage.write("state.json", [[{"ok":true}]]))
  local value = mndw.storage.read("state.json")
  local names = mndw.storage.list()
  assert(mndw.storage.remove("state.json"))
  local unavailable, rciCode = mndw.rci.targets()
  return {json = {wall = wall, value = value, name = names[1], rciCode = rciCode, unavailable = unavailable == nil}}
end)
`, nil, nil, func(binding *Binding) {
		storage, err := services.NewStorage(filepath.Join(binding.config.DataDir, "store"))
		if err != nil {
			t.Fatalf("create test storage: %v", err)
		}

		binding.config.Storage = storage
	})
	response, err := harness.client.Get("http://unix/storage")
	if err != nil {
		t.Fatalf("GET storage: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("storage response = %d %q err=%v logs=%s", response.StatusCode, body, err, harness.logText())
	}

	var storageResult map[string]any

	if err := json.Unmarshal(body, &storageResult); err != nil {
		t.Fatalf("decode storage response: %v; body=%s", err, body)
	}

	if storageResult["name"] != "state.json" || storageResult["rciCode"] != "not_permitted" || storageResult["unavailable"] != true || storageResult["value"] != `{"ok":true}` {
		t.Fatalf("storage response fields = %#v", storageResult)
	}

	wall, ok := storageResult["wall"].(float64)

	if !ok || math.Abs(wall-float64(startedAt.Unix())) > 5 {
		t.Fatalf("mndw.time() = %#v, want current Unix time near %d", storageResult["wall"], startedAt.Unix())
	}

	harness.cancel()

	runErr := <-harness.done
	harness.done <- runErr

	diagnostics := harness.binding.Diagnostics()

	if diagnostics == nil || diagnostics.RawGetString("active") != lua.LNumber(2) || diagnostics.RawGetString("label") != lua.LString("test") {
		t.Fatalf("diagnostics hook result = %#v", diagnostics)
	}

}

func TestSuccessfulAsyncServiceCallReturnsRealNilValues(t *testing.T) {
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.http("GET", "/nil-results", function()
  local ok, code, message = mndw.storage.write("nil-results.json", [[{"saved":true}]])
  assert(ok == true)
  assert(code == nil and type(code) == "nil")
  assert(message == nil and type(message) == "nil")
  assert(tostring(code) == "nil" and tostring(message) == "nil")
  assert(mndw.json.encode({code = code, message = message}) == "{}")
  return {body = "ok"}
end)
`, nil, nil, func(binding *Binding) {
		storage, err := services.NewStorage(filepath.Join(binding.config.DataDir, "store"))
		if err != nil {
			t.Fatalf("create test storage: %v", err)
		}

		binding.config.Storage = storage
	})

	response, err := harness.client.Get("http://unix/nil-results")
	if err != nil {
		t.Fatalf("GET nil-results: %v", err)
	}

	body, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()
	if readErr != nil || response.StatusCode != http.StatusOK || string(body) != "ok" {
		t.Fatalf("GET nil-results = %d %q, %v; logs: %s", response.StatusCode, body, readErr, harness.logText())
	}
}

func TestDiagnosticsRouteIncludesLuaHook(t *testing.T) {
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.on_diagnostics(function() return {active = 2, label = "test"} end)
`, nil, nil, nil)

	response, err := harness.client.Get("http://unix/_mndw/diagnostics")
	if err != nil {
		t.Fatalf("GET diagnostics: %v", err)
	}

	defer response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("diagnostics status = %d, want 200", response.StatusCode)
	}

	var result struct {
		Memory map[string]any `json:"memory"`
		Plugin map[string]any `json:"plugin"`
	}

	if err := json.NewDecoder(response.Body).Decode(&result); err != nil {
		t.Fatalf("decode diagnostics: %v", err)
	}

	if heapAlloc, ok := result.Memory["heap_alloc_bytes"].(float64); !ok || heapAlloc <= 0 {
		t.Fatalf("diagnostics memory = %#v, want process memory", result.Memory)
	}

	if result.Plugin["active"] != float64(2) || result.Plugin["label"] != "test" {
		t.Fatalf("plugin diagnostics = %#v, want the Lua hook fields", result.Plugin)
	}
}

func TestDiagnosticsCapsPluginJSON(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.on_diagnostics(function() return {payload = string.rep("x", 70 * 1024)} end)
`, nil)

	response, err := harness.client.Get("http://unix/_mndw/diagnostics")
	if err != nil {
		t.Fatalf("GET diagnostics: %v", err)
	}

	defer response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("diagnostics status = %d, want 200", response.StatusCode)
	}

	var result struct {
		Plugin json.RawMessage `json:"plugin"`
	}

	if err := json.NewDecoder(response.Body).Decode(&result); err != nil {
		t.Fatalf("decode diagnostics: %v", err)
	}

	if string(result.Plugin) != `{"error":"diagnostics too large"}` {
		t.Fatalf("plugin diagnostics = %s, want size-limit error", result.Plugin)
	}
}

func TestWebSocketClosedBeforeHandlerStarts(t *testing.T) {
	harness := startRuntimeWithGuest(t, `
local mndw = require("mndw")
mndw.websocket("/closed-before-handler", {}, function(ws)
  local data, code, reason = ws:receive()
  mndw.log("closed-before-handler:" .. tostring(data) .. ":" .. tostring(code) .. ":" .. tostring(reason))
end)
	`, nil, nil, nil, func(guest core.Guest) core.Guest {
		return closeBeforeOpenedGuest{Guest: guest, route: 1, handle: 99}
	})

	if !harness.waitForLog("closed-before-handler:nil:1006:socket closed") {
		t.Fatalf("handler did not observe the close that preceded it: %s", harness.logText())
	}
}

type closeBeforeOpenedGuest struct {
	core.Guest
	route  int
	handle core.Handle
}

func (guest closeBeforeOpenedGuest) Load(host *core.Host) error {
	if err := guest.Guest.Load(host); err != nil {
		return err
	}

	guest.Guest.Event(core.Event{Kind: core.EventSocketClosed, Handle: guest.handle, CloseCode: 1006})
	guest.Guest.Opened(guest.route, guest.handle)

	return nil
}

func TestShutdownHooksRunAsHostTasks(t *testing.T) {
	pluginScope := core.NewScope()
	var began bool
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.on_shutdown(function(reason)
  assert(reason == "upgrade", "shutdown reason: " .. tostring(reason))
  local ok, code, message = mndw.storage.write("shutdown.json", [[{"saved":true}]])
  assert(ok, tostring(code) .. ":" .. tostring(message))
  mndw.log("shutdown-task-finished")
end)
mndw.http("GET", "/shutdown-task", function() return {body = "ready"} end)
`, nil, nil, func(binding *Binding) {
		binding.config.PluginScope = pluginScope
		storage, err := services.NewStorage(filepath.Join(binding.config.DataDir, "store"))
		if err != nil {
			t.Fatalf("create shutdown storage: %v", err)
		}

		binding.config.Storage = storage
		binding.resumeObserver = func(int, int, bool, bool) {
			if !began {
				began = true

				binding.BeginShutdown(core.ShutdownReasonUpgrade)
			}
		}
	}, func(config *core.Config) { config.PluginScope = pluginScope })
	response, err := harness.client.Get("http://unix/shutdown-task")
	if err != nil {
		t.Fatalf("GET shutdown-task route: %v", err)
	}

	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("shutdown-task status = %d", response.StatusCode)
	}

	select {
	case <-harness.binding.ShutdownDone():
	case <-time.After(time.Second):
		t.Fatalf("shutdown task did not finish: %s", harness.logText())
	}

	value, err := harness.binding.config.Storage.Get("shutdown.json")
	if err != nil || string(value) != `{"saved":true}` {
		t.Fatalf("shutdown hook storage = %q err=%v", value, err)
	}
}

func TestHostServiceGateReturnsNotPermitted(t *testing.T) {
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.http("GET", "/gated-storage", function()
  local value, code, message = mndw.storage.read("allowed.txt")
  if value ~= nil then return {json = {unavailable = false}} end
  return {json = {unavailable = value == nil, code = code, message = message}}
end)
`, nil, nil, func(binding *Binding) {
		storage, err := services.NewStorage(filepath.Join(binding.config.DataDir, "store"))
		if err != nil {
			t.Fatalf("create test storage: %v", err)
		}

		if err := storage.Put("allowed.txt", []byte("secret")); err != nil {
			t.Fatalf("seed test storage: %v", err)
		}

		binding.config.Storage = storage
		binding.config.GateService = func(name string) error {
			if name == services.ServiceStorage {
				return &services.Error{Code: services.CodeNotPermitted, Message: "storage service is not declared"}
			}

			return nil
		}
	})
	response, err := harness.client.Get("http://unix/gated-storage")
	if err != nil {
		t.Fatalf("GET gated storage route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"code":"not_permitted","message":"not_permitted: storage service is not declared","unavailable":true}` {
		t.Fatalf("gated storage response = %d %q err=%v", response.StatusCode, body, err)
	}
}

func TestHostErrorWordsIncludeSpecList(t *testing.T) {
	binding := New(Config{})
	words := []string{
		"bad_request", "unsupported", "not_permitted", "not_found", "permission", "limit", "output_limit",
		"timeout", "canceled", "closed", "busy", "target_unreachable", "internal",
	}

	for _, word := range words {
		values := binding.hostErrorValues(&services.Error{Code: services.Code(word), Message: "test message"})

		if len(values) != 3 || values[0] != lua.LNil || values[1] != lua.LString(word) || values[2] == lua.LNil {
			t.Errorf("host error %q returned %#v", word, values)
		}
	}
}

func TestProcessAndCaptureAdmissionErrorsUseNotPermitted(t *testing.T) {
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.http("GET", "/permit", function()
  local process, processCode, processMessage = mndw.process.start({path = "/bin/echo", args = {"denied"}})
  local capture, captureCode, captureMessage = mndw.process.capture({path = "/bin/echo", args = {"denied"}})
  return {json = {
    process = process == nil and processCode == "not_permitted" and type(processMessage) == "string",
    capture = capture == nil and captureCode == "not_permitted" and type(captureMessage) == "string"
  }}
end)
`, nil, nil, nil, func(config *core.Config) {
		config.ProcessResolve = func(string) (string, error) { return "", errors.New("outside exec grant") }
	})
	response, err := harness.client.Get("http://unix/permit")
	if err != nil {
		t.Fatalf("GET permit route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"capture":true,"process":true}` {
		t.Fatalf("permit response = %d %q err=%v", response.StatusCode, body, err)
	}
}

func TestRCITargetsAndRequestReturnValues(t *testing.T) {
	harness := startRuntimeWith(t, `
local mndw = require("mndw")
mndw.http("GET", "/rci", function()
  local targets = mndw.rci.targets()
  local response = mndw.rci.request({target = "node-1", method = "GET", path = "rci/state"})
  local body = mndw.json.decode(response.body)
  local missing, missingCode, missingMessage = mndw.rci.request({target = "gone", method = "GET", path = "rci/state"})
  return {json = {target = targets[1].name, status = response.status, raw = response.body, answer = body and body.answer, missing = missing == nil and missingCode == "not_found" and type(missingMessage) == "string"}}
end)
`, nil, nil, func(binding *Binding) {
		binding.config.RCI = services.NewRCI(services.RCIConfig{
			PluginID: "test.plugin",
			Timeout:  time.Second,
			Dial: func(context.Context) (net.Conn, error) {
				client, server := net.Pipe()

				go serveTestRCI(server)

				return client, nil
			},
		})
	})
	response, err := harness.client.Get("http://unix/rci")
	if err != nil {
		t.Fatalf("GET RCI: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"answer":"ok","missing":true,"raw":"{\"answer\":\"ok\"}","status":200,"target":"Router"}` {
		t.Fatalf("RCI response = %d %q err=%v logs=%s", response.StatusCode, body, err, harness.logText())
	}
}

func serveTestRCI(connection net.Conn) {
	defer connection.Close()

	decoder := json.NewDecoder(bufio.NewReader(connection))
	var request rcisock.RequestFrame

	if decoder.Decode(&request) != nil || request.Hello == nil {
		return
	}

	if rcisock.WriteFrame(connection, rcisock.ResponseFrame{Hello: &rcisock.ServerHello{Proto: rcisock.ProtocolVersion, OK: true}}) != nil {
		return
	}

	for {
		request = rcisock.RequestFrame{}

		if decoder.Decode(&request) != nil {
			return
		}

		id := request.ID

		if request.Op == "targets" {
			if rcisock.WriteFrame(connection, rcisock.ResponseFrame{ID: &id, Targets: []rcisock.Target{{Identity: "node-1", Name: "Router", MAC: "00:11:22:33:44:55"}}}) != nil {
				return
			}

			continue
		}

		if request.Target == "gone" {
			if rcisock.WriteFrame(connection, rcisock.ResponseFrame{ID: &id, Error: &rcisock.Error{Code: "no-session-for-target", Message: "no session"}}) != nil {
				return
			}

			continue
		}

		if rcisock.WriteFrame(connection, rcisock.ResponseFrame{ID: &id, Status: http.StatusOK, Body: json.RawMessage(`{"answer":"ok"}`)}) != nil {
			return
		}
	}
}

func TestWaitDiscardsUnreadMegabyteOfProcessOutput(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/drain", function()
  local proc = mndw.process.start({path = "/bin/sh", args = {"-c", "yes x | head -c 1000000"}})
  local exit = proc:wait()
  return {json = {code = exit.code}}
end)
`, nil)
	response, err := harness.client.Get("http://unix/drain")
	if err != nil {
		t.Fatalf("GET drain route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"code":0}` {
		t.Fatalf("wait without reading = %d %q err=%v", response.StatusCode, body, err)
	}
}

func TestTimerAndSpawnCallbacksRunAsIndependentTasks(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local ticks = 0
local repeating
local failures = 0
repeating = mndw.every(0.1, function()
  ticks = ticks + 1
  if ticks == 2 then
    repeating:cancel()
    mndw.log("every-two")
  end
end)
mndw.after(0.01, function() mndw.log("after-fired") end)
mndw.every(0.1, function()
  failures = failures + 1
  mndw.log("failing-every-fired")
  error("repeat-callback-boom")
end)
mndw.after(0.15, function() mndw.log("failing-count:" .. failures) end)
mndw.spawn(function()
  mndw.log("spawn-started")
  error("spawn-task-boom")
end)
mndw.http("GET", "/normal-timer", function()
  mndw.spawn(function()
    local ticks = 0
    local normalTimer
    normalTimer = mndw.every(0.1, function()
      ticks = ticks + 1
      if ticks == 2 then
        normalTimer:cancel()
        mndw.log("normal-task-timer-two")
      end
    end)
  end, {scope = "plugin"})
  return {body = "armed"}
end)
mndw.http("GET", "/timer-process", function()
  mndw.spawn(function()
    mndw.after(0.01, function()
      local proc = mndw.process.start({path = "/bin/echo", args = {"timer-start"}})
      local line = proc:read_line()
      mndw.log("timer-process:" .. line)
    end)
  end, {scope = "plugin"})
  return {body = "armed"}
end)
mndw.http("GET", "/request-timer", function()
  mndw.after(0.01, function() mndw.log("request-timer-fired") end)
  mndw.spawn(function()
    mndw.after(0.05, function() mndw.log("request-timer-checkpoint") end)
  end, {scope = "plugin"})
  return {body = "armed"}
end)
`, nil)
	response, err := harness.client.Get("http://unix/timer-process")
	if err != nil {
		t.Fatalf("GET timer process route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != "armed" {
		t.Fatalf("timer process response = %d %q err=%v", response.StatusCode, body, err)
	}

	for _, marker := range []string{"spawn-started", "spawn-task-boom", "after-fired", "every-two", "failing-count:1", "repeat-callback-boom", "timer-process:timer-start"} {
		if !harness.waitForLog(marker) {
			t.Errorf("missing callback log %q; logs: %s", marker, harness.logText())
		}
	}

	response, err = harness.client.Get("http://unix/request-timer")
	if err != nil {
		t.Fatalf("GET request timer route: %v", err)
	}

	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	if !harness.waitForLog("request-timer-checkpoint") {
		t.Fatalf("plugin-scoped timer checkpoint did not run: %s", harness.logText())
	}

	if strings.Contains(harness.logText(), "request-timer-fired") {
		t.Fatalf("request-scoped timer outlived its HTTP task: %s", harness.logText())
	}

	response, err = harness.client.Get("http://unix/normal-timer")
	if err != nil {
		t.Fatalf("GET normal timer route: %v", err)
	}

	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	if !harness.waitForLog("normal-task-timer-two") {
		t.Fatalf("timer created by a normally completed task did not continue: %s", harness.logText())
	}

	if strings.Count(harness.logText(), "every-two") != 1 {
		t.Errorf("repeating timer was not canceled after two firings: %s", harness.logText())
	}

	if strings.Count(harness.logText(), "repeat-callback-boom") != 1 {
		t.Errorf("failing repeating callback was not canceled after its first error: %s", harness.logText())
	}
}

func TestSpawnAndTimerCancelWorkFromLoadAndGuestCoroutine(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local loadTimer = mndw.after(60, function() error("load timer should be canceled") end)
local loadCancel = pcall(function() return loadTimer:cancel() end)
local coroutineTimer = mndw.after(60, function() error("coroutine timer should be canceled") end)
local guest = coroutine.create(function()
  local canceled = coroutineTimer:cancel()
  mndw.spawn(function() mndw.log("spawned-from-guest-coroutine") end)
  return canceled
end)
local resumed, canceled = coroutine.resume(guest)
mndw.http("GET", "/coroutine-api", function()
  return {json = {loadCancel = loadCancel, guestResumed = resumed, guestCanceled = canceled}}
end)
`, nil)

	response, err := harness.client.Get("http://unix/coroutine-api")
	if err != nil {
		t.Fatalf("GET coroutine API route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"guestCanceled":true,"guestResumed":true,"loadCancel":true}` {
		t.Fatalf("coroutine API response = %d %q err=%v", response.StatusCode, body, err)
	}

	if !harness.waitForLog("spawned-from-guest-coroutine") {
		t.Fatalf("spawn from guest coroutine did not run: %s", harness.logText())
	}
}

func TestAPIRejectsOutOfRangeTimerLimits(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local afterOk, afterError = pcall(function() mndw.after(1e300, function() end) end)
local everyOk, everyError = pcall(function() mndw.every(1e300, function() end) end)
mndw.http("GET", "/limits", function()
  return {json = {
    after = not afterOk and string.find(tostring(afterError), "duration bounds", 1, true) ~= nil,
    every = not everyOk and string.find(tostring(everyError), "duration bounds", 1, true) ~= nil
  }}
end)
`, nil)
	response, err := harness.client.Get("http://unix/limits")
	if err != nil {
		t.Fatalf("GET limits route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"after":true,"every":true}` {
		t.Fatalf("limit response = %d %q err=%v", response.StatusCode, body, err)
	}
}

func TestEveryRefusesPeriodBelow100Milliseconds(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local shortOk, shortError = pcall(function() mndw.every(0.099, function() end) end)
local zeroOk, zeroError = pcall(function() mndw.every(0, function() end) end)
local edgeOk = pcall(function() mndw.every(0.1, function() end) end)
local afterOk = pcall(function() mndw.after(0.001, function() end) end)
mndw.http("GET", "/periods", function()
  return {json = {
    shortNamesMinimum = not shortOk and string.find(tostring(shortError), "100 ms", 1, true) ~= nil,
    zeroNamesMinimum = not zeroOk and string.find(tostring(zeroError), "100 ms", 1, true) ~= nil,
    edgeAccepted = edgeOk,
    afterAccepted = afterOk
  }}
end)
`, nil)
	response, err := harness.client.Get("http://unix/periods")
	if err != nil {
		t.Fatalf("GET periods route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK ||
		string(body) != `{"afterAccepted":true,"edgeAccepted":true,"shortNamesMinimum":true,"zeroNamesMinimum":true}` {
		t.Fatalf("period response = %d %q err=%v", response.StatusCode, body, err)
	}
}

func TestPluginTimerCountIsCapped(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/fill", function()
  local timers = {}
  for index = 1, 64 do
    timers[index] = mndw.after(60, function() end)
  end
  local extra, extraCode, extraMessage = mndw.every(0.2, function() end)
  local canceled = timers[1]:cancel()
  local replacement = mndw.after(60, function() end)
  timers[2]:cancel()
  local fired = false
  local short = mndw.after(0.01, function() fired = true end)
  mndw.sleep(0.05)
  local oneShot = mndw.after(60, function() end)
  return {json = {
    refused = extra == nil,
    code = extraCode,
    namesLimit = string.find(tostring(extraMessage), "64", 1, true) ~= nil,
    canceled = canceled,
    replacement = replacement ~= nil,
    oneShotFired = fired,
    oneShotSlot = short ~= nil and oneShot ~= nil
  }}
end)
mndw.http("GET", "/fresh", function()
  return {json = {available = mndw.after(60, function() end) ~= nil}}
end)
`, nil)
	response, err := harness.client.Get("http://unix/fill")
	if err != nil {
		t.Fatalf("GET fill route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	want := `{"canceled":true,"code":"limit","namesLimit":true,"oneShotFired":true,"oneShotSlot":true,"refused":true,"replacement":true}`

	if err != nil || response.StatusCode != http.StatusOK || string(body) != want {
		t.Fatalf("timer cap response = %d %q err=%v, want %s", response.StatusCode, body, err, want)
	}

	response, err = harness.client.Get("http://unix/fresh")
	if err != nil {
		t.Fatalf("GET fresh route: %v", err)
	}

	body, err = io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"available":true}` {
		t.Fatalf("timer scope cleanup response = %d %q err=%v", response.StatusCode, body, err)
	}
}

func TestRouteLimitsAreNotLuaOptions(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local httpOk, httpError = pcall(function()
  mndw.http("POST", "/upload", {max_body_bytes = 32}, function() end)
end)
local socketOk, socketError = pcall(function()
  mndw.websocket("/stream", {max_message_bytes = 4096}, function() end)
end)
mndw.http("GET", "/limits", function()
  return {json = {
    http = not httpOk and string.find(tostring(httpError), "maxBodyBytes in the manifest", 1, true) ~= nil,
    socket = not socketOk and string.find(tostring(socketError), "maxMessageBytes in the manifest", 1, true) ~= nil
  }}
end)
`, nil)
	response, err := harness.client.Get("http://unix/limits")
	if err != nil {
		t.Fatalf("GET limits route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"http":true,"socket":true}` {
		t.Fatalf("limit response = %d %q err=%v", response.StatusCode, body, err)
	}
}

func TestEverySkipsTicksWhileItsCallbackIsSuspended(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local ticks = 0
local repeating
local waitingProcess
mndw.http("GET", "/start-every", function()
  mndw.spawn(function()
    repeating = mndw.every(0.1, function()
      ticks = ticks + 1
      if ticks == 1 then
        waitingProcess = mndw.process.start({path = "/bin/sleep", args = {"30"}})
        mndw.log("every-first-waiting")
        waitingProcess:wait()
      elseif ticks == 2 then
        repeating:cancel()
        mndw.log("every-second-fired")
      end
    end)
    mndw.after(0.15, function() mndw.log("every-checkpoint") end)
  end, {scope = "plugin"})
  return {body = "started"}
end)
mndw.http("GET", "/every-state", function() return {json = {ticks = ticks}} end)
mndw.http("GET", "/release-every", function()
  assert(waitingProcess:kill())
  return {body = "released"}
end)
`, nil)

	response, err := harness.client.Get("http://unix/start-every")
	if err != nil {
		t.Fatalf("start repeating timer: %v", err)
	}

	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("start timer status = %d", response.StatusCode)
	}

	if !harness.waitForLog("every-first-waiting") || !harness.waitForLog("every-checkpoint") {
		t.Fatalf("timer callbacks did not reach checkpoint: %s", harness.logText())
	}

	response, err = harness.client.Get("http://unix/every-state")
	if err != nil {
		t.Fatalf("GET timer state while callback waits: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"ticks":1}` {
		t.Fatalf("ticks while callback waits = %d %q err=%v, want one", response.StatusCode, body, err)
	}

	response, err = harness.client.Get("http://unix/release-every")
	if err != nil {
		t.Fatalf("release repeating callback: %v", err)
	}

	_ = response.Body.Close()

	if response.StatusCode != http.StatusOK || !harness.waitForLog("every-second-fired") {
		t.Fatalf("second callback did not fire after release: status=%d logs=%s", response.StatusCode, harness.logText())
	}

	response, err = harness.client.Get("http://unix/every-state")
	if err != nil {
		t.Fatalf("GET timer state after release: %v", err)
	}

	body, err = io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"ticks":2}` {
		t.Fatalf("ticks after callback release = %d %q err=%v, want two", response.StatusCode, body, err)
	}
}

func TestSuspendedHTTPHandlerDoesNotBlockAnotherRequest(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local waitingProcess
mndw.http("GET", "/slow", function()
  waitingProcess = mndw.process.start({path = "/bin/sleep", args = {"30"}})
  mndw.log("slow-waiting")
  waitingProcess:wait()
  return {body = "done"}
end)
mndw.http("GET", "/fast", function() return {body = "fast"} end)
mndw.http("GET", "/release", function()
  assert(waitingProcess:kill())
  return {body = "released"}
end)
`, nil)

	slowDone := make(chan struct{})
	var slowResponse *http.Response
	var slowError error

	go func() {
		slowResponse, slowError = harness.client.Get("http://unix/slow")

		close(slowDone)
	}()

	if !harness.waitForLog("slow-waiting") {
		t.Fatalf("slow handler did not start: %s", harness.logText())
	}

	fastResponse, err := harness.client.Get("http://unix/fast")
	if err != nil {
		t.Fatalf("GET fast while slow waits: %v", err)
	}

	fastBody, err := io.ReadAll(fastResponse.Body)
	_ = fastResponse.Body.Close()

	if err != nil || fastResponse.StatusCode != http.StatusOK || string(fastBody) != "fast" {
		t.Fatalf("fast response = %d %q err=%v", fastResponse.StatusCode, fastBody, err)
	}

	select {
	case <-slowDone:
		t.Fatalf("slow handler finished before the concurrent request")
	default:
	}

	releaseResponse, err := harness.client.Get("http://unix/release")
	if err != nil {
		t.Fatalf("GET release while slow waits: %v", err)
	}

	releaseBody, err := io.ReadAll(releaseResponse.Body)
	_ = releaseResponse.Body.Close()

	if err != nil || releaseResponse.StatusCode != http.StatusOK || string(releaseBody) != "released" {
		t.Fatalf("release response = %d %q err=%v", releaseResponse.StatusCode, releaseBody, err)
	}

	select {
	case <-slowDone:
	case <-time.After(time.Second):
		t.Fatal("slow handler did not finish")
	}

	if slowError != nil {
		t.Fatalf("GET slow: %v", slowError)
	}

	slowBody, err := io.ReadAll(slowResponse.Body)
	_ = slowResponse.Body.Close()

	if err != nil || slowResponse.StatusCode != http.StatusOK || string(slowBody) != "done" {
		t.Fatalf("slow response = %d %q err=%v", slowResponse.StatusCode, slowBody, err)
	}
}

func TestLegalBlockingCallsResumeAcrossLuaFrames(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local module_receive = require("helper")
local spawnedProcess
mndw.http("GET", "/release-spawn", function()
  assert(spawnedProcess:kill())
  return {body = "released"}
end)
mndw.websocket("/legal", {}, function(ws)
  local mode = ws:receive()
  local function receive() return ws:receive() end
  local data, kind
  if mode == "plain" then
    data, kind = ws:receive()
  elseif mode == "three deep" then
    local function level3() return receive() end
    local function level2() return level3() end
    local function level1() return level2() end
    data, kind = level1()
  elseif mode == "return call" then
    local function direct() return ws:receive() end
    data, kind = direct()
  elseif mode == "tail call" then
    local function leaf() return receive() end
    local function caller() return leaf() end
    data, kind = caller()
  elseif mode == "after pcall" then
    pcall(function() return "done" end)
    data, kind = receive()
  elseif mode == "numeric for" then
    for index = 1, 1 do data, kind = receive() end
  elseif mode == "ipairs body" then
    for _, value in ipairs({"one"}) do data, kind = receive() end
  elseif mode == "pairs body" then
    for key, value in pairs({only = "one"}) do data, kind = receive() end
  elseif mode == "call metamethod" then
    local callable = setmetatable({}, {__call = function() return receive() end})
    data, kind = callable()
  elseif mode == "required module" then
    data, kind = module_receive(ws)
  elseif mode == "own coroutine" then
    local co = coroutine.create(function()
      coroutine.yield("inner-yield")
      return "inner-return"
    end)
    local first, yielded = coroutine.resume(co)
    local second, returned = coroutine.resume(co)
    assert(first and yielded == "inner-yield" and second and returned == "inner-return")
    data, kind = receive()
  elseif mode == "spawn shim" then
    spawnedProcess = mndw.process.start({path = "/bin/sh", args = {"-c", "printf 'ready\\n'; exec /bin/sleep 30"}})
    mndw.spawn(ws.receive, ws)
    local ready = spawnedProcess:read_line()
    assert(ws:send("spawn:" .. ready))
    spawnedProcess:read_line()
    return
  end
  assert(ws:send(mode .. ":" .. kind .. ":" .. data))
  ws:receive()
end)
`, map[string]string{
		"helper.lua": `return function(ws) return ws:receive() end`,
	})

	cases := []struct {
		mode    string
		payload string
	}{
		{mode: "plain", payload: "a"},
		{mode: "three deep", payload: "b"},
		{mode: "return call", payload: "c"},
		{mode: "tail call", payload: "d"},
		{mode: "after pcall", payload: "e"},
		{mode: "numeric for", payload: "f"},
		{mode: "ipairs body", payload: "g"},
		{mode: "pairs body", payload: "h"},
		{mode: "call metamethod", payload: "i"},
		{mode: "required module", payload: "j"},
		{mode: "own coroutine", payload: "k"},
	}

	for _, test := range cases {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		connection, _, err := websocket.Dial(ctx, "ws://unix/legal", &websocket.DialOptions{HTTPClient: harness.client})
		if err != nil {
			cancel()
			t.Fatalf("dial %s: %v", test.mode, err)
		}

		if err := connection.Write(ctx, websocket.MessageText, []byte(test.mode)); err != nil {
			cancel()
			t.Fatalf("write %s mode: %v", test.mode, err)
		}

		if err := connection.Write(ctx, websocket.MessageText, []byte(test.payload)); err != nil {
			cancel()
			t.Fatalf("write %s payload: %v", test.mode, err)
		}

		kind, data, err := connection.Read(ctx)
		want := test.mode + ":text:" + test.payload

		if err != nil || kind != websocket.MessageText || string(data) != want {
			cancel()
			t.Fatalf("%s result = %q %q err=%v, want %q", test.mode, kind, data, err, want)
		}

		if err := connection.Write(ctx, websocket.MessageText, []byte("done")); err != nil {
			cancel()
			t.Fatalf("finish %s: %v", test.mode, err)
		}

		_, _, err = connection.Read(ctx)
		if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
			cancel()
			t.Fatalf("%s close = %v, want 1000", test.mode, err)
		}

		cancel()
		connection.CloseNow()
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://unix/legal", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		t.Fatalf("dial spawn shim: %v", err)
	}

	defer connection.CloseNow()

	if err := connection.Write(ctx, websocket.MessageText, []byte("spawn shim")); err != nil {
		t.Fatalf("write spawn mode: %v", err)
	}

	kind, data, err := connection.Read(ctx)
	if err != nil || kind != websocket.MessageText || string(data) != "spawn:ready" {
		t.Fatalf("spawn shim result = %q %q err=%v", kind, data, err)
	}

	if err := connection.Write(ctx, websocket.MessageText, []byte("spawn payload")); err != nil {
		t.Fatalf("write spawn payload: %v", err)
	}

	releaseResponse, err := harness.client.Get("http://unix/release-spawn")
	if err != nil {
		t.Fatalf("release spawned receive: %v", err)
	}

	releaseBody, err := io.ReadAll(releaseResponse.Body)
	_ = releaseResponse.Body.Close()

	if err != nil || releaseResponse.StatusCode != http.StatusOK || string(releaseBody) != "released" {
		t.Fatalf("spawn release response = %d %q err=%v", releaseResponse.StatusCode, releaseBody, err)
	}

	_, _, err = connection.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
		t.Fatalf("spawn shim close = %v, want 1000", err)
	}
}

func TestTaskErrorCancelsOwnedTimerAndKillsOwnedProcess(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "pid")

	t.Setenv("TASK162_PID_FILE", pidFile)

	harness := startRuntime(t, `
local mndw = require("mndw")
local ownedTimer
local ownedProcess
mndw.http("GET", "/fail-cleanup", function()
  ownedProcess = mndw.process.start({path = "/bin/sh", args = {"-c", "echo $$ > \"$TASK162_PID_FILE\"; echo started; exec sleep 10"}})
  assert(ownedProcess:read_line() == "started")
  ownedTimer = mndw.every(0.1, function() mndw.log("owned-timer-fired") end)
  error("cleanup-failure")
end)
mndw.http("GET", "/cleanup-state", function()
  return {json = {timerStillActive = ownedTimer:cancel(), processStillRunning = ownedProcess:kill()}}
end)
`, nil)

	harness.transport.CloseIdleConnections()

	baselinePipes, err := countOpenPipeDescriptors()
	if err != nil {
		t.Skipf("cannot inspect process file descriptors: %v", err)
	}

	response, err := harness.client.Get("http://unix/fail-cleanup")
	if err != nil {
		t.Fatalf("GET failing route: %v", err)
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusInternalServerError || string(body) != `{"error":"internal error"}` {
		t.Fatalf("failure response = %d %q err=%v", response.StatusCode, body, err)
	}

	if !harness.waitForLog("cleanup-failure") {
		t.Fatalf("cleanup task error was not logged: %s", harness.logText())
	}

	pid, err := waitForPIDFile(pidFile)
	if err != nil {
		t.Fatalf("read child pid: %v", err)
	}

	if !waitForProcessExit(t, pid) {
		t.Fatalf("task-owned child %d stayed alive after task error", pid)
	}

	if strings.Contains(harness.logText(), "owned-timer-fired") {
		t.Fatalf("task-owned timer fired after task error: %s", harness.logText())
	}

	harness.transport.CloseIdleConnections()

	if !waitForPipeCountAtMost(baselinePipes, time.Second) {
		currentPipes, _ := countOpenPipeDescriptors()

		t.Fatalf("task-owned process left pipe descriptors open: baseline=%d current=%d", baselinePipes, currentPipes)
	}

	response, err = harness.client.Get("http://unix/cleanup-state")
	if err != nil {
		t.Fatalf("GET cleanup state: %v", err)
	}

	body, err = io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"processStillRunning":false,"timerStillActive":false}` {
		t.Fatalf("cleanup state = %d %q err=%v", response.StatusCode, body, err)
	}
}

func waitForPIDFile(path string) (int, error) {
	deadline := time.NewTimer(time.Second)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		data, err := os.ReadFile(path)
		if err == nil {
			return strconv.Atoi(strings.TrimSpace(string(data)))
		}

		select {
		case <-deadline.C:
			return 0, err
		case <-ticker.C:
		}
	}
}

func countOpenPipeDescriptors() (int, error) {
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		return 0, err
	}

	count := 0

	for _, entry := range entries {
		target, err := os.Readlink(filepath.Join("/proc/self/fd", entry.Name()))
		if err != nil {
			continue
		}

		if strings.HasPrefix(target, "pipe:[") {
			count++
		}
	}

	return count, nil
}

func waitForPipeCountAtMost(limit int, timeout time.Duration) bool {
	deadline := time.NewTimer(timeout)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		count, err := countOpenPipeDescriptors()
		if err != nil {
			return false
		}

		if count <= limit {
			return true
		}

		select {
		case <-deadline.C:
			return false
		case <-ticker.C:
		}
	}
}
