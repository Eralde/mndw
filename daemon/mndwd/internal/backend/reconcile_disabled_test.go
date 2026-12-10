package backend

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// reconcileListHarness drives the supervisor the way management does: every enable, disable and delete ends with the
// activation poke, which is Runtime.ReconcileCurrent over the registry's reconcile list (cmd/mndwd reconcileBackends), and a
// capability revoke or a controller-token change is the same poke outside any lifecycle run. The registry and the
// state store are real; no child process is started: the records are seeded as ready services.
type reconcileListHarness struct {
	t       *testing.T
	store   *state.Store
	reg     *registry.Registry
	runtime *Runtime

	mu     sync.Mutex
	events []LifecycleEvent
}

type harnessPlugin struct {
	name    string
	runtime string // "", "native-guest" or "embedded-lua"
	builtin bool
}

func newReconcileListHarness(t *testing.T, plugins ...harnessPlugin) *reconcileListHarness {
	t.Helper()

	root := t.TempDir()
	userDir := filepath.Join(root, "plugins")
	builtinDir := filepath.Join(root, "builtins")

	store, err := state.Open(filepath.Join(root, "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	harness := &reconcileListHarness{
		t:     t,
		store: store,
		reg:   registry.NewWithLogger(store, userDir, builtinDir, nil),
	}
	harness.runtime = NewRuntime(RuntimeConfig{
		RuntimeRoot: filepath.Join(root, "runtime"),
		Limits:      Limits{MaxSupervisedServices: 4},
		OnLifecycle: func(event LifecycleEvent) {
			harness.mu.Lock()

			harness.events = append(harness.events, event)

			harness.mu.Unlock()
		},
	})

	// Nothing may launch a child: the tests are about the transition state only.
	harness.runtime.supervisor.startDesired = nil

	for _, plugin := range plugins {
		manifestJSON := reconcileListManifest(plugin.name, plugin.runtime)

		if plugin.builtin {
			dir := filepath.Join(builtinDir, plugin.name)

			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}

			if err := os.WriteFile(filepath.Join(dir, "manifest.json"), manifestJSON, 0o644); err != nil {
				t.Fatal(err)
			}
		} else if err := store.Mutate(func(st *state.State) error {
			st.Plugins[plugin.name] = &state.Plugin{
				Name: plugin.name, Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: true,
				Manifest: manifestJSON,
			}

			return nil
		}); err != nil {
			t.Fatalf("seed %s: %v", plugin.name, err)
		}

		resolved, ok := harness.reg.Resolve(plugin.name)

		if !ok {
			t.Fatalf("resolve %s", plugin.name)
		}

		spec, ok := harness.runtime.serviceSpec(resolved)

		if !ok {
			t.Fatalf("no service spec for %s", plugin.name)
		}

		// The plugin is approved and running: intent run, a ready service that holds a slot.
		if err := harness.runtime.ExecuteLifecycle(plugin.name, OpInstalling, IntentRun,
			func(context.Context, LifecycleControl) error { return nil }); err != nil {
			t.Fatalf("approve %s: %v", plugin.name, err)
		}

		setSupervisorServiceRecordForTest(harness.runtime.supervisor, plugin.name,
			&serviceRecord{spec: spec, status: RuntimeStatus{State: StateReady}, serviceHeld: true})
	}

	harness.poke()
	harness.settleAll()

	harness.mu.Lock()

	harness.events = nil

	harness.mu.Unlock()

	return harness
}

func reconcileListManifest(name, pluginRuntime string) []byte {
	hosted := ""
	command := "backend/server"

	if pluginRuntime != "" {
		hosted = `"runtime":"` + pluginRuntime + `","hostServices":{"process":1},`
		command = "backend/main"

		if pluginRuntime == "embedded-lua" {
			command = "backend/main.lua"
		}
	}

	return []byte(`{"manifestVersion":1,"name":"` + name + `","version":"1.0.0","type":"page","label":"` + name +
		`","entry":"index.js","route":"/` + name + `","capabilities":["exec:traceroute"],"backend":{"kind":"service",` +
		`"protocolVersion":1,` + hosted + `"command":"` + command + `","routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}}`)
}

// poke is cmd/mndwd reconcileBackends.
func (h *reconcileListHarness) poke() {
	h.runtime.ReconcileCurrent(context.Background(), h.reg.ReconcileBackendPlugins)
}

// setEnabled is mgmt setEnabled: a builtin gets its state record on the first disable.
func (h *reconcileListHarness) setEnabled(name string, enabled bool) {
	h.t.Helper()

	if err := h.store.Mutate(func(st *state.State) error {
		record := st.Plugins[name]

		if record == nil {
			record = &state.Plugin{
				Name: name, Source: state.SourceBuiltin, Approval: state.ApprovalApproved,
				Manifest: reconcileListManifest(name, ""),
			}
			st.Plugins[name] = record
		}

		record.Enabled = enabled

		return nil
	}); err != nil {
		h.t.Fatalf("set enabled %s: %v", name, err)
	}
}

// disable is mgmt handleDisable: stop, persist enabled=false, poke, all inside the stopping run.
func (h *reconcileListHarness) disable(name string) {
	h.t.Helper()

	if err := h.runtime.ExecuteLifecycle(name, OpStopping, IntentStop,
		func(_ context.Context, control LifecycleControl) error {
			stopErr := control.StopService()

			h.setEnabled(name, false)
			h.poke()

			return stopErr
		}); err != nil {
		h.t.Fatalf("disable %s: %v", name, err)
	}

	h.settleAll()
}

// enable is mgmt handleEnable without the child: persist enabled=true, poke, inside the starting run.
func (h *reconcileListHarness) enable(name string) error {
	err := h.runtime.ExecuteLifecycle(name, OpStarting, IntentRun,
		func(context.Context, LifecycleControl) error {
			h.setEnabled(name, true)
			h.poke()

			return nil
		})

	h.settleAll()

	return err
}

// remove is mgmt handleDelete: mark removal pending, stop, drop the record inside the deleting run; poke after it.
func (h *reconcileListHarness) remove(name string) {
	h.t.Helper()

	if err := h.runtime.ExecuteLifecycle(name, OpDeleting, IntentRemove,
		func(_ context.Context, control LifecycleControl) error {
			h.markRemovalPending(name)

			if err := control.StopService(); err != nil {
				return err
			}

			return h.store.Mutate(func(st *state.State) error {
				delete(st.Plugins, name)

				return nil
			})
		}); err != nil {
		h.t.Fatalf("delete %s: %v", name, err)
	}

	h.poke()
	h.settleAll()
}

func (h *reconcileListHarness) markRemovalPending(name string) {
	h.t.Helper()

	if err := h.store.Mutate(func(st *state.State) error {
		st.Plugins[name].RemovalPending = true
		st.Plugins[name].Enabled = false

		return nil
	}); err != nil {
		h.t.Fatalf("mark removal pending %s: %v", name, err)
	}
}

// settleAll waits until no plugin has an operation in flight: the stop and remove runs that Reconcile starts in
// goroutines have ended, so that only state is left.
func (h *reconcileListHarness) settleAll() {
	h.t.Helper()

	deadline := time.Now().Add(5 * time.Second)

	for time.Now().Before(deadline) {
		if h.idle() {
			time.Sleep(20 * time.Millisecond)

			if h.idle() {
				return
			}
		}

		time.Sleep(time.Millisecond)
	}

	h.t.Fatal("lifecycle operations did not settle")
}

func (h *reconcileListHarness) idle() bool {
	h.runtime.supervisor.mu.Lock()

	defer h.runtime.supervisor.unlock()

	for _, record := range h.runtime.supervisor.plugins {
		if record.transition != nil && record.transition.operation != OpNone {
			return false
		}
	}

	return true
}

// transitionIntent reads the recorded intent; intentOf reports IntentRemove for a plugin the supervisor has no record of.
func (h *reconcileListHarness) transitionIntent(name string) (Intent, bool) {
	h.runtime.supervisor.mu.Lock()

	defer h.runtime.supervisor.unlock()

	record := h.runtime.supervisor.transitionRecordLocked(name)

	if record == nil {
		return IntentRun, false
	}

	return record.transition.intent, true
}

func (h *reconcileListHarness) eventsOf(name string) []LifecycleEvent {
	h.mu.Lock()

	defer h.mu.Unlock()

	var events []LifecycleEvent

	for _, event := range h.events {
		if event.Plugin == name {
			events = append(events, event)
		}
	}

	return events
}

func (h *reconcileListHarness) requireEnable(name, label string) {
	h.t.Helper()

	if err := h.enable(name); err != nil {
		h.t.Fatalf("enable %s %s: %v; conflict=%v intent=%d operation=%d (0 run, 1 stop, 2 remove)", name, label, err,
			errors.Is(err, ErrLifecycleConflict), h.runtime.intentOf(name), h.runtime.operationOf(name))
	}

	if got := h.runtime.intentOf(name); got != IntentRun {
		h.t.Fatalf("intent of %s after enable = %d, want IntentRun", name, got)
	}
}

// The router sequence: two plugins disabled one after the other, then both enabled. The plugin disabled first used
// to get IntentRemove from the second disable's poke and could not be enabled again.
func TestDisabledPluginsEnableAgainInEitherOrder(t *testing.T) {
	for _, testCase := range []struct {
		name          string
		plugins       []harnessPlugin
		first, second string
	}{
		{name: "nim disabled first", plugins: []harnessPlugin{{name: "nim", runtime: "native-guest"}, {name: "lua", runtime: "embedded-lua"}}, first: "nim", second: "lua"},
		{name: "lua disabled first", plugins: []harnessPlugin{{name: "nim", runtime: "native-guest"}, {name: "lua", runtime: "embedded-lua"}}, first: "lua", second: "nim"},
		{name: "two plain services", plugins: []harnessPlugin{{name: "a"}, {name: "b"}}, first: "a", second: "b"},
		{name: "builtin disabled first", plugins: []harnessPlugin{{name: "builtin", builtin: true}, {name: "user"}}, first: "builtin", second: "user"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			harness := newReconcileListHarness(t, testCase.plugins...)

			harness.disable(testCase.first)
			harness.disable(testCase.second)

			for _, name := range []string{testCase.first, testCase.second} {
				if got := harness.runtime.intentOf(name); got != IntentStop {
					t.Fatalf("intent of %s after both disables = %d, want IntentStop", name, got)
				}
			}

			harness.requireEnable(testCase.second, "(disabled second)")
			harness.requireEnable(testCase.first, "(disabled first)")
		})
	}
}

// Every poke reconciles every plugin, so a disabled plugin must survive each kind of poke, not only another disable.
func TestDisabledPluginEnablesAfterAnyPoke(t *testing.T) {
	for _, testCase := range []struct {
		name  string
		other func(harness *reconcileListHarness)
	}{
		{name: "another plugin disabled", other: func(harness *reconcileListHarness) { harness.disable("b") }},
		{name: "another plugin enabled", other: func(harness *reconcileListHarness) {
			harness.disable("b")
			harness.requireEnable("b", "(the other plugin)")
		}},
		{name: "another plugin deleted", other: func(harness *reconcileListHarness) { harness.remove("b") }},
		// A capability revoke and a controller-token change poke outside any lifecycle run; the backend sees one more
		// Reconcile. cmd/mndwd TestDisabledPluginEnablesAfterAnotherPluginIsToggled drives both through their handlers.
		{name: "poke outside a run", other: func(harness *reconcileListHarness) {
			harness.poke()
			harness.settleAll()
		}},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			harness := newReconcileListHarness(t, harnessPlugin{name: "a"}, harnessPlugin{name: "b"})

			harness.disable("a")
			testCase.other(harness)

			if got := harness.runtime.intentOf("a"); got != IntentStop {
				t.Fatalf("intent of a = %d, want IntentStop", got)
			}

			harness.requireEnable("a", "")
		})
	}
}

func TestThreeDisabledPluginsAllEnableAgain(t *testing.T) {
	harness := newReconcileListHarness(t, harnessPlugin{name: "a"}, harnessPlugin{name: "b"}, harnessPlugin{name: "c"})

	for _, name := range []string{"a", "b", "c"} {
		harness.disable(name)
	}

	for _, name := range []string{"c", "a", "b"} {
		harness.requireEnable(name, "")
	}
}

// A plugin that was only disabled reports one stop with reason disabled, never removed, whatever is poked after it.
func TestDisabledPluginIsNotReportedRemoved(t *testing.T) {
	harness := newReconcileListHarness(t, harnessPlugin{name: "a"}, harnessPlugin{name: "b"}, harnessPlugin{name: "c"})

	harness.disable("a")
	harness.disable("b")
	harness.remove("c")
	harness.poke()
	harness.settleAll()

	for _, name := range []string{"a", "b"} {
		want := []LifecycleEvent{{Plugin: name, State: LifecycleStopped, Reason: LifecycleReasonDisabled}}

		if got := harness.eventsOf(name); !slices.Equal(got, want) {
			t.Errorf("events of %s = %#v, want %#v", name, got, want)
		}
	}

	if got := harness.eventsOf("c"); !slices.Contains(got, LifecycleEvent{Plugin: "c", State: LifecycleStopped, Reason: LifecycleReasonRemoved}) {
		t.Errorf("events of deleted c = %#v, want a stop with reason removed", got)
	}
}

// A deleted plugin keeps the remove tombstone: enable and restart are refused, a new install is not.
func TestDeletedPluginKeepsRemoveIntent(t *testing.T) {
	harness := newReconcileListHarness(t, harnessPlugin{name: "a"}, harnessPlugin{name: "b"})

	harness.remove("a")
	harness.disable("b")
	harness.requireEnable("b", "")

	if got := harness.runtime.intentOf("a"); got != IntentRemove {
		t.Fatalf("intent of deleted a = %d, want IntentRemove", got)
	}

	for _, op := range []Operation{OpStarting, OpRestarting} {
		err := harness.runtime.ExecuteLifecycle("a", op, IntentRun, func(context.Context, LifecycleControl) error { return nil })

		if !errors.Is(err, ErrLifecycleConflict) {
			t.Fatalf("operation %d on deleted a = %v, want ErrLifecycleConflict", op, err)
		}
	}

	if err := harness.runtime.ExecuteLifecycle("a", OpInstalling, IntentRun,
		func(context.Context, LifecycleControl) error { return nil }); err != nil {
		t.Fatalf("install over deleted a: %v", err)
	}
}

// A removal-pending record (a delete that failed or crashed mid-cleanup) is listed with RemovalPending and gets the
// remove intent, also in a fresh daemon where it never ran; a later delete still runs.
func TestRemovalPendingPluginGetsRemoveIntent(t *testing.T) {
	for _, testCase := range []struct {
		name string
		ran  bool
	}{
		{name: "ran in this daemon", ran: true},
		{name: "fresh daemon", ran: false},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			plugins := []harnessPlugin{{name: "b"}}

			if testCase.ran {
				plugins = append(plugins, harnessPlugin{name: "a"})
			}

			harness := newReconcileListHarness(t, plugins...)

			if !testCase.ran {
				if err := harness.store.Mutate(func(st *state.State) error {
					st.Plugins["a"] = &state.Plugin{
						Name: "a", Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: true,
						Manifest: reconcileListManifest("a", ""),
					}

					return nil
				}); err != nil {
					t.Fatal(err)
				}
			}

			harness.markRemovalPending("a")
			harness.poke()
			harness.settleAll()

			if got, recorded := harness.transitionIntent("a"); !recorded || got != IntentRemove {
				t.Fatalf("intent of removal-pending a = %d (recorded %v), want IntentRemove", got, recorded)
			}

			if err := harness.enable("a"); !errors.Is(err, ErrLifecycleConflict) {
				t.Fatalf("enable removal-pending a = %v, want ErrLifecycleConflict", err)
			}

			harness.remove("a")

			if got := harness.runtime.intentOf("a"); got != IntentRemove {
				t.Fatalf("intent of a after delete = %d, want IntentRemove", got)
			}

			if got := harness.runtime.intentOf("b"); got != IntentRun {
				t.Fatalf("intent of b = %d, want IntentRun", got)
			}
		})
	}
}

// A removal-pending plugin is reconciled on every poke. Once its service is stopped, later pokes must not start
// another removal run or publish another plugin.stopped/removed for it.
func TestReconcileDoesNotRepeatRemovalEvents(t *testing.T) {
	harness := newReconcileListHarness(t, harnessPlugin{name: "a"}, harnessPlugin{name: "b"})

	harness.markRemovalPending("a")
	harness.poke()
	harness.settleAll()

	first := harness.eventsOf("a")
	wantFirst := []LifecycleEvent{{Plugin: "a", State: LifecycleStopped, Reason: LifecycleReasonRemoved}}

	if !slices.Equal(first, wantFirst) {
		t.Fatalf("events of a after the first removal = %#v, want %#v", first, wantFirst)
	}

	for range 3 {
		harness.poke()
		harness.settleAll()

		if got := harness.eventsOf("a"); !slices.Equal(got, first) {
			t.Fatalf("events of a after another poke = %#v, want no new event: %#v", got, first)
		}
	}
}

func TestLateReconcileRemovalConflictsAfterInstall(t *testing.T) {
	harness := newReconcileListHarness(t, harnessPlugin{name: "a"})

	harness.markRemovalPending("a")

	plan := harness.runtime.supervisor.Reconcile(context.Background(),
		harness.runtime.specsFor(harness.reg.ReconcileBackendPlugins()))

	if !slices.Equal(plan.removeIDs, []string{"a"}) {
		t.Fatalf("planned removal IDs = %v, want [a]", plan.removeIDs)
	}

	freshSpec := enabledSpec("a")
	freshSpec.Args = []string{"fresh"}
	freshProcessExit := newProcessExit()

	close(freshProcessExit.done)

	if err := harness.runtime.ExecuteLifecycle("a", OpInstalling, IntentRun,
		func(context.Context, LifecycleControl) error {
			setSupervisorServiceRecordForTest(harness.runtime.supervisor, "a", &serviceRecord{
				spec: freshSpec, status: RuntimeStatus{State: StateReady}, serviceHeld: true, done: freshProcessExit,
			})

			return nil
		}); err != nil {
		t.Fatalf("install after removal plan: %v", err)
	}

	stopCalled := false
	err := harness.runtime.ExecuteLifecycle("a", OpRemoving, IntentRemove,
		func(_ context.Context, control LifecycleControl) error {
			stopCalled = true

			return control.StopService()
		})

	if got := harness.runtime.Status("a").State; got != StateReady {
		t.Fatalf("fresh service state = %q, want %q", got, StateReady)
	}

	if got := harness.runtime.intentOf("a"); got != IntentRun {
		t.Fatalf("fresh install intent = %q, want IntentRun", intentName(got))
	}

	if !errors.Is(err, ErrLifecycleConflict) {
		t.Fatalf("late planned removal = %v, want ErrLifecycleConflict", err)
	}

	if stopCalled {
		t.Fatal("late planned removal ran StopService on the fresh service")
	}
}

// A management delete that arrives while Reconcile is removing a plugin must run the cleanup itself: the reconcile
// removal only stops the service. The hook holds the removal inside its run so the delete meets it deterministically.
func TestDeleteSupersedesReconcileRemoval(t *testing.T) {
	harness := newReconcileListHarness(t, harnessPlugin{name: "a"}, harnessPlugin{name: "b"})

	harness.markRemovalPending("a")

	started := make(chan struct{})

	harness.runtime.hooks.beforeReconcileRemove = func(ctx context.Context, pluginID string) {
		if pluginID != "a" {
			return
		}

		close(started)
		<-ctx.Done()
	}

	harness.poke()
	<-started

	deleteDone := make(chan error, 1)

	go func() {
		deleteDone <- harness.runtime.ExecuteLifecycle("a", OpDeleting, IntentRemove,
			func(_ context.Context, control LifecycleControl) error {
				if err := control.StopService(); err != nil {
					return err
				}

				return harness.store.Mutate(func(st *state.State) error {
					delete(st.Plugins, "a")

					return nil
				})
			})
	}()

	select {
	case err := <-deleteDone:
		if err != nil {
			t.Fatalf("delete during reconcile removal = %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("delete did not finish: it joined the reconcile removal and never ran its cleanup")
	}

	if _, ok := harness.store.Get("a"); ok {
		t.Fatal("delete answered success but left the record")
	}

	wantEvents := []LifecycleEvent{{Plugin: "a", State: LifecycleStopped, Reason: LifecycleReasonRemoved}}

	if got := harness.eventsOf("a"); !slices.Equal(got, wantEvents) {
		t.Fatalf("events of a = %#v, want one stopped/removed from the delete: %#v", got, wantEvents)
	}
}
