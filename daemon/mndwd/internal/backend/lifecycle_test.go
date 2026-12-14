package backend

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"mndwd/internal/registry"
)

func TestLifecycleObserverPublishesTypedTransitions(t *testing.T) {
	var events []LifecycleEvent
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		OnLifecycle: func(event LifecycleEvent) {
			events = append(events, event)
		},
	})

	if err := runtime.ExecuteLifecycle("p", OpStarting, IntentRun,
		func(context.Context, LifecycleControl) error { return nil }); err != nil {
		t.Fatal(err)
	}

	if err := runtime.ExecuteLifecycle("p", OpStopping, IntentStop,
		func(context.Context, LifecycleControl) error { return nil }); err != nil {
		t.Fatal(err)
	}

	want := []LifecycleEvent{
		{Plugin: "p", State: LifecycleStarted, Reason: LifecycleReasonReconciled},
		{Plugin: "p", State: LifecycleStopped, Reason: LifecycleReasonDisabled},
	}

	if !reflect.DeepEqual(events, want) {
		t.Fatalf("lifecycle events = %#v, want %#v", events, want)
	}
}

func TestSupersededLifecycleRunPublishesNoEvent(t *testing.T) {
	for _, testCase := range []struct {
		name          string
		op            Operation
		intent        Intent
		supersedingOp Operation
		newIntent     Intent
		wantEvent     LifecycleEvent
	}{
		{
			name:          "reconcile removal",
			op:            OpRemoving,
			intent:        IntentRemove,
			supersedingOp: OpDeleting,
			newIntent:     IntentRemove,
			wantEvent:     LifecycleEvent{Plugin: "p", State: LifecycleStopped, Reason: LifecycleReasonRemoved},
		},
		{
			name:          "restart",
			op:            OpRestarting,
			intent:        IntentRun,
			supersedingOp: OpStopping,
			newIntent:     IntentStop,
			wantEvent:     LifecycleEvent{Plugin: "p", State: LifecycleStopped, Reason: LifecycleReasonDisabled},
		},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

			setSupervisorTransitionForTest(runtime.supervisor, "p", &transition{intent: testCase.intent})

			old := runtime.supervisor.beginLifecycleOperation("p", testCase.op, testCase.intent)

			if err := (&lifecycleControl{runtime: runtime, token: old.token}).StopService(); err != nil {
				t.Fatalf("StopService without a service = %v, want nil", err)
			}

			winner := runtime.supervisor.beginLifecycleOperation("p", testCase.supersedingOp, testCase.newIntent)

			if winner.supersededWorkDone == nil {
				t.Fatal("new lifecycle run did not supersede the old run")
			}

			close(old.token.run.workDone)

			var events []LifecycleEvent

			if event := runtime.supervisor.finishLifecycle(old.token, testCase.op); event != nil {
				events = append(events, *event)
			}

			if event := runtime.supervisor.finishLifecycle(winner.token, testCase.supersedingOp); event != nil {
				events = append(events, *event)
			}

			want := []LifecycleEvent{testCase.wantEvent}

			if !reflect.DeepEqual(events, want) {
				t.Fatalf("lifecycle events = %#v, want only the winning run's event %#v", events, want)
			}
		})
	}
}

func TestRuntimeShutdownPublishesTypedReason(t *testing.T) {
	var got []LifecycleEvent
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		OnLifecycle: func(event LifecycleEvent) {
			got = append(got, event)
		},
	})

	setSupervisorServiceRecordForTest(runtime.supervisor, "p", &serviceRecord{})

	if err := runtime.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}

	want := []LifecycleEvent{{Plugin: "p", State: LifecycleStopped, Reason: LifecycleReasonShutdown}}

	if !reflect.DeepEqual(got, want) {
		t.Fatalf("shutdown events = %#v, want %#v", got, want)
	}
}

func TestLifecycleAndServicePresence(t *testing.T) {
	// Lifecycle-only records and tombstones do not create service presence.
	tests := []struct {
		name        string
		op          Operation
		intent      Intent
		wantPresent bool
	}{
		{name: "absent"},
		{name: "lifecycle-only", op: OpUpdating, intent: IntentRun, wantPresent: true},
		{name: "tombstone", op: OpDeleting, intent: IntentRemove, wantPresent: true},
	}

	for _, testCase := range tests {
		t.Run(testCase.name, func(t *testing.T) {
			runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

			if testCase.wantPresent {
				if err := runtime.ExecuteLifecycle("p", testCase.op, testCase.intent,
					func(context.Context, LifecycleControl) error { return nil }); err != nil {
					t.Fatalf("create lifecycle record: %v", err)
				}
			}

			snapshot := runtime.supervisor.pluginSnapshot("p")
			present := snapshot.desiredPresent || snapshot.servicePresent || snapshot.transitionPresent

			if present != testCase.wantPresent {
				t.Fatalf("snapshot presence = %v, want %v", present, testCase.wantPresent)
			}

			if present && (!snapshot.transitionPresent || snapshot.servicePresent || snapshot.intent != testCase.intent) {
				t.Fatalf("lifecycle-only snapshot = %+v", snapshot)
			}

			if got := runtime.Status("p").State; got != StateStopped {
				t.Fatalf("absent-service status = %q, want %q", got, StateStopped)
			}

			if path, ok := runtime.SocketPath("p"); ok || path != "" {
				t.Fatalf("absent-service socket path = %q, %v, want empty and absent", path, ok)
			}

			if got := runtime.supervisor.runningPluginIDs(); len(got) != 0 {
				t.Fatalf("service membership for lifecycle-only record = %#v, want none", got)
			}
		})
	}
}

func TestStopAllAndShutdownObserverMembership(t *testing.T) {
	// StopAll emits no lifecycle events; shutdown observer membership follows service presence.
	var events []LifecycleEvent
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		OnLifecycle: func(event LifecycleEvent) { events = append(events, event) },
	})
	runtime.supervisor.startDesired = nil

	for _, record := range []struct {
		pluginID string
		op       Operation
		intent   Intent
	}{
		{pluginID: "lifecycle-only", op: OpUpdating, intent: IntentRun},
		{pluginID: "tombstone", op: OpDeleting, intent: IntentRemove},
	} {
		if err := runtime.ExecuteLifecycle(record.pluginID, record.op, record.intent,
			func(context.Context, LifecycleControl) error { return nil }); err != nil {
			t.Fatalf("create %s lifecycle record: %v", record.pluginID, err)
		}
	}

	if plan := runtime.supervisor.Reconcile(context.Background(), []ServiceSpec{enabledSpec("service")}); len(plan.startIDs) != 1 {
		t.Fatalf("service start IDs = %#v, want service", plan.startIDs)
	}

	events = nil

	if err := runtime.supervisor.StopAll(context.Background()); err != nil {
		t.Fatalf("StopAll: %v", err)
	}

	if len(events) != 0 {
		t.Fatalf("StopAll emitted lifecycle events = %#v, want none", events)
	}

	for _, pluginID := range []string{"lifecycle-only", "tombstone"} {
		snapshot := runtime.supervisor.pluginSnapshot(pluginID)

		if !snapshot.transitionPresent || snapshot.servicePresent {
			t.Errorf("%s after StopAll = %+v, want lifecycle-only record retained", pluginID, snapshot)
		}
	}

	if err := runtime.Shutdown(context.Background()); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}

	want := []LifecycleEvent{{Plugin: "service", State: LifecycleStopped, Reason: LifecycleReasonShutdown}}

	if !reflect.DeepEqual(events, want) {
		t.Fatalf("shutdown observer events = %#v, want service membership only: %#v", events, want)
	}
}

// A plugin whose manifest stops declaring a backend keeps no supervisor record after the update commits, so a later
// reconcile that omits the plugin cannot read it as removed.
func TestDropServiceRetiresTheRecord(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	setSupervisorServiceRecordForTest(runtime.supervisor, "p", &serviceRecord{spec: enabledSpec("p")})

	if err := runtime.ExecuteLifecycle("p", OpUpdating, IntentRun,
		func(_ context.Context, control LifecycleControl) error { return control.DropService() }); err != nil {
		t.Fatalf("update without a backend: %v", err)
	}

	snapshot := runtime.supervisor.pluginSnapshot("p")

	if snapshot.servicePresent || snapshot.transitionPresent || snapshot.desiredPresent {
		t.Fatalf("record after update = %+v, want no supervisor record", snapshot)
	}

	if plan := runtime.supervisor.Reconcile(context.Background(), nil); len(plan.removeIDs) != 0 {
		t.Fatalf("reconcile removal IDs = %v, want none", plan.removeIDs)
	}

	if err := runtime.ExecuteLifecycle("p", OpStarting, IntentRun,
		func(context.Context, LifecycleControl) error { return nil }); err != nil {
		t.Fatalf("lifecycle operation on the frontend-only plugin: %v", err)
	}
}

func TestFailedFreshStartWithoutServiceDiscardsSupervisorRecord(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	err := runtime.ExecuteLifecycle("unseen", OpStarting, IntentRun,
		func(context.Context, LifecycleControl) error { return errors.New("start failed before runtime setup") })
	if err == nil {
		t.Fatal("start lifecycle succeeded, want the injected failure")
	}

	snapshot := runtime.supervisor.pluginSnapshot("unseen")

	if snapshot.transitionPresent || snapshot.servicePresent || snapshot.desiredPresent {
		t.Fatalf("failed fresh start retained supervisor state: %+v", snapshot)
	}
}

func TestUpdateWithStopIntentIsAdmittedForDisabledPlugin(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})
	called := false

	err := runtime.ExecuteLifecycle("disabled", OpUpdating, IntentStop,
		func(_ context.Context, control LifecycleControl) error {
			called = true

			return control.StartPlugin(&registry.Plugin{Name: "disabled", Enabled: false})
		})
	if err != nil {
		t.Fatalf("disabled update lifecycle: %v", err)
	}

	if !called {
		t.Fatal("disabled update work did not run")
	}

	snapshot := runtime.supervisor.pluginSnapshot("disabled")

	if !snapshot.transitionPresent || snapshot.intent != IntentStop || snapshot.servicePresent {
		t.Fatalf("disabled update snapshot = %+v, want a lifecycle-only stop intent", snapshot)
	}
}

func TestReconcileRejectsListReadBeforeLifecycleChange(t *testing.T) {
	disabled := enabledSpec("p")
	disabled.Enabled = false

	tests := []struct {
		name               string
		op                 Operation
		intent             Intent
		work               func(LifecycleControl) error
		freshSpecs         []ServiceSpec
		wantServicePresent bool
	}{
		{
			name:   "service retirement",
			op:     OpUpdating,
			intent: IntentRun,
			work: func(control LifecycleControl) error {
				return control.DropService()
			},
			wantServicePresent: false,
		},
		{
			name:   "disable",
			op:     OpStopping,
			intent: IntentStop,
			work: func(control LifecycleControl) error {
				return control.StopService()
			},
			freshSpecs:         []ServiceSpec{disabled},
			wantServicePresent: true,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

			defer runtime.Shutdown(context.Background())

			setSupervisorServiceRecordForTest(runtime.supervisor, "p", &serviceRecord{spec: enabledSpec("p")})

			epoch := runtime.supervisor.reconcileEpochSnapshot()

			if err := runtime.ExecuteLifecycle("p", test.op, test.intent,
				func(_ context.Context, control LifecycleControl) error { return test.work(control) }); err != nil {
				t.Fatalf("lifecycle operation: %v", err)
			}

			stalePlan, current := runtime.supervisor.reconcileAtEpoch(context.Background(),
				[]ServiceSpec{enabledSpec("p")}, epoch)

			if current || len(stalePlan.startIDs) != 0 || runtime.Limits().ReservedServices != 0 {
				t.Fatalf("stale reconcile = %+v, current=%t reserved=%d; want rejected without a slot",
					stalePlan, current, runtime.Limits().ReservedServices)
			}

			if snapshot := runtime.supervisor.pluginSnapshot("p"); snapshot.servicePresent != test.wantServicePresent {
				t.Fatalf("service record after lifecycle = %+v, want present=%t", snapshot, test.wantServicePresent)
			}

			freshPlan, freshCurrent := runtime.supervisor.reconcileAtEpoch(context.Background(), test.freshSpecs,
				runtime.supervisor.reconcileEpochSnapshot())

			if !freshCurrent || len(freshPlan.startIDs) != 0 || len(freshPlan.removeIDs) != 0 ||
				runtime.Limits().ReservedServices != 0 {
				t.Fatalf("fresh reconcile = %+v, current=%t reserved=%d; want no start, remove or slot",
					freshPlan, freshCurrent, runtime.Limits().ReservedServices)
			}
		})
	}
}

// Only install and delete get through the remove intent; everything else answers with the distinct removal-pending
// error, which still matches the lifecycle conflict.
func TestRemoveIntentRefusalIsRemovalPending(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	if err := runtime.ExecuteLifecycle("p", OpDeleting, IntentRemove,
		func(context.Context, LifecycleControl) error { return nil }); err != nil {
		t.Fatalf("delete: %v", err)
	}

	err := runtime.ExecuteLifecycle("p", OpStarting, IntentRun,
		func(context.Context, LifecycleControl) error { return nil })

	if !errors.Is(err, ErrRemovalPending) || !errors.Is(err, ErrLifecycleConflict) {
		t.Fatalf("enable removal-pending plugin = %v, want ErrRemovalPending wrapping ErrLifecycleConflict", err)
	}

	if err := runtime.ExecuteLifecycle("p", OpInstalling, IntentRun,
		func(context.Context, LifecycleControl) error { return nil }); err != nil {
		t.Fatalf("install over the remove intent: %v", err)
	}

	// A delete still in flight is the same remove intent; an enable must not wait for it and call it a generic conflict.
	block := make(chan struct{})
	done := make(chan error, 1)

	go func() {
		done <- runtime.ExecuteLifecycle("q", OpDeleting, IntentRemove,
			func(context.Context, LifecycleControl) error {
				<-block

				return nil
			})
	}()

	waitForOperation(t, runtime, "q", OpDeleting)

	if err := runtime.ExecuteLifecycle("q", OpStarting, IntentRun,
		func(context.Context, LifecycleControl) error { return nil }); !errors.Is(err, ErrRemovalPending) {
		t.Fatalf("enable during removal = %v, want ErrRemovalPending", err)
	}

	close(block)

	if err := <-done; err != nil {
		t.Fatalf("delete: %v", err)
	}
}

func TestExecuteLifecycleConflictSurfaces(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})
	block := make(chan struct{})
	done := make(chan error, 1)

	go func() {
		done <- runtime.ExecuteLifecycle("p", OpUpdating, IntentRun,
			func(context.Context, LifecycleControl) error {
				<-block

				return nil
			})
	}()

	waitForOperation(t, runtime, "p", OpUpdating)

	err := runtime.ExecuteLifecycle("p", OpDeleting, IntentRemove,
		func(context.Context, LifecycleControl) error { return nil })

	if !errors.Is(err, ErrLifecycleConflict) {
		t.Fatalf("delete during update = %v, want ErrLifecycleConflict", err)
	}

	close(block)

	if err := <-done; err != nil {
		t.Fatalf("update = %v", err)
	}
}

func TestSupersededWorkQuiescesBeforeCleanup(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})
	entered := make(chan struct{})
	loserQuiesced := make(chan struct{})

	go func() {
		_ = runtime.ExecuteLifecycle("p", OpStarting, IntentRun,
			func(ctx context.Context, _ LifecycleControl) error {
				close(entered)
				<-ctx.Done()
				close(loserQuiesced)

				return ctx.Err()
			})
	}()

	<-entered

	cleanupRan := make(chan struct{})
	done := make(chan error, 1)

	go func() {
		done <- runtime.ExecuteLifecycle("p", OpDeleting, IntentRemove,
			func(context.Context, LifecycleControl) error {
				select {
				case <-loserQuiesced:
				default:
					t.Error("cleanup ran before superseded work quiesced")
				}

				close(cleanupRan)

				return nil
			})
	}()

	select {
	case <-cleanupRan:
	case <-time.After(2 * time.Second):
		t.Fatal("cleanup did not run")
	}

	if err := <-done; err != nil {
		t.Fatalf("delete = %v", err)
	}
}

func TestWorkPanicTerminalizesRun(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})
	done := make(chan error, 1)

	go func() {
		done <- runtime.ExecuteLifecycle("p", OpUpdating, IntentRun,
			func(context.Context, LifecycleControl) error { panic("boom") })
	}()

	select {
	case err := <-done:
		if err == nil {
			t.Fatal("panic returned nil")
		}
	case <-time.After(time.Second):
		t.Fatal("panic stranded lifecycle waiter")
	}

	if got := runtime.operationOf("p"); got != OpNone {
		t.Fatalf("operation after panic = %v, want OpNone", got)
	}

	if got := runtime.intentOf("p"); got != IntentRemove {
		t.Fatalf("intent after panic = %v, want restored remove", got)
	}
}

func TestAcceptedExclusiveLifecycleClosesSocketsOnceAndGatesTraffic(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})
	closed := make(chan string, 1)
	closer := &recordingCloser{onClose: func() { closed <- "p" }}

	if _, ok := runtime.supervisor.trackSocket(closer, "p"); !ok {
		t.Fatal("Track refused connection outside platform maintenance")
	}

	block := make(chan struct{})
	done := make(chan error, 1)

	go func() {
		done <- runtime.ExecuteLifecycle("p", OpUpdating, IntentRun,
			func(context.Context, LifecycleControl) error {
				<-block

				return nil
			})
	}()

	waitForOperation(t, runtime, "p", OpUpdating)

	if !runtime.BlocksTraffic("p") {
		t.Fatal("update did not gate traffic")
	}

	select {
	case got := <-closed:
		if got != "p" {
			t.Fatalf("closed plugin = %q, want p", got)
		}
	case <-time.After(time.Second):
		t.Fatal("exclusive transition did not close sockets")
	}

	close(block)

	if err := <-done; err != nil {
		t.Fatalf("update = %v", err)
	}

	if runtime.BlocksTraffic("p") {
		t.Fatal("successful update left traffic gated")
	}

	if got := closer.closeRecords(); len(got) != 1 {
		t.Fatalf("connection close records = %#v, want one close", got)
	}

	select {
	case pluginID := <-closed:
		t.Fatalf("tracked socket closed more than once for %q", pluginID)
	default:
	}
}

func TestRuntimeExclusiveLifecycleClosesTrackedSockets(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})
	pCloser := &recordingCloser{}
	qCloser := &recordingCloser{}

	if _, ok := runtime.supervisor.trackSocket(pCloser, "p"); !ok {
		t.Fatal("Track refused p outside platform maintenance")
	}

	if _, ok := runtime.supervisor.trackSocket(qCloser, "q"); !ok {
		t.Fatal("Track refused q outside platform maintenance")
	}

	if err := runtime.ExecuteLifecycle("p", OpUpdating, IntentRun,
		func(context.Context, LifecycleControl) error { return nil }); err != nil {
		t.Fatal(err)
	}

	if got := pCloser.closeRecords(); len(got) != 1 {
		t.Fatalf("p close records = %#v, want one close", got)
	}

	if got := qCloser.closeRecords(); len(got) != 0 {
		t.Fatalf("q close records = %#v, want none", got)
	}
}

func TestBlocksTrafficDoesNotGatePluginsWithoutLifecycleRecord(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	if runtime.BlocksTraffic("static-or-exec") {
		t.Fatal("absent lifecycle record gated unrelated plugin traffic")
	}
}

func waitForOperation(t *testing.T, runtime *Runtime, pluginID string, operation Operation) {
	t.Helper()

	deadline := time.After(time.Second)
	ticker := time.NewTicker(time.Millisecond)

	defer ticker.Stop()

	for {
		select {
		case <-deadline:
			t.Fatalf("operation = %v, want %v", runtime.operationOf(pluginID), operation)
		case <-ticker.C:
			if runtime.operationOf(pluginID) == operation {
				return
			}
		}
	}
}
