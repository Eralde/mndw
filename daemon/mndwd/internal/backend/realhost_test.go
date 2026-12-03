//go:build realhost && (darwin || linux)

package backend

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"mndwd/internal/pluginhost/run"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// The tests of this file start the real host: the test binary is the host executable. A start of the form
// `<test binary> backend host --lua <script>` is dispatched by TestMain to run.Main (see invariants_test.go), so the
// ordinary suite does not link the host. P3.5 and P4.4 add their real-host tests here.
func init() {
	hostMain = run.Main
}

// `...` is the script's own arguments and exists only in the main chunk; a handler is a plain function, so the
// chunk keeps them in a local first.
const luaStateScript = `local mndw = require("mndw")
local script_args = { ... }

mndw.http("GET", "/state", function()
  return { status = 200, json = { served = "lua", args = script_args } }
end)
`

const luaStateManifest = `{"manifestVersion":1,"name":"luasvc","version":"1.0.0","type":"page","label":"Lua","entry":"index.js","route":"/luasvc","backend":{"kind":"service","protocolVersion":1,"runtime":"lua","hostApi":1,"command":"backend/main.lua","routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}}`

func TestSupervisorStartsLuaHostAndServesRoute(t *testing.T) {
	root := t.TempDir()
	userDir := filepath.Join(root, "plugins")
	pluginDir := filepath.Join(userDir, "luasvc")

	if err := os.MkdirAll(filepath.Join(pluginDir, "backend"), 0o700); err != nil {
		t.Fatal(err)
	}

	// The script is not executable: the daemon never runs it, the host reads it.
	if err := os.WriteFile(filepath.Join(pluginDir, "backend", "main.lua"), []byte(luaStateScript), 0o600); err != nil {
		t.Fatal(err)
	}

	store, err := state.Open(filepath.Join(root, "state.json"))
	if err != nil {
		t.Fatal(err)
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["luasvc"] = &state.Plugin{Name: "luasvc", Source: state.SourceUpload, Version: "1.0.0", Type: "page", Label: "Lua", Approval: state.ApprovalApproved, Enabled: true, Manifest: []byte(luaStateManifest)}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	reg := registry.NewWithLogger(store, userDir, "", backendTestLogger())
	plugin, ok := reg.Resolve("luasvc")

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

	defer func() { _ = runtime.Shutdown(context.Background()) }()

	runtime.Reconcile(context.Background(), []*registry.Plugin{plugin})
	waitForServiceState(t, runtime, "luasvc", StateReady, 15*time.Second)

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
