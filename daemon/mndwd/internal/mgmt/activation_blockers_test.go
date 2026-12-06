package mgmt

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/state"
)

// unmetWriteActivationGates registers a gate that always reports the grant as missing and
// the controller token as an unavailable prerequisite, for the persistent-RCI write capability.
func unmetWriteActivationGates() *backend.ActivationGateRegistry {
	gates := backend.NewActivationGateRegistry()

	gates.Register("persistent-rci-session:write", func(_, capability string) []backend.ActivationBlocker {
		return []backend.ActivationBlocker{
			{Capability: capability, Reason: backend.BlockerNotGranted},
			{
				Capability:   capability,
				Reason:       backend.BlockerPrerequisiteUnavailable,
				Prerequisite: backend.BlockerPrerequisiteControllerToken,
			},
		}
	})

	return gates
}

func listActivationBlockers(t *testing.T, gates *backend.ActivationGateRegistry, seed func(*state.Store)) map[string][]ActivationBlocker {
	t.Helper()

	srv, store, _, _ := newLifecycleHarnessWith(t, &goldenRuntime{}, &capabilityTestController{available: true}, func(cfg *Config) {
		cfg.ActivationGates = gates
	})

	seed(store)

	resp, err := http.Get(srv.URL + "/api/mgmt/list")
	if err != nil {
		t.Fatalf("GET list: %v", err)
	}

	var body struct {
		Plugins []struct {
			Name               string              `json:"name"`
			ActivationBlockers []ActivationBlocker `json:"activationBlockers"`
		} `json:"plugins"`
	}

	if err := json.Unmarshal(readBody(t, resp, http.StatusOK), &body); err != nil {
		t.Fatalf("decode list: %v", err)
	}

	blockers := make(map[string][]ActivationBlocker, len(body.Plugins))

	for _, plugin := range body.Plugins {
		blockers[plugin.Name] = plugin.ActivationBlockers
	}

	return blockers
}

func TestListCarriesActivationBlockersForApprovedEnabledServiceBackends(t *testing.T) {
	installedAt := time.Date(2026, 9, 1, 9, 30, 0, 0, time.UTC)
	seed := func(store *state.Store) {
		seedGoldenPlugin(t, store, "blocked", state.ApprovalApproved, true, `{"manifestVersion":1,"name":"blocked","version":"1.0.0","type":"page","label":"X","entry":"index.js","route":"/x","capabilities":["persistent-rci-session:write"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`, installedAt)
		seedGoldenPlugin(t, store, "disabled", state.ApprovalApproved, false, `{"manifestVersion":1,"name":"disabled","version":"1.0.0","type":"page","label":"X","entry":"index.js","route":"/d","capabilities":["persistent-rci-session:write"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`, installedAt)
		seedGoldenPlugin(t, store, "pending", state.ApprovalPending, false, `{"manifestVersion":1,"name":"pending","version":"1.0.0","type":"page","label":"X","entry":"index.js","route":"/p","capabilities":["persistent-rci-session:write"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`, installedAt)
		seedGoldenPlugin(t, store, "no-backend", state.ApprovalApproved, true, `{"manifestVersion":1,"name":"no-backend","version":"1.0.0","type":"page","label":"X","entry":"index.js","route":"/n","capabilities":["persistent-rci-session:write"]}`, installedAt)
		seedGoldenPlugin(t, store, "exec-backend", state.ApprovalApproved, true, `{"manifestVersion":1,"name":"exec-backend","version":"1.0.0","type":"widget","label":"X","entry":"index.js","size":{"w":4,"h":3},"capabilities":["persistent-rci-session:write"],"backend":{"kind":"exec","routes":[{"id":"run","transport":"http","method":"GET","path":"run","command":"backend/run.sh"}]}}`, installedAt)
		seedGoldenPlugin(t, store, "plain-service", state.ApprovalApproved, true, `{"manifestVersion":1,"name":"plain-service","version":"1.0.0","type":"page","label":"X","entry":"index.js","route":"/s","backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`, installedAt)
	}

	blockers := listActivationBlockers(t, unmetWriteActivationGates(), seed)

	want := []ActivationBlocker{
		{Capability: "persistent-rci-session:write", Reason: backend.BlockerNotGranted},
		{Capability: "persistent-rci-session:write", Reason: backend.BlockerPrerequisiteUnavailable, Prerequisite: "controller-token"},
	}

	if got := blockers["blocked"]; len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("blocked = %#v, want %#v", got, want)
	}

	for _, name := range []string{"disabled", "pending", "no-backend", "exec-backend", "plain-service"} {
		if got := blockers[name]; len(got) != 0 {
			t.Errorf("%s carries blockers %#v, want none", name, got)
		}
	}
}

func TestListOmitsActivationBlockersWithoutGatesOrWhenSatisfied(t *testing.T) {
	installedAt := time.Date(2026, 9, 1, 9, 30, 0, 0, time.UTC)
	seed := func(store *state.Store) {
		seedGoldenPlugin(t, store, "blocked", state.ApprovalApproved, true, `{"manifestVersion":1,"name":"blocked","version":"1.0.0","type":"page","label":"X","entry":"index.js","route":"/x","capabilities":["persistent-rci-session:write"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`, installedAt)
	}

	satisfied := backend.NewActivationGateRegistry()

	satisfied.Register("persistent-rci-session:write", func(string, string) []backend.ActivationBlocker { return nil })

	for name, gates := range map[string]*backend.ActivationGateRegistry{"no gates": nil, "satisfied": satisfied} {
		if got := listActivationBlockers(t, gates, seed)["blocked"]; len(got) != 0 {
			t.Errorf("%s: blockers = %#v, want none", name, got)
		}
	}
}

// The capability mutation answers with the refreshed list entry; it must carry the blockers too.
func TestCapabilityResponseCarriesActivationBlockers(t *testing.T) {
	srv, store, _, _ := newLifecycleHarnessWith(t, &goldenRuntime{}, &capabilityTestController{available: true}, func(cfg *Config) {
		cfg.ActivationGates = unmetWriteActivationGates()
	})

	seedGoldenPlugin(t, store, "blocked", state.ApprovalApproved, true, `{"manifestVersion":1,"name":"blocked","version":"1.0.0","type":"page","label":"X","entry":"index.js","route":"/x","capabilities":["persistent-rci-session:write"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`, time.Date(2026, 9, 1, 9, 30, 0, 0, time.UTC))

	var entry struct {
		ActivationBlockers []ActivationBlocker `json:"activationBlockers"`
	}

	if err := json.Unmarshal(readBody(t, postCapability(t, srv, "blocked", "persistent-rci-session:write", true), http.StatusOK), &entry); err != nil {
		t.Fatalf("decode capability response: %v", err)
	}

	if len(entry.ActivationBlockers) != 2 {
		t.Fatalf("capability response blockers = %#v, want the two from the gate", entry.ActivationBlockers)
	}
}
