package main

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"mndwd/internal/authz"
	"mndwd/internal/backend"
	"mndwd/internal/manifest"
	"mndwd/internal/mgmt"
	"mndwd/internal/palette"
	"mndwd/internal/rcisession"
	"mndwd/internal/rcisession/coordinator"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// The sequence from dev_3811 and every other poke that used to strand a disabled plugin: plugin A is disabled, then
// something else makes the daemon reconcile its backends, then A is enabled again. The real registry, RCI session
// coordinator with the production poke (reconcileBackends), backend runtime and management handlers over HTTP; only
// the service child is the test helper.
func TestDisabledPluginEnablesAfterAnotherPluginIsToggled(t *testing.T) {
	if !unixSocketAvailable(t) {
		return
	}

	const nim, lua = "traceroute-widget-nim", "traceroute-widget-lua"

	for _, testCase := range []struct {
		name    string
		plugins []integrationPlugin
		first   string
		other   func(t *testing.T, fixture *toggleFixture)
	}{
		{
			name:    "nim disabled first, then lua disabled and enabled",
			plugins: []integrationPlugin{{name: nim}, {name: lua}},
			first:   nim,
			other: func(t *testing.T, fixture *toggleFixture) {
				fixture.mustPost(t, "disable", lua)
				fixture.mustPost(t, "enable", lua)
			},
		},
		{
			name:    "lua disabled first, then nim disabled and enabled",
			plugins: []integrationPlugin{{name: nim}, {name: lua}},
			first:   lua,
			other: func(t *testing.T, fixture *toggleFixture) {
				fixture.mustPost(t, "disable", nim)
				fixture.mustPost(t, "enable", nim)
			},
		},
		{
			name:    "another plugin deleted",
			plugins: []integrationPlugin{{name: nim}, {name: lua}},
			first:   nim,
			other:   func(t *testing.T, fixture *toggleFixture) { fixture.mustPost(t, "delete", lua) },
		},
		{
			name:    "a capability of another plugin revoked",
			plugins: []integrationPlugin{{name: nim}, {name: lua, persistentRCI: true}},
			first:   nim,
			other: func(t *testing.T, fixture *toggleFixture) {
				fixture.mustPostBody(t, "capability",
					`{"name":"`+lua+`","capability":"`+manifest.PersistentRCISessionWriteCapability+`","enabled":false}`)
			},
		},
		{
			name:    "controller token saved and deleted",
			plugins: []integrationPlugin{{name: nim}, {name: lua}},
			first:   nim,
			other: func(t *testing.T, fixture *toggleFixture) {
				saveController(t, fixture.rciMux, "controller-token")
				deleteController(t, fixture.rciMux)
			},
		},
		{
			name:    "builtin service disabled first",
			plugins: []integrationPlugin{{name: "mws-page", builtin: true}, {name: lua}},
			first:   "mws-page",
			other: func(t *testing.T, fixture *toggleFixture) {
				fixture.mustPost(t, "disable", lua)
			},
		},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			fixture := newToggleFixture(t, testCase.plugins...)

			fixture.mustPost(t, "disable", testCase.first)

			before := fixture.pokes.Load()

			testCase.other(t, fixture)

			if fixture.pokes.Load() == before {
				t.Fatal("the other action did not poke the backend reconcile")
			}

			fixture.mustPost(t, "enable", testCase.first)
			waitForRuntimeState(t, fixture.runtime, testCase.first, backend.StateReady)

			for _, event := range fixture.eventsOf(testCase.first) {
				if event.Reason == backend.LifecycleReasonRemoved {
					t.Fatalf("plugin %s was only disabled but was reported %#v", testCase.first, event)
				}
			}
		})
	}
}

// The control: the same plugin, disabled and enabled with no other plugin toggled in between, as at 07:45:38-40.
func TestDisabledPluginEnablesWhenNothingElseIsToggled(t *testing.T) {
	if !unixSocketAvailable(t) {
		return
	}

	fixture := newToggleFixture(t, integrationPlugin{name: "traceroute-widget-nim"}, integrationPlugin{name: "traceroute-widget-lua"})

	fixture.mustPost(t, "disable", "traceroute-widget-nim")
	fixture.mustPost(t, "enable", "traceroute-widget-nim")
	waitForRuntimeState(t, fixture.runtime, "traceroute-widget-nim", backend.StateReady)
}

type integrationPlugin struct {
	name          string
	builtin       bool
	persistentRCI bool // declares persistent-rci-session:write and has it granted
}

type toggleFixture struct {
	runtime *backend.Runtime
	mgmtMux *http.ServeMux
	rciMux  *http.ServeMux
	pokes   atomic.Int32

	mu     sync.Mutex
	events []backend.LifecycleEvent
}

func (f *toggleFixture) mustPost(t *testing.T, action, plugin string) {
	t.Helper()

	f.mustPostBody(t, action, `{"name":"`+plugin+`"}`)
}

func (f *toggleFixture) mustPostBody(t *testing.T, action, body string) {
	t.Helper()

	request := httptest.NewRequest(http.MethodPost, "/api/mgmt/"+action, strings.NewReader(body))

	request.Header.Set("Content-Type", "application/json")

	response := httptest.NewRecorder()

	f.mgmtMux.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("%s %s = %d, want 200; body=%s", action, body, response.Code, strings.TrimSpace(response.Body.String()))
	}
}

func (f *toggleFixture) eventsOf(plugin string) []backend.LifecycleEvent {
	f.mu.Lock()

	defer f.mu.Unlock()

	var events []backend.LifecycleEvent

	for _, event := range f.events {
		if event.Plugin == plugin {
			events = append(events, event)
		}
	}

	return events
}

func newToggleFixture(t *testing.T, plugins ...integrationPlugin) *toggleFixture {
	t.Helper()

	root := shortTempDir(t)
	controller := newFrontDoorIPv4Server(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		body, err := io.ReadAll(request.Body)
		if err != nil {
			http.Error(writer, "read body", http.StatusBadRequest)

			return
		}

		writer.Header().Set("Content-Type", "application/json")

		if strings.Contains(string(body), "authentication token generate") {
			_, _ = io.WriteString(writer, `{"probe":{"found":true}}`)

			return
		}

		_, _ = io.WriteString(writer, `[{"show":{"mws":{"member":[]}}}]`)
	}))

	t.Cleanup(controller.Close)

	cfg := Config{
		DataDir:                    filepath.Join(root, "data"),
		RCISessionStateDir:         filepath.Join(root, "rci"),
		RCISessionKeyDir:           filepath.Join(root, "rci-secrets"),
		PluginRuntimeRoot:          filepath.Join(root, "runtime"),
		BuiltinPluginsDir:          filepath.Join(root, "builtins"),
		UserPluginsDir:             filepath.Join(root, "plugins"),
		DeviceURL:                  "http://127.0.0.1:80",
		ControllerURL:              controller.URL,
		Dev:                        true,
		Opkg:                       "stub",
		ExecTimeout:                time.Second,
		ServiceHTTPTimeout:         time.Second,
		ServiceStopTimeout:         time.Second,
		FinalReapTimeout:           time.Second,
		RCIProxyOperationTimeout:   time.Second,
		RCIProxyMaxResponseBytes:   rcisession.DefaultMaxResponseBytes,
		MaxConcurrentExecTotal:     1,
		MaxConcurrentExecPerPlugin: 1,
		MaxSupervisedServices:      4,
	}

	store, err := state.Open(cfg.StateFile())
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	helper := filepath.Join(root, "service-helper")

	buildActivationServiceHelper(t, helper)

	helperBinary, err := os.ReadFile(helper)
	if err != nil {
		t.Fatalf("read service helper: %v", err)
	}

	for _, plugin := range plugins {
		pluginDir := filepath.Join(cfg.UserPluginsDir, plugin.name)
		manifestJSON := serviceManifestWithCommand(plugin.name, "backend/service-helper")

		if plugin.builtin {
			pluginDir = filepath.Join(cfg.BuiltinPluginsDir, plugin.name)
		}

		if plugin.persistentRCI {
			manifestJSON = serviceCapabilityManifestWithCommand(plugin.name, "backend/service-helper")
		}

		if err := os.MkdirAll(filepath.Join(pluginDir, "backend"), 0o700); err != nil {
			t.Fatalf("create plugin directory: %v", err)
		}

		if err := os.WriteFile(filepath.Join(pluginDir, "backend", "service-helper"), helperBinary, 0o700); err != nil {
			t.Fatalf("install service helper: %v", err)
		}

		if plugin.builtin {
			if err := os.WriteFile(filepath.Join(pluginDir, "manifest.json"), manifestJSON, 0o600); err != nil {
				t.Fatalf("write builtin manifest: %v", err)
			}

			continue
		}

		if err := store.Mutate(func(st *state.State) error {
			st.Plugins[plugin.name] = &state.Plugin{
				Name: plugin.name, Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: true,
				Manifest: manifestJSON,
			}

			if plugin.persistentRCI {
				if st.CapabilityGrants == nil {
					st.CapabilityGrants = map[string]map[string]bool{}
				}

				st.CapabilityGrants[plugin.name] = map[string]bool{manifest.PersistentRCISessionWriteCapability: true}
			}

			return nil
		}); err != nil {
			t.Fatalf("seed plugin state: %v", err)
		}
	}

	fixture := &toggleFixture{}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	reg := registry.NewWithLogger(store, cfg.UserPluginsDir, cfg.BuiltinPluginsDir, slog.New(slog.DiscardHandler))
	activationGates := backend.NewActivationGateRegistry()
	runtime := backend.NewRuntime(backend.RuntimeConfig{
		RuntimeRoot:               cfg.PluginRuntimeRoot,
		ActivationGates:           activationGates,
		Limits:                    backend.Limits{MaxSupervisedServices: 4},
		SupportedServiceProtocols: []int{1},
		Supervisor: backend.SupervisorConfig{
			ReadinessTimeout: readinessBudget,
			StopTimeout:      time.Second,
			FinalReapTimeout: time.Second,
		},
		OnLifecycle: func(event backend.LifecycleEvent) {
			fixture.mu.Lock()

			fixture.events = append(fixture.events, event)

			fixture.mu.Unlock()
		},
	})
	core := daemonCore{
		cfg:             cfg,
		store:           store,
		reg:             reg,
		runtime:         runtime,
		activationGates: activationGates,
		verifier:        authz.New("", true, logger, authz.Options{}),
		logger:          logger,
		lifetime:        context.Background(),
	}

	// The production poke, counted.
	poke := reconcileBackends(core)
	registration := assembleRCISession(core, http.NewServeMux(), func() {
		fixture.pokes.Add(1)
		poke()
	})

	t.Cleanup(func() {
		_ = runtime.Shutdown(context.Background())

		registration.close()
	})

	assembled, ok := registration.capabilityController.(*coordinator.Coordinator)

	if !ok {
		t.Fatal("activation assembly was not wired")
	}

	rciMux := http.NewServeMux()

	rcisession.NewHandler(assembled.Service(), &activationControllerTester{}).Register(rciMux)

	mgmtMux := http.NewServeMux()

	mgmt.New(mgmt.Config{
		StagingDir:                        cfg.StagingDir(),
		UserPluginsDir:                    cfg.UserPluginsDir,
		BuiltinPluginsDir:                 cfg.BuiltinPluginsDir,
		MaxUploadBytes:                    10 << 20,
		Runtime:                           runtime,
		RuntimeResolver:                   reg,
		Store:                             store,
		Builtins:                          reg,
		Logger:                            logger,
		PersistentRCICapabilityController: registration.capabilityController,
		ActivationGates:                   activationGates,
	}).Register(mgmtMux)

	fixture.runtime = runtime
	fixture.mgmtMux = mgmtMux
	fixture.rciMux = rciMux

	// Startup reconciles the same list as the poke.
	poke()

	for _, plugin := range plugins {
		if !plugin.persistentRCI {
			waitForRuntimeState(t, runtime, plugin.name, backend.StateReady)
		}
	}

	return fixture
}

func serviceManifestWithCommand(name, command string) []byte {
	return []byte(`{"manifestVersion":1,"name":"` + name + `","version":"1.0.0","type":"page","label":"` + name +
		`","entry":"index.js","route":"/` + name + `","backend":{"kind":"service","protocolVersion":1,` +
		`"command":"` + command + `","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`)
}

// A delete that crashed or failed mid-cleanup leaves a removal-pending record. The startup reconcile, the same list the
// poke uses (components.start), gives it the remove intent, so an enable before the first poke cannot start the half-deleted plugin; a
// delete still finishes the cleanup. The components are assembled as run() assembles them.
func TestStartupReconcileRefusesToEnableARemovalPendingPlugin(t *testing.T) {
	if !unixSocketAvailable(t) {
		return
	}

	device := newFrontDoorIPv4Server(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusNotFound)
	}))

	t.Cleanup(device.Close)

	cfg := frontDoorTestConfig(t, t.TempDir(), device.URL)
	cfg.PluginRuntimeRoot = filepath.Join(shortTempDir(t), "runtime")

	const name = "half-deleted"

	pluginDir := filepath.Join(cfg.UserPluginsDir, name)

	if err := os.MkdirAll(filepath.Join(pluginDir, "backend"), 0o700); err != nil {
		t.Fatalf("create plugin directory: %v", err)
	}

	buildActivationServiceHelper(t, filepath.Join(pluginDir, "backend", "service-helper"))

	store, err := state.Open(cfg.StateFile())
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins[name] = &state.Plugin{
			Name: name, Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: false, RemovalPending: true,
			Manifest: serviceManifestWithCommand(name, "backend/service-helper"),
		}

		return nil
	}); err != nil {
		t.Fatalf("seed plugin state: %v", err)
	}

	paletteStore, err := palette.Open(cfg.PaletteFile())
	if err != nil {
		t.Fatalf("palette.Open: %v", err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	c, err := assemble(cfg, store, paletteStore, authz.New(cfg.DeviceURL, cfg.Dev, logger, authz.Options{}), logger, context.Background())
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}

	t.Cleanup(func() { _ = c.Close() })

	// run() starts the components this way before it serves.
	if err := c.start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}

	post := func(action string) (int, string) {
		request := httptest.NewRequest(http.MethodPost, "/api/mgmt/"+action, strings.NewReader(`{"name":"`+name+`"}`))

		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("X-Mndw-Csrf", "1")

		response := httptest.NewRecorder()

		c.handler.ServeHTTP(response, request)

		return response.Code, strings.TrimSpace(response.Body.String())
	}

	if code, body := post("enable"); code != http.StatusConflict || !strings.Contains(body, "BACKEND_MAINTENANCE") ||
		!strings.Contains(body, "delete the plugin again") {
		t.Fatalf("enable removal-pending plugin = %d %s, want 409 BACKEND_MAINTENANCE asking to delete again; runtime %#v", code, body, c.runtime.Status(name))
	}

	// The loop works around a known false success (TASK-269): a mgmt delete that arrives while the startup remove run
	// is still in flight joins that run, answers 200 and deletes nothing. A later delete finishes the cleanup. Remove
	// the loop when that is fixed.
	deadline := time.Now().Add(5 * time.Second)

	for {
		if code, body := post("delete"); code != http.StatusOK {
			t.Fatalf("delete removal-pending plugin = %d %s, want 200", code, body)
		}

		if _, exists := store.Get(name); !exists {
			return
		}

		if time.Now().After(deadline) {
			t.Fatal("delete left the removal-pending record")
		}

		time.Sleep(10 * time.Millisecond)
	}
}
