package ttyd

import (
	"context"
	"errors"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func shortSocketDir(t *testing.T) string {
	t.Helper()

	dir, err := os.MkdirTemp("", "ttyd-")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	return dir
}

func TestProcessStartReportsMissingBinaryFromEnvironment(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing-ttyd")
	process := New(func(name string) string {
		if name == "MNDW_TTYD_BIN" {
			return missing
		}

		return ""
	}, ConsoleNDMC, filepath.Join(shortSocketDir(t), "ttyd-ndmc.sock"))

	err := process.Start(context.Background())
	if err == nil {
		t.Fatal("Start() error = nil, want missing ttyd error")
	}

	if !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, exec.ErrNotFound) {
		t.Fatalf("Start() error = %v, want fs.ErrNotExist or exec.ErrNotFound", err)
	}
}

func TestProcessStartReturnsCanceledContext(t *testing.T) {
	process := newTestProcess(t, "sleep 30\n", ConsoleNDMC, filepath.Join(shortSocketDir(t), "ttyd-ndmc.sock"))
	ctx, cancel := context.WithCancel(context.Background())

	cancel()

	if err := process.Start(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("Start() error = %v, want context.Canceled", err)
	}

	if process.Running() {
		t.Fatal("Process.Start launched ttyd with a canceled context")
	}
}

func TestProcessStopReturnsWhenItsContextExpires(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "ttyd")

	if err := os.WriteFile(bin, []byte("#!/bin/sh\ntrap '' TERM\necho ready >&2\nexec sleep 30\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	signal := &lineSignal{wrote: make(chan struct{}, 1)}
	process := New(func(name string) string {
		if name == "MNDW_TTYD_BIN" {
			return bin
		}

		return ""
	}, ConsoleNDMC, filepath.Join(shortSocketDir(t), ConsoleNDMC.SocketName()))

	process.forwardTo(NewForwarder(signal, time.Now))

	if err := process.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	readyDeadline := time.After(time.Second)

	for !strings.Contains(signal.String(), "ready") {
		select {
		case <-signal.wrote:
		case <-readyDeadline:
			t.Fatalf("process output = %q, want readiness line", signal.String())
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)

	defer cancel()

	started := time.Now()
	err := process.Stop(ctx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Stop() error = %v, want context deadline", err)
	}

	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("Stop() took %s, want it to return within the 50ms context deadline", elapsed)
	}
}

func TestProcessListensOnUnixSocketAndStopsOwnedGroup(t *testing.T) {
	dir := t.TempDir()
	argsPath := filepath.Join(dir, "args")
	bin := filepath.Join(dir, "ttyd")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"" + argsPath + "\"\nsleep 30\n"

	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	socketPath := filepath.Join(shortSocketDir(t), ConsoleNDMC.SocketName())
	process := New(func(name string) string {
		if name == "MNDW_TTYD_BIN" {
			return bin
		}

		return ""
	}, ConsoleNDMC, socketPath)

	if err := process.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	var args []byte
	var err error

	for attempt := 0; attempt < 100; attempt++ {
		args, err = os.ReadFile(argsPath)
		if err == nil {
			break
		}

		time.Sleep(5 * time.Millisecond)
	}

	if err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(string(args), "-i\n"+socketPath+"\n-W\nndmc") {
		t.Fatalf("ttyd args = %q", args)
	}

	if strings.Contains(string(args), "-p") {
		t.Fatalf("ttyd args = %q, must not contain -p", args)
	}

	if !strings.HasSuffix(socketPath, ".sock") {
		t.Fatalf("socket path = %q, want .sock suffix", socketPath)
	}

	if err := process.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}

	if process.Running() {
		t.Fatal("owned ttyd command still running after stop")
	}
}

func TestProcessEntwareUsesItsOwnSocketAndShell(t *testing.T) {
	dir := t.TempDir()
	argsPath := filepath.Join(dir, "args")
	bin := filepath.Join(dir, "ttyd")
	script := "#!/bin/sh\nprintf '%s\\n' \"$PATH\" \"$@\" > \"" + argsPath + "\"\nsleep 30\n"

	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	socketPath := filepath.Join(shortSocketDir(t), ConsoleEntware.SocketName())
	process := New(func(name string) string {
		if name == "MNDW_TTYD_BIN" {
			return bin
		}

		return ""
	}, ConsoleEntware, socketPath)

	if err := process.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	defer func() { _ = process.Stop(context.Background()) }()

	var args []byte
	var err error

	for attempt := 0; attempt < 100; attempt++ {
		args, err = os.ReadFile(argsPath)
		if err == nil {
			break
		}

		time.Sleep(5 * time.Millisecond)
	}

	if err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(string(args), "-i\n"+socketPath+"\n-W\n/opt/bin/sh") {
		t.Fatalf("ttyd args = %q", args)
	}

	// The shell gets a login shell's PATH, not the plugin's Entware-only one.
	if line, _, _ := strings.Cut(string(args), "\n"); line != shellPath {
		t.Fatalf("ttyd PATH = %q, want %q", line, shellPath)
	}

	if !strings.HasSuffix(socketPath, "ttyd-entware.sock") {
		t.Fatalf("socket path = %q, want ttyd-entware.sock suffix", socketPath)
	}
}

func TestProcessStartRemovesStaleSocket(t *testing.T) {
	socketPath := filepath.Join(shortSocketDir(t), "ttyd-ndmc.sock")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socketPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}

	listener.SetUnlinkOnClose(false)

	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}

	process := newTestProcess(t, "sleep 30\n", ConsoleNDMC, socketPath)

	if err := process.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	defer func() { _ = process.Stop(context.Background()) }()

	if _, err := os.Lstat(socketPath); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Lstat(%q) error = %v, want fs.ErrNotExist", socketPath, err)
	}
}

func TestProcessStartKeepsNonSocketPath(t *testing.T) {
	socketPath := filepath.Join(shortSocketDir(t), "ttyd-ndmc.sock")

	if err := os.WriteFile(socketPath, []byte("keep me"), 0o600); err != nil {
		t.Fatal(err)
	}

	process := newTestProcess(t, "sleep 30\n", ConsoleNDMC, socketPath)

	if err := process.Start(context.Background()); err == nil {
		t.Fatal("Start() error = nil, want non-socket path error")
	}

	contents, err := os.ReadFile(socketPath)
	if err != nil {
		t.Fatal(err)
	}

	if string(contents) != "keep me" {
		t.Fatalf("socket path contents = %q, want %q", contents, "keep me")
	}

	if process.Running() {
		t.Fatal("process is running after non-socket path error")
	}
}

func TestProcessSecondStartKeepsLiveSocket(t *testing.T) {
	socketPath := filepath.Join(shortSocketDir(t), "ttyd-ndmc.sock")
	process := newTestProcess(t, "sleep 30\n", ConsoleNDMC, socketPath)

	if err := process.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	defer func() { _ = process.Stop(context.Background()) }()

	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socketPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}

	listener.SetUnlinkOnClose(false)

	defer func() { _ = listener.Close() }()

	if err := process.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Lstat(socketPath); err != nil {
		t.Fatalf("live socket was removed: Lstat() error = %v", err)
	}
}

func TestProcessStderrTailSurvivesExit(t *testing.T) {
	lines := "i=1; while [ \"$i\" -le 30 ]; do echo \"line $i\" >&2; i=$((i + 1)); done; exit 1\n"
	process := newTestProcess(t, lines, ConsoleNDMC, filepath.Join(shortSocketDir(t), "ttyd-ndmc.sock"))

	if err := process.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	waitForProcessExit(t, process, 2*time.Second)

	got := process.StderrTail()

	if !strings.HasPrefix(got, "line 11") || !strings.HasSuffix(got, "line 30") {
		t.Fatalf("stderr tail = %q, want lines 11 through 30", got)
	}
}

func TestProcessStopRemovesSocket(t *testing.T) {
	socketPath := filepath.Join(shortSocketDir(t), "ttyd-ndmc.sock")
	process := newTestProcess(t, "sleep 30\n", ConsoleNDMC, socketPath)

	if err := process.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socketPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}

	listener.SetUnlinkOnClose(false)

	defer func() { _ = listener.Close() }()

	if err := process.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Lstat(socketPath); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Lstat(%q) error = %v, want fs.ErrNotExist", socketPath, err)
	}

	if !process.Stopped() {
		t.Fatal("Stopped() = false after Stop()")
	}

	if err := process.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	defer func() { _ = process.Stop(context.Background()) }()

	if process.Stopped() {
		t.Fatal("Stopped() = true after a new process started")
	}
}

// This guards the race where ttyd exits after the manager's Running() check but before Stop.
func TestProcessStopAfterExitRemovesSocket(t *testing.T) {
	socketPath := filepath.Join(shortSocketDir(t), "ttyd-ndmc.sock")
	process := newTestProcess(t, "exit 1\n", ConsoleNDMC, socketPath)

	if err := process.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	waitForProcessExit(t, process, 2*time.Second)

	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socketPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}

	listener.SetUnlinkOnClose(false)

	defer func() { _ = listener.Close() }()

	if err := process.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Lstat(socketPath); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Lstat(%q) error = %v, want fs.ErrNotExist", socketPath, err)
	}

	if !process.Stopped() {
		t.Fatal("Stopped() = false after Stop() on an exited process")
	}
}

func TestProcessExitIsSeenWhenChildKeepsStderr(t *testing.T) {
	process := newTestProcess(t, "sleep 5 & echo boom >&2; exit 1\n", ConsoleNDMC,
		filepath.Join(shortSocketDir(t), "ttyd-ndmc.sock"))

	if err := process.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	waitForProcessExit(t, process, 3*time.Second)

	if !strings.Contains(process.StderrTail(), "boom") {
		t.Fatalf("stderr tail = %q, want boom", process.StderrTail())
	}
}

func newTestProcess(t *testing.T, scriptBody string, console Console, socketPath string) *Process {
	t.Helper()

	bin := filepath.Join(t.TempDir(), "ttyd")

	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+scriptBody), 0o755); err != nil {
		t.Fatal(err)
	}

	return New(func(name string) string {
		if name == "MNDW_TTYD_BIN" {
			return bin
		}

		return ""
	}, console, socketPath)
}

func waitForProcessExit(t *testing.T, process *Process, timeout time.Duration) {
	t.Helper()

	process.mu.Lock()

	done := process.done

	process.mu.Unlock()

	if done == nil {
		t.Fatal("process has no wait channel")
	}

	timer := time.NewTimer(timeout)

	defer timer.Stop()

	select {
	case err := <-done:
		done <- err
	case <-timer.C:
		t.Fatal("timed out waiting for process exit")
	}

	if process.Running() {
		t.Fatal("process still reports running after wait completed")
	}
}

// lineSignal is a writer that tells the test when a forwarded line has arrived.
type lineSignal struct {
	mu    sync.Mutex
	text  strings.Builder
	wrote chan struct{}
}

func (signal *lineSignal) Write(data []byte) (int, error) {
	signal.mu.Lock()
	signal.text.Write(data)
	signal.mu.Unlock()

	select {
	case signal.wrote <- struct{}{}:
	default:
	}

	return len(data), nil
}

func (signal *lineSignal) String() string {
	signal.mu.Lock()

	defer signal.mu.Unlock()

	return signal.text.String()
}

func TestProcessStartsTtydWithErrorLevelAndForwardsStdout(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "ttyd")

	// The fake prints its command line on stdout and exits by itself.
	if err := os.WriteFile(bin, []byte("#!/bin/sh\necho \"args: $*\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	socketPath := filepath.Join(shortSocketDir(t), ConsoleNDMC.SocketName())
	signal := &lineSignal{wrote: make(chan struct{}, 1)}
	process := New(func(name string) string {
		if name == "MNDW_TTYD_BIN" {
			return bin
		}

		return ""
	}, ConsoleNDMC, socketPath)

	process.forwardTo(NewForwarder(signal, time.Now))

	t.Cleanup(func() { _ = process.Stop(context.Background()) })

	if err := process.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	deadline := time.After(10 * time.Second)

	for !strings.Contains(signal.String(), "args: ") {
		select {
		case <-signal.wrote:
		case <-deadline:
			t.Fatalf("forwarded output = %q, want ttyd's stdout line", signal.String())
		}
	}

	if got := signal.String(); !strings.Contains(got, "ttyd: args: -d 3 -i "+socketPath+" -W ndmc") {
		t.Fatalf("forwarded output = %q, want the command line with -d 3", got)
	}
}
