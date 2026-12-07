//go:build linux

package backend

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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

func TestDaemonRestartLeavesNoProcessOfOldSharedHostSession(t *testing.T) {
	enableTestSubreaper(t)

	processSet := startStaleSessionStandIn(t, []string{"a"})
	records := awaitProcessRecords(t, processSet.path, []string{"host", "guest/a", "child/a"})

	assertProcessSession(t, records)

	runtimeRoot := t.TempDir()
	hostPaths := sharedHostTestPaths(t, runtimeRoot)

	if err := os.MkdirAll(hostPaths.PluginDir, 0o700); err != nil {
		t.Fatal(err)
	}

	hostLease, err := serviceLeaseForPID(records["host"].Identity.PID)
	if err != nil {
		t.Fatal(err)
	}

	if err := WriteServiceLease(hostPaths.ServiceLease, hostLease); err != nil {
		t.Fatal(err)
	}

	guestPaths, err := NewRuntimePaths(runtimeRoot, "a")
	if err != nil {
		t.Fatal(err)
	}

	if err := guestPaths.Ensure(); err != nil {
		t.Fatal(err)
	}

	guestLease, err := serviceLeaseForPID(records["guest/a"].Identity.PID)
	if err != nil {
		t.Fatal(err)
	}

	writeServiceLeaseDocument(t, guestPaths, guestLease, map[string]any{
		"guest": true, "sessionId": records["host"].Identity.PID,
	})

	started := time.Now()

	recoverStaleRuntimeRoot(runtimeRoot, time.Second, backendTestLogger())

	if elapsed := time.Since(started); elapsed > 5*time.Second {
		t.Fatalf("startup stale recovery took %s, want every old-session process gone within 5s", elapsed)
	}

	for _, role := range []string{"host", "guest/a", "child/a"} {
		awaitRecordedProcessGone(t, records[role], 2*time.Second)
	}

	processSet.waitHostExit(t, 2*time.Second)

	if err := reapTestChild(records["child/a"].Identity.PID, time.Second); err != nil {
		t.Fatalf("reap old child process: %v", err)
	}

	for _, paths := range []RuntimePaths{hostPaths, guestPaths} {
		if _, err := os.Stat(paths.ServiceLease); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("stale lease %s remains: %v", paths.ServiceLease, err)
		}
	}
}

func TestPluginStartRecoversItsGuestLeaseOnly(t *testing.T) {
	enableTestSubreaper(t)

	processSet := startStaleSessionStandIn(t, []string{"a", "b"})
	records := awaitProcessRecords(t, processSet.path, []string{
		"host", "guest/a", "child/a", "guest/b", "child/b",
	})

	assertProcessSession(t, records)

	runtimeRoot := t.TempDir()
	paths, err := NewRuntimePaths(runtimeRoot, "a")
	if err != nil {
		t.Fatal(err)
	}

	if err := paths.Ensure(); err != nil {
		t.Fatal(err)
	}

	guestLease, err := serviceLeaseForPID(records["guest/a"].Identity.PID)
	if err != nil {
		t.Fatal(err)
	}

	writeServiceLeaseDocument(t, paths, guestLease, map[string]any{
		"guest": true, "sessionId": records["host"].Identity.PID,
	})

	started := time.Now()

	if err := recoverStaleRuntimeLinuxWithReader(paths, time.Second, systemProcessReader{}, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if elapsed := time.Since(started); elapsed > 5*time.Second {
		t.Fatalf("guest stale recovery took %s, want completion within 5s", elapsed)
	}

	for _, role := range []string{"guest/a", "child/a"} {
		awaitRecordedProcessGone(t, records[role], 2*time.Second)
	}

	for _, role := range []string{"host", "guest/b", "child/b"} {
		assertProcessAlive(t, records[role])
	}

	if _, err := os.Stat(paths.ServiceLease); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("recovered guest lease remains: %v", err)
	}

	if err := reapTestChild(records["child/a"].Identity.PID, time.Second); err != nil {
		t.Fatalf("reap recovered guest child: %v", err)
	}
}

func TestStaleSessionHelperProcess(t *testing.T) {
	if os.Getenv("MNDW_STALE_SESSION_HELPER_KIND") != "" {
		t.Fatal("stale-session helper did not dispatch from TestMain")
	}
}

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

			runtime.Reconcile(context.Background(), []*registry.Plugin{plugin})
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

				runtime.Reconcile(context.Background(), []*registry.Plugin{&disabled})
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

func TestStaleGuestLeaseNeverSignalsAGroup(t *testing.T) {
	paths, reader := staleRecoveryFixture(t, "boot-a", 80)
	lease := reader.lease
	lease.PGID = 70
	reader.lease = lease
	reader.identities[80] = processIdentityForLease(lease)
	reader.processes = []sessionProcess{
		{PID: 80, PGID: 70, SessionID: 70, State: 'S', StartTimeTicks: 100},
		{PID: 81, PGID: 81, SessionID: 70, State: 'S', StartTimeTicks: 101},
	}
	reader.environments[80] = []byte("MNDW_PLUGIN_ID=sample\x00")
	reader.environments[81] = []byte("MNDW_PLUGIN_ID=sample\x00")
	reader.ignoreProcessTerm = true

	writeServiceLeaseDocument(t, paths, lease, map[string]any{"guest": true, "sessionId": 70})

	if err := recoverStaleRuntimeLinuxWithReader(paths, 15*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if got := strings.Join(reader.actions, ","); got != "pid:80:15,pid:80:9,pid:81:9" {
		t.Fatalf("signals = %q, want TERM and KILL to guest PID 80, then sweep PID 81; no group signal", got)
	}
}

func TestStaleGuestLeaseSweepsOnlyItsPluginsMarkedProcesses(t *testing.T) {
	paths, reader := staleRecoveryFixtureForPlugin(t, "boot-a", 81, "a")
	lease := reader.lease
	lease.PGID = 70
	reader.lease = lease
	reader.identities[81] = processIdentityForLease(lease)
	reader.processes = []sessionProcess{
		{PID: 70, PGID: 70, SessionID: 70, State: 'S', StartTimeTicks: 80},
		{PID: 81, PGID: 70, SessionID: 70, State: 'S', StartTimeTicks: 100},
		{PID: 82, PGID: 82, SessionID: 70, State: 'S', StartTimeTicks: 101},
		{PID: 83, PGID: 70, SessionID: 70, State: 'S', StartTimeTicks: 101},
		{PID: 84, PGID: 84, SessionID: 70, State: 'S', StartTimeTicks: 102},
		{PID: 85, PGID: 85, SessionID: 70, State: 'S', StartTimeTicks: 99},
	}
	reader.environments = map[int][]byte{
		81: []byte("MNDW_PLUGIN_ID=a\x00"),
		82: []byte("MNDW_PLUGIN_ID=a\x00"),
		83: []byte("MNDW_PLUGIN_ID=b\x00"),
		84: []byte("MNDW_PLUGIN_ID=b\x00"),
		85: []byte("MNDW_PLUGIN_ID=a\x00"),
	}

	writeServiceLeaseDocument(t, paths, lease, map[string]any{"guest": true, "sessionId": 70})

	if err := recoverStaleRuntimeLinuxWithReader(paths, 100*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if got := strings.Join(reader.actions, ","); got != "pid:81:15,pid:82:9" {
		t.Fatalf("signals = %q, want guest A and only its newer marked process", got)
	}
}

func TestStaleGuestLeaseFromAnotherBootKillsNothing(t *testing.T) {
	paths, reader := staleRecoveryFixture(t, "old-boot", 90)
	reader.bootID = "current-boot"
	reader.processes = []sessionProcess{{PID: 91, PGID: 90, SessionID: 90, State: 'S', StartTimeTicks: 101}}
	reader.environments[91] = []byte("MNDW_PLUGIN_ID=sample\x00")

	writeServiceLeaseDocument(t, paths, reader.lease, map[string]any{"guest": true, "sessionId": 90})

	if err := recoverStaleRuntimeLinuxWithReader(paths, 100*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if len(reader.actions) != 0 {
		t.Fatalf("signals = %v, want none for a guest lease from another boot", reader.actions)
	}

	if _, err := os.Stat(paths.ServiceLease); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stale guest lease remains: %v", err)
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

func TestStaleSharedHostLeaseIsRecoveredFirst(t *testing.T) {
	root := t.TempDir()

	for _, pluginID := range []string{"!first", sharedHostRuntimeDir, "second"} {
		paths, err := NewRuntimePaths(root, pluginID)
		if err != nil {
			t.Fatal(err)
		}

		if err := paths.Ensure(); err != nil {
			t.Fatal(err)
		}

		if err := WriteServiceLease(paths.ServiceLease, ServiceLease{
			BootID: "boot-a", PID: 100, PGID: 100, StartTimeTicks: 10, ExecutablePath: "/service",
		}); err != nil {
			t.Fatal(err)
		}
	}

	var visited []string
	err := recoverStaleRuntimeRootWith(root,
		func(paths RuntimePaths) error {
			visited = append(visited, paths.PluginID)

			return nil
		},
		func(pluginID string, err error) { t.Errorf("recover %s: %v", pluginID, err) },
	)
	if err != nil {
		t.Fatal(err)
	}

	if got := strings.Join(visited, ","); got != sharedHostRuntimeDir+",!first,second" {
		t.Fatalf("recovery order = %q, want shared host first, then plugin directories", got)
	}
}

func TestStaleSharedHostLeaseTerminatesLiveHostGroupFirst(t *testing.T) {
	paths := sharedHostTestPaths(t, t.TempDir())

	if err := os.MkdirAll(paths.PluginDir, 0o700); err != nil {
		t.Fatal(err)
	}

	lease := ServiceLease{
		BootID: "boot-a", PID: 100, PGID: 100, StartTimeTicks: 100,
		ExecutablePath: "/shared-host", ExecutableDev: 1, ExecutableIno: 2,
	}

	writeServiceLeaseDocument(t, paths, lease, nil)

	reader := &fakeSessionSweepReader{
		bootID:       "boot-a",
		identities:   map[int]ProcessIdentity{100: processIdentityForLease(lease)},
		environments: map[int][]byte{101: []byte("MNDW_PLUGIN_ID=a\x00"), 102: []byte("MNDW_PLUGIN_ID=b\x00"), 103: []byte("MNDW_PLUGIN_ID=a\x00"), 105: []byte("MNDW_PLUGIN_ID=b\x00"), 106: []byte("MNDW_PLUGIN_ID=a\x00")},
		processes: []sessionProcess{
			{PID: 100, PGID: 100, SessionID: 100, State: 'S', StartTimeTicks: 100},
			{PID: 101, PGID: 100, SessionID: 100, State: 'S', StartTimeTicks: 101},
			{PID: 102, PGID: 102, SessionID: 100, State: 'S', StartTimeTicks: 102},
			{PID: 103, PGID: 103, SessionID: 100, State: 'S', StartTimeTicks: 103},
			{PID: 104, PGID: 104, SessionID: 100, State: 'S', StartTimeTicks: 104},
			{PID: 105, PGID: 105, SessionID: 100, State: 'S', StartTimeTicks: 99},
			{PID: 106, PGID: 106, SessionID: 106, State: 'S', StartTimeTicks: 110},
		},
		ignoreGroupTerm: true,
	}

	if err := recoverStaleRuntimeLinuxWithReader(paths, 15*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if got := strings.Join(reader.actions, ","); got != "group:100:15,group:100:9,pid:102:9,pid:103:9" {
		t.Fatalf("signals = %q, want host TERM/KILL before sweeping each newer marked process", got)
	}
}

func TestStaleSharedHostGuestLeaseDoesNotSignalGroup(t *testing.T) {
	paths := sharedHostTestPaths(t, t.TempDir())

	if err := paths.Ensure(); err != nil {
		t.Fatal(err)
	}

	lease := ServiceLease{
		BootID: "boot-a", PID: 200, PGID: 200, StartTimeTicks: 100,
		ExecutablePath: "/shared-host", ExecutableDev: 1, ExecutableIno: 2,
		Guest: true, SessionID: 200,
	}

	writeServiceLeaseDocument(t, paths, lease, nil)

	reader := &fakeSessionSweepReader{
		bootID:     "boot-a",
		identities: map[int]ProcessIdentity{200: processIdentityForLease(lease)},
		processes:  []sessionProcess{{PID: 200, PGID: 200, SessionID: 200, State: 'S', StartTimeTicks: 100}},
	}

	if err := recoverStaleRuntimeLinuxWithReader(paths, 100*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if len(reader.actions) != 0 {
		t.Fatalf("signals = %v, want none for a guest-marked shared-host lease", reader.actions)
	}
}

func TestStaleSharedHostNonLeaderLeaseDoesNotSignalGroup(t *testing.T) {
	paths := sharedHostTestPaths(t, t.TempDir())

	if err := paths.Ensure(); err != nil {
		t.Fatal(err)
	}

	lease := ServiceLease{
		BootID: "boot-a", PID: 200, PGID: 190, StartTimeTicks: 100,
		ExecutablePath: "/shared-host", ExecutableDev: 1, ExecutableIno: 2,
	}

	writeServiceLeaseDocument(t, paths, lease, nil)

	reader := &fakeSessionSweepReader{
		bootID:     "boot-a",
		identities: map[int]ProcessIdentity{200: processIdentityForLease(lease)},
		processes:  []sessionProcess{{PID: 200, PGID: 190, SessionID: 190, State: 'S', StartTimeTicks: 100}},
	}

	if err := recoverStaleRuntimeLinuxWithReader(paths, 100*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if len(reader.actions) != 0 {
		t.Fatalf("signals = %v, want none for a non-leader shared-host lease", reader.actions)
	}

	if _, err := os.Stat(paths.ServiceLease); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("service lease stat error = %v, want lease removed", err)
	}
}

func TestStaleSharedHostLeaseSweepsEveryMarkedProcessOfItsSession(t *testing.T) {
	paths := sharedHostTestPaths(t, t.TempDir())

	if err := os.MkdirAll(paths.PluginDir, 0o700); err != nil {
		t.Fatal(err)
	}

	lease := ServiceLease{
		BootID: "boot-a", PID: 200, PGID: 200, StartTimeTicks: 100,
		ExecutablePath: "/shared-host", ExecutableDev: 1, ExecutableIno: 2,
	}

	writeServiceLeaseDocument(t, paths, lease, nil)

	reader := &fakeSessionSweepReader{
		bootID:     "boot-a",
		identities: make(map[int]ProcessIdentity),
		environments: map[int][]byte{
			201: []byte("MNDW_PLUGIN_ID=a\x00"),
			202: []byte("MNDW_PLUGIN_ID=b\x00"),
			203: []byte("PATH=/bin\x00"),
			204: []byte("MNDW_PLUGIN_ID=a\x00"),
			205: []byte("MNDW_PLUGIN_ID=b\x00"),
			206: []byte("MNDW_PLUGIN_ID=\x00"),
		},
		processes: []sessionProcess{
			{PID: 201, PGID: 201, SessionID: 200, State: 'S', StartTimeTicks: 101},
			{PID: 202, PGID: 202, SessionID: 200, State: 'S', StartTimeTicks: 102},
			{PID: 203, PGID: 203, SessionID: 200, State: 'S', StartTimeTicks: 103},
			{PID: 204, PGID: 204, SessionID: 200, State: 'S', StartTimeTicks: 99},
			{PID: 205, PGID: 205, SessionID: 205, State: 'S', StartTimeTicks: 110},
			{PID: 206, PGID: 206, SessionID: 200, State: 'S', StartTimeTicks: 106},
		},
	}

	if err := recoverStaleRuntimeLinuxWithReader(paths, 100*time.Millisecond, reader, backendTestLogger()); err != nil {
		t.Fatal(err)
	}

	if got := strings.Join(reader.actions, ","); got != "pid:201:9,pid:202:9" {
		t.Fatalf("signals = %q, want every newer marked process in host session and no others", got)
	}
}

func TestOldLeaseWithoutGuestFieldsRecoversAsBefore(t *testing.T) {
	paths, reader := staleRecoveryFixture(t, "boot-a", 90)
	reader.processes = []sessionProcess{{PID: 91, PGID: 91, SessionID: 90, State: 'S', StartTimeTicks: 101}}
	reader.environments[91] = []byte("MNDW_PLUGIN_ID=sample\x00")

	writeServiceLeaseDocument(t, paths, reader.lease, nil)

	data, err := os.ReadFile(paths.ServiceLease)
	if err != nil {
		t.Fatal(err)
	}

	if strings.Contains(string(data), "guest") || strings.Contains(string(data), "sessionId") {
		t.Fatalf("legacy lease grew new fields: %s", data)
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
	reader.actions = append(reader.actions, fmt.Sprintf("pid:%d:%d", pid, signal))

	if !reader.survive && !(reader.ignoreProcessTerm && signal == syscall.SIGTERM) {
		reader.setProcessState(pid, 'Z')
	}

	return nil
}

func (reader *fakeSessionSweepReader) SignalProcessGroup(pgid int, signal syscall.Signal) error {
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

func sharedHostTestPaths(t *testing.T, root string) RuntimePaths {
	t.Helper()

	paths, err := NewRuntimePaths(root, sharedHostRuntimeDir)
	if err != nil {
		t.Fatal(err)
	}

	return paths
}

func writeServiceLeaseDocument(t *testing.T, paths RuntimePaths, lease ServiceLease, fields map[string]any) {
	t.Helper()

	document, err := json.Marshal(lease)
	if err != nil {
		t.Fatal(err)
	}

	var values map[string]any

	if err := json.Unmarshal(document, &values); err != nil {
		t.Fatal(err)
	}

	for key, value := range fields {
		values[key] = value
	}

	document, err = json.Marshal(values)
	if err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(paths.ServiceLease, append(document, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
}

type sessionProcessRecord struct {
	Role     string          `json:"role"`
	Identity ProcessIdentity `json:"identity"`
}

type staleSessionProcessSet struct {
	path       string
	hostWait   <-chan error
	hostWaited bool
}

func init() {
	staleSessionHelperMain = runStaleSessionHelper
}

func startStaleSessionStandIn(t *testing.T, guestIDs []string) *staleSessionProcessSet {
	t.Helper()

	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(t.TempDir(), "processes.jsonl")
	command := exec.Command(executable, "-test.run=^TestStaleSessionHelperProcess$")
	command.Env = staleSessionHelperEnvironment(
		"MNDW_STALE_SESSION_HELPER_KIND=host",
		"MNDW_STALE_SESSION_PROCESS_FILE="+path,
		"MNDW_STALE_SESSION_GUEST_IDS="+strings.Join(guestIDs, ","),
	)
	command.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	command.Stdout = io.Discard
	command.Stderr = io.Discard

	if err := command.Start(); err != nil {
		t.Fatalf("start isolated stale-session host: %v", err)
	}

	wait := make(chan error, 1)

	go func() { wait <- command.Wait() }()

	processSet := &staleSessionProcessSet{path: path, hostWait: wait}

	t.Cleanup(func() { cleanupStaleSessionStandIn(t, processSet) })

	if err := appendProcessRecord(path, "host", command.Process.Pid); err != nil {
		t.Fatalf("record isolated host: %v", err)
	}

	return processSet
}

func runStaleSessionHelper() int {
	selfExit := time.AfterFunc(25*time.Second, func() { os.Exit(91) })

	defer selfExit.Stop()

	switch os.Getenv("MNDW_STALE_SESSION_HELPER_KIND") {
	case "host":
		return runStaleSessionHost()
	case "guest":
		return runStaleSessionGuest()
	default:
		return 2
	}
}

func runStaleSessionHost() int {
	path := os.Getenv("MNDW_STALE_SESSION_PROCESS_FILE")

	if err := appendProcessRecord(path, "host", os.Getpid()); err != nil {
		return 3
	}

	var guests []*exec.Cmd

	for _, id := range strings.Split(os.Getenv("MNDW_STALE_SESSION_GUEST_IDS"), ",") {
		if id == "" {
			continue
		}

		command := exec.Command(os.Args[0], "-test.run=^TestStaleSessionHelperProcess$")
		command.Env = staleSessionHelperEnvironment(
			"MNDW_STALE_SESSION_HELPER_KIND=guest",
			"MNDW_STALE_SESSION_PROCESS_FILE="+path,
			"MNDW_STALE_SESSION_GUEST_ID="+id,
		)
		command.Stdout = io.Discard
		command.Stderr = io.Discard

		if err := command.Start(); err != nil {
			return 4
		}

		guests = append(guests, command)

		if err := appendProcessRecord(path, "guest/"+id, command.Process.Pid); err != nil {
			return 5
		}
	}

	stopping := make(chan os.Signal, 1)

	signal.Notify(stopping, syscall.SIGTERM, syscall.SIGINT)
	<-stopping
	signal.Stop(stopping)

	for _, command := range guests {
		waited := make(chan error, 1)

		go func(command *exec.Cmd) { waited <- command.Wait() }(command)

		select {
		case <-waited:
		case <-time.After(time.Second):
			return 6
		}
	}

	return 0
}

func runStaleSessionGuest() int {
	id := os.Getenv("MNDW_STALE_SESSION_GUEST_ID")
	path := os.Getenv("MNDW_STALE_SESSION_PROCESS_FILE")

	if id == "" || path == "" {
		return 7
	}

	if err := appendProcessRecord(path, "guest/"+id, os.Getpid()); err != nil {
		return 8
	}

	child := exec.Command("/bin/sleep", "30")
	child.Env = staleSessionHelperEnvironment("MNDW_PLUGIN_ID=" + id)
	child.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	child.Stdout = io.Discard
	child.Stderr = io.Discard

	if err := child.Start(); err != nil {
		return 9
	}

	if err := appendProcessRecord(path, "child/"+id, child.Process.Pid); err != nil {
		return 10
	}

	stopping := make(chan os.Signal, 1)

	signal.Notify(stopping, syscall.SIGTERM, syscall.SIGINT)
	<-stopping
	signal.Stop(stopping)

	return 0
}

func staleSessionHelperEnvironment(values ...string) []string {
	environment := make([]string, 0, len(os.Environ())+len(values))

	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")

		if key == "MNDW_PLUGIN_ID" || key == "GORACE" || strings.HasPrefix(key, "MNDW_STALE_SESSION_") {
			continue
		}

		environment = append(environment, entry)
	}

	environment = append(environment, values...)

	return append(environment, "GORACE=atexit_sleep_ms=0")
}

func appendProcessRecord(path, role string, pid int) error {
	identity, err := ReadProcessIdentity(pid)
	if err != nil {
		return fmt.Errorf("read process %d identity: %w", pid, err)
	}

	data, err := json.Marshal(sessionProcessRecord{Role: role, Identity: identity})
	if err != nil {
		return err
	}

	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}

	_, writeErr := file.Write(append(data, '\n'))
	closeErr := file.Close()

	return errors.Join(writeErr, closeErr)
}

func awaitProcessRecords(t *testing.T, path string, roles []string) map[string]sessionProcessRecord {
	t.Helper()

	deadline := time.NewTimer(5 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		records, err := readProcessRecords(path)
		if err != nil {
			t.Fatalf("read process records: %v", err)
		}

		complete := true

		for _, role := range roles {
			if _, ok := records[role]; !ok {
				complete = false

				break
			}
		}

		if complete {
			return records
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatalf("process records %v did not include roles %v within 5s", records, roles)
		}
	}
}

func readProcessRecords(path string) (map[string]sessionProcessRecord, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}

	records := make(map[string]sessionProcessRecord)
	lines := strings.Split(string(data), "\n")

	for _, line := range lines[:len(lines)-1] {
		if line == "" {
			continue
		}

		var record sessionProcessRecord

		if err := json.Unmarshal([]byte(line), &record); err != nil {
			return nil, err
		}

		records[record.Role] = record
	}

	return records, nil
}

func cleanupStaleSessionStandIn(t *testing.T, processSet *staleSessionProcessSet) {
	t.Helper()

	records, err := readProcessRecords(processSet.path)
	if err == nil {
		for _, record := range records {
			pid := record.Identity.PID

			if pid <= 1 || pid == os.Getpid() || pid == syscall.Getpgrp() {
				t.Errorf("refusing cleanup signal to unsafe PID %d (%s)", pid, record.Role)

				continue
			}

			current, identityErr := ReadProcessIdentity(pid)

			if identityErr != nil || !sameProcessLifetime(current, record.Identity) {
				continue
			}

			pidfd, err := unix.PidfdOpen(pid, 0)
			if errors.Is(err, syscall.ESRCH) {
				continue
			}

			if err != nil {
				t.Errorf("open pidfd for %d (%s): %v", pid, record.Role, err)

				continue
			}

			current, identityErr = ReadProcessIdentity(pid)

			if identityErr == nil && sameProcessLifetime(current, record.Identity) {
				if err := unix.PidfdSendSignal(pidfd, unix.SIGKILL, nil, 0); err != nil && !errors.Is(err, syscall.ESRCH) {
					t.Errorf("kill recorded process %d (%s): %v", pid, record.Role, err)
				}
			}

			_ = unix.Close(pidfd)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		t.Errorf("read process records during cleanup: %v", err)
	}

	processSet.waitHostExit(t, 2*time.Second)

	if err == nil {
		for _, record := range records {
			if strings.HasPrefix(record.Role, "guest/") {
				if err := reapTestChild(record.Identity.PID, time.Second); err != nil {
					t.Errorf("reap recorded process %d (%s): %v", record.Identity.PID, record.Role, err)
				}
			}
		}

		for _, record := range records {
			if strings.HasPrefix(record.Role, "child/") {
				if err := reapTestChild(record.Identity.PID, time.Second); err != nil {
					t.Errorf("reap recorded process %d (%s): %v", record.Identity.PID, record.Role, err)
				}
			}
		}
	}
}

func (processSet *staleSessionProcessSet) waitHostExit(t *testing.T, timeout time.Duration) {
	t.Helper()

	if processSet.hostWaited {
		return
	}

	timer := time.NewTimer(timeout)

	defer timer.Stop()

	select {
	case <-processSet.hostWait:
		processSet.hostWaited = true
	case <-timer.C:
		t.Errorf("stand-in host did not exit within %s", timeout)
	}
}

func assertProcessSession(t *testing.T, records map[string]sessionProcessRecord) {
	t.Helper()

	processes, err := (systemProcessReader{}).Processes()
	if err != nil {
		t.Fatalf("read process table: %v", err)
	}

	byPID := make(map[int]sessionProcess, len(processes))

	for _, process := range processes {
		byPID[process.PID] = process
	}

	hostPID := records["host"].Identity.PID
	host, ok := byPID[hostPID]

	if !ok || hostPID <= 1 || hostPID == os.Getpid() || hostPID == syscall.Getpgrp() ||
		host.PGID != hostPID || host.SessionID != hostPID {
		t.Fatalf("stand-in host is not an isolated session leader: pid=%d process=%+v test-pgid=%d", hostPID, host, syscall.Getpgrp())
	}

	for role, record := range records {
		if role == "host" {
			continue
		}

		process, ok := byPID[record.Identity.PID]

		if !ok || process.SessionID != hostPID {
			t.Fatalf("stand-in %s is outside host session %d: %+v", role, hostPID, process)
		}

		if strings.HasPrefix(role, "guest/") && process.PGID != hostPID {
			t.Fatalf("stand-in %s has PGID %d, want host PGID %d", role, process.PGID, hostPID)
		}

		if strings.HasPrefix(role, "child/") && (process.PGID != record.Identity.PID || process.PGID == hostPID) {
			t.Fatalf("stand-in %s has PGID %d, want its own non-host group", role, process.PGID)
		}
	}
}

func awaitRecordedProcessGone(t *testing.T, record sessionProcessRecord, timeout time.Duration) {
	t.Helper()

	deadline := time.NewTimer(timeout)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		current, err := ReadProcessIdentity(record.Identity.PID)
		if err != nil || !sameProcessLifetime(current, record.Identity) {
			return
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatalf("process %s (pid %d) remained alive after %s", record.Role, record.Identity.PID, timeout)
		}
	}
}

func assertProcessAlive(t *testing.T, record sessionProcessRecord) {
	t.Helper()

	current, err := ReadProcessIdentity(record.Identity.PID)
	if err != nil || !sameProcessLifetime(current, record.Identity) {
		t.Fatalf("process %s (pid %d) is not alive with its recorded identity: %v", record.Role, record.Identity.PID, err)
	}
}

func sameProcessLifetime(left, right ProcessIdentity) bool {
	return left.PID == right.PID && left.StartTimeTicks == right.StartTimeTicks
}
