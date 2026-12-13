//go:build linux

package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
	"mndwd/internal/manifest"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

func TestLinuxServiceExitReapsItsDescendants(t *testing.T) {
	enableTestSubreaper(t)

	for _, testCase := range []struct {
		name       string
		killLeader bool
	}{
		{name: "leader crash", killLeader: true},
		{name: "stop"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			runtimeRoot := shortUnixSocketDir(t)
			pluginDir := t.TempDir()
			backendDir := filepath.Join(pluginDir, "backend")
			sleepDir := filepath.Join(pluginDir, "bin")

			for _, dir := range []string{backendDir, sleepDir} {
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
			}

			sleepWrapper := "#!/bin/sh\nprintf '%s\\n' \"$$\" >> \"$MNDW_PLUGIN_RUNTIME_DIR/sleep.pids\"\nexec /bin/sleep \"$@\"\n"

			if err := os.WriteFile(filepath.Join(sleepDir, "sleep"), []byte(sleepWrapper), 0o755); err != nil {
				t.Fatal(err)
			}

			helperBinary, err := os.Executable()
			if err != nil {
				t.Fatal(err)
			}

			serviceScript := fmt.Sprintf(
				"#!/bin/sh\nPATH=%s:\"$PATH\" MNDW_TEST_SERVICE_HELPER=1 exec %s -test.run='^TestSupervisorSessionServiceHelper$'\n",
				shellQuoteForTest(sleepDir), shellQuoteForTest(helperBinary),
			)

			if err := os.WriteFile(filepath.Join(backendDir, "service.sh"), []byte(serviceScript), 0o755); err != nil {
				t.Fatal(err)
			}

			pluginManifest, err := manifest.Validate([]byte(`{"manifestVersion":1,"name":"task-186","version":"1.0.0","type":"page","label":"Task 186","entry":"index.js","route":"/task-186","backend":{"kind":"service","protocolVersion":1,"command":"backend/service.sh","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`))
			if err != nil {
				t.Fatal(err)
			}

			plugin := &registry.Plugin{
				Name:     "task-186",
				Dir:      pluginDir,
				Manifest: pluginManifest,
				Source:   state.SourceUpload,
				Approval: state.ApprovalApproved,
				Enabled:  true,
			}
			lifecycle := make(chan LifecycleEvent, 8)
			runtime := NewRuntime(RuntimeConfig{
				RuntimeRoot: runtimeRoot,
				Limits:      Limits{MaxSupervisedServices: 1},
				Supervisor: SupervisorConfig{
					ReadinessTimeout:   time.Second,
					StopTimeout:        100 * time.Millisecond,
					FinalReapTimeout:   100 * time.Millisecond,
					SupportedProtocols: []int{1},
				},
				OnLifecycle: func(event LifecycleEvent) { lifecycle <- event },
			})

			paths, err := NewRuntimePaths(runtimeRoot, plugin.Name)
			if err != nil {
				t.Fatal(err)
			}

			var processGroups []int

			t.Cleanup(func() {
				if lease, err := ReadServiceLease(paths.ServiceLease); err == nil {
					processGroups = appendUniqueInt(processGroups, lease.PGID)
				}

				if err := runtime.Shutdown(context.Background()); err != nil {
					t.Errorf("shutdown service runtime: %v", err)
				}

				for _, pgid := range processGroups {
					_ = unix.Kill(-pgid, unix.SIGKILL)
				}

				for _, path := range []string{
					filepath.Join(paths.PluginDir, "tree-shell.pids"),
					filepath.Join(paths.PluginDir, "sleep.pids"),
				} {
					for _, pid := range readTestPIDs(path) {
						if err := reapTestChild(pid, time.Second); err != nil {
							t.Errorf("reap test child %d: %v", pid, err)
						}
					}
				}
			})

			reconcilePlugins(runtime, []*registry.Plugin{plugin})
			awaitLifecycleEvent(t, lifecycle, runtime, plugin.Name, LifecycleStarted, 3*time.Second)

			lease, err := ReadServiceLease(paths.ServiceLease)
			if err != nil {
				t.Fatalf("read initial service lease: %v", err)
			}

			processGroups = appendUniqueInt(processGroups, lease.PGID)
			firstTree := awaitTestPIDs(t, filepath.Join(paths.PluginDir, "tree-shell.pids"), 1)
			firstSleep := awaitTestPIDs(t, filepath.Join(paths.PluginDir, "sleep.pids"), 1)

			if testCase.killLeader {
				killedAt := time.Now()

				if err := unix.Kill(lease.PID, unix.SIGKILL); err != nil {
					t.Fatalf("kill service leader: %v", err)
				}

				awaitLifecycleEvent(t, lifecycle, runtime, plugin.Name, LifecycleStarted, 3*time.Second)

				if elapsed := time.Since(killedAt); elapsed < 900*time.Millisecond {
					t.Fatalf("service restarted after %s, want the one-second backoff", elapsed)
				}

				for _, pid := range append(firstTree, firstSleep...) {
					if err := reapTestChild(pid, time.Second); err != nil {
						t.Errorf("old session child %d survived restart: %v", pid, err)
					}
				}
			} else {
				disabled := *plugin
				disabled.Enabled = false

				reconcilePlugins(runtime, []*registry.Plugin{&disabled})
				waitForServiceState(t, runtime, plugin.Name, StateStopped, time.Second)

				for _, pid := range append(firstTree, firstSleep...) {
					if err := reapTestChild(pid, time.Second); err != nil {
						t.Errorf("stopped session child %d survived stop: %v", pid, err)
					}
				}
			}
		})
	}
}

func TestSupervisorSessionServiceHelper(t *testing.T) {
	if os.Getenv("MNDW_TEST_SERVICE_HELPER") != "1" {
		return
	}

	selfExit := time.AfterFunc(60*time.Second, func() { os.Exit(3) })

	defer selfExit.Stop()

	child := exec.Command("/bin/sh", "-c", "sleep 30 & wait")
	child.Stdout = os.Stdout
	child.Stderr = os.Stderr

	if err := child.Start(); err != nil {
		t.Fatal(err)
	}

	if err := appendTestPID(filepath.Join(os.Getenv("MNDW_PLUGIN_RUNTIME_DIR"), "tree-shell.pids"), child.Process.Pid); err != nil {
		t.Fatal(err)
	}

	listener, err := net.Listen("unix", os.Getenv("MNDW_BACKEND_SOCKET"))
	if err != nil {
		t.Fatal(err)
	}

	server := &http.Server{Handler: http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/_mndw/ready" {
			http.NotFound(writer, request)

			return
		}

		writer.Header().Set("Content-Type", "application/json")

		_ = json.NewEncoder(writer).Encode(map[string]any{
			"pluginId":        os.Getenv("MNDW_PLUGIN_ID"),
			"protocolVersion": 1,
		})
	})}

	go func() { _ = server.Serve(listener) }()

	signals := make(chan os.Signal, 1)

	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	<-signals
	signal.Stop(signals)

	_ = child.Process.Signal(syscall.SIGTERM)
	_ = child.Wait()
	_ = server.Close()
}

func TestWaitServiceProcessBoundsExternalSessionStderrHolder(t *testing.T) {
	enableTestSubreaper(t)

	pidFile := filepath.Join(t.TempDir(), "external-session-shell.pid")
	helperBinary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	command := exec.Command(helperBinary, "-test.run=^TestExternalSessionStderrHolderHelper$")
	command.Env = append(os.Environ(), "MNDW_EXTERNAL_SESSION_HELPER=1", "MNDW_EXTERNAL_SESSION_PID_FILE="+pidFile)
	command.Stderr = &bytes.Buffer{}

	configureServiceCommand(command)

	command.WaitDelay = 25 * time.Millisecond

	if err := command.Start(); err != nil {
		t.Fatal(err)
	}

	groupID := 0

	t.Cleanup(func() {
		if pids := readTestPIDs(pidFile); len(pids) != 0 {
			groupID = pids[0]
		}

		if groupID != 0 {
			_ = unix.Kill(-groupID, unix.SIGKILL)

			if err := reapTestProcessGroup(groupID); err != nil {
				t.Errorf("reap external session %d: %v", groupID, err)
			}
		}

		if command.ProcessState == nil {
			_ = command.Process.Kill()
			_ = command.Wait()
		}
	})

	groupID = awaitTestPIDs(t, pidFile, 1)[0]

	if err := command.Process.Kill(); err != nil {
		t.Fatal(err)
	}

	started := time.Now()
	_ = waitServiceProcess(command, command.WaitDelay, backendTestLogger())
	elapsed := time.Since(started)

	if elapsed < 20*time.Millisecond || elapsed > 500*time.Millisecond {
		t.Fatalf("wait with an external stderr holder took %s, want a bounded wait near 25ms", elapsed)
	}
}

func enableTestSubreaper(t *testing.T) {
	t.Helper()

	if err := unix.Prctl(unix.PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0); err != nil {
		t.Fatalf("set test process as subreaper: %v", err)
	}

	t.Cleanup(func() {
		if err := unix.Prctl(unix.PR_SET_CHILD_SUBREAPER, 0, 0, 0, 0); err != nil {
			t.Errorf("clear test subreaper setting: %v", err)
		}
	})
}

func TestExternalSessionStderrHolderHelper(t *testing.T) {
	if os.Getenv("MNDW_EXTERNAL_SESSION_HELPER") != "1" {
		return
	}

	child := exec.Command("/bin/sh", "-c", "sleep 600 & wait")
	child.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	child.Stdout = os.Stdout
	child.Stderr = os.Stderr

	if err := child.Start(); err != nil {
		t.Fatal(err)
	}

	if err := appendTestPID(os.Getenv("MNDW_EXTERNAL_SESSION_PID_FILE"), child.Process.Pid); err != nil {
		t.Fatal(err)
	}

	select {}
}

func appendTestPID(path string, pid int) error {
	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}

	defer file.Close()

	_, err = fmt.Fprintln(file, pid)

	return err
}

func awaitTestPIDs(t *testing.T, path string, count int) []int {
	t.Helper()

	deadline := time.NewTimer(2 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		pids := readTestPIDs(path)

		if len(pids) >= count {
			return pids[:count]
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatalf("PID file %q has %d entries, want %d", path, len(pids), count)
		}
	}
}

func readTestPIDs(path string) []int {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}

	var pids []int

	for _, line := range strings.Fields(string(data)) {
		pid, err := strconv.Atoi(line)
		if err == nil {
			pids = append(pids, pid)
		}
	}

	return pids
}

func awaitLifecycleEvent(
	t *testing.T,
	events <-chan LifecycleEvent,
	runtime *Runtime,
	plugin string,
	state LifecycleState,
	timeout time.Duration,
) {
	t.Helper()

	timer := time.NewTimer(timeout)

	defer timer.Stop()

	for {
		select {
		case event := <-events:
			if event.Plugin == plugin && event.State == state {
				return
			}
		case <-timer.C:
			t.Fatalf("did not receive %s lifecycle event for %q within %s; status=%+v", state, plugin, timeout, runtime.Status(plugin))
		}
	}
}

func reapTestChild(pid int, timeout time.Duration) error {
	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	timer := time.NewTimer(timeout)

	defer timer.Stop()

	for {
		var status unix.WaitStatus
		waited, err := unix.Wait4(pid, &status, unix.WNOHANG, nil)

		if waited == pid {
			return nil
		}

		if err != nil && !errors.Is(err, unix.EINTR) {
			if errors.Is(err, unix.ECHILD) && errors.Is(unix.Kill(pid, 0), unix.ESRCH) {
				return nil
			}

			if !errors.Is(err, unix.ECHILD) {
				return err
			}
		}

		select {
		case <-ticker.C:
		case <-timer.C:
			return fmt.Errorf("process still exists or was not adopted by the test reaper")
		}
	}
}

func reapTestProcessGroup(pgid int) error {
	for {
		var status unix.WaitStatus
		_, err := unix.Wait4(-pgid, &status, 0, nil)
		if errors.Is(err, unix.EINTR) {
			continue
		}

		if errors.Is(err, unix.ECHILD) {
			return nil
		}

		if err != nil {
			return err
		}
	}
}

func shellQuoteForTest(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

func appendUniqueInt(values []int, value int) []int {
	for _, current := range values {
		if current == value {
			return values
		}
	}

	return append(values, value)
}

func TestSweepSessionKillsOnlyMatchingNonZombies(t *testing.T) {
	reader := &fakeSessionSweepReader{
		processes: []sessionProcess{
			{PID: 40, PGID: 40, SessionID: 40, State: 'Z', StartTimeTicks: 10},
			{PID: 41, PGID: 41, SessionID: 40, State: 'S', StartTimeTicks: 11},
			{PID: 42, PGID: 40, SessionID: 42, State: 'S', StartTimeTicks: 12},
			{PID: 43, PGID: 40, SessionID: 40, State: 'S', StartTimeTicks: 13},
		},
	}

	sweepSession(40, sessionSweepGuard{}, 100*time.Millisecond, reader, backendTestLogger())

	if got := strings.Join(reader.actions, ","); got != "pid:41:9,pid:43:9" {
		t.Fatalf("signals = %q, want only non-zombie members of session 40", got)
	}
}

func TestSweepSessionStopsAtTimeoutAndLogsLeftovers(t *testing.T) {
	reader := &fakeSessionSweepReader{
		processes: []sessionProcess{{PID: 51, PGID: 51, SessionID: 50, State: 'S', StartTimeTicks: 1}},
		survive:   true,
	}
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	started := time.Now()

	sweepSession(50, sessionSweepGuard{}, 25*time.Millisecond, reader, logger)

	if elapsed := time.Since(started); elapsed > 500*time.Millisecond {
		t.Fatalf("sweep took %s, exceeded its 25ms bound", elapsed)
	}

	if !strings.Contains(logs.String(), "service session sweep left processes") || !strings.Contains(logs.String(), "51") {
		t.Fatalf("sweep log = %q, want leftover PID 51", logs.String())
	}
}

func TestRecoverStaleRuntimeOnlyKillsMarkedRecentProcesses(t *testing.T) {
	paths, reader := staleRecoveryFixture(t, "boot-a", 70)
	reader.processes = []sessionProcess{
		{PID: 71, PGID: 71, SessionID: 70, State: 'S', StartTimeTicks: 100},
		{PID: 72, PGID: 72, SessionID: 70, State: 'S', StartTimeTicks: 99},
		{PID: 73, PGID: 73, SessionID: 70, State: 'S', StartTimeTicks: 100},
		{PID: 74, PGID: 74, SessionID: 74, State: 'S', StartTimeTicks: 100},
	}
	reader.environments = map[int][]byte{
		71: []byte("PATH=/bin\x00MNDW_PLUGIN_ID=sample\x00"),
		72: []byte("MNDW_PLUGIN_ID=sample\x00"),
		73: []byte("MNDW_PLUGIN_ID=other\x00"),
		74: []byte("MNDW_PLUGIN_ID=sample\x00"),
	}

	if err := recoverStaleRuntimeLinuxWithReader(paths, 100*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if got := strings.Join(reader.actions, ","); got != "pid:71:9" {
		t.Fatalf("signals = %q, want only marked, recent PID 71 in session 70", got)
	}
}

func TestRecoverStaleRuntimeTerminatesLiveGroupBeforeMarkedRest(t *testing.T) {
	paths, reader := staleRecoveryFixture(t, "boot-a", 80)
	reader.identities[80] = processIdentityForLease(reader.lease)
	reader.processes = []sessionProcess{
		{PID: 80, PGID: 80, SessionID: 80, State: 'S', StartTimeTicks: 100},
		{PID: 81, PGID: 80, SessionID: 80, State: 'S', StartTimeTicks: 101},
		{PID: 82, PGID: 82, SessionID: 80, State: 'S', StartTimeTicks: 102},
		{PID: 83, PGID: 83, SessionID: 80, State: 'S', StartTimeTicks: 103},
	}
	reader.environments = map[int][]byte{
		82: []byte("MNDW_PLUGIN_ID=sample\x00"),
		83: []byte("MNDW_PLUGIN_ID=other\x00"),
	}
	reader.ignoreGroupTerm = true

	if err := recoverStaleRuntimeLinuxWithReader(paths, 15*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if got := strings.Join(reader.actions, ","); got != "group:80:15,group:80:9,pid:82:9" {
		t.Fatalf("signals = %q, want TERM then KILL to matched group before marked PID 82", got)
	}
}

func TestStaleRuntimeDoesNotGroupSignalNonLeaderLease(t *testing.T) {
	paths, reader := staleRecoveryFixture(t, "boot-a", 80)
	lease := reader.lease
	lease.PGID = 70
	reader.lease = lease
	reader.identities[lease.PID] = processIdentityForLease(lease)
	reader.processes = []sessionProcess{{PID: 80, PGID: 70, SessionID: 70, State: 'S', StartTimeTicks: 100}}
	reader.environments[80] = []byte("MNDW_PLUGIN_ID=sample\x00")

	if err := WriteServiceLease(paths.ServiceLease, lease); err != nil {
		t.Fatal(err)
	}

	if err := recoverStaleRuntimeLinuxWithReader(paths, 100*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if len(reader.actions) != 0 {
		t.Fatalf("signals = %v, want none for a matching process outside its own group", reader.actions)
	}
}

func TestRecoverStaleRuntimeRemovesShutdownReasonBeforeTerminatingProcess(t *testing.T) {
	paths, reader := staleRecoveryFixture(t, "boot-a", 84)
	reader.identities[84] = processIdentityForLease(reader.lease)
	reader.processes = []sessionProcess{{PID: 84, PGID: 84, SessionID: 84, State: 'S', StartTimeTicks: 100}}

	if err := os.WriteFile(paths.ShutdownReasonFile, []byte("remove"), 0o600); err != nil {
		t.Fatal(err)
	}

	sawFreshReasonState := false
	reader.beforeSignal = func() {
		_, err := os.Stat(paths.ShutdownReasonFile)
		sawFreshReasonState = errors.Is(err, os.ErrNotExist)
	}

	if err := recoverStaleRuntimeLinuxWithReader(paths, 100*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if !sawFreshReasonState {
		t.Fatal("stale shutdown reason file was still present when recovery signaled the process")
	}
}

func TestRecoverStaleRuntimeSignalsAfterShutdownReasonRemovalFailure(t *testing.T) {
	paths, reader := staleRecoveryFixture(t, "boot-a", 85)
	reader.identities[85] = processIdentityForLease(reader.lease)
	reader.processes = []sessionProcess{{PID: 85, PGID: 85, SessionID: 85, State: 'S', StartTimeTicks: 100}}

	if err := os.WriteFile(paths.ShutdownReasonFile, []byte("remove"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.Chmod(paths.PluginDir, 0o500); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		_ = os.Chmod(paths.PluginDir, 0o700)
	})

	var reasonAtSignal []byte
	var readErr error
	var chmodErr error
	reader.beforeSignal = func() {
		reasonAtSignal, readErr = os.ReadFile(paths.ShutdownReasonFile)
		chmodErr = os.Chmod(paths.PluginDir, 0o700)
	}

	if err := recoverStaleRuntimeLinuxWithReader(paths, 100*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if readErr != nil {
		t.Fatalf("read shutdown reason before signal: %v", readErr)
	}

	if chmodErr != nil {
		t.Fatalf("restore runtime directory permissions: %v", chmodErr)
	}

	if string(reasonAtSignal) != "stop" {
		t.Fatalf("shutdown reason at signal = %q, want stop after removal failed", reasonAtSignal)
	}

	if got := strings.Join(reader.actions, ","); got != "group:85:15" {
		t.Fatalf("signals = %q, want SIGTERM to stale process group despite removal failure", got)
	}
}

func TestRecoverStaleRuntimeFromAnotherBootKillsNothing(t *testing.T) {
	paths, reader := staleRecoveryFixture(t, "old-boot", 90)
	reader.bootID = "current-boot"
	reader.processes = []sessionProcess{{PID: 91, PGID: 91, SessionID: 90, State: 'S', StartTimeTicks: 101}}
	reader.environments = map[int][]byte{91: []byte("MNDW_PLUGIN_ID=sample\x00")}

	if err := recoverStaleRuntimeLinuxWithReader(paths, 100*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if len(reader.actions) != 0 {
		t.Fatalf("signals = %v, want none for a lease from another boot", reader.actions)
	}
}

func TestRecoverStaleRuntimeRootVisitsEveryLease(t *testing.T) {
	root := t.TempDir()
	reader := &fakeSessionSweepReader{
		bootID:       "boot-a",
		identities:   make(map[int]ProcessIdentity),
		environments: map[int][]byte{101: []byte("MNDW_PLUGIN_ID=first\x00"), 102: []byte("MNDW_PLUGIN_ID=second\x00")},
		processes: []sessionProcess{
			{PID: 101, PGID: 101, SessionID: 101, State: 'S', StartTimeTicks: 10},
			{PID: 102, PGID: 102, SessionID: 102, State: 'S', StartTimeTicks: 20},
		},
	}

	for index, pluginID := range []string{"first", "second"} {
		paths, err := NewRuntimePaths(root, pluginID)
		if err != nil {
			t.Fatal(err)
		}

		if err := paths.Ensure(); err != nil {
			t.Fatal(err)
		}

		if err := WriteServiceLease(paths.ServiceLease, ServiceLease{
			BootID: "boot-a", PID: 101 + index, PGID: 101 + index, StartTimeTicks: uint64((index + 1) * 10),
			ExecutablePath: "/service", ExecutableDev: 1, ExecutableIno: 2,
		}); err != nil {
			t.Fatal(err)
		}
	}

	var failures []string
	err := recoverStaleRuntimeRootWith(root,
		func(paths RuntimePaths) error {
			return recoverStaleRuntimeLinuxWithReader(paths, 100*time.Millisecond, reader, backendTestLogger())
		},
		func(pluginID string, err error) { failures = append(failures, pluginID+": "+err.Error()) },
	)
	if err != nil {
		t.Fatal(err)
	}

	if len(failures) != 0 {
		t.Fatalf("startup recovery failures = %v", failures)
	}

	if got := strings.Join(reader.actions, ","); got != "pid:101:9,pid:102:9" {
		t.Fatalf("recovered process signals = %q, want both leased plugin processes", got)
	}

	for _, pluginID := range []string{"first", "second"} {
		paths, err := NewRuntimePaths(root, pluginID)
		if err != nil {
			t.Fatal(err)
		}

		if _, err := os.Stat(paths.ServiceLease); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("lease for %s remains: %v", pluginID, err)
		}
	}
}

func TestStaleRuntimeRecoversMarkedPluginProcess(t *testing.T) {
	paths, reader := staleRecoveryFixture(t, "boot-a", 90)
	reader.processes = []sessionProcess{{PID: 91, PGID: 91, SessionID: 90, State: 'S', StartTimeTicks: 101}}
	reader.environments[91] = []byte("MNDW_PLUGIN_ID=sample\x00")

	if err := WriteServiceLease(paths.ServiceLease, reader.lease); err != nil {
		t.Fatal(err)
	}

	if err := recoverStaleRuntimeLinuxWithReader(paths, 100*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if got := strings.Join(reader.actions, ","); got != "pid:91:9" {
		t.Fatalf("legacy lease signals = %q, want marked process 91 swept as before", got)
	}
}

func TestRuntimeRecoversEveryServiceLeaseAtStartup(t *testing.T) {
	root := t.TempDir()

	for _, pluginID := range []string{"first", "second"} {
		paths, err := NewRuntimePaths(root, pluginID)
		if err != nil {
			t.Fatal(err)
		}

		if err := paths.Ensure(); err != nil {
			t.Fatal(err)
		}

		if err := WriteServiceLease(paths.ServiceLease, ServiceLease{
			BootID: "another-boot", PID: 100, PGID: 100, StartTimeTicks: 1, ExecutablePath: "/service",
		}); err != nil {
			t.Fatal(err)
		}

		if err := os.WriteFile(paths.BackendSocket, []byte("stale"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: root})

	if err := runtime.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}

	for _, pluginID := range []string{"first", "second"} {
		paths, err := NewRuntimePaths(root, pluginID)
		if err != nil {
			t.Fatal(err)
		}

		if _, err := os.Stat(paths.ServiceLease); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("startup left %s lease: %v", pluginID, err)
		}

		if _, err := os.Stat(paths.BackendSocket); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("startup left %s backend socket: %v", pluginID, err)
		}
	}
}

func TestParseSessionProcessStatIncludesSessionAndStartTime(t *testing.T) {
	fields := []string{"S", "1", "12", "34", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "987"}
	process, err := parseSessionProcessStat(99, []byte("99 (worker ) name) "+strings.Join(fields, " ")))
	if err != nil {
		t.Fatal(err)
	}

	if process.PID != 99 || process.PGID != 12 || process.SessionID != 34 || process.State != 'S' || process.StartTimeTicks != 987 {
		t.Fatalf("parsed process = %+v", process)
	}
}

type fakeSessionSweepReader struct {
	bootID            string
	identities        map[int]ProcessIdentity
	processes         []sessionProcess
	environments      map[int][]byte
	actions           []string
	survive           bool
	ignoreProcessTerm bool
	ignoreGroupTerm   bool
	lease             ServiceLease
	beforeSignal      func()
}

func (reader *fakeSessionSweepReader) BootID() (string, error) {
	return reader.bootID, nil
}

func (reader *fakeSessionSweepReader) ProcessIdentity(pid int) (ProcessIdentity, error) {
	for _, process := range reader.processes {
		if process.PID == pid && (process.State == 'Z' || process.State == 'X') {
			return ProcessIdentity{}, os.ErrNotExist
		}
	}

	identity, ok := reader.identities[pid]

	if !ok {
		return ProcessIdentity{}, os.ErrNotExist
	}

	return identity, nil
}

func (reader *fakeSessionSweepReader) Processes() ([]sessionProcess, error) {
	return append([]sessionProcess(nil), reader.processes...), nil
}

func (reader *fakeSessionSweepReader) ProcessEnvironment(pid int) ([]byte, error) {
	environment, ok := reader.environments[pid]

	if !ok {
		return nil, os.ErrNotExist
	}

	return environment, nil
}

func (reader *fakeSessionSweepReader) SignalProcess(pid int, signal syscall.Signal) error {
	if reader.beforeSignal != nil {
		reader.beforeSignal()
	}

	reader.actions = append(reader.actions, fmt.Sprintf("pid:%d:%d", pid, signal))

	if !reader.survive && !(reader.ignoreProcessTerm && signal == syscall.SIGTERM) {
		reader.setProcessState(pid, 'Z')
	}

	return nil
}

func (reader *fakeSessionSweepReader) SignalProcessGroup(pgid int, signal syscall.Signal) error {
	if reader.beforeSignal != nil {
		reader.beforeSignal()
	}

	reader.actions = append(reader.actions, fmt.Sprintf("group:%d:%d", pgid, signal))

	if !reader.survive && !(reader.ignoreGroupTerm && signal == syscall.SIGTERM) {
		for _, process := range reader.processes {
			if process.PGID == pgid {
				reader.setProcessState(process.PID, 'Z')
			}
		}
	}

	return nil
}

func (reader *fakeSessionSweepReader) ProcessGroupAlive(pgid int) bool {
	for _, process := range reader.processes {
		if process.PGID == pgid && process.State != 'Z' && process.State != 'X' {
			return true
		}
	}

	return false
}

func (reader *fakeSessionSweepReader) setProcessState(pid int, state byte) {
	for index := range reader.processes {
		if reader.processes[index].PID == pid {
			reader.processes[index].State = state
		}
	}
}

func staleRecoveryFixture(t *testing.T, bootID string, pid int) (RuntimePaths, *fakeSessionSweepReader) {
	return staleRecoveryFixtureForPlugin(t, bootID, pid, "sample")
}

func staleRecoveryFixtureForPlugin(t *testing.T, bootID string, pid int, pluginID string) (RuntimePaths, *fakeSessionSweepReader) {
	t.Helper()

	paths, err := NewRuntimePaths(t.TempDir(), pluginID)
	if err != nil {
		t.Fatal(err)
	}

	if err := paths.Ensure(); err != nil {
		t.Fatal(err)
	}

	lease := ServiceLease{
		BootID: bootID, PID: pid, PGID: pid, StartTimeTicks: 100,
		ExecutablePath: "/service", ExecutableDev: 1, ExecutableIno: 2,
	}

	if err := WriteServiceLease(paths.ServiceLease, lease); err != nil {
		t.Fatal(err)
	}

	return paths, &fakeSessionSweepReader{
		bootID:       bootID,
		identities:   make(map[int]ProcessIdentity),
		environments: make(map[int][]byte),
		lease:        lease,
	}
}

func processIdentityForLease(lease ServiceLease) ProcessIdentity {
	return ProcessIdentity{
		PID: lease.PID, PGID: lease.PGID, StartTimeTicks: lease.StartTimeTicks,
		ExecutablePath: lease.ExecutablePath, ExecutableDev: lease.ExecutableDev, ExecutableIno: lease.ExecutableIno,
	}
}
