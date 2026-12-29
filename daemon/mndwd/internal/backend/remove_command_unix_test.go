//go:build linux

package backend

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type removeCommandHarness struct {
	t       *testing.T
	runtime *Runtime
	dir     string
	data    string
	logs    *lockedBuffer
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()

	defer b.mu.Unlock()

	return b.buf.Write(data)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()

	defer b.mu.Unlock()

	return b.buf.String()
}

// newRemoveCommandHarness builds a runtime whose removal limits are tens of milliseconds and a plugin folder with a
// backend/ directory. Tests that wait for the script to finish keep the long production limit instead of a short one,
// so a slow machine cannot turn a good run into a timeout.
func newRemoveCommandHarness(t *testing.T, limits RemoveCommandConfig) *removeCommandHarness {
	t.Helper()

	root := t.TempDir()
	logs := &lockedBuffer{}
	harness := &removeCommandHarness{
		t:    t,
		dir:  filepath.Join(root, "plugins", "demo"),
		data: filepath.Join(root, "data"),
		logs: logs,
	}

	if err := os.MkdirAll(filepath.Join(harness.dir, "backend"), 0o755); err != nil {
		t.Fatalf("create plugin folder: %v", err)
	}

	harness.runtime = NewRuntime(RuntimeConfig{
		RuntimeRoot:    filepath.Join(root, "runtime"),
		PluginDataRoot: harness.data,
		RemoveCommand:  limits,
		Supervisor:     SupervisorConfig{Logger: slog.New(slog.NewTextHandler(logs, nil))},
	})

	return harness
}

func (h *removeCommandHarness) script(name, body string, mode os.FileMode) string {
	h.t.Helper()

	rel := "backend/" + name

	if err := os.WriteFile(filepath.Join(h.dir, rel), []byte("#!/bin/sh\n"+body), mode); err != nil {
		h.t.Fatalf("write script: %v", err)
	}

	// WriteFile keeps the mode of an existing file and applies the umask to a new one.
	if err := os.Chmod(filepath.Join(h.dir, rel), mode); err != nil {
		h.t.Fatalf("chmod script: %v", err)
	}

	return rel
}

func (h *removeCommandHarness) run(ctx context.Context, rel string) RemoveCommandResult {
	h.t.Helper()

	return h.runtime.RunRemoveCommand(ctx, RemoveCommandSpec{PluginID: "demo", Dir: h.dir, Command: rel})
}

func (h *removeCommandHarness) marker(name string) string {
	return filepath.Join(h.t.TempDir(), name)
}

func pathExists(path string) bool {
	_, err := os.Stat(path)

	return err == nil
}

func waitProcessGone(t *testing.T, pid int) {
	t.Helper()

	deadline := time.Now().Add(5 * time.Second)

	for time.Now().Before(deadline) {
		if exec.Command("kill", "-0", strconv.Itoa(pid)).Run() != nil {
			return
		}

		time.Sleep(5 * time.Millisecond)
	}

	t.Fatalf("process %d is still alive", pid)
}

func readPID(t *testing.T, path string) int {
	t.Helper()

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read pid file: %v", err)
	}

	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil {
		t.Fatalf("parse pid %q: %v", data, err)
	}

	return pid
}

func TestRemoveCommandExitStatusIsTheResult(t *testing.T) {
	tests := []struct {
		name     string
		body     string
		status   CleanupStatus
		exitCode int
	}{
		{name: "exit 0 is done", body: "exit 0\n", status: CleanupDone, exitCode: 0},
		{name: "any other exit is failed", body: "exit 3\n", status: CleanupFailed, exitCode: 3},
		{name: "a signal is failed with no exit code", body: "kill -9 $$\n", status: CleanupFailed, exitCode: -1},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			harness := newRemoveCommandHarness(t, RemoveCommandConfig{})
			result := harness.run(context.Background(), harness.script("remove.sh", test.body, 0o755))

			if result.Status != test.status || result.ExitCode != test.exitCode {
				t.Fatalf("result = %+v, want status %s and exit code %d", result, test.status, test.exitCode)
			}
		})
	}
}

func TestRemoveCommandStartsLikeAChildWithASmallEnvironment(t *testing.T) {
	t.Setenv("MNDW_TEST_SECRET", "daemon-secret")
	t.Setenv("X_NDMA_TOKEN", "token")

	harness := newRemoveCommandHarness(t, RemoveCommandConfig{})
	out := harness.marker("out")
	rel := harness.script("remove.sh", "{ pwd; cat; env | sort; } > "+out+"\n", 0o755)

	if result := harness.run(context.Background(), rel); result.Status != CleanupDone {
		t.Fatalf("result = %+v, want done", result)
	}

	data, err := os.ReadFile(out)
	if err != nil {
		t.Fatalf("read script output: %v", err)
	}

	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	env := lines[1:]
	runtimeDir := filepath.Join(harness.runtime.runtimeRoot, "demo")

	// The shell adds PWD, SHLVL and _ itself; the rest is exactly what a plugin child gets.
	want := []string{
		"MNDW_PLUGIN_DATA_DIR=" + filepath.Join(harness.data, "demo"),
		"MNDW_PLUGIN_DIR=" + harness.dir,
		"MNDW_PLUGIN_ID=demo",
		"MNDW_PLUGIN_RUNTIME_DIR=" + runtimeDir,
		"PATH=" + harness.runtime.childPath,
	}
	got := make([]string, 0, len(env))

	for _, entry := range env {
		if !strings.HasPrefix(entry, "PWD=") && !strings.HasPrefix(entry, "SHLVL=") && !strings.HasPrefix(entry, "_=") &&
			!strings.HasPrefix(entry, "OLDPWD=") {
			got = append(got, entry)
		}
	}

	if !slices.Equal(got, want) {
		t.Fatalf("environment = %v, want %v", got, want)
	}

	if lines[0] != harness.dir {
		t.Fatalf("working directory = %q, want the plugin folder %q", lines[0], harness.dir)
	}
}

func TestRemoveCommandTimeLimitSendsTermThenKill(t *testing.T) {
	limits := RemoveCommandConfig{Timeout: 100 * time.Millisecond, KillGrace: 100 * time.Millisecond}

	t.Run("a script that obeys TERM is stopped by it", func(t *testing.T) {
		harness := newRemoveCommandHarness(t, limits)
		marker := harness.marker("termed")
		rel := harness.script("remove.sh", "trap 'echo x > "+marker+"; exit 0' TERM\nwhile :; do sleep 0.01; done\n", 0o755)
		result := harness.run(context.Background(), rel)

		if result.Status != CleanupTimeout {
			t.Fatalf("status = %s, want timeout", result.Status)
		}

		if !pathExists(marker) {
			t.Fatal("the script did not get TERM first")
		}
	})

	t.Run("a script that ignores TERM is killed after the grace", func(t *testing.T) {
		harness := newRemoveCommandHarness(t, limits)
		pidFile := harness.marker("pid")
		rel := harness.script("remove.sh", "trap '' TERM\necho $$ > "+pidFile+"\nwhile :; do sleep 0.01; done\n", 0o755)
		started := time.Now()
		result := harness.run(context.Background(), rel)

		if result.Status != CleanupTimeout {
			t.Fatalf("status = %s, want timeout", result.Status)
		}

		if took := time.Since(started); took > 5*time.Second {
			t.Fatalf("run took %s, want it bounded by the limits", took)
		}

		waitProcessGone(t, readPID(t, pidFile))
	})
}

func TestRemoveCommandEndsLeftoverProcessesOfItsSession(t *testing.T) {
	harness := newRemoveCommandHarness(t, RemoveCommandConfig{})
	pidFile := harness.marker("pid")
	rel := harness.script("remove.sh", "sleep 60 &\necho $! > "+pidFile+"\nexit 0\n", 0o755)

	if result := harness.run(context.Background(), rel); result.Status != CleanupDone {
		t.Fatalf("result = %+v, want done", result)
	}

	waitProcessGone(t, readPID(t, pidFile))
}

func TestRemoveCommandDoesNotWaitForAnOutputHeldByAnotherSession(t *testing.T) {
	if _, err := exec.LookPath("setsid"); err != nil {
		t.Skip("setsid is not installed")
	}

	harness := newRemoveCommandHarness(t, RemoveCommandConfig{OutputWaitDelay: 100 * time.Millisecond})
	pidFile := harness.marker("pid")
	rel := harness.script("remove.sh", "setsid sh -c 'echo $$ > "+pidFile+"; exec sleep 60' &\nwhile [ ! -s "+pidFile+" ]; do sleep 0.01; done\nexit 0\n", 0o755)
	started := time.Now()
	result := harness.run(context.Background(), rel)

	t.Cleanup(func() {
		_ = exec.Command("kill", strconv.Itoa(readPID(t, pidFile))).Run()
	})

	if result.Status != CleanupDone || !result.OutputCut {
		t.Fatalf("result = %+v, want done with the output cut", result)
	}

	if took := time.Since(started); took > 5*time.Second {
		t.Fatalf("run took %s, want it bounded by the output wait", took)
	}
}

func TestRemoveCommandIsCheckedAgainRightBeforeTheStart(t *testing.T) {
	harness := newRemoveCommandHarness(t, RemoveCommandConfig{})
	marker := harness.marker("ran")
	body := "echo x > " + marker + "\n"

	tests := []struct {
		name  string
		setup func() string
	}{
		{name: "the file is gone", setup: func() string { return "backend/missing.sh" }},
		{name: "the file lost its executable bit", setup: func() string { return harness.script("plain.sh", body, 0o644) }},
		{name: "the file became a symlink to another file", setup: func() string {
			harness.script("other.sh", body, 0o755)

			if err := os.Symlink("other.sh", filepath.Join(harness.dir, "backend", "link.sh")); err != nil {
				t.Fatalf("symlink: %v", err)
			}

			return "backend/link.sh"
		}},
		{name: "a folder on the path became a symlink", setup: func() string {
			harness.script("real.sh", body, 0o755)

			if err := os.Symlink("backend", filepath.Join(harness.dir, "alias")); err != nil {
				t.Fatalf("symlink: %v", err)
			}

			return "alias/real.sh"
		}},
		{name: "the file is a folder", setup: func() string {
			if err := os.Mkdir(filepath.Join(harness.dir, "backend", "dir.sh"), 0o755); err != nil {
				t.Fatalf("mkdir: %v", err)
			}

			return "backend/dir.sh"
		}},
		{name: "the path leaves the plugin folder", setup: func() string { return "backend/../../outside.sh" }},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			result := harness.run(context.Background(), test.setup())

			if result.Status != CleanupFailed || result.Err == nil {
				t.Fatalf("result = %+v, want failed with an error", result)
			}

			if pathExists(marker) {
				t.Fatal("the script ran")
			}
		})
	}
}

func TestRemoveCommandDoesNotStartWhenTheDeleteIsAlreadyCanceled(t *testing.T) {
	harness := newRemoveCommandHarness(t, RemoveCommandConfig{})
	marker := harness.marker("ran")
	rel := harness.script("remove.sh", "echo x > "+marker+"\n", 0o755)
	ctx, cancel := context.WithCancel(context.Background())

	cancel()

	result := harness.run(ctx, rel)

	if result.Status != CleanupFailed || pathExists(marker) || !strings.Contains(harness.logs.String(), "did not start") {
		t.Fatalf("result = %+v, script ran = %t, want failed, not run and logged as not started", result, pathExists(marker))
	}
}

func TestRemoveCommandLogsOneLineThenRedactedBoundedOutput(t *testing.T) {
	harness := newRemoveCommandHarness(t, RemoveCommandConfig{})
	rel := harness.script("remove.sh", "i=0\nwhile [ $i -lt 100 ]; do echo \"line $i\"; i=$((i+1)); done\necho 'password=hunter2'\nexit 4\n", 0o755)

	if result := harness.run(context.Background(), rel); result.Status != CleanupFailed {
		t.Fatalf("result = %+v, want failed", result)
	}

	logs := harness.logs.String()

	if !strings.Contains(logs, `msg="plugin removal script finished"`) || !strings.Contains(logs, "outcome=failed") ||
		!strings.Contains(logs, "exitCode=4") {
		t.Fatalf("log has no outcome line: %s", logs)
	}

	if strings.Contains(logs, "hunter2") {
		t.Fatalf("log holds a secret: %s", logs)
	}

	if got := strings.Count(logs, `msg="plugin removal script output"`); got != 64 {
		t.Fatalf("output lines logged = %d, want the last 64", got)
	}

	if !strings.Contains(logs, `line="line 99"`) || strings.Contains(logs, `line="line 10"`) {
		t.Fatalf("log does not hold the last lines only: %s", logs)
	}
}

func TestRemoveCommandCanceledWhileRunningEndsTheScriptAndIsFailed(t *testing.T) {
	harness := newRemoveCommandHarness(t, RemoveCommandConfig{KillGrace: 100 * time.Millisecond})
	pidFile := harness.marker("pid")
	rel := harness.script("remove.sh", "trap '' TERM\necho $$ > "+pidFile+"\nwhile :; do sleep 0.01; done\n", 0o755)
	ctx, cancel := context.WithCancel(context.Background())
	resultCh := make(chan RemoveCommandResult, 1)

	go func() { resultCh <- harness.run(ctx, rel) }()

	deadline := time.Now().Add(5 * time.Second)

	for !pathExists(pidFile) && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}

	cancel()

	select {
	case result := <-resultCh:
		if result.Status != CleanupFailed || !errors.Is(result.Err, context.Canceled) {
			t.Fatalf("result = %+v, want failed with the cancel as its error", result)
		}

		if !strings.Contains(harness.logs.String(), "context canceled") {
			t.Fatalf("the log of the finished script does not say what ended it: %s", harness.logs.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the run did not end after the cancel")
	}

	waitProcessGone(t, readPID(t, pidFile))
}

func TestRemoveCommandDefaultLimitsAreTwentySecondsAndTwoSecondGraces(t *testing.T) {
	want := RemoveCommandConfig{
		Timeout:         20 * time.Second,
		KillGrace:       2 * time.Second,
		ReapTimeout:     2 * time.Second,
		OutputWaitDelay: 2 * time.Second,
	}

	if got := (RemoveCommandConfig{}).withDefaults(); got != want {
		t.Fatalf("default limits = %+v, want %+v", got, want)
	}

	if got := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()}).removeCommand.withDefaults(); got != want {
		t.Fatalf("limits of a runtime that sets none = %+v, want %+v", got, want)
	}
}

func TestRemoveCommandLogsWhatTheScriptWritesToStderr(t *testing.T) {
	harness := newRemoveCommandHarness(t, RemoveCommandConfig{})
	rel := harness.script("remove.sh", "echo 'to stdout'\necho 'to stderr' >&2\nexit 0\n", 0o755)

	if result := harness.run(context.Background(), rel); result.Status != CleanupDone {
		t.Fatalf("result = %+v, want done", result)
	}

	logs := harness.logs.String()

	if !strings.Contains(logs, `line="to stderr"`) || !strings.Contains(logs, `line="to stdout"`) {
		t.Fatalf("log does not hold both streams: %s", logs)
	}
}

func TestRemoveCommandRemovesItsEmptyRuntimeFolderOnly(t *testing.T) {
	harness := newRemoveCommandHarness(t, RemoveCommandConfig{})
	runtimeDir := filepath.Join(harness.runtime.runtimeRoot, "demo")

	if result := harness.run(context.Background(), harness.script("quiet.sh", "exit 0\n", 0o755)); result.Status != CleanupDone {
		t.Fatalf("result = %+v, want done", result)
	}

	if pathExists(runtimeDir) {
		t.Fatal("the empty runtime folder of the plugin is still there")
	}

	leaves := harness.script("leaves.sh", "echo kept > \"$MNDW_PLUGIN_RUNTIME_DIR/note\"\nexit 0\n", 0o755)

	if result := harness.run(context.Background(), leaves); result.Status != CleanupDone {
		t.Fatalf("result = %+v, want done", result)
	}

	if !pathExists(filepath.Join(runtimeDir, "note")) {
		t.Fatal("a file the script left in the runtime folder was removed")
	}
}

func TestRemoveCommandThatCannotStartLogsOneLine(t *testing.T) {
	harness := newRemoveCommandHarness(t, RemoveCommandConfig{})
	result := harness.run(context.Background(), "backend/missing.sh")

	if result.Status != CleanupFailed || result.Started {
		t.Fatalf("result = %+v, want failed and not started", result)
	}

	logs := harness.logs.String()

	if !strings.Contains(logs, "did not start") || strings.Contains(logs, "finished") {
		t.Fatalf("log = %s, want only the did-not-start line", logs)
	}
}

func processAlive(pid int) bool {
	return syscall.Kill(pid, 0) == nil
}

const ignoreTerm = "trap '' TERM"

// startShutdownScript starts a script that handles TERM as trap says, inside a delete lifecycle (ctx = the delete's
// context) or on a context that never ends, and returns its pid and the channel that gets the run's result.
func startShutdownScript(t *testing.T, harness *removeCommandHarness, name, trap string, deleteContext bool) (int, <-chan RemoveCommandResult) {
	t.Helper()

	pidFile := harness.marker("pid")
	rel := harness.script(name, trap+"\necho $$ > "+pidFile+"\nwhile :; do sleep 0.01; done\n", 0o755)
	ended := make(chan RemoveCommandResult, 1)

	if deleteContext {
		go func() {
			_ = harness.runtime.ExecuteDeleteLifecycle("demo", false, func(ctx context.Context, _ LifecycleControl) error {
				ended <- harness.run(ctx, rel)

				return nil
			})
		}()
	} else {
		go func() { ended <- harness.run(context.Background(), rel) }()
	}

	deadline := time.Now().Add(5 * time.Second)

	for !pathExists(pidFile) && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}

	return readPID(t, pidFile), ended
}

func TestShutdownEndsARunningRemovalScriptAndWaitsForIt(t *testing.T) {
	for _, deleteContext := range []bool{false, true} {
		name := "a context that never ends"

		if deleteContext {
			name = "the context of a delete"
		}

		t.Run(name, func(t *testing.T) {
			harness := newRemoveCommandHarness(t, RemoveCommandConfig{KillGrace: 100 * time.Millisecond})
			pid, ended := startShutdownScript(t, harness, "remove.sh", ignoreTerm, deleteContext)
			limit, cancel := context.WithTimeout(context.Background(), 10*time.Second)

			defer cancel()

			if err := harness.runtime.Shutdown(limit); err != nil {
				t.Fatalf("Shutdown = %v", err)
			}

			if processAlive(pid) {
				t.Fatal("the script that ignores TERM is still running after Shutdown returned")
			}

			select {
			case result := <-ended:
				if result.Status != CleanupFailed {
					t.Fatalf("result = %+v, want failed", result)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("the run did not end")
			}
		})
	}
}

// One script ends at once and the other takes longer: the wait must not stop at the first.
func TestShutdownWaitsForEveryRunningScript(t *testing.T) {
	harness := newRemoveCommandHarness(t, RemoveCommandConfig{KillGrace: 100 * time.Millisecond})
	first, firstEnded := startShutdownScript(t, harness, "first.sh", "trap 'exit 0' TERM", false)
	second, secondEnded := startShutdownScript(t, harness, "second.sh", "trap 'sleep 0.3; exit 0' TERM", false)
	limit, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	if err := harness.runtime.Shutdown(limit); err != nil {
		t.Fatalf("Shutdown = %v", err)
	}

	if processAlive(first) || processAlive(second) {
		t.Fatalf("a script is still running after Shutdown returned: first %t, second %t", processAlive(first), processAlive(second))
	}

	<-firstEnded
	<-secondEnded
}

func TestShutdownGivesUpWaitingForAScriptAtItsOwnLimit(t *testing.T) {
	harness := newRemoveCommandHarness(t, RemoveCommandConfig{KillGrace: 300 * time.Millisecond})
	pid, _ := startShutdownScript(t, harness, "remove.sh", ignoreTerm, false)
	limit, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)

	defer cancel()

	if err := harness.runtime.Shutdown(limit); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Shutdown = %v, want the shutdown limit", err)
	}

	// The run goes on ending the script after the wait stopped.
	waitProcessGone(t, pid)
}

func TestNoRemovalScriptStartsOnceShutdownHasBegun(t *testing.T) {
	harness := newRemoveCommandHarness(t, RemoveCommandConfig{})
	ran := harness.marker("ran")
	rel := harness.script("remove.sh", "echo x > "+ran+"\n", 0o755)

	if err := harness.runtime.Shutdown(context.Background()); err != nil {
		t.Fatalf("Shutdown = %v", err)
	}

	result := harness.run(context.Background(), rel)

	if result.Status != CleanupFailed || result.Started || !errors.Is(result.Err, errRuntimeStopping) || pathExists(ran) {
		t.Fatalf("result = %+v, script ran = %t, want it refused and not started", result, pathExists(ran))
	}
}
