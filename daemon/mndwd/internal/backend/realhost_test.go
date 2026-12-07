//go:build realhost && (darwin || linux)

package backend

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"

	"mndwd/internal/pluginhost/run"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// The tests of this file start the real host: the test binary is the host executable. A start of the form
// `<test binary> backend host --lua <script>` is dispatched by TestMain to run.Main (see invariants_test.go), so the
// ordinary suite does not link the host. P3.5 and P4.4 add their real-host tests here.
//
// The shared host is dispatched the same way, to run.SharedMain. The panic row needs a shared host that panics before
// its hello: a test starts the binary with MNDW_TEST_SHARED_HOST_PANIC=1, and this wrapper, which exists only in the
// test binary, panics then. No production code has such a hook.
func init() {
	hostMain = run.Main
	sharedHostMain = func(args []string) int {
		if os.Getenv(sharedHostPanicEnv) == "1" {
			panic("test shared host: panic before hello")
		}

		return run.SharedMain(args)
	}
}

// sharedHostPanicEnv makes the test binary's shared-host dispatch panic.
const sharedHostPanicEnv = "MNDW_TEST_SHARED_HOST_PANIC"

// `...` is the script's own arguments and exists only in the main chunk; a handler is a plain function, so the
// chunk keeps them in a local first.
const luaStateScript = `local mndw = require("mndw")
local script_args = { ... }

mndw.http("GET", "/state", function()
  return { status = 200, json = { served = "lua", args = script_args } }
end)
`

const luaStateManifest = `{"manifestVersion":1,"name":"luasvc","version":"1.0.0","type":"page","label":"Lua","entry":"index.js","route":"/luasvc","backend":{"kind":"service","protocolVersion":1,"runtime":"embedded-lua","command":"backend/main.lua","routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}}`

// luaPlugin is a Lua plugin installed under the user's plugin directory.
type luaPlugin struct {
	name     string
	script   string
	manifest string
}

// startLuaPlugin installs the plugin, starts the real host through the supervisor and waits until it is ready. The
// script is not executable: the daemon never runs it, the host reads it.
func startLuaPlugin(t *testing.T, plugin luaPlugin) (*Runtime, *registry.Registry) {
	t.Helper()

	root := t.TempDir()
	userDir := filepath.Join(root, "plugins")
	pluginDir := filepath.Join(userDir, plugin.name)

	if err := os.MkdirAll(filepath.Join(pluginDir, "backend"), 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(pluginDir, "backend", "main.lua"), []byte(plugin.script), 0o600); err != nil {
		t.Fatal(err)
	}

	store, err := state.Open(filepath.Join(root, "state.json"))
	if err != nil {
		t.Fatal(err)
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins[plugin.name] = &state.Plugin{Name: plugin.name, Source: state.SourceUpload, Version: "1.0.0", Type: "page", Label: "Lua", Approval: state.ApprovalApproved, Enabled: true, Manifest: []byte(plugin.manifest)}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	reg := registry.NewWithLogger(store, userDir, "", backendTestLogger())
	resolved, ok := reg.Resolve(plugin.name)

	if !ok {
		t.Fatal("the Lua plugin did not resolve")
	}

	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot:    filepath.Join(root, "plugin-runtime"),
		PluginDataRoot: filepath.Join(root, "plugin-data"),
		Limits:         Limits{MaxConcurrentExecTotal: 1, MaxConcurrentExecPerPlugin: 1, MaxSupervisedServices: 1},
		HostExecutable: self,
		Supervisor:     SupervisorConfig{ReadinessTimeout: 10 * time.Second, StopTimeout: 5 * time.Second, FinalReapTimeout: time.Second},
	})

	t.Cleanup(func() { _ = runtime.Shutdown(context.Background()) })

	runtime.Reconcile(context.Background(), []*registry.Plugin{resolved})
	waitForServiceState(t, runtime, plugin.name, StateReady, 15*time.Second)

	return runtime, reg
}

func TestSupervisorStartsLuaHostAndServesRoute(t *testing.T) {
	runtime, reg := startLuaPlugin(t, luaPlugin{name: "luasvc", script: luaStateScript, manifest: luaStateManifest})
	mux := http.NewServeMux()

	NewGateway(GatewayConfig{MaxRequestBytes: 1024, ServiceHTTPTimeout: 5 * time.Second}, reg, nil, runtime, backendTestLogger()).Register(mux)

	recorder := httptest.NewRecorder()

	mux.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/plugins/luasvc/state", nil))

	if recorder.Code != http.StatusOK {
		t.Fatalf("response = %d %q", recorder.Code, recorder.Body.String())
	}

	var body struct {
		Served string `json:"served"`
	}

	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil || body.Served != "lua" {
		t.Fatalf("response body = %q (decode error %v), want the Lua handler's answer", recorder.Body.String(), err)
	}
}

// closeCodesScript has three WebSocket routes: /flood sends until the host's queue refuses a message (the host closes
// with 1013; it gives up after 4096 sends, 256 MiB, and says so), /small caps a message at 1 KiB (1009 for a bigger one), and /hold waits for its close. The hold handler
// and the shutdown hook log a marker each, so the test can read the order of the host's TERM sequence from the
// plugin's stderr.
const closeCodesScript = `local mndw = require("mndw")

mndw.on_shutdown(function() mndw.log("order:shutdown") end)

mndw.websocket("/flood", {}, function(ws)
  local chunk = string.rep("x", 65536)
  local refused = false
  for _ = 1, 4096 do
    if not ws:send(chunk) then
      refused = true
      break
    end
  end
  mndw.log(refused and "order:flood:refused" or "order:flood:never-refused")
  ws:receive()
end)

mndw.websocket("/small", { max_message_bytes = 1024 }, function(ws)
  repeat local data = ws:receive() until data == nil
end)

mndw.websocket("/hold", {}, function(ws)
  local data, code = ws:receive()
  while data do data, code = ws:receive() end
  mndw.log("order:close:" .. tostring(code))
end)
`

const closeCodesManifest = `{"manifestVersion":1,"name":"closecodes","version":"1.0.0","type":"page","label":"Close codes","entry":"index.js","route":"/closecodes","backend":{"kind":"service","protocolVersion":1,"runtime":"embedded-lua","command":"backend/main.lua","routes":[{"id":"flood","transport":"websocket","path":"flood"},{"id":"small","transport":"websocket","path":"small"},{"id":"hold","transport":"websocket","path":"hold"}]}}`

// waitForStderrLine polls the plugin's recent stderr every 10 ms until a line holds marker, and returns that snapshot.
func waitForStderrLine(t *testing.T, runtime *Runtime, pluginID, marker string) []string {
	t.Helper()

	deadline := time.Now().Add(10 * time.Second)

	for time.Now().Before(deadline) {
		lines := runtime.Status(pluginID).RecentStderr

		if slices.ContainsFunc(lines, func(line string) bool { return strings.Contains(line, marker) }) {
			return lines
		}

		time.Sleep(10 * time.Millisecond)
	}

	t.Fatalf("the plugin's stderr never held %q: %q", marker, runtime.Status(pluginID).RecentStderr)

	return nil
}

// TestHostCloseCodesReachBrowserThroughGateway checks that the host's own close codes reach a browser through the
// gateway's pass-through; see contracts/hostproto/PROTOCOL.md#close-codes-and-stream-endings: 1013 for a full queue,
// 1009 for an oversize message while the browser is still sending (the gateway copies in 8 KiB pieces, so the close
// arrives mid-message), and 1012 on TERM sent to the host's pid directly. A stop through the supervisor would give the
// browser the daemon's own 1012 and prove nothing about the host.
func TestHostCloseCodesReachBrowserThroughGateway(t *testing.T) {
	runtime, reg := startLuaPlugin(t, luaPlugin{name: "closecodes", script: closeCodesScript, manifest: closeCodesManifest})
	mux := http.NewServeMux()

	NewGateway(GatewayConfig{ServiceHTTPTimeout: 5 * time.Second}, reg, nil, runtime, backendTestLogger()).Register(mux)

	front := httptest.NewServer(mux)

	defer front.Close()

	dial := func(t *testing.T, ctx context.Context, route string) *websocket.Conn {
		t.Helper()

		connection, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(front.URL, "http")+"/ws/plugins/closecodes/"+route, nil)
		if err != nil {
			t.Fatalf("dial %s: %v", route, err)
		}

		return connection
	}

	t.Run("full queue is 1013", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)

		defer cancel()

		connection := dial(t, ctx, "flood")

		defer connection.CloseNow()

		// The browser reads nothing until the script has stopped, so the buffers and the host's queue fill and the
		// host refuses a send, however large the buffers are. It then drops what is still queued and queues the close:
		// the browser sees what was already written, then the code.
		lines := waitForStderrLine(t, runtime, "closecodes", "order:flood:")

		if slices.ContainsFunc(lines, func(line string) bool { return strings.Contains(line, "order:flood:never-refused") }) {
			t.Fatal("the host accepted 4096 sends of 64 KiB without refusing one")
		}

		connection.SetReadLimit(1 << 20)

		var err error

		for err == nil {
			_, _, err = connection.Read(ctx)
		}

		if got := websocket.CloseStatus(err); got != websocket.StatusTryAgainLater {
			t.Fatalf("close status = %d (%v), want 1013", got, err)
		}
	})

	t.Run("oversize message while sending is 1009", func(t *testing.T) {
		// The close arrives in milliseconds; a short bound makes a host that never closes fail fast.
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)

		defer cancel()

		connection := dial(t, ctx, "small")

		defer connection.CloseNow()

		// The message stays open: its writer is not closed before the browser reads, so the browser has not finished
		// the message when the host's 1009 arrives, and the host (cap 1 KiB) can only have closed in the middle of it.
		// The gateway drains what the browser still sends during the close handshake, so a finished Write would prove
		// nothing about when the close came.
		writer, err := connection.Writer(ctx, websocket.MessageBinary)
		if err != nil {
			t.Fatalf("open the message: %v", err)
		}

		if _, err := writer.Write(make([]byte, 1<<20)); err != nil {
			t.Fatalf("write the first part of the message: %v", err)
		}

		_, _, err = connection.Read(ctx)

		if got := websocket.CloseStatus(err); got != websocket.StatusMessageTooBig {
			t.Fatalf("close status = %d (%v), want 1009", got, err)
		}
	})

	t.Run("TERM to the host is 1012, and every close comes before shutdown", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)

		defer cancel()

		connection := dial(t, ctx, "hold")

		defer connection.CloseNow()

		runtime.supervisor.mu.Lock()

		record := runtime.supervisor.serviceRecordLocked("closecodes")
		process := record.service.process()

		runtime.supervisor.unlock()

		if process == nil {
			t.Fatal("the plugin has no host process")
		}

		if err := syscall.Kill(process.handle.Pid(), syscall.SIGTERM); err != nil {
			t.Fatalf("send TERM to the host: %v", err)
		}

		_, _, err := connection.Read(ctx)

		if got := websocket.CloseStatus(err); got != websocket.StatusServiceRestart {
			t.Fatalf("close status = %d (%v), want 1012", got, err)
		}

		// The host's stderr has the guest's two markers. A restart replaces the ring, so poll for the shutdown
		// marker and read the order from the same snapshot.
		lines := waitForStderrLine(t, runtime, "closecodes", "order:shutdown")

		closeAt := slices.IndexFunc(lines, func(line string) bool { return strings.Contains(line, "order:close:1012") })
		shutdownAt := slices.IndexFunc(lines, func(line string) bool { return strings.Contains(line, "order:shutdown") })

		if closeAt < 0 || shutdownAt < 0 || closeAt > shutdownAt {
			t.Fatalf("stderr = %q, want the 1012 close of the connection before the shutdown hook", lines)
		}
	})
}
