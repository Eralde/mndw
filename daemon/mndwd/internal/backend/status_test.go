package backend

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

func TestProjectRuntimeStatusUsesBackendStateVocabulary(t *testing.T) {
	tests := []struct {
		name       string
		service    ServiceState
		wantState  BackendState
		wantReason BackendStateReason
	}{
		{name: "ready", service: StateReady, wantState: BackendStateReady},
		{name: "starting", service: StateStarting, wantState: BackendStateStarting},
		{name: "stopped", service: StateStopped, wantState: BackendStateUnavailable},
		{name: "backoff", service: StateBackoff, wantState: BackendStateUnavailable, wantReason: BackendStateReasonBackoff},
		{name: "failed", service: StateFailed, wantState: BackendStateUnavailable, wantReason: BackendStateReasonFailed},
		{name: "capacity blocked", service: StateCapacityBlocked, wantState: BackendStateUnavailable, wantReason: BackendStateReasonCapacity},
		{name: "unknown", service: "unknown", wantState: BackendStateUnavailable},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := ProjectRuntimeStatus(RuntimeStatus{State: test.service})

			if got.State != test.wantState || got.Reason != test.wantReason {
				t.Fatalf("projection = (%q, %q), want (%q, %q)", got.State, got.Reason, test.wantState, test.wantReason)
			}
		})
	}
}

func TestProjectBackendStatusMapsLifecycleAndRuntimeStates(t *testing.T) {
	now := time.Date(2026, time.August, 14, 12, 0, 0, 0, time.UTC)
	runtime := newStatusTestRuntime(now)
	gateway := &Gateway{runtime: runtime, activationGates: NewActivationGateRegistry()}

	service := statusTestPlugin(t, "demo", manifest.BackendKindService, 1, state.ApprovalApproved, true, nil)
	exec := statusTestPlugin(t, "exec", manifest.BackendKindExec, 0, state.ApprovalApproved, true, nil)

	tests := []struct {
		name        string
		plugin      *registry.Plugin
		status      RuntimeStatus
		maintenance bool
		wantState   BackendState
		wantRetry   *int
	}{
		{name: "exec ready", plugin: exec, wantState: "ready"},
		{name: "service ready", plugin: service, status: RuntimeStatus{State: StateReady}, wantState: "ready"},
		{name: "service starting", plugin: service, status: RuntimeStatus{State: StateStarting, NextAttemptAt: timePtr(now.Add(3 * time.Second))}, wantState: "starting", wantRetry: intPtr(3)},
		{name: "service backoff", plugin: service, status: RuntimeStatus{State: StateBackoff}, wantState: "starting"},
		{name: "service capacity blocked", plugin: service, status: RuntimeStatus{State: StateCapacityBlocked}, wantState: "starting"},
		{name: "service stopped", plugin: service, status: RuntimeStatus{State: StateStopped}, wantState: "unavailable"},
		{name: "service failed", plugin: service, status: RuntimeStatus{State: StateFailed}, wantState: "unavailable"},
		{name: "missing supervisor record", plugin: service, wantState: "unavailable"},
		{name: "maintenance", plugin: service, maintenance: true, wantState: "maintenance", wantRetry: intPtr(2)},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			resetSupervisorServicesForTest(runtime.supervisor)

			if test.status.State != "" {
				setSupervisorServiceRecordForTest(runtime.supervisor, test.plugin.Name, &serviceRecord{status: test.status})
			}

			setTrafficBlockedForTest(runtime, test.plugin.Name, test.maintenance)

			got := gateway.projectBackendStatus(test.plugin, now)

			if got.State != test.wantState {
				t.Fatalf("state = %q, want %q", got.State, test.wantState)
			}

			if !sameIntPointer(got.RetryAfterSeconds, test.wantRetry) {
				t.Fatalf("retry = %v, want %v", got.RetryAfterSeconds, test.wantRetry)
			}
		})
	}
}

func TestProjectBackendStatusUsesLifecyclePrecedenceAndStaticCompatibility(t *testing.T) {
	now := time.Date(2026, time.August, 14, 12, 0, 0, 0, time.UTC)
	runtime := newStatusTestRuntime(now)
	gateway := &Gateway{runtime: runtime, activationGates: NewActivationGateRegistry()}

	disabled := statusTestPlugin(t, "disabled", manifest.BackendKindService, 2, state.ApprovalApproved, false, nil)
	notApproved := statusTestPlugin(t, "pending", manifest.BackendKindService, 2, state.ApprovalPending, true, nil)
	incompatible := statusTestPlugin(t, "incompatible", manifest.BackendKindService, 2, state.ApprovalApproved, true, nil)

	for _, test := range []struct {
		name        string
		plugin      *registry.Plugin
		maintenance bool
		wantState   BackendState
	}{
		{name: "disabled before maintenance", plugin: disabled, maintenance: true, wantState: "disabled"},
		{name: "not approved before maintenance", plugin: notApproved, maintenance: true, wantState: "not-approved"},
		{name: "incompatible", plugin: incompatible, wantState: "incompatible"},
	} {
		t.Run(test.name, func(t *testing.T) {
			setTrafficBlockedForTest(runtime, test.plugin.Name, test.maintenance)

			got := gateway.projectBackendStatus(test.plugin, now)

			if got.State != test.wantState {
				t.Fatalf("state = %q, want %q", got.State, test.wantState)
			}
		})
	}

	got := gateway.projectBackendStatus(incompatible, now)

	if got.RequiredProtocol == nil || *got.RequiredProtocol != 2 || got.SupportedProtocols == nil || len(*got.SupportedProtocols) != 1 || (*got.SupportedProtocols)[0] != 1 {
		t.Fatalf("incompatible protocol fields = %#v", got)
	}
}

func TestProjectBackendStatusApprovalPrecedesEnabled(t *testing.T) {
	now := time.Date(2026, time.August, 14, 12, 0, 0, 0, time.UTC)
	runtime := newStatusTestRuntime(now)
	gates := NewActivationGateRegistry()

	gates.Register(manifest.PersistentRCISessionReadCapability, ActivationGate(func(_, capability string) []ActivationBlocker {
		return []ActivationBlocker{{Capability: capability, Reason: BlockerNotGranted}}
	}))

	gateway := &Gateway{runtime: runtime, activationGates: gates}

	approvedEnabled := statusTestPlugin(t, "approved-enabled", manifest.BackendKindService, 1, state.ApprovalApproved, true, nil)
	approvedDisabled := statusTestPlugin(t, "approved-disabled", manifest.BackendKindService, 1, state.ApprovalApproved, false, nil)
	pendingEnabled := statusTestPlugin(t, "pending-enabled", manifest.BackendKindService, 1, state.ApprovalPending, true, nil)
	pendingDisabled := statusTestPlugin(t, "pending-disabled", manifest.BackendKindService, 1, state.ApprovalPending, false, nil)
	pendingGated := statusTestPlugin(t, "pending-gated", manifest.BackendKindService, 1, state.ApprovalPending, true, []string{manifest.PersistentRCISessionReadCapability})
	approvedGated := statusTestPlugin(t, "approved-gated", manifest.BackendKindService, 1, state.ApprovalApproved, true, []string{manifest.PersistentRCISessionReadCapability})
	// Durable state only records pending/approved, but any non-approved value
	// must project as not-approved rather than fall through to the enabled gate.
	unrecognizedApproval := statusTestPlugin(t, "unrecognized", manifest.BackendKindService, 1, state.Approval("revoked"), false, nil)
	backendless := statusTestBackendlessPlugin(t, "backendless")

	for _, test := range []struct {
		name        string
		plugin      *registry.Plugin
		status      RuntimeStatus
		maintenance bool
		wantState   BackendState
	}{
		{name: "no plugin", wantState: "unavailable"},
		{name: "no backend", plugin: backendless, wantState: "unavailable"},
		{name: "pending and disabled", plugin: pendingDisabled, wantState: "not-approved"},
		{name: "pending and enabled", plugin: pendingEnabled, wantState: "not-approved"},
		{name: "pending while maintenance", plugin: pendingDisabled, maintenance: true, wantState: "not-approved"},
		{name: "pending behind activation gate", plugin: pendingGated, wantState: "not-approved"},
		{name: "unrecognized approval", plugin: unrecognizedApproval, wantState: "not-approved"},
		{name: "approved and disabled", plugin: approvedDisabled, status: RuntimeStatus{State: StateReady}, wantState: "disabled"},
		{name: "approved and disabled while maintenance", plugin: approvedDisabled, maintenance: true, wantState: "disabled"},
		{name: "approved and enabled", plugin: approvedEnabled, status: RuntimeStatus{State: StateReady}, wantState: "ready"},
		{name: "approved and enabled while maintenance", plugin: approvedEnabled, maintenance: true, wantState: "maintenance"},
		{name: "approved and enabled behind activation gate", plugin: approvedGated, wantState: "blocked"},
	} {
		t.Run(test.name, func(t *testing.T) {
			resetSupervisorServicesForTest(runtime.supervisor)

			if test.status.State != "" {
				setSupervisorServiceRecordForTest(runtime.supervisor, test.plugin.Name, &serviceRecord{status: test.status})
			}

			if test.plugin != nil {
				setTrafficBlockedForTest(runtime, test.plugin.Name, test.maintenance)
			}

			got := gateway.projectBackendStatus(test.plugin, now)

			if got.State != test.wantState {
				t.Fatalf("state = %q, want %q", got.State, test.wantState)
			}
		})
	}
}

func TestProjectBackendStatusExecSkipsActivationEvaluation(t *testing.T) {
	now := time.Date(2026, time.August, 14, 12, 0, 0, 0, time.UTC)
	var calls int
	gates := NewActivationGateRegistry()

	gates.Register(manifest.PersistentRCISessionWriteCapability, ActivationGate(func(_, capability string) []ActivationBlocker {
		calls++

		return []ActivationBlocker{{Capability: capability, Reason: "not-granted"}}
	}))

	gateway := &Gateway{runtime: NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()}), activationGates: gates}
	plugin := statusTestPlugin(t, "exec", manifest.BackendKindExec, 0, state.ApprovalApproved, true, []string{manifest.PersistentRCISessionWriteCapability})

	got := gateway.projectBackendStatus(plugin, now)

	if got.State != "ready" {
		t.Fatalf("state = %q, want ready", got.State)
	}

	if calls != 0 {
		t.Fatalf("activation evaluator calls = %d, want 0", calls)
	}
}

func TestProjectBackendStatusPreservesTypedBlockerWireValues(t *testing.T) {
	gates := NewActivationGateRegistry()

	gates.Register(manifest.PersistentRCISessionReadCapability, ActivationGate(func(_, capability string) []ActivationBlocker {
		return []ActivationBlocker{
			{Capability: capability, Reason: BlockerNotGranted},
			{Capability: capability, Reason: BlockerPrerequisiteUnavailable, Prerequisite: "controller-token"},
		}
	}))

	gateway := &Gateway{runtime: NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()}), activationGates: gates}
	plugin := statusTestPlugin(t, "demo", manifest.BackendKindService, 1, state.ApprovalApproved, true, []string{manifest.PersistentRCISessionReadCapability})

	got, err := json.Marshal(gateway.projectBackendStatus(plugin, time.Time{}))
	if err != nil {
		t.Fatal(err)
	}

	want := `{"kind":"service","state":"blocked","retryAfterSeconds":null,"blockers":[{"capability":"persistent-rci-session:read","reason":"not-granted"},{"capability":"persistent-rci-session:read","reason":"prerequisite-unavailable","prerequisite":"controller-token"}]}`

	if string(got) != want {
		t.Fatalf("status JSON = %s, want %s", got, want)
	}
}

func TestRetryAfterSecondsUsesFutureCeilingAndExpiresToNull(t *testing.T) {
	now := time.Date(2026, time.August, 14, 12, 0, 0, 0, time.UTC)

	for _, test := range []struct {
		name string
		next *time.Time
		want *int
	}{
		{name: "missing", want: nil},
		{name: "equal", next: timePtr(now), want: nil},
		{name: "past", next: timePtr(now.Add(-time.Millisecond)), want: nil},
		{name: "subsecond future", next: timePtr(now.Add(200 * time.Millisecond)), want: intPtr(1)},
		{name: "fractional future", next: timePtr(now.Add(3200 * time.Millisecond)), want: intPtr(4)},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := retryAfterSeconds(now, test.next); !sameIntPointer(got, test.want) {
				t.Fatalf("retryAfterSeconds() = %v, want %v", got, test.want)
			}
		})
	}
}

func TestStatusHandlerAuthenticatesBeforeResolutionAndSanitizesResponse(t *testing.T) {
	registry, store := statusTestRegistry(t)
	plugin := statusTestPlugin(t, "demo", manifest.BackendKindService, 1, state.ApprovalApproved, true, nil)

	statusTestStorePlugin(t, store, plugin)
	statusTestStoreBackendless(t, store, "backendless")

	auth := &statusTestAuthenticator{err: httpx.NewError(http.StatusUnauthorized, httpx.CodeUnauthorized, "unauthorized")}
	gateway := NewGateway(GatewayConfig{}, registry, auth, NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()}), backendTestLogger())
	mux := http.NewServeMux()

	gateway.Register(mux)

	unauthenticated := httptest.NewRecorder()

	mux.ServeHTTP(unauthenticated, httptest.NewRequest(http.MethodGet, "/api/plugins/unknown/_mndw/status", nil))

	if unauthenticated.Code != http.StatusUnauthorized || auth.calls != 1 {
		t.Fatalf("unauthenticated status = %d, auth calls = %d", unauthenticated.Code, auth.calls)
	}

	auth.err = nil
	known := httptest.NewRecorder()

	mux.ServeHTTP(known, httptest.NewRequest(http.MethodGet, "/api/plugins/demo/_mndw/status", nil))

	if known.Code != http.StatusOK || known.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("known status = %d, cache-control = %q", known.Code, known.Header().Get("Cache-Control"))
	}

	body := known.Body.String()

	for _, forbidden := range []string{"lastError", "lastExit", "recentStderr", "restartCount", "consecutiveFailures", "process", "socket"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("status body contains forbidden field %q: %s", forbidden, body)
		}
	}

	backendless := httptest.NewRecorder()

	mux.ServeHTTP(backendless, httptest.NewRequest(http.MethodGet, "/api/plugins/backendless/_mndw/status", nil))

	if backendless.Code != http.StatusNotFound {
		t.Fatalf("backendless status = %d, want 404", backendless.Code)
	}
}

type statusTestAuthenticator struct {
	calls int
	err   *httpx.APIError
}

func (a *statusTestAuthenticator) Authenticate(*http.Request) *httpx.APIError {
	a.calls++

	return a.err
}

func statusTestRegistry(t *testing.T) (*registry.Registry, *state.Store) {
	t.Helper()

	root := t.TempDir()
	store, err := state.Open(filepath.Join(root, "state", "state.json"))
	if err != nil {
		t.Fatalf("open status registry: %v", err)
	}

	return registry.NewWithLogger(store, filepath.Join(root, "plugins"), filepath.Join(root, "builtins"), backendTestLogger()), store
}

func statusTestStorePlugin(t *testing.T, store *state.Store, plugin *registry.Plugin) {
	t.Helper()

	if len(plugin.ManifestJSON) == 0 {
		t.Fatal("status test plugin has no source manifest JSON")
	}

	data := plugin.ManifestJSON

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins[plugin.Name] = &state.Plugin{
			Name:     plugin.Name,
			Source:   state.SourceUpload,
			Approval: plugin.Approval,
			Enabled:  plugin.Enabled,
			Manifest: data,
		}

		return nil
	}); err != nil {
		t.Fatalf("store status plugin: %v", err)
	}
}

func statusTestStoreBackendless(t *testing.T, store *state.Store, name string) {
	t.Helper()

	data := []byte(fmt.Sprintf(`{"manifestVersion":1,"name":"%s","version":"1.0.0","type":"page","label":"%s","entry":"index.js","route":"/%s"}`, name, name, name))

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins[name] = &state.Plugin{Name: name, Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: true, Manifest: data}

		return nil
	}); err != nil {
		t.Fatalf("store backendless plugin: %v", err)
	}
}

func newStatusTestRuntime(now time.Time) *Runtime {
	return NewRuntime(RuntimeConfig{
		SupportedServiceProtocols: []int{1},
		Supervisor:                SupervisorConfig{Now: func() time.Time { return now }},
	})
}

func setTrafficBlockedForTest(runtime *Runtime, pluginID string, blocked bool) {
	if !blocked {
		setSupervisorTransitionForTest(runtime.supervisor, pluginID, nil)

		return
	}

	setSupervisorTransitionForTest(runtime.supervisor, pluginID, &transition{intent: IntentStop})
}

func statusTestBackendlessPlugin(t *testing.T, name string) *registry.Plugin {
	t.Helper()

	data := []byte(fmt.Sprintf(`{"manifestVersion":1,"name":"%s","version":"1.0.0","type":"page","label":"%s","entry":"index.js","route":"/%s"}`, name, name, name))
	parsed, canonical, err := manifest.ValidateCanonical(data)
	if err != nil {
		t.Fatalf("validate backendless status plugin: %v", err)
	}

	return &registry.Plugin{Name: name, Dir: t.TempDir(), Manifest: parsed, ManifestJSON: canonical, Approval: state.ApprovalApproved, Enabled: true}
}

func statusTestPlugin(t *testing.T, name string, kind manifest.BackendKind, protocol int, approval state.Approval, enabled bool, capabilities []string) *registry.Plugin {
	t.Helper()

	capabilityJSON := "[]"

	if len(capabilities) > 0 {
		capabilityJSON = fmt.Sprintf(`["%s"]`, capabilities[0])
	}

	backend := fmt.Sprintf(`"kind":"%s","routes":[{"id":"status","transport":"http","method":"GET","path":"status","command":"backend/status.sh"}]`, kind)

	if kind == manifest.BackendKindService {
		backend = fmt.Sprintf(`"kind":"%s","protocolVersion":%d,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]`, kind, protocol)
	}

	data := []byte(fmt.Sprintf(`{"manifestVersion":1,"name":"%s","version":"1.0.0","type":"page","label":"%s","entry":"index.js","route":"/%s","capabilities":%s,"backend":{%s}}`, name, name, name, capabilityJSON, backend))
	parsed, canonical, err := manifest.ValidateCanonical(data)
	if err != nil {
		t.Fatalf("validate status plugin: %v", err)
	}

	return &registry.Plugin{Name: name, Dir: t.TempDir(), Manifest: parsed, ManifestJSON: canonical, Approval: approval, Enabled: enabled}
}

func intPtr(value int) *int { return &value }

func timePtr(value time.Time) *time.Time { return &value }

func sameIntPointer(left, right *int) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}

	return *left == *right
}
