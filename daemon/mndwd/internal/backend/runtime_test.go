package backend

import (
	"context"
	"testing"

	"mndwd/internal/manifest"
	"mndwd/internal/registry"
)

func TestRuntimeLimitsExposeConfiguredCapacityWithoutProcessDetails(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir(), Limits: Limits{MaxConcurrentExecTotal: 8, MaxConcurrentExecPerPlugin: 4, MaxSupervisedServices: 8}})
	snapshot := runtime.Limits()

	if snapshot.MaxConcurrentExecTotal != 8 || snapshot.MaxConcurrentExecPerPlugin != 4 || snapshot.MaxSupervisedServices != 8 {
		t.Fatalf("limits = %#v", snapshot)
	}

	if err := runtime.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestRuntimeConfigPassesSharedHost(t *testing.T) {
	config := (RuntimeConfig{SharedHost: true}).withDefaults()

	if !config.Supervisor.SharedHost {
		t.Fatal("runtime config did not pass SharedHost to the supervisor")
	}

	if (RuntimeConfig{}).withDefaults().Supervisor.SharedHost {
		t.Fatal("a zero runtime config turned the shared host on")
	}
}

func TestRuntimeLimitsCombineExecAndSupervisorServiceCounts(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxConcurrentExecTotal: 1, MaxConcurrentExecPerPlugin: 1, MaxSupervisedServices: 1},
	})

	execReservation, ok := runtime.TryAcquireExec("exec")

	if !ok {
		t.Fatal("exec reservation rejected")
	}

	runtime.supervisor.Reconcile(context.Background(), []ServiceSpec{enabledSpec("service")})

	if got := runtime.Limits(); got.CurrentExec != 1 || got.ReservedServices != 1 {
		t.Fatalf("limits with reservations = %+v, want one exec and one service", got)
	}

	execReservation.Release()

	if err := runtime.supervisor.stopRecord(context.Background(), "service"); err != nil {
		t.Fatalf("release service slot: %v", err)
	}

	if got := runtime.Limits(); got.CurrentExec != 0 || got.ReservedServices != 0 {
		t.Fatalf("limits after releases = %+v, want zero reservations", got)
	}

	assertSupervisorServiceSlotsInvariantForTest(t, runtime.supervisor)
}

func TestRuntimeIgnoresPluginsWithoutServiceBackend(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	runtime.Reconcile(context.Background(), []*registry.Plugin{{Name: "no-backend", Manifest: nil}})

	if got := runtime.Status("no-backend").State; got != StateStopped {
		t.Fatalf("no-backend status = %q", got)
	}
}

func TestNewRuntimeInitializesSupervisorClock(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	if runtime.Now().IsZero() {
		t.Fatal("runtime clock returned zero")
	}
}

func TestRuntimeConfigAppliesExecDefaults(t *testing.T) {
	config := (RuntimeConfig{RuntimeRoot: t.TempDir(), PluginDataRoot: t.TempDir()}).withDefaults()

	if got, want := config.Exec.MaxOutputBytes, DefaultMaxOutputBytes; got != want {
		t.Fatalf("MaxOutputBytes = %d, want %d", got, want)
	}

	if got, want := config.Exec.Timeout, DefaultExecTimeout; got != want {
		t.Fatalf("Timeout = %s, want %s", got, want)
	}

	if got, want := config.Exec.KillGrace, DefaultExecKillGrace; got != want {
		t.Fatalf("KillGrace = %s, want %s", got, want)
	}

	if got, want := config.Exec.MaxBodyBytes, DefaultMaxRequestBytes; got != want {
		t.Fatalf("MaxBodyBytes = %d, want %d", got, want)
	}
}

func TestRuntimeGatedServiceReservesNoSlotAndLifecycleStartDoesNotSpawn(t *testing.T) {
	gates := NewActivationGateRegistry()

	gates.Register(manifest.PersistentRCISessionReadCapability, ActivationGate(func(_, capability string) []ActivationBlocker {
		return []ActivationBlocker{{Capability: capability, Reason: "not-granted"}}
	}))

	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot:     t.TempDir(),
		Limits:          Limits{MaxSupervisedServices: 1},
		ActivationGates: gates,
	})
	plugin := testServicePlugin(t, "gated", []string{manifest.PersistentRCISessionReadCapability}, "backend/does-not-exist", true)

	runtime.Reconcile(context.Background(), []*registry.Plugin{plugin})

	if got := runtime.Limits().ReservedServices; got != 0 {
		t.Fatalf("reserved services = %d, want 0", got)
	}

	if got := runtime.Status("gated").State; got != StateStopped {
		t.Fatalf("gated status = %q, want stopped", got)
	}

	if err := runtime.ExecuteLifecycle(plugin.Name, OpStarting, IntentRun,
		func(_ context.Context, control LifecycleControl) error { return control.StartPlugin(plugin) }); err != nil {
		t.Fatalf("gated lifecycle start = %v, want nil", err)
	}
}
