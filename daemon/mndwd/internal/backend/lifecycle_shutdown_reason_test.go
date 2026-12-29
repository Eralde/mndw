package backend

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

type shutdownReasonProcess struct {
	reasonFile string
	exit       *processExit
	reason     string
	readErr    error
	exitErr    error
}

func (process *shutdownReasonProcess) Pid() int { return 1 }

func (process *shutdownReasonProcess) Wait() error {
	<-process.exit.done

	return process.exitErr
}

func (process *shutdownReasonProcess) Terminate() error {
	process.readReason()

	process.exit.err = process.exitErr

	close(process.exit.done)

	return nil
}

func (process *shutdownReasonProcess) Kill() error {
	select {
	case <-process.exit.done:
	default:
		process.readReason()

		process.exit.err = process.exitErr

		close(process.exit.done)
	}

	return nil
}

func (process *shutdownReasonProcess) readReason() {
	value, err := os.ReadFile(process.reasonFile)
	process.reason = string(value)
	process.readErr = err
}

func seedShutdownReasonProcess(t *testing.T, runtime *Runtime, pluginID string) *shutdownReasonProcess {
	t.Helper()

	paths, err := NewRuntimePaths(runtime.runtimeRoot, pluginID)
	if err != nil {
		t.Fatal(err)
	}

	if err := paths.Ensure(); err != nil {
		t.Fatal(err)
	}

	process := &shutdownReasonProcess{
		reasonFile: paths.ShutdownReasonFile,
	}
	exit := newProcessExit()
	process.exit = exit
	service := runtime.supervisor.ensureServiceRecordLocked(pluginID)

	if !runtime.supervisor.acquireServiceSlotLocked(service) {
		t.Fatal("could not reserve service slot for shutdown reason test")
	}

	service.service.claimSlot()

	service.service.spec = enabledSpec(pluginID)
	service.service.paths = paths
	service.service.status = RuntimeStatus{State: StateReady}
	service.service.proc = procRegistered{process: &registeredProcess{
		id: 1, handle: process, exit: exit,
	}}

	return process
}

func TestLifecycleStopsWriteTheirReasonBeforeTerminatingService(t *testing.T) {
	tests := []struct {
		name   string
		op     Operation
		intent Intent
		want   string
	}{
		{name: "plugin removal", op: OpDeleting, intent: IntentRemove, want: "remove"},
		{name: "disable", op: OpStopping, intent: IntentStop, want: "disable"},
		{name: "restart", op: OpRestarting, intent: IntentRun, want: "restart"},
		{name: "plugin update", op: OpUpdating, intent: IntentRun, want: "upgrade"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			runtime := NewRuntime(RuntimeConfig{
				RuntimeRoot: t.TempDir(),
				Limits:      Limits{MaxSupervisedServices: 1},
				Supervisor: SupervisorConfig{
					StopTimeout:      time.Second,
					FinalReapTimeout: time.Second,
				},
			})
			pluginID := "shutdown-reason"

			runtime.supervisor.mu.Lock()

			process := seedShutdownReasonProcess(t, runtime, pluginID)

			runtime.supervisor.mu.Unlock()

			err := runtime.ExecuteLifecycle(pluginID, test.op, test.intent, func(_ context.Context, control LifecycleControl) error {
				return control.StopService()
			})
			if err != nil {
				t.Fatalf("ExecuteLifecycle() error = %v", err)
			}

			if process.readErr != nil {
				t.Fatalf("read shutdown reason before termination: %v", process.readErr)
			}

			if process.reason != test.want {
				t.Fatalf("shutdown reason = %q, want %q", process.reason, test.want)
			}
		})
	}
}

func TestReconcileStopsUseTheirActualReason(t *testing.T) {
	for _, test := range []struct {
		name   string
		remove bool
		want   string
	}{
		{name: "reconcile stop", want: "reconcile"},
		{name: "reconcile removal", remove: true, want: "remove"},
	} {
		t.Run(test.name, func(t *testing.T) {
			runtime := NewRuntime(RuntimeConfig{
				RuntimeRoot: shortUnixSocketDir(t),
				Limits:      Limits{MaxSupervisedServices: 1},
				Supervisor: SupervisorConfig{
					StopTimeout:      time.Second,
					FinalReapTimeout: time.Second,
				},
			})
			pluginID := "reconcile-reason"

			runtime.supervisor.mu.Lock()

			process := seedShutdownReasonProcess(t, runtime, pluginID)

			if test.remove {
				transition := runtime.supervisor.ensureTransitionRecordLocked(pluginID)
				transition.transition.intent = IntentRemove
			}

			runtime.supervisor.mu.Unlock()

			runtime.executeReconcileStop(pluginID, test.remove)

			if process.readErr != nil {
				t.Fatalf("read shutdown reason before termination: %v", process.readErr)
			}

			if process.reason != test.want {
				t.Fatalf("shutdown reason = %q, want %q", process.reason, test.want)
			}
		})
	}
}

func TestDeleteSupersedingStartDuringReadinessSendsRemove(t *testing.T) {
	testDeleteSupersedingStartDuringReadiness(t, false)
}

func TestDeleteKeepingDataSupersedingStartSendsDisable(t *testing.T) {
	testDeleteSupersedingStartDuringReadiness(t, true)
}

func testDeleteSupersedingStartDuringReadiness(t *testing.T, keepData bool) {
	t.Helper()

	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: shortUnixSocketDir(t),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			ReadinessTimeout: 10 * time.Second,
			StopTimeout:      time.Second,
			FinalReapTimeout: time.Second,
		},
	})
	plugin, _ := gatedStartupPlugin(t, runtime, "superseded-ready")
	paths, err := NewRuntimePaths(runtime.runtimeRoot, plugin.Name)
	if err != nil {
		t.Fatal(err)
	}

	if err := paths.Ensure(); err != nil {
		t.Fatal(err)
	}

	readinessEntered := make(chan struct{})
	var server *http.Server

	var process *shutdownReasonProcess
	launchEntered := make(chan struct{})
	runtime.supervisor.launchServiceFunc = func(_ context.Context, _ ServiceSpec, paths RuntimePaths, _ ValidatedCommand) (serviceProcess, *StderrRing, error) {
		listener, err := net.Listen("unix", paths.BackendSocket)
		if err != nil {
			return nil, nil, err
		}

		server = &http.Server{Handler: http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
			close(readinessEntered)
			<-request.Context().Done()
		})}

		go func() { _ = server.Serve(listener) }()

		close(launchEntered)

		exit := newProcessExit()
		process = &shutdownReasonProcess{reasonFile: paths.ShutdownReasonFile, exit: exit}

		return process, NewStderrRing(1024, 8), nil
	}

	t.Cleanup(func() {
		if server != nil {
			_ = server.Close()
		}
	})

	startDone := make(chan error, 1)

	go func() {
		startDone <- runtime.ExecuteLifecycle(plugin.Name, OpStarting, IntentRun,
			func(_ context.Context, control LifecycleControl) error { return control.StartPlugin(plugin) })
	}()

	select {
	case <-launchEntered:
	case err := <-startDone:
		t.Fatalf("startup ended before launch: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("startup did not launch a process")
	}

	select {
	case <-readinessEntered:
	case err := <-startDone:
		t.Fatalf("startup ended before readiness: %v", err)
	case <-time.After(2 * time.Second):
		t.Fatal("startup did not enter readiness probe")
	}

	deleteDone := make(chan error, 1)

	go func() {
		deleteDone <- runtime.ExecuteDeleteLifecycle(plugin.Name, keepData,
			func(_ context.Context, control LifecycleControl) error {
				_, err := control.StopServiceForRemoval()

				return err
			})
	}()

	select {
	case err := <-deleteDone:
		if err != nil {
			t.Fatalf("delete lifecycle: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("delete did not finish after superseding readiness")
	}

	select {
	case <-startDone:
	case <-time.After(2 * time.Second):
		t.Fatal("superseded start did not finish")
	}

	if process == nil {
		t.Fatal("startup did not launch a process")
	}

	if process.readErr != nil {
		t.Fatalf("read shutdown reason before termination: %v", process.readErr)
	}

	wantReason := "remove"

	if keepData {
		wantReason = "disable"
	}

	if process.reason != wantReason {
		t.Fatalf("shutdown reason = %q, want %s", process.reason, wantReason)
	}
}

func TestDeleteSupersedingStartBeforeRegistrationSendsRemove(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: shortUnixSocketDir(t),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      time.Second,
			FinalReapTimeout: time.Second,
		},
	})
	plugin, _ := gatedStartupPlugin(t, runtime, "superseded-registration")
	var process *shutdownReasonProcess
	runtime.supervisor.launchServiceFunc = func(_ context.Context, _ ServiceSpec, paths RuntimePaths, _ ValidatedCommand) (serviceProcess, *StderrRing, error) {
		process = &shutdownReasonProcess{reasonFile: paths.ShutdownReasonFile, exit: newProcessExit(), exitErr: errors.New("guest exit status 3")}

		return process, NewStderrRing(1024, 8), nil
	}
	registrationEntered := make(chan struct{})
	releaseRegistration := make(chan struct{})
	registrationReleased := false

	defer func() {
		if !registrationReleased {
			close(releaseRegistration)
		}
	}()

	runtime.supervisor.hooks.beforeRegistration = func() {
		close(registrationEntered)
		<-releaseRegistration
	}
	startDone := make(chan error, 1)

	go func() {
		startDone <- runtime.ExecuteLifecycle(plugin.Name, OpStarting, IntentRun,
			func(_ context.Context, control LifecycleControl) error { return control.StartPlugin(plugin) })
	}()

	select {
	case <-registrationEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("startup did not reach process registration")
	}

	deleteDone := make(chan error, 1)

	var cleanup CleanupResult

	go func() {
		deleteDone <- runtime.ExecuteDeleteLifecycle(plugin.Name, false,
			func(_ context.Context, control LifecycleControl) error {
				var err error
				cleanup, err = control.StopServiceForRemoval()

				return err
			})
	}()

	waitForOperation(t, runtime, plugin.Name, OpDeleting)

	close(releaseRegistration)

	registrationReleased = true

	select {
	case err := <-deleteDone:
		if err != nil {
			t.Fatalf("delete lifecycle: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("delete did not finish after unregistering the child")
	}

	select {
	case <-startDone:
	case <-time.After(2 * time.Second):
		t.Fatal("superseded start did not finish after unregistering the child")
	}

	if process == nil || process.readErr != nil || process.reason != "remove" {
		t.Fatalf("unregistered process shutdown = %#v, want reason remove", process)
	}

	if cleanup.Status != CleanupFailed || cleanup.Err == nil {
		t.Fatalf("interrupted-start cleanup = %#v, want failed with its exit error", cleanup)
	}
}

func TestServiceStopRemovesShutdownReasonFileAfterExit(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: shortUnixSocketDir(t),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor:  SupervisorConfig{StopTimeout: time.Second, FinalReapTimeout: time.Second},
	})

	runtime.supervisor.mu.Lock()

	process := seedShutdownReasonProcess(t, runtime, "reason-file-cleanup")

	runtime.supervisor.mu.Unlock()

	if err := runtime.ExecuteLifecycle("reason-file-cleanup", OpStopping, IntentStop,
		func(_ context.Context, control LifecycleControl) error { return control.StopService() }); err != nil {
		t.Fatalf("stop service: %v", err)
	}

	if _, err := os.Stat(process.reasonFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("shutdown reason file stat error = %v, want not-exist", err)
	}
}

func TestReasonFileWriteFailureWarnsAndDoesNotFailStop(t *testing.T) {
	var logs strings.Builder
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: shortUnixSocketDir(t),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      time.Second,
			FinalReapTimeout: time.Second,
			Logger:           slog.New(slog.NewTextHandler(&logs, nil)),
		},
	})

	runtime.supervisor.mu.Lock()

	process := seedShutdownReasonProcess(t, runtime, "reason-write-failure")

	runtime.supervisor.mu.Unlock()

	if err := os.Mkdir(process.reasonFile, 0o700); err != nil {
		t.Fatal(err)
	}

	err := runtime.ExecuteLifecycle("reason-write-failure", OpStopping, IntentStop,
		func(_ context.Context, control LifecycleControl) error { return control.StopService() })
	if err != nil {
		t.Fatalf("stop after reason-file write failure: %v", err)
	}

	if !strings.Contains(logs.String(), "shutdown reason file unavailable") {
		t.Fatalf("logs = %q, want a shutdown reason warning", logs.String())
	}
}

func TestStartReplacementAndIncompatibleStopsKeepLifecycleReason(t *testing.T) {
	for _, test := range []struct {
		name     string
		op       Operation
		incompat bool
		want     string
	}{
		{name: "replacement", op: OpRestarting, want: "restart"},
		{name: "incompatible", op: OpUpdating, incompat: true, want: "upgrade"},
	} {
		t.Run(test.name, func(t *testing.T) {
			runtime := NewRuntime(RuntimeConfig{
				RuntimeRoot: shortUnixSocketDir(t),
				Limits:      Limits{MaxSupervisedServices: 1},
				Supervisor: SupervisorConfig{
					SupportedProtocols: []int{1},
					StopTimeout:        time.Second,
					FinalReapTimeout:   time.Second,
				},
			})
			plugin, spec := gatedStartupPlugin(t, runtime, "start-reason")
			oldSpec := spec
			oldSpec.Args = []string{"old"}

			runtime.supervisor.mu.Lock()

			process := seedShutdownReasonProcess(t, runtime, plugin.Name)
			runtime.supervisor.serviceRecordLocked(plugin.Name).service.spec = oldSpec

			runtime.supervisor.mu.Unlock()

			if test.incompat {
				spec.ProtocolVersion = 2
			}

			runtime.supervisor.launchServiceFunc = func(context.Context, ServiceSpec, RuntimePaths, ValidatedCommand) (serviceProcess, *StderrRing, error) {
				return nil, nil, errors.New("test launch sentinel")
			}

			err := runtime.ExecuteLifecycle(plugin.Name, test.op, IntentRun, func(_ context.Context, control LifecycleControl) error {
				lifecycle := control.(*lifecycleControl)

				return runtime.supervisor.startServiceForLifecycle(lifecycle.token, spec)
			})
			if err == nil {
				t.Fatal("start lifecycle succeeded, want the replacement or incompatibility result")
			}

			if process.readErr != nil || process.reason != test.want {
				t.Fatalf("old process shutdown = %#v, want reason %q", process, test.want)
			}
		})
	}
}

func TestPlatformMaintenanceWritesStopReason(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: shortUnixSocketDir(t),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor:  SupervisorConfig{StopTimeout: time.Second, FinalReapTimeout: time.Second},
	})

	runtime.supervisor.mu.Lock()

	process := seedShutdownReasonProcess(t, runtime, "maintenance-reason")

	runtime.supervisor.mu.Unlock()

	if err := runtime.BeginPlatformMaintenance(context.Background()); err != nil {
		t.Fatalf("BeginPlatformMaintenance: %v", err)
	}

	if process.readErr != nil || process.reason != "stop" {
		t.Fatalf("maintenance shutdown = %#v, want reason stop", process)
	}
}

func TestRuntimeShutdownWritesStopReasonBeforeTerminatingService(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      time.Second,
			FinalReapTimeout: time.Second,
		},
	})

	runtime.supervisor.mu.Lock()

	process := seedShutdownReasonProcess(t, runtime, "shutdown-reason")

	runtime.supervisor.mu.Unlock()

	if err := runtime.Shutdown(context.Background()); err != nil {
		t.Fatalf("Runtime.Shutdown() error = %v", err)
	}

	if process.readErr != nil {
		t.Fatalf("read shutdown reason before termination: %v", process.readErr)
	}

	if process.reason != "stop" {
		t.Fatalf("shutdown reason = %q, want stop", process.reason)
	}
}
