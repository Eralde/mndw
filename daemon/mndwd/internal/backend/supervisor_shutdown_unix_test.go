//go:build darwin || linux

package backend

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"os/signal"
	goruntime "runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/registry"
)

func waitForShutdownAdmission(t *testing.T, supervisor *Supervisor) {
	t.Helper()

	deadline := time.NewTimer(time.Second)

	defer deadline.Stop()

	for {
		supervisor.mu.Lock()

		shuttingDown := supervisor.shuttingDown

		supervisor.mu.Unlock()

		if shuttingDown {
			return
		}

		select {
		case <-deadline.C:
			t.Fatal("StopAll did not close startup admission")
		default:
			goruntime.Gosched()
		}
	}
}

func waitForDeferredStopForTest(t *testing.T, supervisor *Supervisor, pluginID string) {
	t.Helper()

	timer := time.NewTimer(time.Second)

	defer timer.Stop()

	for {
		supervisor.mu.Lock()

		record := supervisor.plugins[pluginID]
		deferred := record != nil && record.service.stop != nil && record.service.stop.done != nil && record.service.stop.err != nil

		supervisor.mu.Unlock()

		if deferred {
			return
		}

		select {
		case <-timer.C:
			t.Fatal("stop did not defer finalization")
		default:
			goruntime.Gosched()
		}
	}
}

func waitForStartupIdleForTest(t *testing.T, supervisor *Supervisor) {
	t.Helper()

	supervisor.mu.Lock()

	idle := supervisor.startupsIdle

	supervisor.mu.Unlock()

	if idle == nil {
		return
	}

	select {
	case <-idle:
	case <-time.After(time.Second):
		t.Fatal("startup work did not finish")
	}
}

func stopAllWithGuard(t *testing.T, supervisor *Supervisor, ctx context.Context) error {
	t.Helper()

	result := make(chan error, 1)

	go func() { result <- supervisor.StopAll(ctx) }()

	select {
	case err := <-result:
		return err
	case <-time.After(time.Second):
		t.Fatal("StopAll did not return within the one-second test guard")

		return nil
	}
}

type gracefulShutdownProcess struct {
	exit          *processExit
	terminated    chan struct{}
	killed        chan struct{}
	grace         time.Duration
	terminateOnce sync.Once
	killOnce      sync.Once
	exitOnce      sync.Once
}

func (p *gracefulShutdownProcess) Pid() int { return 1 }

func (p *gracefulShutdownProcess) Wait() error { return p.exit.wait() }

func (p *gracefulShutdownProcess) Terminate() error {
	p.terminateOnce.Do(func() {
		close(p.terminated)
		time.AfterFunc(p.grace, func() { p.finish(nil) })
	})

	return nil
}

func (p *gracefulShutdownProcess) Kill() error {
	p.killOnce.Do(func() { close(p.killed) })
	p.finish(nil)

	return nil
}

func (p *gracefulShutdownProcess) finish(err error) {
	p.exitOnce.Do(func() {
		p.exit.err = err

		close(p.exit.done)
	})
}

func gatedLaunchFailure(t *testing.T, pluginID string) (*Runtime, func()) {
	t.Helper()

	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      10 * time.Millisecond,
			FinalReapTimeout: 10 * time.Millisecond,
		},
	})
	plugin, _ := gatedStartupPlugin(t, runtime, pluginID)
	launchEntered := make(chan struct{})
	releaseLaunch := make(chan struct{})
	var releaseLaunchOnce sync.Once
	releaseLaunchGate := func() { releaseLaunchOnce.Do(func() { close(releaseLaunch) }) }
	runtime.supervisor.launchServiceFunc = func(
		context.Context,
		ServiceSpec,
		RuntimePaths,
		ValidatedCommand,
	) (serviceProcess, *StderrRing, error) {
		close(launchEntered)
		<-releaseLaunch

		return nil, nil, errors.New("launcher failed without a child")
	}

	t.Cleanup(releaseLaunchGate)

	reconcilePlugins(runtime, []*registry.Plugin{plugin})
	awaitTestSignal(t, launchEntered, "startup to reach the pre-Start launcher gate")

	return runtime, releaseLaunchGate
}

func writeServiceLeaseFileForTest(t *testing.T, path string, pid int) {
	t.Helper()

	err := WriteServiceLease(path, ServiceLease{
		BootID:         "test-boot",
		PID:            pid,
		PGID:           pid,
		StartTimeTicks: 1,
		ExecutablePath: "/test/service",
		ExecutableDev:  1,
		ExecutableIno:  1,
	})
	if err != nil {
		t.Fatalf("write service lease: %v", err)
	}
}

func TestStopAllReturnsAtDeadlineWhileLauncherIsBeforeCommandStart(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      10 * time.Millisecond,
			FinalReapTimeout: 10 * time.Millisecond,
		},
	})
	plugin, _ := gatedStartupPlugin(t, runtime, "shutdown-before-command-start")
	launchEntered := make(chan struct{})
	releaseLaunch := make(chan struct{})
	var releaseLaunchOnce sync.Once
	releaseLaunchGate := func() { releaseLaunchOnce.Do(func() { close(releaseLaunch) }) }
	releaseWait := make(chan struct{})
	var releaseWaitOnce sync.Once
	releaseWaitGate := func() { releaseWaitOnce.Do(func() { close(releaseWait) }) }
	launchResult := make(chan error, 1)
	var waitCalls atomic.Int32
	launch := runtime.supervisor.launchServiceFunc
	runtime.supervisor.launchServiceFunc = func(ctx context.Context, spec ServiceSpec, paths RuntimePaths, validated ValidatedCommand) (serviceProcess, *StderrRing, error) {
		close(launchEntered)
		<-releaseLaunch

		process, stderr, err := launch(ctx, spec, paths, validated)
		launchResult <- err

		return process, stderr, err
	}
	runtime.supervisor.waitProcessFunc = func(process serviceProcess) error {
		waitCalls.Add(1)
		<-releaseWait

		return process.Wait()
	}

	defer releaseLaunchGate()

	defer releaseWaitGate()

	reconcilePlugins(runtime, []*registry.Plugin{plugin})
	awaitTestSignal(t, launchEntered, "startup to reach the pre-Start gate")

	if got := runtime.Limits().ReservedServices; got != 1 {
		t.Fatalf("reserved services during launch = %d, want 1", got)
	}

	previous := NewStderrRing(1024, 8)
	_, _ = previous.Write([]byte("previous service output\n"))

	setRecentStderrForTest(runtime.supervisor, plugin.Name, previous)

	stopResult := make(chan error, 1)
	stopContext, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)

	defer cancel()

	go func() { stopResult <- runtime.supervisor.StopAll(stopContext) }()

	waitForShutdownAdmission(t, runtime.supervisor)

	select {
	case err := <-stopResult:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("StopAll error = %v, want deadline exceeded while launcher is gated", err)
		}
	case <-time.After(time.Second):
		t.Fatal("StopAll did not return by its deadline while launcher was gated")
	}

	if got := runtime.Limits().ReservedServices; got != 1 {
		t.Fatalf("reserved services while launch is in flight = %d, want 1", got)
	}

	releaseLaunchGate()

	select {
	case err := <-launchResult:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("late launch error = %v, want canceled before command.Start", err)
		}
	case <-time.After(time.Second):
		t.Fatal("late launch did not return after its run context was canceled")
	}

	waitForStartupIdleForTest(t, runtime.supervisor)

	if got := runtime.Limits().ReservedServices; got != 0 {
		t.Fatalf("reserved services after canceled launch = %d, want 0", got)
	}

	if got := waitCalls.Load(); got != 0 {
		t.Fatalf("exact Wait calls = %d, want 0 because command.Start was skipped", got)
	}

	if got := runtime.Status(plugin.Name).RecentStderr; len(got) != 1 || got[0] != "previous service output" {
		t.Fatalf("recent stderr after rejected shutdown launch = %#v, want prior output", got)
	}
}

func TestStopAllStopsNonLaunchingServicesWhileLauncherIsBlocked(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 2},
		Supervisor: SupervisorConfig{
			StopTimeout:      300 * time.Millisecond,
			FinalReapTimeout: 50 * time.Millisecond,
		},
	})
	plugin, _ := gatedStartupPlugin(t, runtime, "shutdown-hung-launcher")
	launchEntered := make(chan struct{})
	releaseLaunch := make(chan struct{})
	var releaseLaunchOnce sync.Once
	releaseLaunchGate := func() { releaseLaunchOnce.Do(func() { close(releaseLaunch) }) }
	runtime.supervisor.launchServiceFunc = func(
		context.Context,
		ServiceSpec,
		RuntimePaths,
		ValidatedCommand,
	) (serviceProcess, *StderrRing, error) {
		close(launchEntered)
		<-releaseLaunch

		return nil, nil, errors.New("launcher failed without a child")
	}

	t.Cleanup(releaseLaunchGate)

	reconcilePlugins(runtime, []*registry.Plugin{plugin})
	awaitTestSignal(t, launchEntered, "startup to reach the hung launcher")

	healthySpec := enabledSpec("shutdown-healthy-service")
	healthyPaths, err := NewRuntimePaths(runtime.runtimeRoot, healthySpec.PluginID)
	if err != nil {
		t.Fatalf("healthy runtime paths: %v", err)
	}

	if err := healthyPaths.Ensure(); err != nil {
		t.Fatalf("ensure healthy runtime paths: %v", err)
	}

	observed := &gracefulShutdownProcess{
		exit:       newProcessExit(),
		terminated: make(chan struct{}),
		killed:     make(chan struct{}),
		grace:      40 * time.Millisecond,
	}

	runtime.supervisor.mu.Lock()

	healthyRecord := runtime.supervisor.ensureServiceRecordLocked(healthySpec.PluginID)
	healthyRecord.service.spec = healthySpec
	healthyRecord.service.paths = healthyPaths
	healthyRecord.service.status = RuntimeStatus{State: StateReady}

	if !runtime.supervisor.acquireServiceSlotLocked(healthyRecord) {
		runtime.supervisor.unlock()
		t.Fatal("failed to reserve the healthy service slot")
	}

	runtime.supervisor.nextProcessID++
	healthyRecord.service.proc = procRegistered{process: &registeredProcess{
		id:            runtime.supervisor.nextProcessID,
		runGeneration: runtime.supervisor.transitionGenerationLocked(healthySpec.PluginID),
		handle:        observed,
		exit:          observed.exit,
	}}

	markInvariantFixtureForTest(runtime.supervisor, healthySpec.PluginID)
	runtime.supervisor.mu.Unlock()

	stopContext, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if got, want := runtime.supervisor.cfg.StopTimeout, 300*time.Millisecond; got != want {
		t.Fatalf("test supervisor StopTimeout = %s, want %s", got, want)
	}

	stopResult := make(chan error, 1)

	go func() { stopResult <- runtime.supervisor.StopAll(stopContext) }()

	waitForShutdownAdmission(t, runtime.supervisor)

	select {
	case <-observed.terminated:
	case <-time.After(250 * time.Millisecond):
		t.Fatal("StopAll did not TERM the healthy service while the launcher was blocked")
	}

	select {
	case <-observed.exit.done:
	case <-time.After(250 * time.Millisecond):
		t.Fatal("healthy service did not exit during its TERM grace")
	}

	waitForSupervisorStopForTest(t, runtime.supervisor, healthySpec.PluginID)

	select {
	case <-observed.killed:
		t.Fatalf("StopAll sent KILL to the healthy service before its %s TERM grace elapsed", observed.grace)
	default:
	}

	if got := runtime.Limits().ReservedServices; got != 1 {
		t.Fatalf("reserved services after healthy stop = %d, want the hung launch's slot", got)
	}

	releaseLaunchGate()
	waitForStartupIdleForTest(t, runtime.supervisor)

	select {
	case err := <-stopResult:
		if err != nil {
			t.Fatalf("StopAll after launch completed = %v, want nil", err)
		}
	case <-time.After(time.Second):
		t.Fatal("StopAll did not finish after the launcher was released")
	}
}

func TestStopAllReturnsAtDeadlineWhileChildAwaitsRegistration(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      10 * time.Millisecond,
			FinalReapTimeout: 10 * time.Millisecond,
		},
	})
	plugin, _ := gatedStartupPlugin(t, runtime, "shutdown-after-command-start")
	registrationEntered := make(chan struct{})
	releaseRegistration := make(chan struct{})
	var releaseRegistrationOnce sync.Once
	releaseRegistrationGate := func() { releaseRegistrationOnce.Do(func() { close(releaseRegistration) }) }
	waitEntered := make(chan struct{})
	releaseWait := make(chan struct{})
	var releaseWaitOnce sync.Once
	releaseWaitGate := func() { releaseWaitOnce.Do(func() { close(releaseWait) }) }
	var waitCalls atomic.Int32
	runtime.supervisor.hooks.beforeRegistration = func() {
		close(registrationEntered)
		<-releaseRegistration
	}
	runtime.supervisor.waitProcessFunc = func(process serviceProcess) error {
		waitCalls.Add(1)
		close(waitEntered)
		<-releaseWait

		return process.Wait()
	}

	defer releaseRegistrationGate()

	defer releaseWaitGate()

	previous := NewStderrRing(1024, 8)
	_, _ = previous.Write([]byte("previous service output\n"))

	reconcilePlugins(runtime, []*registry.Plugin{plugin})
	awaitTestSignal(t, registrationEntered, "startup to reach the post-Start registration gate")
	awaitTestSignal(t, waitEntered, "the started child to enter exact Wait")
	setRecentStderrForTest(runtime.supervisor, plugin.Name, previous)

	stopResult := make(chan error, 1)
	stopContext, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)

	defer cancel()

	go func() { stopResult <- runtime.supervisor.StopAll(stopContext) }()

	waitForShutdownAdmission(t, runtime.supervisor)

	if got := runtime.Limits().ReservedServices; got != 1 {
		t.Fatalf("reserved services while child is awaiting registration = %d, want 1", got)
	}

	select {
	case err := <-stopResult:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("StopAll error = %v, want deadline exceeded while registration is gated", err)
		}
	case <-time.After(time.Second):
		t.Fatal("StopAll did not return by its deadline while registration was gated")
	}

	if got := runtime.Limits().ReservedServices; got != 1 {
		t.Fatalf("reserved services before exact Wait = %d, want 1", got)
	}

	releaseRegistrationGate()
	releaseWaitGate()
	waitForSupervisorStopForTest(t, runtime.supervisor, plugin.Name)

	if got := runtime.Limits().ReservedServices; got != 0 {
		t.Fatalf("reserved services after exact Wait = %d, want 0", got)
	}

	if got := waitCalls.Load(); got != 1 {
		t.Fatalf("exact Wait calls = %d, want 1", got)
	}

	if got := runtime.Status(plugin.Name).RecentStderr; len(got) != 1 || got[0] != "previous service output" {
		t.Fatalf("recent stderr after rejected shutdown registration = %#v, want prior output", got)
	}
}

func TestStopAllDeadlineReleasesSlotAfterLauncherFailsWithoutChild(t *testing.T) {
	runtime, releaseLaunchGate := gatedLaunchFailure(t, "shutdown-launch-failure")

	defer releaseLaunchGate()

	stopContext, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)

	defer cancel()

	if err := stopAllWithGuard(t, runtime.supervisor, stopContext); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("StopAll error = %v, want deadline exceeded while launcher was gated", err)
	}

	if got := runtime.Limits().ReservedServices; got != 1 {
		t.Fatalf("reserved services before launch resolves = %d, want 1", got)
	}

	releaseLaunchGate()
	waitForStartupIdleForTest(t, runtime.supervisor)

	if got := runtime.Limits().ReservedServices; got != 0 {
		t.Fatalf("reserved services after launch failed without a child = %d, want 0", got)
	}
}

func TestConcurrentStopAllCallersHonorTheirDeadlines(t *testing.T) {
	runtime, releaseLaunchGate := gatedLaunchFailure(t, "shutdown-concurrent-callers")

	defer releaseLaunchGate()

	const callers = 4
	start := make(chan struct{})
	results := make(chan error, callers)

	for range callers {
		go func() {
			<-start

			stopContext, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)

			defer cancel()

			results <- runtime.supervisor.StopAll(stopContext)
		}()
	}

	close(start)

	for range callers {
		select {
		case err := <-results:
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("StopAll error = %v, want deadline exceeded while launcher was gated", err)
			}
		case <-time.After(time.Second):
			t.Fatal("concurrent StopAll caller did not return by its deadline")
		}
	}

	if got := runtime.Limits().ReservedServices; got != 1 {
		t.Fatalf("reserved services while launch is in flight = %d, want 1", got)
	}

	releaseLaunchGate()
	waitForStartupIdleForTest(t, runtime.supervisor)

	if got := runtime.Limits().ReservedServices; got != 0 {
		t.Fatalf("reserved services after concurrent shutdown = %d, want 0", got)
	}
}

func TestRepeatedStopAllDeadlineDoesNotLeakWaiters(t *testing.T) {
	runtime, releaseLaunchGate := gatedLaunchFailure(t, "shutdown-repeated-callers")

	defer releaseLaunchGate()

	goruntime.GC()

	baselineGoroutines := goruntime.NumGoroutine()

	for range 12 {
		stopContext, cancel := context.WithTimeout(context.Background(), 15*time.Millisecond)
		err := stopAllWithGuard(t, runtime.supervisor, stopContext)

		cancel()

		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("StopAll error = %v, want deadline exceeded while launcher was gated", err)
		}
	}

	deadline := time.Now().Add(time.Second)

	for goruntime.NumGoroutine() > baselineGoroutines+2 && time.Now().Before(deadline) {
		goruntime.GC()
		goruntime.Gosched()
	}

	if got := goruntime.NumGoroutine(); got > baselineGoroutines+2 {
		t.Fatalf("goroutines after repeated deadline-bound StopAll calls = %d, baseline %d", got, baselineGoroutines)
	}

	releaseLaunchGate()
	waitForStartupIdleForTest(t, runtime.supervisor)

	if got := runtime.Limits().ReservedServices; got != 0 {
		t.Fatalf("reserved services after repeated shutdown = %d, want 0", got)
	}
}

func TestShutdownTermIgnoringHelper(t *testing.T) {
	if os.Getenv("MNDW_BACKEND_IGNORE_TERM_HELPER") != "1" {
		return
	}

	term := make(chan os.Signal, 1)

	signal.Notify(term, syscall.SIGTERM)

	_, _ = fmt.Fprintln(os.Stdout, "READY")

	for {
		<-term
	}
}

func startTermIgnoringProcess(t *testing.T, waitAfterReady bool) (*exec.Cmd, *processExit, func()) {
	t.Helper()

	command := exec.Command(os.Args[0], "-test.run=^TestShutdownTermIgnoringHelper$")
	command.Env = append(os.Environ(), "MNDW_BACKEND_IGNORE_TERM_HELPER=1")
	stdout, err := command.StdoutPipe()

	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}

	configureExecCommand(command)

	if err := command.Start(); err != nil {
		t.Fatalf("start helper: %v", err)
	}

	done := newProcessExit()
	waitGate := make(chan struct{})
	var startWaitOnce sync.Once
	startWait := func() {
		startWaitOnce.Do(func() { close(waitGate) })
	}

	t.Cleanup(func() {
		_ = killExecProcess(command.Process)

		startWait()

		select {
		case <-done.done:
		case <-time.After(time.Second):
			t.Errorf("helper process was not reaped")
		}
	})

	go func() {
		<-waitGate

		done.err = command.Wait()

		close(done.done)
	}()

	readyResult := make(chan error, 1)

	go func() {
		ready, readErr := bufio.NewReader(stdout).ReadString('\n')

		if readErr == nil && ready != "READY\n" {
			readErr = fmt.Errorf("unexpected readiness line %q", ready)
		}

		readyResult <- readErr
	}()

	readDeadline := time.NewTimer(time.Second)

	defer readDeadline.Stop()

	select {
	case err := <-readyResult:
		if err != nil {
			t.Fatalf("wait for helper readiness: %v", err)
		}
	case <-readDeadline.C:
		t.Fatalf("timed out waiting for helper readiness")
	}

	if waitAfterReady {
		startWait()
	}

	return command, done, startWait
}

func seedTermIgnoringService(t *testing.T, runtime *Runtime, spec ServiceSpec) (*exec.Cmd, *processExit, func()) {
	t.Helper()

	command, done, startWait := startTermIgnoringProcess(t, false)
	paths, err := NewRuntimePaths(runtime.runtimeRoot, spec.PluginID)
	if err != nil {
		t.Fatalf("runtime paths: %v", err)
	}

	seedSupervisorStateForTest(runtime.supervisor, spec.PluginID, &spec, &serviceRecord{
		spec:        spec,
		paths:       paths,
		status:      RuntimeStatus{State: StateReady},
		serviceHeld: true,
		command:     command,
		done:        done,
	}, &transition{intent: IntentRun})

	return command, done, startWait
}

func timeoutTermIgnoringService(t *testing.T, runtime *Runtime, pluginID string) chan struct{} {
	t.Helper()

	err := runtime.supervisor.stopProcess(context.Background(), pluginID, stopRelease)
	if err == nil || !strings.Contains(err.Error(), "did not exit after kill") {
		t.Fatalf("initial stop error = %v, want final-reap timeout", err)
	}

	record := supervisorServiceForTest(runtime.supervisor, pluginID)

	if record.service.process() == nil || record.service.stop == nil || record.service.stop.done == nil {
		t.Fatal("timed-out stop did not retain process ownership")
	}

	return record.service.stop.done
}

func TestStopProcessJoinHonorsCallerDeadline(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      5 * time.Millisecond,
			FinalReapTimeout: 100 * time.Millisecond,
		},
	})
	spec := enabledSpec("join-stop-deadline")
	_, _, startWait := seedTermIgnoringService(t, runtime, spec)
	stopDone := timeoutTermIgnoringService(t, runtime, spec.PluginID)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Millisecond)

	defer cancel()

	started := time.Now()
	err := runtime.supervisor.stopProcess(ctx, spec.PluginID, stopKeep)
	elapsed := time.Since(started)

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("joining stop error = %v, want deadline exceeded", err)
	}

	if elapsed > 60*time.Millisecond {
		t.Fatalf("joining stop took %s, want it bounded by caller deadline", elapsed)
	}

	if got := runtime.Limits().ReservedServices; got != 1 {
		t.Fatalf("reserved services before exact Wait = %d, want 1", got)
	}

	startWait()

	select {
	case <-stopDone:
	case <-time.After(time.Second):
		t.Fatal("stop finalizer did not complete after exact Wait")
	}
}

func TestLifecycleStopRetainsPostDeadlineReapGrace(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      30 * time.Millisecond,
			FinalReapTimeout: 500 * time.Millisecond,
		},
	})
	spec := enabledSpec("lifecycle-stop-reap-grace")
	_, _, startWait := seedTermIgnoringService(t, runtime, spec)

	startWait()

	err := stopSupervisorForTest(runtime.supervisor, spec.PluginID)

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("lifecycle stop error = %v, want the TERM grace deadline", err)
	}

	if strings.Contains(err.Error(), "did not exit after kill") {
		t.Fatalf("lifecycle stop reported a failed reap after the child exited: %v", err)
	}

	if got := runtime.Limits().ReservedServices; got != 0 {
		t.Fatalf("reserved services after lifecycle stop returned = %d, want 0", got)
	}
}

func TestFailedStartCleanupHonorsLifetimeCancellation(t *testing.T) {
	lifetimeCtx, cancelLifetime := context.WithCancel(context.Background())
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      5 * time.Millisecond,
			FinalReapTimeout: 100 * time.Millisecond,
			LifetimeCtx:      lifetimeCtx,
		},
	})
	spec := enabledSpec("join-stop-lifetime")
	_, _, startWait := seedTermIgnoringService(t, runtime, spec)
	stopDone := timeoutTermIgnoringService(t, runtime, spec.PluginID)
	run := runtime.supervisor.beginLifecycle(spec.PluginID, OpStarting, IntentRun)

	joined := make(chan struct{})

	go func() {
		runtime.supervisor.cleanupFailedStart(run.run, core.ShutdownReasonReconcile)
		close(joined)
	}()

	cancelLifetime()

	select {
	case <-joined:
	case <-time.After(60 * time.Millisecond):
		t.Fatal("failed-start cleanup ignored supervisor lifetime cancellation")
	}

	startWait()

	select {
	case <-stopDone:
	case <-time.After(time.Second):
		t.Fatal("stop finalizer did not complete after exact Wait")
	}
}

func TestStopAllReturnsWhileDeferredReapWaitRemainsBlocked(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      5 * time.Millisecond,
			FinalReapTimeout: 100 * time.Millisecond,
		},
	})
	spec := enabledSpec("shutdown-joins-deferred-reap")
	command, _, startWait := seedTermIgnoringService(t, runtime, spec)
	paths, err := NewRuntimePaths(runtime.runtimeRoot, spec.PluginID)
	if err != nil {
		t.Fatalf("runtime paths: %v", err)
	}

	if err := paths.Ensure(); err != nil {
		t.Fatalf("ensure runtime paths: %v", err)
	}

	writeServiceLeaseFileForTest(t, paths.ServiceLease, command.Process.Pid)

	stopDone := timeoutTermIgnoringService(t, runtime, spec.PluginID)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)

	defer cancel()

	started := time.Now()
	err = runtime.supervisor.StopAll(ctx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("StopAll error = %v, want deadline exceeded", err)
	}

	if elapsed := time.Since(started); elapsed > 70*time.Millisecond {
		t.Fatalf("StopAll took %s while Wait remained blocked, want bounded return", elapsed)
	}

	if got := runtime.Limits().ReservedServices; got != 1 {
		t.Fatalf("reserved services before exact Wait = %d, want 1", got)
	}

	if _, err := os.Stat(paths.ServiceLease); err != nil {
		t.Fatalf("service lease before exact Wait: %v", err)
	}

	startWait()

	select {
	case <-stopDone:
	case <-time.After(time.Second):
		t.Fatal("stop finalizer did not complete after exact Wait")
	}

	if _, err := os.Stat(paths.ServiceLease); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("service lease after exact Wait: %v", err)
	}
}

func TestStopAllRefreshesResultAfterDeferredFinalizerCompletes(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 2},
		Supervisor: SupervisorConfig{
			StopTimeout:      5 * time.Millisecond,
			FinalReapTimeout: 20 * time.Millisecond,
		},
	})
	firstSpec := enabledSpec("shutdown-finalizer-completes-before-reconcile")
	firstCommand, _, firstStartWait := seedTermIgnoringService(t, runtime, firstSpec)
	blockerSpec := enabledSpec("shutdown-result-reconciliation-blocker")
	blockerCommand, _, blockerStartWait := seedTermIgnoringService(t, runtime, blockerSpec)
	firstPaths, err := NewRuntimePaths(runtime.runtimeRoot, firstSpec.PluginID)
	if err != nil {
		t.Fatalf("first runtime paths: %v", err)
	}

	blockerPaths, err := NewRuntimePaths(runtime.runtimeRoot, blockerSpec.PluginID)
	if err != nil {
		t.Fatalf("blocker runtime paths: %v", err)
	}

	writeServiceLeaseFileForTest(t, firstPaths.ServiceLease, firstCommand.Process.Pid)
	writeServiceLeaseFileForTest(t, blockerPaths.ServiceLease, blockerCommand.Process.Pid)

	blockerStopDone := timeoutTermIgnoringService(t, runtime, blockerSpec.PluginID)

	stopResult := make(chan error, 1)

	go func() { stopResult <- runtime.supervisor.StopAll(context.Background()) }()

	waitForShutdownAdmission(t, runtime.supervisor)
	waitForDeferredStopForTest(t, runtime.supervisor, firstSpec.PluginID)
	runtime.supervisor.mu.Lock()

	firstRecord := runtime.supervisor.plugins[firstSpec.PluginID]
	var firstStopDone chan struct{}

	if firstRecord != nil && firstRecord.service.stop != nil {
		firstStopDone = firstRecord.service.stop.done
	}

	runtime.supervisor.mu.Unlock()

	if firstStopDone == nil {
		t.Fatal("first stop did not retain its finalizer channel")
	}

	firstStartWait()

	select {
	case <-firstStopDone:
	case <-time.After(time.Second):
		t.Fatal("first stop finalizer did not complete after exact Wait")
	}

	select {
	case err := <-stopResult:
		t.Fatalf("StopAll returned before the blocker finalizer completed: %v", err)
	default:
	}

	blockerStartWait()

	select {
	case <-blockerStopDone:
	case <-time.After(time.Second):
		t.Fatal("blocker stop finalizer did not complete after exact Wait")
	}

	select {
	case err := <-stopResult:
		if err != nil {
			t.Fatalf("StopAll error after both finalizers completed: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("StopAll did not finish after both stop finalizers removed runtime evidence")
	}

	for _, path := range []string{firstPaths.ServiceLease, blockerPaths.ServiceLease} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("service lease after StopAll at %s: %v", path, err)
		}
	}
}

func TestLifecycleStartDuringDeferredStopResumesAfterReap(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      5 * time.Millisecond,
			FinalReapTimeout: 15 * time.Millisecond,
		},
	})
	plugin := testServicePlugin(t, "lifecycle-start-during-reap", nil, "backend/unused", true)
	spec, ok := runtime.serviceSpec(plugin)

	if !ok {
		t.Fatal("service plugin did not produce a spec")
	}

	_, _, startWait := seedTermIgnoringService(t, runtime, spec)
	stopDone := timeoutTermIgnoringService(t, runtime, spec.PluginID)
	started := make(chan ServiceSpec, 1)
	runtime.supervisor.startDesired = func(startSpec ServiceSpec) { started <- startSpec }

	if err := runtime.ExecuteLifecycle(plugin.Name, OpStarting, IntentRun,
		func(_ context.Context, control LifecycleControl) error { return control.StartPlugin(plugin) }); err != nil {
		t.Fatalf("lifecycle start = %v", err)
	}

	select {
	case got := <-started:
		t.Fatalf("lifecycle start launched before exact Wait: %+v", got)
	default:
	}

	startWait()

	select {
	case <-stopDone:
	case <-time.After(time.Second):
		t.Fatal("stop finalizer did not complete after exact Wait")
	}

	select {
	case got := <-started:
		if !got.Equal(spec) {
			t.Fatalf("resumed lifecycle start spec = %+v, want %+v", got, spec)
		}
	case <-time.After(time.Second):
		t.Fatal("same-spec lifecycle start was lost during deferred stop")
	}

	waitStartupsIdleForTest(runtime.supervisor)
}

func TestChangedSpecLifecycleStartSurvivesItsReplacementStop(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      5 * time.Millisecond,
			FinalReapTimeout: 15 * time.Millisecond,
		},
	})
	plugin := testServicePlugin(t, "changed-lifecycle-start-during-reap", nil, "backend/unused", true)
	oldSpec, ok := runtime.serviceSpec(plugin)

	if !ok {
		t.Fatal("service plugin did not produce an old spec")
	}

	_, _, startWait := seedTermIgnoringService(t, runtime, oldSpec)
	plugin.Dir = t.TempDir()
	newSpec, ok := runtime.serviceSpec(plugin)

	if !ok {
		t.Fatal("service plugin did not produce a replacement spec")
	}

	started := make(chan ServiceSpec, 2)
	runtime.supervisor.startDesired = func(startSpec ServiceSpec) { started <- startSpec }

	if err := runtime.ExecuteLifecycle(plugin.Name, OpStarting, IntentRun,
		func(_ context.Context, control LifecycleControl) error { return control.StartPlugin(plugin) }); err == nil {
		t.Fatal("changed-spec lifecycle start returned nil after replacement stop timed out")
	}

	if runtime.operationOf(plugin.Name) != OpNone {
		t.Fatalf("lifecycle operation = %v, want terminalized", runtime.operationOf(plugin.Name))
	}

	record := supervisorServiceForTest(runtime.supervisor, plugin.Name)

	if record.service.process() == nil || record.service.stop == nil || record.service.stop.done == nil {
		t.Fatal("replacement stop timeout did not retain old process ownership")
	}

	stopDone := record.service.stop.done

	for attempt := 0; attempt < 2; attempt++ {
		plan := runtime.supervisor.Reconcile(context.Background(), []ServiceSpec{newSpec})

		if len(plan.startIDs) != 0 {
			t.Fatalf("reconcile during replacement stop planned starts = %v, want none", plan.startIDs)
		}
	}

	select {
	case got := <-started:
		t.Fatalf("replacement launched before exact Wait: %+v", got)
	default:
	}

	startWait()

	select {
	case <-stopDone:
	case <-time.After(time.Second):
		t.Fatal("replacement stop finalizer did not complete after exact Wait")
	}

	select {
	case got := <-started:
		if !got.Equal(newSpec) {
			t.Fatalf("resumed lifecycle start spec = %+v, want %+v", got, newSpec)
		}
	case <-time.After(time.Second):
		t.Fatal("changed-spec lifecycle start was lost during its replacement stop")
	}

	waitStartupsIdleForTest(runtime.supervisor)

	select {
	case got := <-started:
		t.Fatalf("replacement launched more than once: %+v", got)
	default:
	}
}

func TestShutdownHonorsDeadlineAndReapsAllServices(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 2},
		Supervisor: SupervisorConfig{
			StopTimeout:      300 * time.Millisecond,
			FinalReapTimeout: 100 * time.Millisecond,
		},
	})
	services := make([]*exec.Cmd, 0, 2)
	dones := make([]*processExit, 0, 2)
	pluginIDs := []string{"shutdown-a", "shutdown-b"}

	for _, pluginID := range pluginIDs {
		command, done, _ := startTermIgnoringProcess(t, true)

		spec := enabledSpec(pluginID)

		seedSupervisorStateForTest(runtime.supervisor, pluginID, &spec, &serviceRecord{
			spec:        spec,
			status:      RuntimeStatus{State: StateReady},
			serviceHeld: true,
			command:     command,
			done:        done,
		}, &transition{intent: IntentRun})

		services = append(services, command)
		dones = append(dones, done)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)

	defer cancel()

	started := time.Now()
	err := runtime.Shutdown(ctx)
	elapsed := time.Since(started)

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Shutdown error = %v, want context deadline exceeded", err)
	}

	if elapsed > 250*time.Millisecond {
		t.Fatalf("Shutdown took %s, want within deadline plus reap allowance", elapsed)
	}

	for index, done := range dones {
		select {
		case <-done.done:
		case <-time.After(time.Second):
			t.Fatalf("service %s was not reaped", pluginIDs[index])
		}

		waitForSupervisorStopForTest(t, runtime.supervisor, pluginIDs[index])

		if services[index].ProcessState == nil {
			t.Errorf("service %s has no ProcessState after shutdown", pluginIDs[index])
		}

		if got := runtime.Status(pluginIDs[index]).State; got != StateStopped {
			t.Errorf("service %s state = %q, want stopped", pluginIDs[index], got)
		}
	}

	if got := runtime.Limits().ReservedServices; got != 0 {
		t.Fatalf("reserved services after shutdown = %d, want 0", got)
	}

	assertSupervisorServiceSlotsInvariantForTest(t, runtime.supervisor)
}

func TestStopProcessLogsUnreapedPID(t *testing.T) {
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Limits:      Limits{MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			StopTimeout:      20 * time.Millisecond,
			FinalReapTimeout: 20 * time.Millisecond,
			Logger:           logger,
		},
	})
	command, done, startWait := startTermIgnoringProcess(t, false)
	pluginID := "unreaped-service"
	paths, err := NewRuntimePaths(runtime.runtimeRoot, pluginID)
	if err != nil {
		t.Fatalf("runtime paths: %v", err)
	}

	seedSupervisorStateForTest(runtime.supervisor, pluginID, nil, &serviceRecord{
		spec:        enabledSpec(pluginID),
		paths:       paths,
		status:      RuntimeStatus{State: StateReady},
		serviceHeld: true,
		command:     command,
		done:        done,
	}, nil)

	stopErr := runtime.supervisor.stopProcess(context.Background(), pluginID, stopRelease)

	if stopErr == nil || !strings.Contains(stopErr.Error(), "did not exit after kill") {
		t.Fatalf("stop error = %v, want final-reap timeout", stopErr)
	}

	if got := runtime.Limits().ReservedServices; got != 1 {
		t.Fatalf("reserved services before exact Wait = %d, want 1", got)
	}

	current := supervisorServiceForTest(runtime.supervisor, pluginID)

	if current.service.process() == nil || execCommandForTest(current.service.process()) != command ||
		current.service.process().exit != done || current.service.stop == nil {
		t.Fatal("timed-out stop released process ownership before exact Wait")
	}

	stopDone := current.service.stop.done

	startWait()

	select {
	case <-stopDone:
	case <-time.After(time.Second):
		t.Fatal("stop finalizer did not complete after exact Wait")
	}

	if got := runtime.Limits().ReservedServices; got != 0 {
		t.Fatalf("reserved services after exact Wait = %d, want 0", got)
	}

	if !strings.Contains(logs.String(), fmt.Sprintf("pid=%d", command.Process.Pid)) {
		t.Fatalf("warning log = %q, want unreaped pid %d", logs.String(), command.Process.Pid)
	}
}

// startTermExitingProcess starts a child that dies on SIGTERM (sleep has the default handler) and reaps it as soon as
// it exits.
func startTermExitingProcess(t *testing.T) (*exec.Cmd, *processExit) {
	t.Helper()

	command := exec.Command("sleep", "60")

	configureExecCommand(command)

	if err := command.Start(); err != nil {
		t.Fatalf("start sleep: %v", err)
	}

	done := newProcessExit()

	go func() {
		done.err = command.Wait()

		close(done.done)
	}()

	t.Cleanup(func() {
		_ = killExecProcess(command.Process)

		select {
		case <-done.done:
		case <-time.After(time.Second):
			t.Errorf("sleep process was not reaped")
		}
	})

	return command, done
}

// A stop whose process exits in time is finished when stopRecord returns: evidence removed, process and stop cleared,
// slot released. Only a process that survives the kill window is finished later, by the finalizer.
func TestStopReturnsAfterCleanupWhenProcessExitsInTime(t *testing.T) {
	tests := []struct {
		name    string
		timeout time.Duration
		start   func(*testing.T) (*exec.Cmd, *processExit)
	}{
		{
			name:    "exits on SIGTERM",
			timeout: time.Second,
			start:   startTermExitingProcess,
		},
		{
			name:    "ignores SIGTERM and dies on SIGKILL within the final reap",
			timeout: 20 * time.Millisecond,
			start: func(t *testing.T) (*exec.Cmd, *processExit) {
				command, done, _ := startTermIgnoringProcess(t, true)

				return command, done
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			supervisor, _ := newAdmissionSupervisorForTest(t)
			supervisor.cfg.StopTimeout = test.timeout
			supervisor.cfg.FinalReapTimeout = time.Second
			spec := enabledSpec("beta")
			paths, err := NewRuntimePaths(supervisor.cfg.RuntimeRoot, spec.PluginID)
			if err != nil {
				t.Fatalf("runtime paths: %v", err)
			}

			if err := paths.Ensure(); err != nil {
				t.Fatalf("ensure runtime paths: %v", err)
			}

			for _, evidence := range []string{paths.BackendSocket, paths.ServiceLease} {
				if err := os.WriteFile(evidence, nil, 0o600); err != nil {
					t.Fatalf("write evidence %s: %v", evidence, err)
				}
			}

			command, done := test.start(t)

			seedSupervisorStateForTest(supervisor, spec.PluginID, &spec, &serviceRecord{
				spec:        spec,
				paths:       paths,
				status:      RuntimeStatus{State: StateReady},
				serviceHeld: true,
				command:     command,
				done:        done,
			}, &transition{intent: IntentRun})

			if err := supervisor.stopProcess(context.Background(), spec.PluginID, stopRelease); err != nil {
				t.Fatalf("stop = %v, want nil", err)
			}

			for _, evidence := range []string{paths.BackendSocket, paths.ServiceLease} {
				if _, err := os.Stat(evidence); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("evidence %s after the stop returned: %v", evidence, err)
				}
			}

			supervisor.mu.Lock()

			service := supervisor.serviceRecordLocked(spec.PluginID).service
			process, stop, slot := service.proc, service.stop, service.slot

			supervisor.unlock()

			if process != nil || stop != nil || slot != slotNone {
				t.Errorf("after the stop returned: process = %v, stop = %v, slot = %v, want none of them", process, stop, slot)
			}
		})
	}
}

func TestRemovalCleanupUsesItsOwnStopLimit(t *testing.T) {
	for _, test := range []struct {
		name            string
		hosted          bool
		keepData        bool
		removalLimit    time.Duration
		standaloneLimit time.Duration
		grace           time.Duration
		wantStatus      CleanupStatus
		wantKilled      bool
	}{
		{name: "hosted removal clears the 27-second class limit", hosted: true, removalLimit: 80 * time.Millisecond, standaloneLimit: 20 * time.Millisecond, grace: 25 * time.Millisecond, wantStatus: CleanupDone},
		{name: "standalone removal clears its 25-second class limit", removalLimit: 20 * time.Millisecond, standaloneLimit: 80 * time.Millisecond, grace: 25 * time.Millisecond, wantStatus: CleanupDone},
		{name: "removal reports late cleanup after killing it", removalLimit: 20 * time.Millisecond, standaloneLimit: 20 * time.Millisecond, grace: 80 * time.Millisecond, wantStatus: CleanupTimeout, wantKilled: true},
		{name: "keep data retains the normal stop limit", hosted: true, keepData: true, removalLimit: 80 * time.Millisecond, standaloneLimit: 80 * time.Millisecond, grace: 80 * time.Millisecond, wantStatus: CleanupKept, wantKilled: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			runtime := NewRuntime(RuntimeConfig{
				RuntimeRoot: shortUnixSocketDir(t),
				Limits:      Limits{MaxSupervisedServices: 1},
				Supervisor: SupervisorConfig{
					StopTimeout:                  10 * time.Millisecond,
					RemovalStopTimeout:           test.removalLimit,
					StandaloneRemovalStopTimeout: test.standaloneLimit,
					FinalReapTimeout:             30 * time.Millisecond,
				},
			})
			const pluginID = "removal-cleanup"

			runtime.supervisor.mu.Lock()

			_ = seedShutdownReasonProcess(t, runtime, pluginID)
			record := runtime.supervisor.serviceRecordLocked(pluginID)

			if test.hosted {
				record.service.spec.Runtime = "embedded-lua"
			}

			process := &gracefulShutdownProcess{
				exit:       newProcessExit(),
				terminated: make(chan struct{}),
				killed:     make(chan struct{}),
				grace:      test.grace,
			}
			record.service.proc = procRegistered{process: &registeredProcess{id: 1, handle: process, exit: process.exit}}

			runtime.supervisor.mu.Unlock()

			var cleanup CleanupResult

			err := runtime.ExecuteDeleteLifecycle(pluginID, test.keepData, func(_ context.Context, control LifecycleControl) error {
				var stopErr error
				cleanup, stopErr = control.StopServiceForRemoval()

				return stopErr
			})
			if err != nil {
				t.Fatalf("delete lifecycle: %v", err)
			}

			if cleanup.Status != test.wantStatus {
				t.Fatalf("cleanup status = %q, want %q (error %v)", cleanup.Status, test.wantStatus, cleanup.Err)
			}

			select {
			case <-process.killed:
				if !test.wantKilled {
					t.Fatal("process was killed before its graceful removal cleanup finished")
				}
			default:
				if test.wantKilled {
					t.Fatal("process was not killed after its stop limit")
				}
			}
		})
	}
}
