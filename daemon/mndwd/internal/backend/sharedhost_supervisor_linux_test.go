//go:build linux && !realhost

package backend

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/registry"
	"mndwd/internal/sharedhost"
)

func TestHostCrashIsOneFailurePerPlugin(t *testing.T) {
	runtime, events := newRealSharedHostRuntime(t)
	guests := newCrashNativeGuestPlugins(t, "alpha", "beta", "gamma")
	plain := newCrashPlainService(t)
	plugins := append(slices.Clone(guests), plain)

	runtime.Reconcile(context.Background(), plugins)

	for _, plugin := range plugins {
		waitForServiceState(t, runtime, plugin.Name, StateReady, 2*time.Second)
	}

	guestStderr := make(map[string]*StderrRing, len(guests))

	for _, plugin := range guests {
		guestStderr[plugin.Name] = waitForServiceReadySettled(t, runtime, plugin.Name, 2*time.Second)
	}

	plainPID := servicePID(runtime.supervisor, plain.Name)

	oldHost := awaitSharedHostPIDOtherThan(t, events, 0, 2*time.Second)

	if err := syscall.Kill(oldHost, syscall.SIGKILL); err != nil {
		t.Fatalf("kill shared host %d: %v", oldHost, err)
	}

	for _, plugin := range guests {
		status := waitForRuntimeStatus(t, runtime, plugin.Name, func(status RuntimeStatus) bool {
			return status.ConsecutiveFailures == 1 && status.LastExit == "exited" &&
				strings.Contains(status.LastError, "shared host exited")
		}, 5*time.Second)

		if status.ConsecutiveFailures != 1 || status.LastExit != "exited" || !strings.Contains(status.LastError, "shared host exited") {
			t.Errorf("%s status after host crash = %+v, want one exited failure naming the host", plugin.Name, status)
		}

		if stderr := guestStderr[plugin.Name]; stderr == nil ||
			!strings.Contains(strings.Join(stderr.Lines(), "\n"), "shared host exited:") {
			t.Errorf("%s stderr = %v, want the shared-host exit line", plugin.Name, stderr)
		}
	}

	if status := runtime.Status(plain.Name); status.State != StateReady || servicePID(runtime.supervisor, plain.Name) != plainPID {
		t.Fatalf("plain service after shared-host crash = %+v pid=%d, want ready pid=%d", status, servicePID(runtime.supervisor, plain.Name), plainPID)
	}
}

func TestHostCrashRestartsHostOnce(t *testing.T) {
	runtime, events := newRealSharedHostRuntime(t)
	plugins := newCrashNativeGuestPlugins(t, "alpha", "beta", "gamma")

	runtime.Reconcile(context.Background(), plugins)

	for _, plugin := range plugins {
		waitForServiceState(t, runtime, plugin.Name, StateReady, 2*time.Second)
	}

	guestPIDs := make(map[string]int, len(plugins))

	for _, plugin := range plugins {
		guestPIDs[plugin.Name] = servicePID(runtime.supervisor, plugin.Name)
	}

	oldHost := awaitSharedHostPIDOtherThan(t, events, 0, 2*time.Second)

	if err := syscall.Kill(oldHost, syscall.SIGKILL); err != nil {
		t.Fatalf("kill shared host %d: %v", oldHost, err)
	}

	for _, plugin := range plugins {
		waitForServiceReplaced(t, runtime, plugin.Name, guestPIDs[plugin.Name], 5*time.Second)
	}

	newHost := awaitSharedHostPIDOtherThan(t, events, oldHost, 2*time.Second)

	if starts := countSharedHostStarts(t, events); starts != 2 {
		t.Fatalf("shared-host starts = %d, want initial host and one restart", starts)
	}

	if newHost == oldHost {
		t.Fatalf("shared host pid stayed %d after restart", oldHost)
	}

	awaitProcessGone(t, oldHost, time.Second)
}

func TestHostCrashLoopTakesHostedPluginsToFailed(t *testing.T) {
	runtime, events := newRealSharedHostRuntime(t)
	guests := newCrashNativeGuestPlugins(t, "alpha", "beta", "gamma")
	plain := newCrashPlainService(t)
	plugins := append(slices.Clone(guests), plain)

	runtime.Reconcile(context.Background(), plugins)

	for _, plugin := range plugins {
		waitForServiceState(t, runtime, plugin.Name, StateReady, 2*time.Second)
	}

	for _, plugin := range guests {
		waitForServiceReadySettled(t, runtime, plugin.Name, 2*time.Second)
	}

	plainPID := servicePID(runtime.supervisor, plain.Name)

	seedConsecutiveFailuresForTest(t, runtime, guests, maxConsecutiveFailures-1)

	oldHost := awaitSharedHostPIDOtherThan(t, events, 0, 2*time.Second)

	if err := syscall.Kill(oldHost, syscall.SIGKILL); err != nil {
		t.Fatalf("kill shared host %d: %v", oldHost, err)
	}

	for _, plugin := range guests {
		status := waitForRuntimeStatus(t, runtime, plugin.Name, func(status RuntimeStatus) bool {
			return status.State == StateFailed
		}, 5*time.Second)

		if status.ConsecutiveFailures != maxConsecutiveFailures {
			t.Errorf("%s failures = %d, want cutoff %d", plugin.Name, status.ConsecutiveFailures, maxConsecutiveFailures)
		}
	}

	if got := runtime.Limits().ReservedServices; got != 1 {
		t.Fatalf("reserved services after host crash loop = %d, want only plain service", got)
	}

	if status := runtime.Status(plain.Name); status.State != StateReady || servicePID(runtime.supervisor, plain.Name) != plainPID {
		t.Fatalf("plain service after host crash loop = %+v pid=%d, want ready pid=%d", status, servicePID(runtime.supervisor, plain.Name), plainPID)
	}

	if starts := countSharedHostStarts(t, events); starts != 1 {
		t.Fatalf("shared-host starts = %d, want exactly one initial host start", starts)
	}
}

func TestGuestDeathRestartsOnlyItsPlugin(t *testing.T) {
	runtime, events := newRealSharedHostRuntime(t)
	plugins := newCrashNativeGuestPlugins(t, "alpha", "beta", "gamma")

	runtime.Reconcile(context.Background(), plugins)

	for _, plugin := range plugins {
		waitForServiceState(t, runtime, plugin.Name, StateReady, 2*time.Second)
	}

	oldHost := awaitSharedHostPIDOtherThan(t, events, 0, 2*time.Second)
	guestPIDs := make(map[string]int, len(plugins))

	for _, plugin := range plugins {
		guestPIDs[plugin.Name] = servicePID(runtime.supervisor, plugin.Name)
	}

	if err := syscall.Kill(guestPIDs["alpha"], syscall.SIGKILL); err != nil {
		t.Fatalf("kill guest alpha: %v", err)
	}

	waitForServiceState(t, runtime, "alpha", StateBackoff, time.Second)
	waitForServiceState(t, runtime, "alpha", StateReady, 5*time.Second)

	if status := runtime.Status("alpha"); status.ConsecutiveFailures != 1 {
		t.Fatalf("alpha failures after guest exit = %d, want 1", status.ConsecutiveFailures)
	}

	if got := servicePID(runtime.supervisor, "alpha"); got == guestPIDs["alpha"] {
		t.Fatalf("alpha guest pid stayed %d after restart", got)
	}

	for _, id := range []string{"beta", "gamma"} {
		if got := servicePID(runtime.supervisor, id); got != guestPIDs[id] {
			t.Errorf("%s guest pid = %d, want unchanged %d", id, got, guestPIDs[id])
		}

		if status := runtime.Status(id); status.State != StateReady {
			t.Errorf("%s state = %q, want ready", id, status.State)
		}
	}

	if got := awaitSharedHostPIDOtherThan(t, events, 0, time.Second); got != oldHost {
		t.Fatalf("shared host pid = %d after one guest died, want %d", got, oldHost)
	}

	for _, event := range sharedHostEvents(t, events) {
		if event == "unload beta" || event == "unload gamma" {
			t.Fatalf("unrelated guest was unloaded: %q", event)
		}
	}
}

func TestStopAllStopsGuestsBeforeSharedHost(t *testing.T) {
	runtime, events := newRealSharedHostRuntime(t)
	plugins := newCrashNativeGuestPlugins(t, "alpha", "beta", "gamma")

	runtime.Reconcile(context.Background(), plugins)

	for _, plugin := range plugins {
		waitForServiceState(t, runtime, plugin.Name, StateReady, 2*time.Second)
	}

	hostPID := awaitSharedHostPIDOtherThan(t, events, 0, 2*time.Second)
	var pluginLeases []string

	for _, plugin := range plugins {
		paths, err := NewRuntimePaths(runtime.supervisor.cfg.RuntimeRoot, plugin.Name)
		if err != nil {
			t.Fatal(err)
		}

		pluginLeases = append(pluginLeases, paths.ServiceLease)
	}

	sharedLease := filepath.Join(runtime.supervisor.cfg.RuntimeRoot, ".shared-host", "service.lease")

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	if err := runtime.supervisor.StopAll(ctx); err != nil {
		t.Fatalf("StopAll: %v", err)
	}

	if err := syscall.Kill(hostPID, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("shared host process %d after StopAll: %v, want ESRCH", hostPID, err)
	}

	eventsSeen := sharedHostEvents(t, events)
	termAt := slices.Index(eventsSeen, "term")

	if termAt < 0 {
		t.Fatalf("events = %q, want host term", eventsSeen)
	}

	for _, plugin := range plugins {
		unloadAt := slices.Index(eventsSeen, "unload "+plugin.Name)

		if unloadAt < 0 || unloadAt >= termAt {
			t.Errorf("events = %q, unload %s must precede term", eventsSeen, plugin.Name)
		}
	}

	for _, path := range append(pluginLeases, sharedLease) {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("lease %q after StopAll: %v, want removed", path, err)
		}
	}
}

func TestStopAllWithoutHostedPluginsStartsNoHost(t *testing.T) {
	runtime, events := newRealSharedHostRuntime(t)
	plain := newCrashPlainService(t)

	runtime.Reconcile(context.Background(), []*registry.Plugin{plain})
	waitForServiceState(t, runtime, plain.Name, StateReady, 2*time.Second)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	if err := runtime.supervisor.StopAll(ctx); err != nil {
		t.Fatalf("StopAll: %v", err)
	}

	if _, err := os.Stat(events); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("shared-host events file: %v, want no host start", err)
	}
}

func TestUpdateOfOnlyHostedPluginRestartsSharedHost(t *testing.T) {
	runtime, events := newRealSharedHostRuntime(t)
	_, plugin := newNativeGuestTestPlugin(t, "update")

	runtime.Reconcile(context.Background(), []*registry.Plugin{plugin})
	waitForServiceState(t, runtime, plugin.Name, StateReady, 2*time.Second)

	oldGuestPID := servicePID(runtime.supervisor, plugin.Name)

	oldHost := awaitSharedHostPIDOtherThan(t, events, 0, 2*time.Second)

	updated := *plugin
	manifestCopy := *plugin.Manifest
	manifestCopy.Backend.Args = []string{"changed"}
	updated.Manifest = &manifestCopy

	runtime.Reconcile(context.Background(), []*registry.Plugin{&updated})
	waitForServiceReplaced(t, runtime, plugin.Name, oldGuestPID, 5*time.Second)

	newHost := awaitSharedHostPIDOtherThan(t, events, oldHost, 2*time.Second)

	awaitProcessGone(t, oldHost, time.Second)

	if starts := countSharedHostStarts(t, events); starts != 2 {
		t.Fatalf("shared-host starts after updating only plugin = %d, want 2", starts)
	}

	seen := sharedHostEvents(t, events)
	unloadAt := slices.Index(seen, "unload "+plugin.Name)
	termAt := slices.Index(seen, "term")

	if unloadAt < 0 || termAt < 0 || unloadAt >= termAt {
		t.Fatalf("events = %q, want plugin unload before old host term", seen)
	}

	if newHost == oldHost {
		t.Fatalf("host pid stayed %d after update", oldHost)
	}
}

func TestSharedHostLeaseNamesTheHost(t *testing.T) {
	runtime, events := newRealSharedHostRuntime(t)
	_, plugin := newNativeGuestTestPlugin(t, "lease")

	runtime.Reconcile(context.Background(), []*registry.Plugin{plugin})
	waitForServiceState(t, runtime, plugin.Name, StateReady, 2*time.Second)

	hostPID := awaitSharedHostPIDOtherThan(t, events, 0, 2*time.Second)
	path := filepath.Join(runtime.supervisor.cfg.RuntimeRoot, ".shared-host", "service.lease")
	lease, err := ReadServiceLease(path)
	if err != nil {
		t.Fatalf("read shared-host lease: %v", err)
	}

	identity, err := ReadProcessIdentity(hostPID)
	if err != nil {
		t.Fatalf("read shared-host identity: %v", err)
	}

	if lease.PID != hostPID || lease.PGID != hostPID || lease.StartTimeTicks != identity.StartTimeTicks ||
		lease.ExecutablePath != identity.ExecutablePath || lease.ExecutableDev != identity.ExecutableDev || lease.ExecutableIno != identity.ExecutableIno {
		t.Fatalf("shared-host lease = %+v, host identity = %+v", lease, identity)
	}
}

func TestSharedHostLeaseFailureDoesNotFailLoad(t *testing.T) {
	runtimeRoot := shortUnixSocketDir(t)
	var logs strings.Builder
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	runtime, _ := newRealSharedHostRuntimeAt(t, runtimeRoot, logger)
	leasePath := filepath.Join(runtimeRoot, ".shared-host", "service.lease")

	if err := os.MkdirAll(filepath.Dir(leasePath), 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.Mkdir(leasePath, 0o700); err != nil {
		t.Fatal(err)
	}

	_, plugin := newNativeGuestTestPlugin(t, "lease-failure")

	runtime.Reconcile(context.Background(), []*registry.Plugin{plugin})
	waitForServiceState(t, runtime, plugin.Name, StateReady, 2*time.Second)

	if !strings.Contains(logs.String(), "shared host lease write failed") {
		t.Fatalf("lease write log = %q, want warning", logs.String())
	}
}

func newRealSharedHostRuntime(t *testing.T) (*Runtime, string) {
	t.Helper()

	return newRealSharedHostRuntimeAt(t, shortUnixSocketDir(t), backendTestLogger())
}

func newRealSharedHostRuntimeAt(t *testing.T, runtimeRoot string, logger *slog.Logger) (*Runtime, string) {
	t.Helper()

	enableTestSubreaper(t)

	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot:    runtimeRoot,
		HostExecutable: executable,
		SharedHost:     true,
		Limits:         Limits{MaxSupervisedServices: 5},
		Supervisor: SupervisorConfig{
			ReadinessTimeout:   350 * time.Millisecond,
			StopTimeout:        60 * time.Millisecond,
			FinalReapTimeout:   100 * time.Millisecond,
			SupportedProtocols: []int{1},
			Logger:             logger,
		},
	})
	events := filepath.Join(runtimeRoot, "events")
	config := sharedHostConfig(runtime.supervisor.cfg)
	config.Args = []string{"backend", "shared-host", "-events", events}
	config.HelloTimeout = time.Second
	runtime.supervisor.sharedHost = managerLoader{manager: sharedhost.New(config)}

	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

		defer cancel()

		if err := runtime.Shutdown(ctx); err != nil {
			t.Errorf("runtime shutdown: %v", err)
		}

		if err := reapFakeSharedHostGuests(runtimeRoot); err != nil {
			t.Errorf("reap fake shared-host guests: %v", err)
		}
	})

	return runtime, events
}

func newCrashNativeGuestPlugins(t *testing.T, names ...string) []*registry.Plugin {
	t.Helper()

	plugins := make([]*registry.Plugin, 0, len(names))

	for _, name := range names {
		_, plugin := newNativeGuestTestPlugin(t, name)
		plugins = append(plugins, plugin)
	}

	return plugins
}

func newCrashPlainService(t *testing.T) *registry.Plugin {
	t.Helper()

	plugin := testServicePlugin(t, "plain", nil, "backend/service.sh", true)
	commandPath := filepath.Join(plugin.Dir, "backend", "service.sh")

	if err := os.MkdirAll(filepath.Dir(commandPath), 0o700); err != nil {
		t.Fatal(err)
	}

	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	script := fmt.Sprintf("#!/bin/sh\nMNDW_TEST_SERVICE_HELPER=1 exec %s -test.run='^TestSupervisorSessionServiceHelper$'\n", shellQuoteForTest(executable))

	if err := os.WriteFile(commandPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	return plugin
}

func waitForRuntimeStatus(
	t *testing.T,
	runtime *Runtime,
	pluginID string,
	condition func(RuntimeStatus) bool,
	timeout time.Duration,
) RuntimeStatus {
	t.Helper()

	timer := time.NewTimer(timeout)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer timer.Stop()

	defer ticker.Stop()

	for {
		status := runtime.Status(pluginID)

		if condition(status) {
			return status
		}

		select {
		case <-ticker.C:
		case <-timer.C:
			status = runtime.Status(pluginID)

			if condition(status) {
				return status
			}

			t.Fatalf("%s status did not match before deadline: %+v", pluginID, status)
		}
	}
}

func waitForServiceReadySettled(t *testing.T, runtime *Runtime, pluginID string, timeout time.Duration) *StderrRing {
	t.Helper()

	timer := time.NewTimer(timeout)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer timer.Stop()

	defer ticker.Stop()

	var (
		lastStatus    RuntimeStatus
		lastOperation Operation
	)

	for {
		supervisor := runtime.supervisor

		supervisor.mu.Lock()

		record := supervisor.serviceRecordLocked(pluginID)
		transition := supervisor.transitionRecordLocked(pluginID)
		settled := false
		var stderr *StderrRing

		if record != nil {
			lastStatus = record.service.status
		}

		if transition != nil {
			lastOperation = transition.transition.operation
		}

		if record != nil && transition != nil && record.service.status.State == StateReady &&
			transition.transition.operation == OpNone && record.service.process() != nil {
			settled = true
			stderr = record.service.recentStderr
		}

		supervisor.unlock()

		if settled {
			return stderr
		}

		select {
		case <-ticker.C:
		case <-timer.C:
			t.Fatalf("%s service start did not settle: status=%+v operation=%v", pluginID, lastStatus, lastOperation)
		}
	}
}

func seedConsecutiveFailuresForTest(t *testing.T, runtime *Runtime, plugins []*registry.Plugin, failures int) {
	t.Helper()

	supervisor := runtime.supervisor

	supervisor.mu.Lock()

	for _, plugin := range plugins {
		record := supervisor.serviceRecordLocked(plugin.Name)
		transition := supervisor.transitionRecordLocked(plugin.Name)

		if record == nil || transition == nil || record.service.status.State != StateReady ||
			transition.transition.operation != OpNone || record.service.process() == nil {
			supervisor.unlock()

			t.Fatalf("%s service changed before failure seed: record=%v transition=%v", plugin.Name, record, transition)
		}
	}

	for _, plugin := range plugins {
		supervisor.serviceRecordLocked(plugin.Name).service.status.ConsecutiveFailures = failures
	}

	supervisor.unlock()
}

func waitForServiceReplaced(t *testing.T, runtime *Runtime, pluginID string, oldPID int, timeout time.Duration) {
	t.Helper()

	timer := time.NewTimer(timeout)
	ticker := time.NewTicker(20 * time.Millisecond)

	defer timer.Stop()

	defer ticker.Stop()

	lastStatus := runtime.Status(pluginID)
	lastPID := servicePID(runtime.supervisor, pluginID)

	for lastStatus.State != StateReady || lastPID == 0 || lastPID == oldPID {
		select {
		case <-ticker.C:
			lastStatus = runtime.Status(pluginID)
			lastPID = servicePID(runtime.supervisor, pluginID)
		case <-timer.C:
			lastStatus = runtime.Status(pluginID)
			lastPID = servicePID(runtime.supervisor, pluginID)

			if lastStatus.State != StateReady || lastPID == 0 || lastPID == oldPID {
				t.Fatalf("%s service was not replaced: state=%q pid=%d old pid=%d", pluginID, lastStatus.State, lastPID, oldPID)
			}
		}
	}
}

func servicePID(supervisor *Supervisor, pluginID string) int {
	supervisor.mu.Lock()

	defer supervisor.unlock()

	record := supervisor.serviceRecordLocked(pluginID)

	if record == nil || record.service.process() == nil || record.service.process().handle == nil {
		return 0
	}

	return record.service.process().handle.Pid()
}

func awaitSharedHostPIDOtherThan(t *testing.T, events string, oldPID int, timeout time.Duration) int {
	t.Helper()

	timer := time.NewTimer(timeout)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer timer.Stop()

	defer ticker.Stop()

	for {
		pid := readSharedHostPID(events)

		if pid > 0 && pid != oldPID {
			return pid
		}

		select {
		case <-ticker.C:
		case <-timer.C:
			if oldPID == 0 {
				t.Fatalf("shared-host pid file %q was not ready before deadline", events+".pid")
			}

			t.Fatalf("shared-host pid did not change from %d", oldPID)
		}
	}
}

func readSharedHostPID(events string) int {
	data, err := os.ReadFile(events + ".pid")
	if err != nil {
		return 0
	}

	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil {
		return 0
	}

	return pid
}

func sharedHostEvents(t *testing.T, path string) []string {
	t.Helper()

	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}

		t.Fatalf("read shared-host events: %v", err)
	}

	var events []string

	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		if line != "" {
			events = append(events, line)
		}
	}

	return events
}

func countSharedHostStarts(t *testing.T, events string) int {
	t.Helper()

	count := 0

	for _, line := range sharedHostEvents(t, events) {
		if line == "start" {
			count++
		}
	}

	return count
}

func awaitProcessGone(t *testing.T, pid int, timeout time.Duration) {
	t.Helper()

	timer := time.NewTimer(timeout)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer timer.Stop()

	defer ticker.Stop()

	for {
		if errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			return
		}

		select {
		case <-ticker.C:
		case <-timer.C:
			t.Fatalf("process %d still exists", pid)
		}
	}
}

func reapFakeSharedHostGuests(runtimeRoot string) error {
	entries, err := os.ReadDir(runtimeRoot)
	if err != nil {
		return err
	}

	var pids []int

	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}

		data, readErr := os.ReadFile(filepath.Join(runtimeRoot, entry.Name(), "shared-host-guest.pid"))

		if readErr != nil {
			continue
		}

		pid, parseErr := strconv.Atoi(strings.TrimSpace(string(data)))

		if parseErr == nil && pid > 0 {
			pids = append(pids, pid)
		}
	}

	var failures []error

	for _, pid := range pids {
		_ = syscall.Kill(pid, syscall.SIGKILL)

		if err := reapTestChild(pid, time.Second); err != nil {
			failures = append(failures, fmt.Errorf("pid %d: %w", pid, err))
		}
	}

	return errors.Join(failures...)
}
