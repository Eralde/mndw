package backend

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	contractprotocol "github.com/eralde/mndw/daemon/contracts-go/protocol"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// hostedManifest is a Lua plugin that declares the given hostServices, with one HTTP and one WebSocket route (the
// two transports the gateway tests drive).
func hostedManifest(name string, hostServices string) string {
	return fmt.Sprintf(`{"manifestVersion":1,"name":"%s","version":"1.0.0","type":"page","label":"Hosted","entry":"index.js","route":"/%s","backend":{"kind":"service","protocolVersion":1,"runtime":"embedded-lua","hostServices":%s,"command":"backend/main.lua","routes":[{"id":"status","transport":"http","method":"GET","path":"status"},{"id":"terminal","transport":"websocket","path":"terminal","protocols":["tty"]}]}}`,
		name, name, hostServices)
}

func hostedPlugin(t *testing.T, name string, hostServices string) *registry.Plugin {
	t.Helper()

	parsed, canonical, err := manifest.ValidateCanonical([]byte(hostedManifest(name, hostServices)))
	if err != nil {
		t.Fatalf("validate hosted plugin: %v", err)
	}

	return &registry.Plugin{Name: name, Dir: t.TempDir(), Manifest: parsed, ManifestJSON: canonical, Approval: state.ApprovalApproved, Enabled: true}
}

func hostedSpec(pluginID string, hostServices map[string]int) ServiceSpec {
	return ServiceSpec{
		PluginID:        pluginID,
		Dir:             "/unused",
		Command:         "backend/main.lua",
		ProtocolVersion: 1,
		Runtime:         "embedded-lua",
		HostServices:    services.WithCore(hostServices),
		Enabled:         true,
	}
}

var hostTableOne = HostTable{Services: map[string]int{"core": 1, "process": 1, "storage": 1}}

func TestCoreTooNewFixtureIsIncompatible(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "contracts", "manifest", "fixtures", "valid", "backend-host-core-too-new.json"))
	if err != nil {
		t.Fatal(err)
	}

	parsed, err := manifest.Validate(data)
	if err != nil {
		t.Fatalf("validate fixture: %v", err)
	}

	plugin := &registry.Plugin{Name: "core-too-new", Manifest: parsed, Approval: state.ApprovalApproved, Enabled: true}
	spec, ok := serviceSpec(plugin, nil)

	if !ok {
		t.Fatal("core-too-new fixture did not produce a service spec")
	}

	if got := spec.HostServices["core"]; got != 99 {
		t.Fatalf("fixture core version in service spec = %d, want 99", got)
	}

	supervisor := NewSupervisor(SupervisorConfig{RuntimeRoot: t.TempDir(), SupportedProtocols: []int{1}, HostTable: hostTableOne})
	supervisor.launchServiceFunc = func(context.Context, ServiceSpec, RuntimePaths, ValidatedCommand) (serviceProcess, *StderrRing, error) {
		t.Error("an incompatible core version was launched")

		return nil, nil, errors.New("must not launch")
	}

	if err := startSupervisorForTest(supervisor, spec); err == nil {
		t.Fatal("start with core version 99 succeeded")
	}

	want := []MissingService{{Name: "core", Required: 99, Supported: 1}}

	if status := supervisor.Status(spec.PluginID); !reflect.DeepEqual(status.Missing, want) {
		t.Fatalf("missing services = %+v, want %+v", status.Missing, want)
	}
}

func TestStartPathSkipsPluginWithMissingService(t *testing.T) {
	for _, test := range []struct {
		name         string
		hostServices map[string]int
		want         []MissingService
	}{
		{name: "unknown service", hostServices: map[string]int{"dns": 1}, want: []MissingService{{Name: "dns", Required: 1, Supported: 0}}},
		{name: "version too low", hostServices: map[string]int{"process": 2}, want: []MissingService{{Name: "process", Required: 2, Supported: 1}}},
		{name: "core version too new", hostServices: map[string]int{"core": 99}, want: []MissingService{{Name: "core", Required: 99, Supported: 1}}},
		{name: "all named, sorted", hostServices: map[string]int{"storage": 3, "dns": 1, "process": 1, "core": 99}, want: []MissingService{
			{Name: "core", Required: 99, Supported: 1},
			{Name: "dns", Required: 1, Supported: 0},
			{Name: "storage", Required: 3, Supported: 1},
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			supervisor := NewSupervisor(SupervisorConfig{
				RuntimeRoot:        t.TempDir(),
				SupportedProtocols: []int{1},
				HostTable:          hostTableOne,
				HostExecutable:     "/never/started",
			})

			supervisor.launchServiceFunc = func(context.Context, ServiceSpec, RuntimePaths, ValidatedCommand) (serviceProcess, *StderrRing, error) {
				t.Error("an incompatible hosted plugin was launched")

				return nil, nil, errors.New("must not launch")
			}

			if err := startSupervisorForTest(supervisor, hostedSpec("hosted", test.hostServices)); err == nil {
				t.Fatal("start of a plugin that needs a missing service succeeded")
			}

			status := supervisor.Status("hosted")

			if status.State != StateStopped || status.Compatible == nil || *status.Compatible {
				t.Fatalf("status = %+v, want stopped and incompatible", status)
			}

			if !reflect.DeepEqual(status.Missing, test.want) {
				t.Fatalf("missing = %+v, want %+v", status.Missing, test.want)
			}

			if reserved := supervisor.reservedServiceCount(); reserved != 0 {
				t.Fatalf("service slots reserved = %d, want 0: an incompatible plugin takes none", reserved)
			}
		})
	}
}

// A plugin that needs a service the host lacks holds no slot, so a plain plugin that sorts after it still starts
// when the daemon has one slot (the reservation path of a Reconcile, not the start path).
func TestReconcileGivesNoSlotToPluginWithMissingService(t *testing.T) {
	supervisor, _ := newAdmissionSupervisorForTest(t)
	supervisor.cfg.HostTable = hostTableOne

	hosted := hostedSpec("alpha", map[string]int{"dns": 1})
	plain := enabledSpec("beta")

	supervisor.Reconcile(context.Background(), []ServiceSpec{hosted, plain})

	// The hosted one ends at the start path's check, and the slot is the plain one's.
	if snapshot := supervisor.pluginSnapshot(hosted.PluginID); snapshot.serviceSlotHeld || snapshot.reservationPending {
		t.Fatalf("plugin with a missing service owns a slot: held=%t reserved=%t", snapshot.serviceSlotHeld, snapshot.reservationPending)
	}

	if status := supervisor.Status(plain.PluginID); status.State == StateCapacityBlocked {
		t.Fatalf("plain plugin state = %q: the one slot went to the plugin that cannot start", status.State)
	}

	if !supervisor.pluginSnapshot(plain.PluginID).serviceSlotHeld {
		t.Fatal("plain plugin holds no slot")
	}

	requireSlotsForTest(t, supervisor, 1, "after the reconcile")
}

// The host-reason twin of TestCrashWithIncompatibleDesiredSpecReleasesSlotToWaiter: a plugin whose new spec needs a
// service the host lacks cannot restart after a crash, so its slot goes to the waiter.
func TestCrashWithMissingServiceInDesiredSpecReleasesSlotToWaiter(t *testing.T) {
	supervisor, started := newAdmissionSupervisorForTest(t)
	supervisor.cfg.HostTable = hostTableOne

	waiter := enabledSpec("alpha")
	own := enabledSpec("beta")
	incompatible := hostedSpec("beta", map[string]int{"dns": 1})
	done := newProcessExit()

	seedRegisteredServiceForTest(supervisor, own, RuntimeStatus{State: StateReady}, nil, done)
	supervisor.Reconcile(context.Background(), []ServiceSpec{waiter, own})

	if got := supervisor.Status(waiter.PluginID).State; got != StateCapacityBlocked {
		t.Fatalf("waiter state = %q, want %q", got, StateCapacityBlocked)
	}

	supervisor.Reconcile(context.Background(), []ServiceSpec{waiter, incompatible})

	done.err = errors.New("crash")

	close(done.done)
	supervisor.observeExit(own.PluginID, done)

	// Two startup effects arrive in either order: the waiter's, and the plugin's own, which ends at the missing
	// service.
	receiveStartedSetForTest(t, started, waiter.PluginID, own.PluginID)
	requireNothingStartedForTest(t, supervisor, started)

	if !supervisor.pluginSnapshot(waiter.PluginID).serviceSlotHeld {
		t.Fatal("waiter was not given the slot of the plugin that cannot restart")
	}

	if snapshot := supervisor.pluginSnapshot(own.PluginID); snapshot.serviceSlotHeld || snapshot.reservationPending {
		t.Fatalf("crashed plugin still owns a slot: held=%t reserved=%t", snapshot.serviceSlotHeld, snapshot.reservationPending)
	}

	requireSlotsForTest(t, supervisor, 1, "after the crash")
}

func TestHigherHostVersionMeetsLowerNeed(t *testing.T) {
	for _, test := range []struct {
		name         string
		table        HostTable
		hostServices map[string]int
	}{
		{name: "same versions", table: hostTableOne, hostServices: map[string]int{"process": 1}},
		{name: "host has higher versions", table: HostTable{Services: map[string]int{"core": 3, "process": 3, "storage": 2}}, hostServices: map[string]int{"core": 2, "process": 2, "storage": 2}},
		{name: "declares no services", table: hostTableOne},
	} {
		t.Run(test.name, func(t *testing.T) {
			supervisor := newSupervisor(
				(SupervisorConfig{SupportedProtocols: []int{1}, HostTable: test.table}).withDefaults(),
				NewAdmission(Limits{MaxSupervisedServices: 1}),
			)

			paths, err := NewRuntimePaths(t.TempDir(), "hosted")
			if err != nil {
				t.Fatalf("paths: %v", err)
			}

			plan := supervisor.planStart(hostedSpec("hosted", test.hostServices), paths)

			if plan.action != startProceed || plan.err != nil {
				t.Fatalf("plan = action %d, err %v; want startProceed", plan.action, plan.err)
			}

			if status := supervisor.Status("hosted"); status.Compatible == nil || !*status.Compatible || len(status.Missing) != 0 {
				t.Fatalf("status = %+v, want compatible with nothing missing", status)
			}
		})
	}
}

func TestStatusIsIncompatibleForLowServiceVersion(t *testing.T) {
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	runtime := NewRuntime(RuntimeConfig{
		SupportedServiceProtocols: []int{1},
		Supervisor:                SupervisorConfig{Now: func() time.Time { return now }, HostTable: hostTableOne},
	})
	gateway := &Gateway{runtime: runtime, activationGates: NewActivationGateRegistry()}

	for _, test := range []struct {
		name      string
		services  string
		wantState BackendState
	}{
		{name: "version too low", services: `{"process":2}`, wantState: "incompatible"},
		{name: "unknown service", services: `{"dns":1}`, wantState: "incompatible"},
		{name: "core version too new", services: `{"core":99}`, wantState: "incompatible"},
		{name: "met", services: `{"process":1}`, wantState: "unavailable"},
	} {
		t.Run(test.name, func(t *testing.T) {
			got := gateway.projectBackendStatus(hostedPlugin(t, "hosted", test.services), now)

			if got.State != test.wantState {
				t.Fatalf("state = %q, want %q", got.State, test.wantState)
			}

			if test.wantState != "incompatible" {
				return
			}

			// The SDK's decoder requires the protocol pair on this variant, so a hosted plugin carries it too.
			if got.RequiredProtocol == nil || *got.RequiredProtocol != 1 || got.SupportedProtocols == nil || !reflect.DeepEqual(*got.SupportedProtocols, []int{1}) {
				t.Fatalf("incompatible protocol fields = %#v", got)
			}
		})
	}
}

// newIncompatibleHostGateway serves a hosted plugin that needs a service the table lacks. The table is pinned, so a
// later release that ships `dns` does not turn these tests into something else.
func newIncompatibleHostGateway(t *testing.T) *httptest.Server {
	t.Helper()

	gateway, store := newPreludeGatewayWithStore(t, authPass(), GatewayConfig{}, NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir(), Supervisor: SupervisorConfig{HostTable: hostTableOne}}))

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["hosted"] = &state.Plugin{
			Name:     "hosted",
			Source:   state.SourceUpload,
			Approval: state.ApprovalApproved,
			Enabled:  true,
			Manifest: []byte(hostedManifest("hosted", `{"dns":1}`)),
		}

		return nil
	}); err != nil {
		t.Fatalf("seed hosted plugin: %v", err)
	}

	mux := http.NewServeMux()

	gateway.Register(mux)

	server := httptest.NewServer(mux)

	t.Cleanup(server.Close)

	return server
}

func TestGatewayAnswers503ForIncompatibleHostPlugin(t *testing.T) {
	server := newIncompatibleHostGateway(t)

	response, err := http.Get(server.URL + "/api/plugins/hosted/status")
	if err != nil {
		t.Fatalf("GET: %v", err)
	}

	defer response.Body.Close()

	body, _ := io.ReadAll(response.Body)

	if response.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(body), httpx.CodeBackendIncompatible) {
		t.Fatalf("response = %d %s, want 503 %s", response.StatusCode, body, httpx.CodeBackendIncompatible)
	}
}

func TestGatewayClosesWebSocketForIncompatibleHostPlugin(t *testing.T) {
	server := newIncompatibleHostGateway(t)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http")+"/ws/plugins/hosted/terminal", &websocket.DialOptions{
		Subprotocols: []string{"tty"},
	})
	if err != nil {
		t.Fatalf("dial: %v (response %v)", err, response)
	}

	defer connection.CloseNow()

	if response.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("response = %d, want the upgrade to be accepted", response.StatusCode)
	}

	_, _, readErr := connection.Read(ctx)

	var closeErr websocket.CloseError

	if !errors.As(readErr, &closeErr) {
		t.Fatalf("read error = %v, want a close frame", readErr)
	}

	wantCode := websocket.StatusCode(contractprotocol.BackendSocketCloseCodes[httpx.CodeBackendIncompatible])

	if closeErr.Code != wantCode || closeErr.Reason != httpx.CodeBackendIncompatible {
		t.Fatalf("close = (%d, %q), want (%d, %q)", closeErr.Code, closeErr.Reason, wantCode, httpx.CodeBackendIncompatible)
	}
}
