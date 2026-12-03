package luabind

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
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
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/runner"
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

func startRuntime(t *testing.T, source string, files map[string]string, args ...string) *runtimeHarness {
	return startRuntimeWith(t, source, files, args, nil)
}

func startRuntimeWith(t *testing.T, source string, files map[string]string, args []string, configure func(*Binding), configureHost ...func(*core.Config)) *runtimeHarness {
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

	go func() {
		harness.done <- core.Run(ctx, hostConfig, harness.binding)
	}()

	harness.transport = &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 100 * time.Millisecond}).DialContext(ctx, "unix", harness.socket)
		},
	}
	harness.client = &http.Client{Transport: harness.transport, Timeout: 2 * time.Second}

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

func TestConcurrentWebSocketReceiveReturnsUnavailableReason(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.websocket("/concurrent-receive", {}, function(ws)
  mndw.spawn(function()
    local data, reason = ws:receive()
    assert(data == nil and reason == "socket is closed or already receiving")
    mndw.log("second-receive:" .. reason)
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

	if !harness.waitForLog("second-receive:socket is closed or already receiving") {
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
  local function blocked() return ws:receive() end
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
  end
end)
`, nil)

	cases := []string{"pcall", "xpcall", "sort", "gsub", "tail helper", "iterator method", "iterator closure", "index", "add", "equal", "script coroutine", "resume host task"}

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
  local closed, reason, extra_closed = ws:receive()
  assert(closed == nil and type(reason) == "string" and extra_closed == nil)
  mndw.log("short-close:" .. tostring(closed) .. ":" .. type(reason) .. ":" .. tostring(extra_closed))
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

	if !harness.waitForLog("short-close:nil:string:nil") {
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

	want := `{"badDecode":true,"cached":true,"duplicate":2,"encoded":"{\"empty\":{},\"list\":[1,2],\"marked\":[]}","invalidNameRefused":true,"mixedRefused":true,"moduleRuns":1,"nanRefused":true,"nestedNameRefused":true,"null":true,"numberTypes":true,"retainedBaseFunctions":true,"rulesValue":7,"safe":true}`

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

func TestProcessStartReadWaitKillAndErrors(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
mndw.http("GET", "/process", function()
  local startOk, proc = pcall(mndw.process.start, {path = "/bin/sh", args = {"-c", "printf 'one\\ntwo\\n'; printf 'captured stderr\\n' >&2"}})
  local first = proc:read_line()
  local second = proc:read_line()
  local eof = proc:read_line()
  local exit = proc:wait()
  local secondWait, secondWaitError = proc:wait()
  local killed = mndw.process.start({path = "/bin/sleep", args = {"10"}})
  local killSent = killed:kill()
  local killedExit = killed:wait()
  local missing, message = mndw.process.start({path = "/lua-task-162-missing-program"})
  return {json = {
    pcallStart = startOk,
    first = first,
    second = second,
    endIsNil = eof == nil,
    exitCode = exit.code,
    stderr = exit.stderr,
    secondWaitUnavailable = secondWait == nil and secondWaitError == "process is unavailable",
    killSent = killSent,
    signal = killedExit.signal,
    missing = missing == nil and type(message) == "string"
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
		t.Fatalf("process response status=%d err=%v body=%s", response.StatusCode, err, body)
	}

	want := `{"endIsNil":true,"exitCode":0,"first":"one","killSent":true,"missing":true,"pcallStart":true,"second":"two","secondWaitUnavailable":true,"signal":9,"stderr":"captured stderr\n"}`

	if string(body) != want {
		t.Fatalf("process result = %s, want %s", body, want)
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
repeating = mndw.every(0.01, function()
  ticks = ticks + 1
  if ticks == 2 then
    repeating:cancel()
    mndw.log("every-two")
  end
end)
mndw.after(0.01, function() mndw.log("after-fired") end)
mndw.every(0.01, function()
  failures = failures + 1
  mndw.log("failing-every-fired")
  error("repeat-callback-boom")
end)
mndw.after(0.06, function() mndw.log("failing-count:" .. failures) end)
mndw.spawn(function()
  mndw.log("spawn-started")
  error("spawn-task-boom")
end)
mndw.http("GET", "/normal-timer", function()
  local ticks = 0
  local normalTimer
  normalTimer = mndw.every(0.01, function()
    ticks = ticks + 1
    if ticks == 2 then
      normalTimer:cancel()
      mndw.log("normal-task-timer-two")
    end
  end)
  return {body = "armed"}
end)
mndw.http("GET", "/timer-process", function()
  mndw.after(0.01, function()
    local proc = mndw.process.start({path = "/bin/echo", args = {"timer-start"}})
    local line = proc:read_line()
    mndw.log("timer-process:" .. line)
  end)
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

func TestAPIRejectsOutOfRangeTimerAndWebSocketLimits(t *testing.T) {
	harness := startRuntime(t, `
local mndw = require("mndw")
local fractionOk, fractionError = pcall(function()
  mndw.websocket("/fraction", {max_message_bytes = 0.5}, function() end)
end)
local overLimitOk, overLimitError = pcall(function()
  mndw.websocket("/over-limit", {max_message_bytes = 4194305}, function() end)
end)
local sixteenMiBOk = pcall(function()
  mndw.websocket("/sixteen-mib", {max_message_bytes = 16777216}, function() end)
end)
local fourMiBOk = pcall(function()
  mndw.websocket("/four-mib", {max_message_bytes = 4194304}, function() end)
end)
local afterOk, afterError = pcall(function() mndw.after(1e300, function() end) end)
local everyOk, everyError = pcall(function() mndw.every(1e300, function() end) end)
mndw.http("GET", "/limits", function()
  return {json = {
    fraction = not fractionOk and string.find(tostring(fractionError), "integer from 1 to 4194304", 1, true) ~= nil,
    fourMiB = fourMiBOk,
    overLimit = not overLimitOk and string.find(tostring(overLimitError), "integer from 1 to 4194304", 1, true) ~= nil,
    sixteenMiB = not sixteenMiBOk,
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

	if err != nil || response.StatusCode != http.StatusOK || string(body) != `{"after":true,"every":true,"fourMiB":true,"fraction":true,"overLimit":true,"sixteenMiB":true}` {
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
  repeating = mndw.every(0.01, function()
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
  mndw.after(0.08, function() mndw.log("every-checkpoint") end)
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
  ownedTimer = mndw.every(0.01, function() mndw.log("owned-timer-fired") end)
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
