package mgmt

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/state"
)

func mwsControllerManifest(name string) string {
	return `{"manifestVersion":1,"name":"` + name + `","version":"1.0.0","type":"page","label":"MWS","entry":"index.js","route":"/` + name +
		`","capabilities":["mws-controller","persistent-rci-session:write"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"nodes","transport":"http","method":"GET","path":"nodes"}]}}`
}

// extenderActivationGates blocks mws-controller as on an extender and leaves the persistent-RCI write grant missing.
func extenderActivationGates() *backend.ActivationGateRegistry {
	gates := unmetWriteActivationGates()

	gates.Register("mws-controller", func(_, capability string) []backend.ActivationBlocker {
		return []backend.ActivationBlocker{{
			Capability:   capability,
			Reason:       backend.BlockerPrerequisiteUnavailable,
			Prerequisite: backend.BlockerPrerequisiteRouterMode,
		}}
	})

	return gates
}

func TestListCarriesDeviceConditionBlockersWhateverTheEnabledFlag(t *testing.T) {
	installedAt := time.Date(2026, 12, 8, 9, 30, 0, 0, time.UTC)
	seed := func(store *state.Store) {
		seedGoldenPlugin(t, store, "mws-on", state.ApprovalApproved, true, mwsControllerManifest("mws-on"), installedAt)
		seedGoldenPlugin(t, store, "mws-off", state.ApprovalApproved, false, mwsControllerManifest("mws-off"), installedAt)
		seedGoldenPlugin(t, store, "mws-pending", state.ApprovalPending, false, mwsControllerManifest("mws-pending"), installedAt)
	}

	blockers := listActivationBlockers(t, extenderActivationGates(), seed)
	routerMode := ActivationBlocker{Capability: "mws-controller", Reason: backend.BlockerPrerequisiteUnavailable, Prerequisite: backend.BlockerPrerequisiteRouterMode}

	// Enabled: every blocker, in manifest capability order.
	if got := blockers["mws-on"]; len(got) != 3 || got[0] != routerMode {
		t.Fatalf("mws-on = %#v, want the router-mode blocker first, then the two write blockers", got)
	}

	// Disabled: only the device condition, so the row can say why it cannot be enabled.
	if got := blockers["mws-off"]; len(got) != 1 || got[0] != routerMode {
		t.Fatalf("mws-off = %#v, want only %#v", got, routerMode)
	}

	if got := blockers["mws-pending"]; len(got) != 0 {
		t.Fatalf("mws-pending = %#v, want none before approval", got)
	}
}

func TestEnableRefusesAPluginTheDeviceCannotRun(t *testing.T) {
	runtime := &goldenRuntime{}
	srv, store, _, _ := newLifecycleHarnessWith(t, runtime, &capabilityTestController{available: true}, func(cfg *Config) {
		cfg.ActivationGates = extenderActivationGates()
	})

	seedGoldenPlugin(t, store, "mws-off", state.ApprovalApproved, false, mwsControllerManifest("mws-off"), time.Date(2026, 12, 8, 9, 30, 0, 0, time.UTC))

	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}

	if err := json.Unmarshal(readBody(t, postName(t, srv, "/api/mgmt/enable", "mws-off"), http.StatusConflict), &body); err != nil {
		t.Fatalf("decode enable error: %v", err)
	}

	if body.Error.Code != "BACKEND_BLOCKED" {
		t.Fatalf("enable error code = %q, want BACKEND_BLOCKED", body.Error.Code)
	}

	if record, ok := store.Get("mws-off"); !ok || record.Enabled {
		t.Fatalf("record = %#v, want it kept disabled", record)
	}

	if len(runtime.calls) != 0 {
		t.Fatalf("runtime calls = %#v, want none", runtime.calls)
	}
}

type recordingDeviceFacts struct {
	cookies []string
}

func (r *recordingDeviceFacts) LearnDeviceFactsWithCookie(_ context.Context, cookie string) {
	r.cookies = append(r.cookies, cookie)
}

func TestListLearnsDeviceFactsWithTheOperatorCookie(t *testing.T) {
	facts := &recordingDeviceFacts{}
	srv, _, _, _ := newLifecycleHarnessWith(t, &goldenRuntime{}, &capabilityTestController{available: true}, func(cfg *Config) {
		cfg.DeviceFacts = facts
	})

	request, err := http.NewRequest(http.MethodGet, srv.URL+"/api/mgmt/list", nil)
	if err != nil {
		t.Fatal(err)
	}

	request.Header.Set("Cookie", "session=abc")

	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("GET list: %v", err)
	}

	readBody(t, response, http.StatusOK)

	if len(facts.cookies) != 1 || facts.cookies[0] != "session=abc" {
		t.Fatalf("cookies = %v, want the operator's cookie once", facts.cookies)
	}
}
