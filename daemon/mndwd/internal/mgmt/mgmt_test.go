package mgmt

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/opkg"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

type emptyPluginSource struct{}

func (emptyPluginSource) ListBuiltins() ([]*registry.Plugin, error) {
	return nil, nil
}

func (emptyPluginSource) Resolve(string) (*registry.Plugin, bool) {
	return nil, false
}

type callbackPluginSource struct {
	onList func()
}

func (s callbackPluginSource) ListBuiltins() ([]*registry.Plugin, error) {
	if s.onList != nil {
		s.onList()
	}

	return nil, nil
}

func (callbackPluginSource) Resolve(string) (*registry.Plugin, bool) {
	return nil, false
}

func testPluginOriginForArchive(data []byte) *state.PluginOrigin {
	digest := sha256.Sum256(data)

	return &state.PluginOrigin{
		KeyID: "0123456789abcdef", AuthorID: "a-7k2m9x", SHA256: hex.EncodeToString(digest[:]),
	}
}

type passthroughRuntime struct{}

var _ PluginRuntime = (*backend.Runtime)(nil)

type passthroughControl struct{}

func (passthroughControl) StartPlugin(*registry.Plugin) error { return nil }

func (passthroughControl) StopService() error { return nil }

func (passthroughControl) StopServiceForRemoval() (backend.CleanupResult, error) {
	return backend.CleanupResult{Status: backend.CleanupDone}, nil
}

func (passthroughControl) DropService() error { return nil }

func (passthroughControl) IsCurrent() bool { return true }

func (passthroughRuntime) ExecuteLifecycle(
	_ string,
	_ backend.Operation,
	_ backend.Intent,
	work func(context.Context, backend.LifecycleControl) error,
) error {
	return work(context.Background(), passthroughControl{})
}

func (runtime passthroughRuntime) ExecuteDeleteLifecycle(
	name string,
	keepData bool,
	work func(context.Context, backend.LifecycleControl) error,
) error {
	return runtime.ExecuteLifecycle(name, backend.OpDeleting, backend.IntentRemove, work)
}

func (passthroughRuntime) BlocksTraffic(string) bool { return false }

func (passthroughRuntime) IsMaintenance(string) bool { return false }

func (passthroughRuntime) Status(string) backend.RuntimeStatus { return backend.RuntimeStatus{} }

func (passthroughRuntime) Limits() backend.RuntimeLimitsSnapshot {
	return backend.RuntimeLimitsSnapshot{SupportedServiceProtocols: []int{}}
}

func (passthroughRuntime) SupportsProtocol(protocol int) bool { return protocol == 1 }

func (passthroughRuntime) MissingHost(map[string]int) []backend.MissingService { return nil }

func (passthroughRuntime) PluginDataDir(string) (string, bool) { return "", false }

func (passthroughRuntime) WaitExecIdle(context.Context, string) bool { return true }

func (passthroughRuntime) RunRemoveCommand(context.Context, backend.RemoveCommandSpec) backend.RemoveCommandResult {
	return backend.RemoveCommandResult{Status: backend.CleanupDone}
}

type runtimeProjectionFixture struct {
	passthroughRuntime
	maintenance       bool
	supportedProtocol bool
	missingHost       []backend.MissingService
}

func (r runtimeProjectionFixture) IsMaintenance(string) bool { return r.maintenance }

func (r runtimeProjectionFixture) SupportsProtocol(int) bool { return r.supportedProtocol }

func (r runtimeProjectionFixture) MissingHost(map[string]int) []backend.MissingService {
	return r.missingHost
}

func TestProjectRuntimeStatusUsesCanonicalLifecycleStates(t *testing.T) {
	service := &manifest.Manifest{Backend: manifest.Backend{Kind: manifest.BackendKindService, ProtocolVersion: 1}}
	exec := &manifest.Manifest{Backend: manifest.Backend{Kind: manifest.BackendKindExec}}
	blockedStatus := backend.RuntimeStatus{State: backend.StateBackoff}
	incompatible := false

	tests := []struct {
		name       string
		manifest   *manifest.Manifest
		approval   state.Approval
		enabled    bool
		blocked    bool
		runtime    runtimeProjectionFixture
		status     backend.RuntimeStatus
		wantState  backend.BackendState
		wantReason backend.BackendStateReason
	}{
		{
			name:      "not approved precedes runtime",
			manifest:  service,
			approval:  state.ApprovalPending,
			enabled:   true,
			status:    blockedStatus,
			wantState: backend.BackendStateNotApproved,
		},
		{
			name:      "disabled precedes runtime",
			manifest:  service,
			approval:  state.ApprovalApproved,
			enabled:   false,
			status:    blockedStatus,
			wantState: backend.BackendStateDisabled,
		},
		{
			name:      "blocked precedes maintenance",
			manifest:  service,
			approval:  state.ApprovalApproved,
			enabled:   true,
			blocked:   true,
			runtime:   runtimeProjectionFixture{maintenance: true, supportedProtocol: true},
			wantState: backend.BackendStateBlocked,
		},
		{
			name:      "maintenance",
			manifest:  service,
			approval:  state.ApprovalApproved,
			enabled:   true,
			runtime:   runtimeProjectionFixture{maintenance: true, supportedProtocol: true},
			wantState: backend.BackendStateMaintenance,
		},
		{
			name:      "exec is ready",
			manifest:  exec,
			approval:  state.ApprovalApproved,
			enabled:   true,
			status:    backend.RuntimeStatus{State: backend.StateStopped},
			wantState: backend.BackendStateReady,
		},
		{
			name:      "unsupported service protocol is incompatible",
			manifest:  service,
			approval:  state.ApprovalApproved,
			enabled:   true,
			runtime:   runtimeProjectionFixture{},
			wantState: backend.BackendStateIncompatible,
		},
		{
			name:     "missing host service is incompatible",
			manifest: service,
			approval: state.ApprovalApproved,
			enabled:  true,
			runtime: runtimeProjectionFixture{
				supportedProtocol: true,
				missingHost:       []backend.MissingService{{Name: "dns", Required: 1}},
			},
			wantState: backend.BackendStateIncompatible,
		},
		{
			name:      "runtime compatibility is incompatible",
			manifest:  service,
			approval:  state.ApprovalApproved,
			enabled:   true,
			runtime:   runtimeProjectionFixture{supportedProtocol: true},
			status:    backend.RuntimeStatus{State: backend.StateStopped, Compatible: &incompatible},
			wantState: backend.BackendStateIncompatible,
		},
		{
			name:       "unavailable retains supervisor reason",
			manifest:   service,
			approval:   state.ApprovalApproved,
			enabled:    true,
			runtime:    runtimeProjectionFixture{supportedProtocol: true},
			status:     backend.RuntimeStatus{State: backend.StateBackoff},
			wantState:  backend.BackendStateUnavailable,
			wantReason: backend.BackendStateReasonBackoff,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			api := &pluginsAPI{runtime: test.runtime}
			got := api.projectRuntimeStatus(test.manifest, test.approval, test.enabled, test.status, test.blocked)

			if got.State != test.wantState || got.Reason != test.wantReason {
				t.Fatalf("projection = (%q, %q), want (%q, %q)", got.State, got.Reason, test.wantState, test.wantReason)
			}
		})
	}
}

func TestNewPanicsWithoutRuntime(t *testing.T) {
	defer func() {
		if recovered := recover(); recovered != "mgmt: Config.Runtime is required" {
			t.Fatalf("New panic = %v, want %q", recovered, "mgmt: Config.Runtime is required")
		}
	}()

	New(Config{})
}

func TestNewPanicsWithoutPluginSource(t *testing.T) {
	defer func() {
		if recovered := recover(); recovered != "mgmt: Config.PluginSource is required" {
			t.Fatalf("New panic = %v, want %q", recovered, "mgmt: Config.PluginSource is required")
		}
	}()

	New(Config{Runtime: passthroughRuntime{}})
}

func TestListEntryOmitsForeignManifestFields(t *testing.T) {
	tests := []struct {
		name       string
		data       string
		absentKeys []string
		presentKey string
	}{
		{
			name:       "page",
			data:       `{"manifestVersion":1,"name":"foreign-page","version":"1.0.0","type":"page","label":"Page","entry":"index.js","route":"/foreign-page","size":{}}`,
			absentKeys: []string{"size"},
			presentKey: "route",
		},
		{
			name:       "widget",
			data:       `{"manifestVersion":1,"name":"foreign-widget","version":"1.0.0","type":"widget","label":"Widget","entry":"index.js","size":{"w":4,"h":3},"route":"/foreign-widget"}`,
			absentKeys: []string{"route"},
			presentKey: "size",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			m, err := manifest.Validate([]byte(test.data))
			if err != nil {
				t.Fatalf("Validate() error = %v", err)
			}

			entry := (&pluginsAPI{}).entryFrom(m, state.SourceBuiltin, state.ApprovalApproved, true, t.TempDir(), time.Time{})
			encoded, err := json.Marshal(entry)
			if err != nil {
				t.Fatalf("marshal ListEntry: %v", err)
			}

			var fields map[string]json.RawMessage

			if err := json.Unmarshal(encoded, &fields); err != nil {
				t.Fatalf("unmarshal ListEntry: %v", err)
			}

			for _, key := range test.absentKeys {
				if _, exists := fields[key]; exists {
					t.Errorf("ListEntry contains foreign field %q: %s", key, encoded)
				}
			}

			if _, exists := fields[test.presentKey]; !exists {
				t.Errorf("ListEntry omits required field %q: %s", test.presentKey, encoded)
			}
		})
	}
}

func TestListEntryProjectsTypeSpecificSurfaceFields(t *testing.T) {
	type projectedSurfaceFields struct {
		Type   string                `json:"type"`
		Size   *manifest.Size        `json:"size"`
		Route  string                `json:"route"`
		Widget *manifest.WidgetBlock `json:"widget"`
	}

	tests := []struct {
		name string
		data string
		want projectedSurfaceFields
	}{
		{
			name: "page without widget",
			data: `{"manifestVersion":1,"name":"plain-page","version":"1.0.0","type":"page","label":"Page","entry":"index.js","route":"/plain-page"}`,
			want: projectedSurfaceFields{Type: "page", Route: "/plain-page"},
		},
		{
			name: "page with widget",
			data: `{"manifestVersion":1,"name":"tile-page","version":"1.0.0","type":"page","label":"Page","entry":"index.js","route":"/tile-page","widget":{"size":{"w":3,"h":2,"minW":2,"minH":2}}}`,
			want: projectedSurfaceFields{
				Type: "page", Route: "/tile-page",
				Widget: &manifest.WidgetBlock{Size: manifest.Size{W: 3, H: 2, MinW: 2, MinH: 2}},
			},
		},
		{
			name: "widget keeps top-level size",
			data: `{"manifestVersion":1,"name":"widget","version":"1.0.0","type":"widget","label":"Widget","entry":"index.js","size":{"w":4,"h":3}}`,
			want: projectedSurfaceFields{Type: "widget", Size: &manifest.Size{W: 4, H: 3}},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			m, err := manifest.Validate([]byte(test.data))
			if err != nil {
				t.Fatalf("Validate() error = %v", err)
			}

			entry := (&pluginsAPI{}).entryFrom(m, state.SourceBuiltin, state.ApprovalApproved, true, t.TempDir(), time.Time{})
			encoded, err := json.Marshal(entry)
			if err != nil {
				t.Fatalf("marshal ListEntry: %v", err)
			}

			var got projectedSurfaceFields

			if err := json.Unmarshal(encoded, &got); err != nil {
				t.Fatalf("unmarshal ListEntry: %v", err)
			}

			if !reflect.DeepEqual(got, test.want) {
				t.Fatalf("projected surface fields = %#v, want %#v", got, test.want)
			}
		})
	}
}

func TestListEntryInstalledAt(t *testing.T) {
	m, err := manifest.Validate([]byte(noBackendManifest))
	if err != nil {
		t.Fatalf("Validate() error = %v", err)
	}

	installedAt := time.Date(2026, 10, 2, 3, 4, 5, 678900000, time.FixedZone("UTC+02", 2*60*60))
	api := &pluginsAPI{}
	encode := func(entry ListEntry) map[string]json.RawMessage {
		t.Helper()

		encoded, marshalErr := json.Marshal(entry)

		if marshalErr != nil {
			t.Fatalf("marshal ListEntry: %v", marshalErr)
		}

		var fields map[string]json.RawMessage

		if unmarshalErr := json.Unmarshal(encoded, &fields); unmarshalErr != nil {
			t.Fatalf("unmarshal ListEntry: %v", unmarshalErr)
		}

		return fields
	}

	withTime := encode(api.entryFrom(m, state.SourceUpload, state.ApprovalApproved, true, t.TempDir(), installedAt))
	var got string

	if err := json.Unmarshal(withTime["installedAt"], &got); err != nil {
		t.Fatalf("decode installedAt: %v", err)
	}

	if want := installedAt.UTC().Format(time.RFC3339Nano); got != want {
		t.Errorf("installedAt = %q, want %q", got, want)
	}

	withoutTime := encode(api.entryFrom(m, state.SourceUpload, state.ApprovalApproved, true, t.TempDir(), time.Time{}))

	if _, exists := withoutTime["installedAt"]; exists {
		t.Errorf("zero InstalledAt emitted installedAt: %v", withoutTime)
	}
}

func TestListEntryAdvertisesRenamedFromOnlyForBuiltins(t *testing.T) {
	m, err := manifest.Validate([]byte(`{"manifestVersion":1,"name":"temperature-widget","version":"0.2.0","type":"widget","label":"Temperature","entry":"index.js","size":{"w":6,"h":4}}`))
	if err != nil {
		t.Fatalf("Validate() error = %v", err)
	}

	api := &pluginsAPI{}
	builtinEntry := api.entryFromWithOptions(m, state.SourceBuiltin, nil, state.ApprovalApproved, true, "", time.Time{}, m.Name, false)

	if !reflect.DeepEqual(builtinEntry.RenamedFrom, []string{"cpu-temp-widget"}) {
		t.Fatalf("builtin renamedFrom = %v, want old builtin name", builtinEntry.RenamedFrom)
	}

	uploadEntry := api.entryFromWithOptions(m, state.SourceUpload, nil, state.ApprovalApproved, true, "", time.Time{}, m.Name, false)

	if len(uploadEntry.RenamedFrom) != 0 {
		t.Fatalf("upload renamedFrom = %v, want omitted", uploadEntry.RenamedFrom)
	}
}

type capabilityTestController struct {
	available bool
	changeErr error
	onChanged func()
	changes   int
}

type capabilitySocketStartFailure struct{}

func (capabilitySocketStartFailure) Error() string { return "persistent RCI socket start failed" }

func (capabilitySocketStartFailure) PersistentRCISocketStartFailed() bool { return true }

type lifecycleTestRuntime struct {
	store          *state.Store
	status         backend.RuntimeStatus
	events         []string
	calls          []lifecycleTestCall
	startErr       error
	startErrors    []error
	startVersions  []string
	startDirs      []string
	stopErr        error
	cleanupStatus  backend.CleanupStatus
	cleanupErr     error
	deleteKeepData bool
	stopHook       func()
	startHook      func(*registry.Plugin)
	drops          int
	blocked        bool
	dataRoot       string
	execBusy       bool
	// removeCalls records every removal script start; removeResult is what the fake reports (done when unset) and
	// removeHook runs inside the start, where the real runner would have started the process.
	removeCalls  []backend.RemoveCommandSpec
	removeResult backend.RemoveCommandResult
	removeHook   func(backend.RemoveCommandSpec)
	// deleteContext is the context a delete's work runs under; Background when unset, like a supervisor run that
	// nothing ended.
	deleteContext context.Context
}

type lifecycleTestCall struct {
	name   string
	op     backend.Operation
	intent backend.Intent
}

type lifecycleTestControl struct {
	runtime *lifecycleTestRuntime
	name    string
}

func (c *lifecycleTestControl) StartPlugin(plugin *registry.Plugin) error {
	storedEnabled := false
	storedApproval := state.Approval("")

	if c.runtime.store != nil {
		if record, ok := c.runtime.store.Get(plugin.Name); ok {
			storedEnabled = record.Enabled
			storedApproval = record.Approval
		}
	}

	c.runtime.events = append(c.runtime.events, fmt.Sprintf("start:stored=%s/%t:requested=%s/%t", storedApproval, storedEnabled, plugin.Approval, plugin.Enabled))

	if c.runtime.startHook != nil {
		c.runtime.startHook(plugin)
	}

	if plugin.Manifest != nil {
		c.runtime.startVersions = append(c.runtime.startVersions, plugin.Manifest.Version)
	}

	c.runtime.startDirs = append(c.runtime.startDirs, plugin.Dir)

	if len(c.runtime.startErrors) > 0 {
		err := c.runtime.startErrors[0]
		c.runtime.startErrors = c.runtime.startErrors[1:]

		return err
	}

	return c.runtime.startErr
}

func (c *lifecycleTestControl) StopService() error {
	if c.runtime.stopHook != nil {
		c.runtime.stopHook()
	}

	storedEnabled := false

	if c.runtime.store != nil {
		if record, ok := c.runtime.store.Get(c.name); ok {
			storedEnabled = record.Enabled
		}
	}

	c.runtime.events = append(c.runtime.events, fmt.Sprintf("stop:stored=%t", storedEnabled))

	return c.runtime.stopErr
}

func (c *lifecycleTestControl) StopServiceForRemoval() (backend.CleanupResult, error) {
	stopErr := c.StopService()

	if c.runtime.deleteKeepData {
		return backend.CleanupResult{Status: backend.CleanupKept}, nil
	}

	if c.runtime.cleanupStatus != "" {
		return backend.CleanupResult{Status: c.runtime.cleanupStatus, Err: c.runtime.cleanupErr}, nil
	}

	if stopErr != nil {
		return backend.CleanupResult{Status: backend.CleanupFailed, Err: stopErr}, nil
	}

	return backend.CleanupResult{Status: backend.CleanupDone}, nil
}

func (*lifecycleTestControl) IsCurrent() bool { return true }

func (c *lifecycleTestControl) DropService() error {
	c.runtime.drops++

	return nil
}

func (r *lifecycleTestRuntime) ExecuteLifecycle(
	name string,
	op backend.Operation,
	intent backend.Intent,
	work func(context.Context, backend.LifecycleControl) error,
) error {
	r.calls = append(r.calls, lifecycleTestCall{name: name, op: op, intent: intent})
	r.events = append(r.events, fmt.Sprintf("execute:%d/%d", op, intent))

	err := work(context.Background(), &lifecycleTestControl{runtime: r, name: name})
	if errors.Is(err, backend.ErrForceStopTerminal) {
		r.blocked = true
	}

	return err
}

func (r *lifecycleTestRuntime) ExecuteDeleteLifecycle(
	name string,
	keepData bool,
	work func(context.Context, backend.LifecycleControl) error,
) error {
	r.deleteKeepData = keepData
	r.calls = append(r.calls, lifecycleTestCall{name: name, op: backend.OpDeleting, intent: backend.IntentRemove})
	r.events = append(r.events, fmt.Sprintf("execute:%d/%d", backend.OpDeleting, backend.IntentRemove))

	ctx := r.deleteContext

	if ctx == nil {
		ctx = context.Background()
	}

	return work(ctx, &lifecycleTestControl{runtime: r, name: name})
}

func (r *lifecycleTestRuntime) Status(string) backend.RuntimeStatus { return r.status }

func (r *lifecycleTestRuntime) BlocksTraffic(string) bool { return r.blocked }

func (r *lifecycleTestRuntime) IsMaintenance(string) bool { return r.blocked }

func (r *lifecycleTestRuntime) Limits() backend.RuntimeLimitsSnapshot {
	return backend.RuntimeLimitsSnapshot{}
}

func (*lifecycleTestRuntime) SupportsProtocol(protocol int) bool { return protocol == 1 }

func (*lifecycleTestRuntime) MissingHost(map[string]int) []backend.MissingService { return nil }

func (r *lifecycleTestRuntime) PluginDataDir(name string) (string, bool) {
	if r.dataRoot == "" {
		return "", false
	}

	return filepath.Join(r.dataRoot, name), true
}

func (r *lifecycleTestRuntime) WaitExecIdle(context.Context, string) bool {
	r.events = append(r.events, "wait-exec-idle")

	return !r.execBusy
}

func (r *lifecycleTestRuntime) RunRemoveCommand(_ context.Context, spec backend.RemoveCommandSpec) backend.RemoveCommandResult {
	r.removeCalls = append(r.removeCalls, spec)
	r.events = append(r.events, "remove-script")

	if r.removeHook != nil {
		r.removeHook(spec)
	}

	if r.removeResult.Status == "" {
		return backend.RemoveCommandResult{Status: backend.CleanupDone}
	}

	return r.removeResult
}

func (c *capabilityTestController) ControllerCapabilityAvailable() bool {
	return c.available
}

func (c *capabilityTestController) CapabilityChanged(string) error {
	c.changes++

	if c.onChanged != nil {
		c.onChanged()
	}

	return c.changeErr
}

func newTestServer(t *testing.T) (*httptest.Server, Config) {
	t.Helper()

	return newTestServerWithConfig(t, nil)
}

// newTestServerWithConfig lets a test adjust the base Config before the handler is built.
func newTestServerWithConfig(t *testing.T, mutate func(*Config)) (*httptest.Server, Config) {
	t.Helper()

	root := t.TempDir()
	builtinDir := filepath.Join(root, "builtin")
	cfg := Config{
		StagingDir:     filepath.Join(root, "staging"),
		UserPluginsDir: filepath.Join(root, "user-plugins"),
		MaxUploadBytes: 10 << 20,
		Runtime:        passthroughRuntime{},
	}

	if mutate != nil {
		mutate(&cfg)
	}

	store, err := state.Open(filepath.Join(root, "data", "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	mux := http.NewServeMux()
	cfg.Store = store
	cfg.OpkgManager = opkg.NewStub(logger)

	withPluginRegistry(&cfg, store, builtinDir)

	cfg.Logger = logger

	New(cfg).Register(mux)

	srv := httptest.NewServer(mux)

	t.Cleanup(srv.Close)

	return srv, cfg
}

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// withPluginRegistry gives a handler a real plugin registry over its plugin directories. It resolves the plugins
// that enable, disable, restart and capability requests name, and lists the builtins.
func withPluginRegistry(cfg *Config, store *state.Store, builtinDir string) {
	reg := registry.NewWithLogger(store, cfg.UserPluginsDir, builtinDir, discardLogger())
	cfg.PluginSource = reg
}

func newCapabilityServer(t *testing.T, controller PersistentRCICapabilityController) (*httptest.Server, *state.Store) {
	t.Helper()

	root := t.TempDir()
	builtinDir := filepath.Join(root, "builtin")
	cfg := Config{
		StagingDir:                        filepath.Join(root, "staging"),
		UserPluginsDir:                    filepath.Join(root, "user-plugins"),
		MaxUploadBytes:                    10 << 20,
		Runtime:                           passthroughRuntime{},
		PersistentRCICapabilityController: controller,
	}
	store, err := state.Open(filepath.Join(root, "data", "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	cfg.Store = store
	cfg.OpkgManager = opkg.NewStub(discardLogger())

	withPluginRegistry(&cfg, store, builtinDir)

	cfg.Logger = discardLogger()

	mux := http.NewServeMux()

	New(cfg).Register(mux)

	srv := httptest.NewServer(mux)

	t.Cleanup(srv.Close)

	return srv, store
}

func newLifecycleServer(t *testing.T, runtime PluginRuntime, controller PersistentRCICapabilityController) (*httptest.Server, *state.Store) {
	srv, store, _, _ := newLifecycleHarness(t, runtime, controller)

	return srv, store
}

func newLifecycleHarness(t *testing.T, runtime PluginRuntime, controller PersistentRCICapabilityController) (*httptest.Server, *state.Store, *Handler, Config) {
	t.Helper()

	return newLifecycleHarnessWith(t, runtime, controller, nil)
}

// newLifecycleHarnessWith lets a test adjust the Config before the handler is built.
func newLifecycleHarnessWith(t *testing.T, runtime PluginRuntime, controller PersistentRCICapabilityController, adjust func(*Config)) (*httptest.Server, *state.Store, *Handler, Config) {
	t.Helper()

	root := t.TempDir()
	builtinDir := filepath.Join(root, "builtin")
	cfg := Config{
		StagingDir:                        filepath.Join(root, "staging"),
		UserPluginsDir:                    filepath.Join(root, "user-plugins"),
		MaxUploadBytes:                    10 << 20,
		Runtime:                           runtime,
		PersistentRCICapabilityController: controller,
	}
	store, err := state.Open(filepath.Join(root, "data", "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	logger := discardLogger()
	mux := http.NewServeMux()
	cfg.Store = store
	cfg.OpkgManager = opkg.NewStub(logger)

	withPluginRegistry(&cfg, store, builtinDir)

	cfg.Logger = logger

	if adjust != nil {
		adjust(&cfg)
	}

	handler := New(cfg)

	handler.Register(mux)

	srv := httptest.NewServer(mux)

	t.Cleanup(srv.Close)

	return srv, store, handler, cfg
}

func capabilityManifest(name string) string {
	return `{"manifestVersion":1,"name":"` + name + `","version":"1.0.0","type":"widget","label":"` + name + `","entry":"index.js","size":{"w":4,"h":3},"capabilities":["persistent-rci-session:write"]}`
}

func noCapabilityManifest(name string) string {
	return `{"manifestVersion":1,"name":"` + name + `","version":"1.0.0","type":"widget","label":"` + name + `","entry":"index.js","size":{"w":4,"h":3}` + `}`
}

func installCapabilityPlugin(t *testing.T, srv *httptest.Server, name string) {
	t.Helper()

	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": capabilityManifest(name),
		"index.js":      "x",
	}))

	defer closeTestBody(t, resp.Body)

	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("capability plugin upload status = %d", resp.StatusCode)
	}
}

func installNoCapabilityPlugin(t *testing.T, srv *httptest.Server, name string) {
	t.Helper()

	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": noCapabilityManifest(name),
		"index.js":      "x",
	}))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("no-capability plugin upload status = %d", resp.StatusCode)
	}
}

func postCapability(t *testing.T, srv *httptest.Server, name, capability string, enabled bool) *http.Response {
	t.Helper()

	body, _ := json.Marshal(map[string]any{"name": name, "capability": capability, "enabled": enabled})
	resp, err := http.Post(srv.URL+"/api/mgmt/capability", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("capability POST: %v", err)
	}

	return resp
}

func newTestServerWithOpkg(t *testing.T, opkgMgr opkg.Manager) (*httptest.Server, Config) {
	t.Helper()

	root := t.TempDir()
	builtinDir := filepath.Join(root, "builtin")
	cfg := Config{
		StagingDir:     filepath.Join(root, "staging"),
		UserPluginsDir: filepath.Join(root, "user-plugins"),
		MaxUploadBytes: 10 << 20,
		Runtime:        passthroughRuntime{},
	}
	store, err := state.Open(filepath.Join(root, "data", "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	logger := discardLogger()
	mux := http.NewServeMux()
	cfg.Store = store
	cfg.OpkgManager = opkgMgr

	withPluginRegistry(&cfg, store, builtinDir)

	cfg.Logger = logger

	New(cfg).Register(mux)

	srv := httptest.NewServer(mux)

	t.Cleanup(srv.Close)

	return srv, cfg
}

// builtinDirFor returns the builtin plugin directory the test harness placed beside the user plugin directory.
func builtinDirFor(cfg Config) string {
	return filepath.Join(filepath.Dir(cfg.UserPluginsDir), "builtin")
}

// writeBuiltinFixture drops a minimal valid widget manifest into the builtin dir.
func writeBuiltinFixture(t *testing.T, cfg Config, name string) {
	t.Helper()

	dir := filepath.Join(builtinDirFor(cfg), name)

	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}

	manifest := `{"manifestVersion":1,"name":"` + name + `","version":"0.1.0","type":"widget","label":"` + name + `","entry":"index.js","size":{"w":4,"h":3}}`

	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
}

// makeZip builds an in-memory plugin archive from path→content pairs.
func makeZip(t *testing.T, files map[string]string) []byte {
	t.Helper()

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	for name, content := range files {
		f, err := zw.Create(name)
		if err != nil {
			t.Fatalf("zip create %s: %v", name, err)
		}

		if _, err := f.Write([]byte(content)); err != nil {
			t.Fatalf("zip write %s: %v", name, err)
		}
	}

	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}

	return buf.Bytes()
}

func upload(t *testing.T, srv *httptest.Server, zipBytes []byte) *http.Response {
	t.Helper()

	resp, err := http.Post(srv.URL+"/api/mgmt/upload", "application/zip", bytes.NewReader(zipBytes))
	if err != nil {
		t.Fatalf("upload POST: %v", err)
	}

	return resp
}

func postName(t *testing.T, srv *httptest.Server, path, name string) *http.Response {
	t.Helper()

	body, _ := json.Marshal(map[string]string{"name": name})
	resp, err := http.Post(srv.URL+path, "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("POST %s: %v", path, err)
	}

	return resp
}

func listPlugins(t *testing.T, srv *httptest.Server, path string) []ListEntry {
	t.Helper()

	resp, err := http.Get(srv.URL + path)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}

	defer resp.Body.Close()

	var out struct {
		Plugins []ListEntry `json:"plugins"`
	}

	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode list: %v", err)
	}

	return out.Plugins
}

func findEntry(entries []ListEntry, name string) (ListEntry, bool) {
	for _, e := range entries {
		if e.Name == name {
			return e, true
		}
	}

	return ListEntry{}, false
}

func pendingEntries(t *testing.T, srv *httptest.Server) []ListEntry {
	t.Helper()

	out := make([]ListEntry, 0)

	for _, entry := range listPlugins(t, srv, "/api/mgmt/list") {
		if entry.Approval == state.ApprovalPending || entry.PendingUpdate != nil {
			out = append(out, entry)
		}
	}

	return out
}

const noBackendManifest = `{
  "manifestVersion": 1, "name": "hello", "version": "1.0.0",
  "type": "widget", "label": "Hello", "entry": "index.js",
  "size": {"w": 4, "h": 3}
}`

const backendManifest = `{
  "manifestVersion": 1, "name": "svc", "version": "1.0.0",
  "type": "widget", "label": "Service", "entry": "index.js",
  "size": {"w": 6, "h": 4},
  "backend": {
    "kind": "exec",
    "packages": ["curl"],
    "routes": [{"id": "e1", "transport": "http", "method": "GET", "path": "run", "command": "backend/run.sh"}]
  }
}`

const serviceBackendManifest = `{
  "manifestVersion": 1, "name": "svc", "version": "1.0.0",
  "type": "widget", "label": "Service", "entry": "index.js",
  "size": {"w": 6, "h": 4},
  "backend": {
    "kind": "service", "protocolVersion": 1, "command": "backend/run.sh",
    "routes": [{"id": "e1", "transport": "http", "method": "GET", "path": "run"}]
  }
}`

func TestUploadNoBackendInstallsDirectly(t *testing.T) {
	srv, cfg := newTestServer(t)

	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": noBackendManifest,
		"index.js":      "export function createInstance(){}",
	}))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("status = %d, want 201", resp.StatusCode)
	}

	entries := listPlugins(t, srv, "/api/mgmt/list")
	e, ok := findEntry(entries, "hello")

	if !ok {
		t.Fatalf("hello not in list")
	}

	if e.Approval != state.ApprovalApproved || !e.Enabled {
		t.Errorf("no-backend plugin should be approved+enabled, got approval=%s enabled=%v", e.Approval, e.Enabled)
	}

	// Files must have moved out of staging into user-plugins.
	if _, err := os.Stat(filepath.Join(cfg.UserPluginsDir, "hello", "index.js")); err != nil {
		t.Errorf("expected installed file in user-plugins: %v", err)
	}

	if _, err := os.Stat(filepath.Join(cfg.StagingDir, "hello")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("staging should be empty after direct install")
	}
}

func TestUploadBackendPendingThenApprove(t *testing.T) {
	srv, cfg := newTestServer(t)

	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  backendManifest,
		"index.js":       "export function createInstance(){}",
		"backend/run.sh": "#!/bin/sh\necho hi\n",
	}))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", resp.StatusCode)
	}

	// Shows up as pending with its declared capabilities.
	pending := pendingEntries(t, srv)
	e, ok := findEntry(pending, "svc")

	if !ok {
		t.Fatalf("svc not in pending list")
	}

	if e.Approval != state.ApprovalPending {
		t.Errorf("expected pending, got %s", e.Approval)
	}

	if _, ok := e.Backend.Routes["e1"]; !ok {
		t.Errorf("expected route e1 in descriptor, got %+v", e.Backend.Routes)
	}

	// Approve.
	ap := postName(t, srv, "/api/mgmt/approve", "svc")

	defer ap.Body.Close()

	if ap.StatusCode != http.StatusOK {
		t.Fatalf("approve status = %d, want 200", ap.StatusCode)
	}

	entries := listPlugins(t, srv, "/api/mgmt/list")
	e, _ = findEntry(entries, "svc")

	if e.Approval != state.ApprovalApproved || !e.Enabled {
		t.Errorf("after approve want approved+enabled, got approval=%s enabled=%v", e.Approval, e.Enabled)
	}

	// Script moved to user-plugins and made executable.
	scriptPath := filepath.Join(cfg.UserPluginsDir, "svc", "backend", "run.sh")
	info, err := os.Stat(scriptPath)
	if err != nil {
		t.Fatalf("expected approved script installed: %v", err)
	}

	if info.Mode().Perm()&0o100 == 0 {
		t.Errorf("approved script should be executable, mode=%o", info.Mode().Perm())
	}

	// Nothing left in pending.
	if p := pendingEntries(t, srv); len(p) != 0 {
		t.Errorf("expected empty pending after approve, got %d", len(p))
	}
}

func TestDenyRemovesStaging(t *testing.T) {
	srv, cfg := newTestServer(t)

	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  backendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	}))

	resp.Body.Close()

	dn := postName(t, srv, "/api/mgmt/deny", "svc")

	defer dn.Body.Close()

	if dn.StatusCode != http.StatusOK {
		t.Fatalf("deny status = %d, want 200", dn.StatusCode)
	}

	if _, err := os.Stat(filepath.Join(cfg.StagingDir, "svc")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("staging should be gone after deny")
	}

	if entries := listPlugins(t, srv, "/api/mgmt/list"); len(entries) != 0 {
		t.Errorf("denied plugin should not be listed, got %d", len(entries))
	}
}

func TestDenyDoesNotReconcileCapability(t *testing.T) {
	controller := &capabilityTestController{available: true}
	srv, store := newCapabilityServer(t, controller)

	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  serviceBackendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	}))

	resp.Body.Close()

	deny := postName(t, srv, "/api/mgmt/deny", "svc")

	defer deny.Body.Close()

	if deny.StatusCode != http.StatusOK {
		t.Fatalf("deny status = %d, want 200", deny.StatusCode)
	}

	if controller.changes != 0 {
		t.Fatalf("deny capability changes = %d, want 0", controller.changes)
	}

	audit := store.Snapshot().Audit

	if len(audit) == 0 || audit[len(audit)-1].Action != "deny" || audit[len(audit)-1].Detail != "upload denied by operator" {
		t.Fatalf("deny audit = %+v", audit)
	}
}

func TestDeleteInstalledPlugin(t *testing.T) {
	srv, cfg := newTestServer(t)

	upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": noBackendManifest, "index.js": "x",
	})).Body.Close()

	del := postName(t, srv, "/api/mgmt/delete", "hello")

	defer del.Body.Close()

	if del.StatusCode != http.StatusOK {
		t.Fatalf("delete status = %d, want 200", del.StatusCode)
	}

	if _, err := os.Stat(filepath.Join(cfg.UserPluginsDir, "hello")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("plugin files should be gone after delete")
	}

	if entries := listPlugins(t, srv, "/api/mgmt/list"); len(entries) != 0 {
		t.Errorf("deleted plugin should not be listed")
	}
}

func TestDeleteRemovesOnlyPluginBackups(t *testing.T) {
	srv, cfg := newTestServer(t)

	initial := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": noBackendManifest,
		"index.js":      "x",
	}))

	initial.Body.Close()

	if initial.StatusCode != http.StatusCreated {
		t.Fatalf("upload status = %d, want 201", initial.StatusCode)
	}

	for _, name := range []string{
		"hello.previous-1.0.0",
		"hello-other",
		"hello-other.previous-1.0.0",
	} {
		if err := os.MkdirAll(filepath.Join(cfg.UserPluginsDir, name), 0o755); err != nil {
			t.Fatalf("create %s: %v", name, err)
		}
	}

	matchingFile := filepath.Join(cfg.UserPluginsDir, "hello.previous-not-a-directory")

	if err := os.WriteFile(matchingFile, []byte("keep"), 0o644); err != nil {
		t.Fatalf("create matching file: %v", err)
	}

	resp := postName(t, srv, "/api/mgmt/delete", "hello")

	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete status = %d, want 200", resp.StatusCode)
	}

	for _, name := range []string{"hello", "hello.previous-1.0.0"} {
		if _, err := os.Stat(filepath.Join(cfg.UserPluginsDir, name)); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("%s remains after delete (stat error: %v)", name, err)
		}
	}

	for _, name := range []string{"hello-other", "hello-other.previous-1.0.0"} {
		if info, err := os.Stat(filepath.Join(cfg.UserPluginsDir, name)); err != nil || !info.IsDir() {
			t.Errorf("sibling %s was not preserved (info=%v, err=%v)", name, info, err)
		}
	}

	if contents, err := os.ReadFile(matchingFile); err != nil || string(contents) != "keep" {
		t.Errorf("matching non-directory entry changed (contents=%q, err=%v)", contents, err)
	}
}

func TestDeleteSucceedsWhenBackupRemovalFails(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	initial := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": noBackendManifest,
		"index.js":      "x",
	}))

	initial.Body.Close()

	if initial.StatusCode != http.StatusCreated {
		t.Fatalf("upload status = %d, want 201", initial.StatusCode)
	}

	record, ok := store.Get("hello")

	if !ok || record.Approval != state.ApprovalApproved {
		t.Fatalf("plugin record = %+v, exists=%t, want approved", record, ok)
	}

	backupPath := filepath.Join(cfg.UserPluginsDir, "hello.previous-1.0.0")

	for _, path := range []string{
		backupPath,
		filepath.Join(cfg.UserPluginsDir, "hello-other"),
		filepath.Join(cfg.UserPluginsDir, "hello-other.previous-1.0.0"),
	} {
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatalf("create %s: %v", path, err)
		}
	}

	backupErr := errors.New("backup removal failed")
	handler.plugins.removeAll = func(path string) error {
		if path == backupPath {
			return backupErr
		}

		return os.RemoveAll(path)
	}
	var logs bytes.Buffer
	handler.plugins.logger = slog.New(slog.NewTextHandler(&logs, nil))

	resp := postName(t, srv, "/api/mgmt/delete", "hello")

	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete status = %d, want 200", resp.StatusCode)
	}

	if _, exists := store.Get("hello"); exists {
		t.Fatal("deleted plugin state record remains")
	}

	if _, err := os.Stat(filepath.Join(cfg.UserPluginsDir, "hello")); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("main plugin directory remains after delete (stat error: %v)", err)
	}

	if info, err := os.Stat(backupPath); err != nil || !info.IsDir() {
		t.Errorf("failed backup removal changed backup (info=%v, err=%v)", info, err)
	}

	for _, path := range []string{
		filepath.Join(cfg.UserPluginsDir, "hello-other"),
		filepath.Join(cfg.UserPluginsDir, "hello-other.previous-1.0.0"),
	} {
		if info, err := os.Stat(path); err != nil || !info.IsDir() {
			t.Errorf("sibling plugin directory %s was not preserved (info=%v, err=%v)", path, info, err)
		}
	}

	output := logs.String()

	if !strings.Contains(output, "level=WARN") || !strings.Contains(output, "failed to remove plugin backup") || !strings.Contains(output, "backup removal failed") {
		t.Errorf("backup cleanup warning missing from logs: %q", output)
	}
}

func TestDeleteStalePluginRecordAfterFilesDisappear(t *testing.T) {
	srv, cfg := newTestServer(t)

	upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": noBackendManifest, "index.js": "x",
	})).Body.Close()

	if err := os.RemoveAll(filepath.Join(cfg.UserPluginsDir, "hello")); err != nil {
		t.Fatal(err)
	}

	del := postName(t, srv, "/api/mgmt/delete", "hello")

	defer del.Body.Close()

	if del.StatusCode != http.StatusOK {
		t.Fatalf("delete stale record status = %d, want 200", del.StatusCode)
	}

	if entries := listPlugins(t, srv, "/api/mgmt/list"); len(entries) != 0 {
		t.Fatalf("stale deleted plugin should not remain in list")
	}
}

func TestRegistryInstallCarriesOriginForInstalledAndPendingPlugins(t *testing.T) {
	keyID := "0123456789abcdef"
	tests := []struct {
		name   string
		files  map[string]string
		status int
	}{
		{
			name:   "installed",
			files:  map[string]string{"manifest.json": noBackendManifest, "index.js": "x"},
			status: http.StatusCreated,
		},
		{
			name: "pending approval",
			files: map[string]string{
				"manifest.json":  serviceBackendManifest,
				"index.js":       "x",
				"backend/run.sh": "#!/bin/sh\nexit 0\n",
			},
			status: http.StatusAccepted,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			srv, store, handler, _ := newLifecycleHarness(t, passthroughRuntime{}, nil)
			response := httptest.NewRecorder()
			archive := makeZip(t, test.files)
			origin := testPluginOriginForArchive(archive)

			handler.plugins.install(response, archive, installOrigin{source: state.SourceRegistry, origin: origin})

			if response.Code != test.status {
				t.Fatalf("install status = %d, want %d: %s", response.Code, test.status, response.Body.String())
			}

			var entry ListEntry

			if err := json.NewDecoder(response.Body).Decode(&entry); err != nil {
				t.Fatalf("decode install entry: %v", err)
			}

			if entry.Source != state.SourceRegistry || !reflect.DeepEqual(entry.Origin, origin) {
				t.Fatalf("install entry provenance = %q %+v, want registry %+v", entry.Source, entry.Origin, origin)
			}

			record, exists := store.Get(entry.Name)

			if !exists || record.Source != state.SourceRegistry || !reflect.DeepEqual(record.Origin, origin) {
				t.Fatalf("stored provenance = %+v, exists=%t", record, exists)
			}

			if test.status == http.StatusAccepted {
				approved := postName(t, srv, "/api/mgmt/approve", entry.Name)

				defer func() { _ = approved.Body.Close() }()

				var approvedEntry ListEntry

				if approved.StatusCode != http.StatusOK {
					t.Fatalf("approve status = %d, want 200", approved.StatusCode)
				}

				if err := json.NewDecoder(approved.Body).Decode(&approvedEntry); err != nil {
					t.Fatalf("decode approved entry: %v", err)
				}

				if approvedEntry.Source != state.SourceRegistry || !reflect.DeepEqual(approvedEntry.Origin, origin) {
					t.Fatalf("approved entry provenance = %q %+v, want registry %+v", approvedEntry.Source, approvedEntry.Origin, origin)
				}
			}

			audit := store.Snapshot().Audit

			if len(audit) == 0 || !strings.Contains(audit[0].Detail, keyID) {
				t.Fatalf("install audit = %+v, want origin key id %q", audit, keyID)
			}
		})
	}
}

func TestBuildListUsesOriginFromSnapshot(t *testing.T) {
	_, store, handler, _ := newLifecycleHarness(t, passthroughRuntime{}, nil)
	snapshotOrigin := &state.PluginOrigin{KeyID: strings.Repeat("a", 16), AuthorID: "snapshot", SHA256: strings.Repeat("b", 64)}
	laterOrigin := &state.PluginOrigin{KeyID: strings.Repeat("c", 16), AuthorID: "later", SHA256: strings.Repeat("d", 64)}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["hello"] = &state.Plugin{
			Name: "hello", Source: state.SourceRegistry, Approval: state.ApprovalApproved, Enabled: true,
			Manifest: json.RawMessage(noBackendManifest), Origin: snapshotOrigin,
		}

		return nil
	}); err != nil {
		t.Fatalf("seed registry plugin: %v", err)
	}

	handler.plugins.pluginSource = callbackPluginSource{onList: func() {
		if err := store.Mutate(func(st *state.State) error {
			st.Plugins["hello"].Origin = laterOrigin

			return nil
		}); err != nil {
			t.Errorf("change origin during list: %v", err)
		}
	}}

	entries, apiErr := handler.plugins.buildList()

	if apiErr != nil {
		t.Fatalf("build list: %v", apiErr)
	}

	entry, exists := findEntry(entries, "hello")

	if !exists || !reflect.DeepEqual(entry.Origin, snapshotOrigin) {
		t.Fatalf("list origin = %+v, exists=%t, want snapshot origin %+v", entry.Origin, exists, snapshotOrigin)
	}
}

func TestInstallRejectsInvalidProvenanceBeforeReadingArchive(t *testing.T) {
	badArchive := []byte("not a zip")
	validArchive := makeZip(t, map[string]string{"manifest.json": noBackendManifest, "index.js": "x"})
	wrongDigestOrigin := testPluginOriginForArchive(validArchive)
	wrongDigestOrigin.SHA256 = strings.Repeat("0", 64)
	tests := []struct {
		name   string
		data   []byte
		origin installOrigin
	}{
		{name: "registry without origin", data: badArchive, origin: installOrigin{source: state.SourceRegistry}},
		{name: "upload with origin", data: badArchive, origin: installOrigin{source: state.SourceUpload, origin: testPluginOriginForArchive(badArchive)}},
		{name: "registry digest mismatch", data: validArchive, origin: installOrigin{source: state.SourceRegistry, origin: wrongDigestOrigin}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, store, handler, cfg := newLifecycleHarness(t, passthroughRuntime{}, nil)
			response := httptest.NewRecorder()

			handler.plugins.install(response, test.data, test.origin)

			if response.Code != http.StatusInternalServerError {
				t.Fatalf("install status = %d, want 500: %s", response.Code, response.Body.String())
			}

			assertCode(t, response.Result(), httpx.CodeInternal)

			if _, exists := store.Get("hello"); exists {
				t.Fatal("invalid provenance wrote plugin state")
			}

			if _, err := os.Stat(filepath.Join(cfg.UserPluginsDir, "hello")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("invalid provenance extracted plugin files: %v", err)
			}
		})
	}
}

func TestDuplicateUploadConflicts(t *testing.T) {
	srv, _ := newTestServer(t)
	z := makeZip(t, map[string]string{
		"manifest.json":  backendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	})

	upload(t, srv, z).Body.Close()

	resp := upload(t, srv, z)

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate upload status = %d, want 409", resp.StatusCode)
	}

	assertCode(t, resp, "CONFLICT")
}

func TestBuiltinUploadConflicts(t *testing.T) {
	srv, cfg := newTestServer(t)

	writeBuiltinFixture(t, cfg, "core-demo")

	manifestJSON := `{"manifestVersion":1,"name":"core-demo","version":"1.0.0","type":"page","label":"Demo","entry":"index.js","route":"/demo"}`
	resp := upload(t, srv, makeZip(t, map[string]string{"manifest.json": manifestJSON, "index.js": "x"}))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("builtin upload status = %d, want 409", resp.StatusCode)
	}

	assertCode(t, resp, "CONFLICT")
}

func TestRenamedBuiltinNameUploadConflicts(t *testing.T) {
	srv, _ := newTestServer(t)
	manifestJSON := `{"manifestVersion":1,"name":"cpu-temp-widget","version":"1.0.0","type":"page","label":"Old plugin","entry":"index.js","route":"/old-plugin"}`
	resp := upload(t, srv, makeZip(t, map[string]string{"manifest.json": manifestJSON, "index.js": "x"}))

	defer closeTestBody(t, resp.Body)

	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("renamed builtin upload status = %d, want 409", resp.StatusCode)
	}

	assertCode(t, resp, "CONFLICT")
}

func TestListProjectsStagedUpdateForApprovedPlugin(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, _ := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	staged := uploadStagedUpdate(t, srv, strings.Replace(serviceBackendManifest, `"1.0.0"`, `"2.0.0"`, 1), "new")

	entries := listPlugins(t, srv, "/api/mgmt/list")
	entry, found := findEntry(entries, "svc")

	if !found || entry.Approval != state.ApprovalApproved || entry.PendingUpdate == nil ||
		entry.PendingUpdate.Digest != staged.PendingUpdate.Digest || entry.PendingUpdate.Version != "2.0.0" {
		t.Fatalf("list entry = %+v, found=%t; want approved plugin with staged update", entry, found)
	}
}

func TestRemovalPendingPluginDoesNotProjectStagedUpdate(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, _ := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)
	uploadStagedUpdate(t, srv, strings.Replace(serviceBackendManifest, `"1.0.0"`, `"2.0.0"`, 1), "new")

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].RemovalPending = true

		return nil
	}); err != nil {
		t.Fatalf("mark plugin removal pending: %v", err)
	}

	entries := listPlugins(t, srv, "/api/mgmt/list")
	entry, found := findEntry(entries, "svc")

	if !found || entry.PendingUpdate != nil {
		t.Fatalf("list entry = %+v, found=%t; want installed plugin without staged update projection", entry, found)
	}
}

func TestUploadInvalidManifest(t *testing.T) {
	srv, _ := newTestServer(t)
	bad := `{"manifestVersion": 1, "name": "BadName!!", "version": "1", "type": "widget", "label": "x", "entry": "index.js", "size": {"w":4,"h":3}}`

	resp := upload(t, srv, makeZip(t, map[string]string{"manifest.json": bad, "index.js": "x"}))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", resp.StatusCode)
	}

	assertCode(t, resp, "MANIFEST_INVALID")
}

func TestUploadNonZip(t *testing.T) {
	srv, _ := newTestServer(t)
	resp := upload(t, srv, []byte("this is not a zip file at all"))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", resp.StatusCode)
	}

	assertCode(t, resp, "INVALID_ZIP")
}

func TestUploadRejectsManifestPathCollision(t *testing.T) {
	srv, _ := newTestServer(t)
	response := upload(t, srv, makeZipEntries(t,
		zipTestEntry{name: "manifest.json", content: noBackendManifest},
		zipTestEntry{name: "./manifest.json", content: `{"manifestVersion":1}`},
		zipTestEntry{name: "index.js", content: "x"},
	))

	defer closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", response.StatusCode)
	}

	assertCode(t, response, "INVALID_ZIP")
}

func TestUploadMissingManifest(t *testing.T) {
	srv, _ := newTestServer(t)
	resp := upload(t, srv, makeZip(t, map[string]string{"index.js": "x"}))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", resp.StatusCode)
	}

	assertCode(t, resp, "MANIFEST_MISSING")
}

func TestUploadTooLarge(t *testing.T) {
	srv, _ := newTestServer(t)
	// Shrink the cap below the payload via a second server would need config access;
	// instead upload a body larger than the fixed 10 MB cap.
	big := bytes.Repeat([]byte("A"), int(11<<20))
	resp, err := http.Post(srv.URL+"/api/mgmt/upload", "application/zip", bytes.NewReader(big))
	if err != nil {
		t.Fatalf("upload: %v", err)
	}

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413", resp.StatusCode)
	}

	assertCode(t, resp, "UPLOAD_TOO_LARGE")
}

func TestUploadZipSlipRejected(t *testing.T) {
	srv, _ := newTestServer(t)
	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": noBackendManifest,
		"index.js":      "x",
		"../escape.txt": "pwned",
	}))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("zip-slip status = %d, want 400", resp.StatusCode)
	}

	assertCode(t, resp, "INVALID_ZIP")
}

func TestApproveUnknownPlugin(t *testing.T) {
	srv, _ := newTestServer(t)
	resp := postName(t, srv, "/api/mgmt/approve", "ghost")

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", resp.StatusCode)
	}
}

func TestApproveNonPendingConflicts(t *testing.T) {
	srv, _ := newTestServer(t)

	upload(t, srv, makeZip(t, map[string]string{"manifest.json": noBackendManifest, "index.js": "x"})).Body.Close()

	// hello is approved (no backend); approving again is a conflict.
	resp := postName(t, srv, "/api/mgmt/approve", "hello")

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("status = %d, want 409", resp.StatusCode)
	}
}

func TestBuiltinAppearsInList(t *testing.T) {
	srv, cfg := newTestServer(t)
	// Seed a builtin on disk.
	bdir := filepath.Join(builtinDirFor(cfg), "core-demo")

	if err := os.MkdirAll(bdir, 0o755); err != nil {
		t.Fatal(err)
	}

	builtin := `{"manifestVersion":1,"name":"core-demo","version":"2.0.0","type":"page","label":"Demo","entry":"index.js","route":"/demo"}`

	if err := os.WriteFile(filepath.Join(bdir, "manifest.json"), []byte(builtin), 0o644); err != nil {
		t.Fatal(err)
	}

	e, ok := findEntry(listPlugins(t, srv, "/api/mgmt/list"), "core-demo")

	if !ok {
		t.Fatalf("builtin not listed")
	}

	if e.Source != state.SourceBuiltin || e.Approval != state.ApprovalApproved || !e.Enabled {
		t.Errorf("builtin should be builtin/approved/enabled, got %s/%s/%v", e.Source, e.Approval, e.Enabled)
	}
}

func TestStatePluginNameReservesBuiltinInList(t *testing.T) {
	root := t.TempDir()
	builtinDir := filepath.Join(root, "builtin")
	cfg := Config{
		StagingDir:     filepath.Join(root, "staging"),
		UserPluginsDir: filepath.Join(root, "user-plugins"),
		Runtime:        passthroughRuntime{},
	}
	store, err := state.Open(filepath.Join(root, "data", "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["core-demo"] = &state.Plugin{
			Name:     "core-demo",
			Source:   state.SourceUpload,
			Approval: state.ApprovalPending,
			Manifest: json.RawMessage(`{"manifestVersion":1,"name":"core-demo","version":"1.0.0","type":"widget","label":"User","entry":"index.js","size":{"w":4,"h":3}}`),
		}

		return nil
	}); err != nil {
		t.Fatalf("seed state: %v", err)
	}

	writeBuiltinFixture(t, cfg, "core-demo")

	cfg.Store = store
	cfg.OpkgManager = opkg.NewStub(discardLogger())

	withPluginRegistry(&cfg, store, builtinDir)

	cfg.Logger = discardLogger()

	handler := New(cfg)
	mux := http.NewServeMux()

	handler.Register(mux)

	recorder := httptest.NewRecorder()

	mux.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/mgmt/list", nil))

	if recorder.Code != http.StatusOK {
		t.Fatalf("list status = %d, want 200", recorder.Code)
	}

	var body struct {
		Plugins []ListEntry `json:"plugins"`
	}

	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode list: %v", err)
	}

	if len(body.Plugins) != 1 {
		t.Fatalf("plugin count = %d, want 1: %+v", len(body.Plugins), body.Plugins)
	}

	if body.Plugins[0].Source != state.SourceUpload || body.Plugins[0].Approval != state.ApprovalPending {
		t.Fatalf("collision entry = %+v, want pending user entry", body.Plugins[0])
	}
}

func TestSymlinkedBuiltinAppearsInList(t *testing.T) {
	srv, cfg := newTestServer(t)

	if err := os.MkdirAll(builtinDirFor(cfg), 0o755); err != nil {
		t.Fatal(err)
	}

	sourceDir := filepath.Join(t.TempDir(), "clients-widget")

	if err := os.MkdirAll(sourceDir, 0o755); err != nil {
		t.Fatal(err)
	}

	builtin := `{"manifestVersion":1,"name":"clients-widget","version":"1.0.0","type":"widget","label":"Clients","entry":"index.js","size":{"w":4,"h":3}}`

	if err := os.WriteFile(filepath.Join(sourceDir, "manifest.json"), []byte(builtin), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink(sourceDir, filepath.Join(builtinDirFor(cfg), "clients-widget")); err != nil {
		t.Fatal(err)
	}

	if _, ok := findEntry(listPlugins(t, srv, "/api/mgmt/list"), "clients-widget"); !ok {
		t.Fatalf("symlinked builtin not listed")
	}
}

func TestUploadResponseCarriesInstalledAt(t *testing.T) {
	srv, cfg := newTestServer(t)

	zipBytes := makeZip(t, map[string]string{
		"manifest.json": `{"manifestVersion":1,"name":"up-widget","version":"0.1.0","type":"widget","label":"up-widget","entry":"index.js","size":{"w":4,"h":3}}`,
		"index.js":      "export function createInstance() {}",
	})
	resp := upload(t, srv, zipBytes)

	defer resp.Body.Close()

	var entry ListEntry

	if err := json.NewDecoder(resp.Body).Decode(&entry); err != nil {
		t.Fatalf("decode upload response: %v", err)
	}

	record, ok := cfg.Store.Get("up-widget")

	if !ok {
		t.Fatal("uploaded plugin missing from state")
	}

	if want := record.InstalledAt.UTC().Format(time.RFC3339Nano); entry.InstalledAt != want {
		t.Errorf("upload response installedAt = %q, want %q", entry.InstalledAt, want)
	}
}

func TestWrongMethodRejected(t *testing.T) {
	srv, _ := newTestServer(t)
	resp, err := http.Get(srv.URL + "/api/mgmt/upload") // upload is POST-only
	if err != nil {
		t.Fatal(err)
	}

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want 405", resp.StatusCode)
	}
}

func TestEnableDisableTogglesState(t *testing.T) {
	srv, _ := newTestServer(t)

	// Backend plugin without a daemon: approve → enabled, then disable/enable.
	upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  backendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\necho hi\n",
	})).Body.Close()
	postName(t, srv, "/api/mgmt/approve", "svc").Body.Close()

	dis := postName(t, srv, "/api/mgmt/disable", "svc")

	defer dis.Body.Close()

	if dis.StatusCode != http.StatusOK {
		t.Fatalf("disable status = %d, want 200", dis.StatusCode)
	}

	e, _ := findEntry(listPlugins(t, srv, "/api/mgmt/list"), "svc")

	if e.Enabled {
		t.Errorf("plugin should be disabled")
	}

	en := postName(t, srv, "/api/mgmt/enable", "svc")

	defer en.Body.Close()

	if en.StatusCode != http.StatusOK {
		t.Fatalf("enable status = %d, want 200", en.StatusCode)
	}

	e, _ = findEntry(listPlugins(t, srv, "/api/mgmt/list"), "svc")

	if !e.Enabled {
		t.Errorf("plugin should be enabled again")
	}
}

func TestLifecycleCharacterizesRuntimeAndCapabilityOrdering(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	controller := &capabilityTestController{available: true}
	srv, store := newLifecycleServer(t, runtime, controller)
	runtime.store = store
	controller.onChanged = func() {
		record, ok := store.Get("svc")

		if !ok {
			runtime.events = append(runtime.events, "capability:missing")

			return
		}

		runtime.events = append(runtime.events, fmt.Sprintf("capability:stored=%t", record.Enabled))
	}

	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  serviceBackendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	}))

	resp.Body.Close()

	approve := postName(t, srv, "/api/mgmt/approve", "svc")

	approve.Body.Close()

	runtime.events = nil
	disable := postName(t, srv, "/api/mgmt/disable", "svc")

	disable.Body.Close()

	if disable.StatusCode != http.StatusOK {
		t.Fatalf("disable status = %d, want 200", disable.StatusCode)
	}

	if want := []string{"execute:2/1", "stop:stored=true", "capability:stored=false"}; !reflect.DeepEqual(runtime.events, want) {
		t.Fatalf("disable event order = %#v, want %#v", runtime.events, want)
	}

	runtime.events = nil
	enable := postName(t, srv, "/api/mgmt/enable", "svc")

	enable.Body.Close()

	if enable.StatusCode != http.StatusOK {
		t.Fatalf("enable status = %d, want 200", enable.StatusCode)
	}

	if want := []string{"execute:1/0", "start:stored=approved/false:requested=approved/true", "capability:stored=true"}; !reflect.DeepEqual(runtime.events, want) {
		t.Fatalf("enable event order = %#v, want %#v", runtime.events, want)
	}

	audit := store.Snapshot().Audit
	gotActions := make([]string, 0, 4)

	for _, entry := range audit[len(audit)-4:] {
		gotActions = append(gotActions, entry.Action)
	}

	if want := []string{"upload", "approve", "disable", "enable"}; !reflect.DeepEqual(gotActions, want) {
		t.Fatalf("lifecycle audit actions = %#v, want %#v", gotActions, want)
	}
}

func TestEnableUnknownPlugin(t *testing.T) {
	srv, _ := newTestServer(t)
	resp := postName(t, srv, "/api/mgmt/enable", "ghost")

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", resp.StatusCode)
	}
}

func TestApproveInstallsOpkgDeps(t *testing.T) {
	srv, _ := newTestServer(t)

	// backendManifest declares opkg ["curl"].
	upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  backendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	})).Body.Close()
	postName(t, srv, "/api/mgmt/approve", "svc").Body.Close()

	// The stub opkg should now report curl installed.
	resp, err := http.Get(srv.URL + "/api/mgmt/opkg/list")
	if err != nil {
		t.Fatal(err)
	}

	defer resp.Body.Close()

	var out struct {
		Packages []opkg.PackageEntry `json:"packages"`
	}

	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}

	found := false

	for _, p := range out.Packages {
		if p.Name == "curl" && p.Status == "installed" {
			found = true
		}
	}

	if !found {
		t.Errorf("expected curl installed after approve, got %v", out.Packages)
	}
}

func TestOpkgInstallSuccessPreservesResponse(t *testing.T) {
	srv, _ := newTestServer(t)
	body, _ := json.Marshal(map[string][]string{"packages": {"curl"}})
	resp, err := http.Post(srv.URL+"/api/mgmt/opkg/install", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	var result struct {
		OK       bool     `json:"ok"`
		Message  string   `json:"message"`
		Packages []string `json:"packages"`
	}

	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		t.Fatal(err)
	}

	if !result.OK || result.Message != "1 package(s) installed" || len(result.Packages) != 1 || result.Packages[0] != "curl" {
		t.Errorf("install response = %+v", result)
	}
}

func TestCapabilityEnablePersistsBeforeReconcileFailure(t *testing.T) {
	controller := &capabilityTestController{available: true, changeErr: capabilitySocketStartFailure{}}
	srv, store := newCapabilityServer(t, controller)

	installCapabilityPlugin(t, srv, "capable")

	resp := postCapability(t, srv, "capable", "persistent-rci-session:write", true)

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", resp.StatusCode)
	}

	assertCode(t, resp, "RCI_SOCKET_START_FAILED")

	if !store.HasCapabilityGrant("capable", "persistent-rci-session:write") {
		t.Fatal("grant was not persisted before reconcile failure")
	}

	if controller.changes != 1 {
		t.Fatalf("capability changes = %d, want 1", controller.changes)
	}

	if got := store.Snapshot().Audit[len(store.Snapshot().Audit)-1].Action; got != "capability-enable" {
		t.Fatalf("last audit action = %q", got)
	}
}

func TestCapabilityEnableUnavailableDoesNotPersist(t *testing.T) {
	controller := &capabilityTestController{available: false}
	srv, store := newCapabilityServer(t, controller)

	installCapabilityPlugin(t, srv, "capable")

	resp := postCapability(t, srv, "capable", "persistent-rci-session:write", true)

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("status = %d, want 409", resp.StatusCode)
	}

	assertCode(t, resp, "CONTROLLER_SESSION_UNAVAILABLE")

	if store.HasCapabilityGrant("capable", "persistent-rci-session:write") {
		t.Fatal("unavailable enable persisted a true grant")
	}

	if controller.changes != 0 {
		t.Fatalf("capability changes = %d, want 0", controller.changes)
	}
}

func TestCapabilityDisableWithNilControllerPersistsFalse(t *testing.T) {
	srv, store := newCapabilityServer(t, nil)

	installCapabilityPlugin(t, srv, "capable")

	if err := store.SetCapabilityGrant("capable", "persistent-rci-session:write", true); err != nil {
		t.Fatalf("seed grant: %v", err)
	}

	resp := postCapability(t, srv, "capable", "persistent-rci-session:write", false)

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	if store.HasCapabilityGrant("capable", "persistent-rci-session:write") {
		t.Fatal("nil-controller disable did not persist false")
	}
}

func TestCapabilityListProjectsOnlyDeclaredAllowlistedGrants(t *testing.T) {
	controller := &capabilityTestController{available: true}
	srv, store := newCapabilityServer(t, controller)

	installCapabilityPlugin(t, srv, "capable")
	installNoCapabilityPlugin(t, srv, "plain")

	if err := store.SetCapabilityGrant("capable", "persistent-rci-session:write", true); err != nil {
		t.Fatalf("seed declared grant: %v", err)
	}

	if err := store.SetCapabilityGrant("capable", "future-capability", true); err != nil {
		t.Fatalf("seed future grant: %v", err)
	}

	if err := store.SetCapabilityGrant("plain", "persistent-rci-session:write", true); err != nil {
		t.Fatalf("seed undeclared grant: %v", err)
	}

	entries := listPlugins(t, srv, "/api/mgmt/list")
	capable, ok := findEntry(entries, "capable")

	if !ok {
		t.Fatal("capable plugin missing")
	}

	if len(capable.Capabilities) != 1 || capable.Capabilities[0] != "persistent-rci-session:write" {
		t.Fatalf("capabilities = %#v", capable.Capabilities)
	}

	if len(capable.CapabilityGrants) != 1 || !capable.CapabilityGrants["persistent-rci-session:write"] {
		t.Fatalf("capability grants = %#v", capable.CapabilityGrants)
	}

	plain, ok := findEntry(entries, "plain")

	if !ok {
		t.Fatal("plain plugin missing")
	}

	if len(plain.Capabilities) != 0 || len(plain.CapabilityGrants) != 0 {
		t.Fatalf("undeclared projection = %+v", plain)
	}
}

func TestDeletePurgesCapabilityGrants(t *testing.T) {
	controller := &capabilityTestController{available: true}
	srv, store := newCapabilityServer(t, controller)

	installCapabilityPlugin(t, srv, "capable")

	if err := store.SetCapabilityGrant("capable", "persistent-rci-session:write", true); err != nil {
		t.Fatalf("seed grant: %v", err)
	}

	resp := postName(t, srv, "/api/mgmt/delete", "capable")

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete status = %d, want 200", resp.StatusCode)
	}

	if _, exists := store.Snapshot().CapabilityGrants["capable"]; exists {
		t.Fatal("delete retained capability grants")
	}

	audit := store.Snapshot().Audit

	if len(audit) == 0 || audit[len(audit)-1].Action != "delete" || audit[len(audit)-1].Detail != "plugin removed by operator; capability grants purged" {
		t.Fatalf("delete audit = %+v", audit)
	}

	if controller.changes != 1 {
		t.Fatalf("delete capability changes = %d, want 1", controller.changes)
	}
}

func TestPluginLifecycleReconcilesPersistentCapability(t *testing.T) {
	controller := &capabilityTestController{available: true}
	srv, store := newCapabilityServer(t, controller)

	installCapabilityPlugin(t, srv, "capable")

	if err := store.SetCapabilityGrant("capable", "persistent-rci-session:write", true); err != nil {
		t.Fatalf("seed grant: %v", err)
	}

	disable := postName(t, srv, "/api/mgmt/disable", "capable")

	if disable.StatusCode != http.StatusOK {
		t.Fatalf("disable status = %d, want 200", disable.StatusCode)
	}

	disable.Body.Close()

	if controller.changes != 1 {
		t.Fatalf("disable capability changes = %d, want 1", controller.changes)
	}

	enable := postName(t, srv, "/api/mgmt/enable", "capable")

	if enable.StatusCode != http.StatusOK {
		t.Fatalf("enable status = %d, want 200", enable.StatusCode)
	}

	enable.Body.Close()

	if controller.changes != 2 {
		t.Fatalf("enable capability changes = %d, want 2", controller.changes)
	}
}

func assertCode(t *testing.T, resp *http.Response, wantCode string) {
	t.Helper()

	var env struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}

	if err := json.NewDecoder(resp.Body).Decode(&env); err != nil {
		t.Fatalf("decode error envelope: %v", err)
	}

	if env.Error.Code != wantCode {
		t.Errorf("error code = %q, want %q", env.Error.Code, wantCode)
	}
}

func TestServiceCapacityErrorRequiresSentinel(t *testing.T) {
	if !serviceCapacityError(backend.ErrServiceCapacityExceeded) {
		t.Fatal("service capacity sentinel was not classified as service capacity")
	}

	if !serviceCapacityError(fmt.Errorf("activation failed: %w", backend.ErrServiceCapacityExceeded)) {
		t.Fatal("wrapped service capacity sentinel was not classified as service capacity")
	}

	if serviceCapacityError(errors.New("service capacity exceeded")) {
		t.Fatal("same-message non-sentinel error was classified as service capacity")
	}

	if serviceCapacityError(fmt.Errorf("activation failed: %w", errors.New("service capacity exceeded"))) {
		t.Fatal("wrapped same-message non-sentinel error was classified as service capacity")
	}
}
