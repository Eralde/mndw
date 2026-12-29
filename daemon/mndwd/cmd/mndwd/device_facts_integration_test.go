package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"mndwd/internal/authz"
	"mndwd/internal/backend"
	"mndwd/internal/devicemode"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/rcisession/coordinator"
	"mndwd/internal/rcisession/model"
	rcisessionstore "mndwd/internal/rcisession/store"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// fakeDevice is a Keenetic device behind the controller URL. It records every RCI request and answers show system
// mode and show version from its fields; show mws member gets an empty list, as on a router without extenders.
type fakeDevice struct {
	mode    string
	version string

	mu       sync.Mutex
	requests []string
}

func (d *fakeDevice) ServeHTTP(writer http.ResponseWriter, request *http.Request) {
	body, _ := io.ReadAll(request.Body)

	d.mu.Lock()

	d.requests = append(d.requests, request.Method+" "+request.URL.Path+" "+string(body))

	d.mu.Unlock()

	writer.Header().Set("Content-Type", "application/json")

	switch {
	case strings.Contains(string(body), "authentication token generate"):
		_, _ = io.WriteString(writer, `{"probe":{"found":true}}`)
	case request.URL.Path == "/rci/show/system/mode":
		_, _ = io.WriteString(writer, d.mode)
	case request.URL.Path == "/rci/show/version":
		_, _ = io.WriteString(writer, d.version)
	default:
		_, _ = io.WriteString(writer, `[{"show":{"mws":{"member":[]}}}]`)
	}
}

func (d *fakeDevice) mwsRequests() []string {
	d.mu.Lock()

	defer d.mu.Unlock()

	found := make([]string, 0)

	for _, request := range d.requests {
		if strings.Contains(request, "mws") {
			found = append(found, request)
		}
	}

	return found
}

// cookieRecordingDevice answers the two device-facts reads and records each request's cookie.
type cookieRecordingDevice struct {
	mu       sync.Mutex
	requests []deviceFactsRequest
}

type deviceFactsRequest struct {
	path   string
	cookie string
}

func (d *cookieRecordingDevice) ServeHTTP(writer http.ResponseWriter, request *http.Request) {
	d.mu.Lock()

	d.requests = append(d.requests, deviceFactsRequest{path: request.URL.Path, cookie: request.Header.Get("Cookie")})

	d.mu.Unlock()

	writer.Header().Set("Content-Type", "application/json")

	switch request.URL.Path {
	case "/rci/" + devicemode.PathMode:
		_, _ = io.WriteString(writer, fakeRouterMode)
	case "/rci/" + devicemode.PathVersion:
		_, _ = io.WriteString(writer, fakeVersionMWS)
	default:
		http.NotFound(writer, request)
	}
}

func (d *cookieRecordingDevice) factReads() []deviceFactsRequest {
	d.mu.Lock()

	defer d.mu.Unlock()

	return append([]deviceFactsRequest(nil), d.requests...)
}

type deviceFactsFixture struct {
	device   *fakeDevice
	facts    *devicemode.Store
	runtime  *backend.Runtime
	registry *registry.Registry
	assembly *coordinator.Coordinator
	mux      *http.ServeMux
}

const mwsControllerPluginManifest = `{"manifestVersion":1,"name":"mws","version":"1.0.0","type":"page","label":"MWS","entry":"index.js","route":"/mws","capabilities":["mws-controller","persistent-rci-session:write"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/service-helper","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`

// mwsControllerOnlyManifest needs no persistent session: only the device facts gate it.
const mwsControllerOnlyManifest = `{"manifestVersion":1,"name":"mws","version":"1.0.0","type":"page","label":"MWS","entry":"index.js","route":"/mws","capabilities":["mws-controller"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/service-helper","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`

type deviceFactsFixtureOptions struct {
	manifest string
	// controllerToken seeds a supported controller token, so the coordinator reads the facts through the session.
	controllerToken bool
}

func newDeviceFactsFixture(t *testing.T, device *fakeDevice) *deviceFactsFixture {
	t.Helper()

	return newDeviceFactsFixtureWith(t, device, deviceFactsFixtureOptions{manifest: mwsControllerPluginManifest, controllerToken: true})
}

func newDeviceFactsFixtureWith(t *testing.T, device *fakeDevice, options deviceFactsFixtureOptions) *deviceFactsFixture {
	t.Helper()

	root := shortTempDir(t)
	controller := newFrontDoorIPv4Server(device)

	t.Cleanup(controller.Close)

	cfg := Config{
		DataDir:                  filepath.Join(root, "data"),
		RCISessionStateDir:       filepath.Join(root, "rci"),
		RCISessionKeyDir:         filepath.Join(root, "rci-secrets"),
		PluginRuntimeRoot:        filepath.Join(root, "runtime"),
		BuiltinPluginsDir:        filepath.Join(root, "builtins"),
		UserPluginsDir:           filepath.Join(root, "plugins"),
		DeviceURL:                controller.URL,
		ControllerURL:            controller.URL,
		Dev:                      true,
		RCIProxyOperationTimeout: time.Second,
		RCIProxyMaxResponseBytes: model.MaxResponseBytes,
	}

	store, err := state.Open(cfg.StateFile())
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	pluginDir := filepath.Join(cfg.UserPluginsDir, "mws")

	if err := os.MkdirAll(filepath.Join(pluginDir, "backend"), 0o700); err != nil {
		t.Fatalf("create plugin directory: %v", err)
	}

	buildActivationServiceHelper(t, filepath.Join(pluginDir, "backend", "service-helper"))

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["mws"] = &state.Plugin{
			Name:     "mws",
			Source:   state.SourceUpload,
			Approval: state.ApprovalApproved,
			Enabled:  true,
			Manifest: []byte(options.manifest),
		}
		st.CapabilityGrants = map[string]map[string]bool{"mws": {manifest.PersistentRCISessionWriteCapability: true}}

		return nil
	}); err != nil {
		t.Fatalf("seed plugin state: %v", err)
	}

	persistentStore, err := rcisessionstore.Open(rcisessionstore.Config{CiphertextFile: cfg.RCISessionCiphertextFile(), KeyFile: cfg.RCISessionKeyFile()})
	if err != nil {
		t.Fatalf("open persistent RCI store: %v", err)
	}

	if options.controllerToken {
		if err := persistentStore.ReplaceController(model.TokenRecord{Token: "controller-token", Support: model.SupportSupported}); err != nil {
			t.Fatalf("seed controller token: %v", err)
		}
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	reg := registry.NewWithLogger(store, cfg.UserPluginsDir, cfg.BuiltinPluginsDir, logger)
	activationGates := backend.NewActivationGateRegistry()
	runtime := backend.NewRuntime(backend.RuntimeConfig{
		RuntimeRoot:               cfg.PluginRuntimeRoot,
		ActivationGates:           activationGates,
		Limits:                    backend.Limits{MaxSupervisedServices: 1},
		SupportedServiceProtocols: []int{1},
		Supervisor:                backend.SupervisorConfig{ReadinessTimeout: readinessBudget, StopTimeout: time.Second, FinalReapTimeout: time.Second},
	})
	core := daemonCore{
		cfg:             cfg,
		store:           store,
		reg:             reg,
		runtime:         runtime,
		activationGates: activationGates,
		deviceFacts:     newDeviceFacts(cfg, logger, activationGates, context.Background()),
		verifier:        authz.New("", true, logger, authz.Options{}),
		logger:          logger,
		lifetime:        context.Background(),
	}

	reconcileOnDeviceFacts(core)

	registration := assembleRCISession(core, http.NewServeMux(), reconcileBackends(core), false)
	assembled, ok := registration.capabilityController.(*coordinator.Coordinator)

	if !ok {
		t.Fatal("persistent RCI session was not assembled")
	}

	gatewayMux := http.NewServeMux()

	registerPlugins(gatewayMux, core, httpx.NewBodyIntake(httpx.DefaultBodyIntakeLimit))
	t.Cleanup(func() {
		_ = runtime.Shutdown(context.Background())

		registration.close()
	})

	return &deviceFactsFixture{device: device, facts: core.deviceFacts, runtime: runtime, registry: reg, assembly: assembled, mux: gatewayMux}
}

func (f *deviceFactsFixture) waitForFacts(t *testing.T) devicemode.Facts {
	t.Helper()

	deadline := time.Now().Add(5 * time.Second)

	for {
		facts := f.facts.Facts()

		if facts.Mode.State != devicemode.ModeUnknown && facts.MWSComponent != devicemode.ComponentUnknown {
			return facts
		}

		if time.Now().After(deadline) {
			t.Fatalf("device facts still unknown: %#v", facts)
		}

		time.Sleep(10 * time.Millisecond)
	}
}

const (
	fakeRouterMode   = `{"active": "router", "selected": "router", "supported": "router, extender", "hw_controlled": false, "hw_locked": false}`
	fakeExtenderMode = `{"active": "extender", "selected": "extender", "supported": "router, extender", "hw_controlled": false, "hw_locked": false}`
	fakeVersionMWS   = `{"release":"5.01.C.6.0-1","ndw":{"components":"base,corewireless,mws,ssh"}}`
	fakeVersionNoMWS = `{"release":"5.01.C.6.0-1","ndw":{"components":"base,corewireless,ssh"}}`
)

// On a device that cannot be an MWS controller the persistent session still works, the mws-controller plugin stays
// stopped and blocked, Targets is empty, and no mws command ever reaches the device.
func TestNonControllerDeviceKeepsTheSessionButSendsNoMWSCommand(t *testing.T) {
	if !unixSocketAvailable(t) {
		return
	}

	cases := []struct {
		name         string
		device       *fakeDevice
		prerequisite string
	}{
		{"extender", &fakeDevice{mode: fakeExtenderMode, version: fakeVersionMWS}, "router-mode"},
		{"router without the mws component", &fakeDevice{mode: fakeRouterMode, version: fakeVersionNoMWS}, "mws-component"},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			fixture := newDeviceFactsFixture(t, test.device)

			if facts := fixture.waitForFacts(t); facts.Controller() {
				t.Fatalf("facts = %#v, want a device that cannot be a controller", facts)
			}

			service := fixture.assembly.Service()

			if service.ControllerSupport() != model.SupportSupported || !service.SessionPresent() {
				t.Fatalf("controller support = %q, session present = %v; the session must still work", service.ControllerSupport(), service.SessionPresent())
			}

			targets, err := service.Targets(context.Background())
			if err != nil || targets == nil || len(targets) != 0 {
				t.Fatalf("Targets = %#v, %v; want an empty list", targets, err)
			}

			for range 3 {
				fixture.assembly.Poke()
				time.Sleep(20 * time.Millisecond)
			}

			fixture.runtime.ReconcileCurrent(context.Background(), fixture.registry.ReconcileBackendPlugins)

			if status := fixture.runtime.Status("mws"); status.State != backend.StateStopped {
				t.Fatalf("mws-controller plugin state = %q, want stopped", status.State)
			}

			status := readPluginStatus(t, fixture.mux, "mws")

			if status.State != "blocked" || len(status.Blockers) != 1 || status.Blockers[0]["prerequisite"] != test.prerequisite {
				t.Fatalf("gateway status = %#v, want blocked by %s", status, test.prerequisite)
			}

			if requests := test.device.mwsRequests(); len(requests) != 0 {
				t.Fatalf("mws requests reached the device: %q", requests)
			}
		})
	}
}

// The same assembly on a router with the mws component starts the plugin and enumerates extenders.
func TestControllerDeviceStartsTheMWSControllerPlugin(t *testing.T) {
	if !unixSocketAvailable(t) {
		return
	}

	device := &fakeDevice{mode: fakeRouterMode, version: fakeVersionMWS}
	fixture := newDeviceFactsFixture(t, device)

	if facts := fixture.waitForFacts(t); !facts.Controller() {
		t.Fatalf("facts = %#v, want a controller", facts)
	}

	waitForRuntimeState(t, fixture.runtime, "mws", backend.StateReady)

	deadline := time.Now().Add(5 * time.Second)

	for len(device.mwsRequests()) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("show mws member never reached a router with the mws component")
		}

		fixture.assembly.Poke()
		time.Sleep(20 * time.Millisecond)
	}
}

// Learning the facts reconciles backends by itself: after the startup reconcile left the plugin blocked, a cookie read
// that learns a router with the mws component starts it, with no coordinator poke and no other reconcile.
func TestLearningTheFactsStartsTheMWSControllerPluginWithoutAPoke(t *testing.T) {
	if !unixSocketAvailable(t) {
		return
	}

	device := &fakeDevice{mode: fakeRouterMode, version: fakeVersionMWS}
	fixture := newDeviceFactsFixtureWith(t, device, deviceFactsFixtureOptions{manifest: mwsControllerOnlyManifest})

	fixture.runtime.ReconcileCurrent(context.Background(), fixture.registry.ReconcileBackendPlugins)

	if status := fixture.runtime.Status("mws"); status.State != backend.StateStopped {
		t.Fatalf("plugin state before the facts are known = %q, want stopped", status.State)
	}

	if facts := fixture.facts.Facts(); facts.Mode.State != devicemode.ModeUnknown {
		t.Fatalf("facts = %#v before the cookie read; the coordinator must not have read them without a session", facts)
	}

	fixture.facts.LearnWithCookie(context.Background(), "session=operator")
	waitForRuntimeState(t, fixture.runtime, "mws", backend.StateReady)
}

// The plugin list must learn the device facts itself: only the capability route taught them, and only the settings and
// diagnostics screens called it, so a dashboard-only session saw "device mode not known yet". The real assembly
// answers a list GET by reading both facts with that request's cookie.
func TestPluginListLearnsTheDeviceFactsWithTheRequestCookie(t *testing.T) {
	device := &cookieRecordingDevice{}
	server := newFrontDoorIPv4Server(device)

	t.Cleanup(server.Close)

	cfg := frontDoorTestConfig(t, "", server.URL)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	c := deviceInfoAssembly(t, cfg, authz.New(cfg.DeviceURL, cfg.Dev, logger, authz.Options{}))

	request := httptest.NewRequest(http.MethodGet, "/api/mgmt/list", nil)

	request.Header.Set("Cookie", "session=operator")

	response := httptest.NewRecorder()

	c.handler.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("list response = %d body=%s", response.Code, response.Body.String())
	}

	reads := device.factReads()

	if len(reads) != 2 {
		t.Fatalf("device-facts reads = %#v, want show system mode and show version", reads)
	}

	for _, path := range []string{"/rci/" + devicemode.PathMode, "/rci/" + devicemode.PathVersion} {
		found := false

		for _, read := range reads {
			if read.path == path {
				found = true

				if read.cookie != "session=operator" {
					t.Fatalf("%s read cookie = %q, want the request's cookie", path, read.cookie)
				}
			}
		}

		if !found {
			t.Fatalf("no %s read; the list did not learn the device facts: %#v", path, reads)
		}
	}
}

func readPluginStatus(t *testing.T, mux *http.ServeMux, plugin string) backendStatusResult {
	t.Helper()

	response := httptest.NewRecorder()

	mux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/plugins/"+plugin+"/_mndw/status", nil))

	if response.Code != http.StatusOK {
		t.Fatalf("status response = %d body=%s", response.Code, response.Body.String())
	}

	var result backendStatusResult

	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatalf("decode status response: %v", err)
	}

	return result
}
