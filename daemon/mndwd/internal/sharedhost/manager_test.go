//go:build !windows

package sharedhost

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/pluginhost/control"
)

// writerFunc is a stderr writer that runs a function on its first write.
type writerFunc func()

func (f writerFunc) Write(data []byte) (int, error) {
	f()

	return len(data), nil
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

type gatedHandleWriter struct {
	entered chan struct{}
	release chan struct{}
	mu      sync.Mutex
	handle  *Handle
	data    bytes.Buffer
	exited  bool
}

func (w *gatedHandleWriter) Write(data []byte) (int, error) {
	if strings.Contains(string(data), "shared host exited:") {
		close(w.entered)
		<-w.release
	}

	w.mu.Lock()

	handle := w.handle

	w.mu.Unlock()

	exited := false

	if handle != nil {
		select {
		case <-handle.done:
			exited = true
		default:
		}
	}

	w.mu.Lock()

	defer w.mu.Unlock()

	w.exited = exited

	return w.data.Write(data)
}

func (w *gatedHandleWriter) setHandle(handle *Handle) {
	w.mu.Lock()

	defer w.mu.Unlock()

	w.handle = handle
}

func (w *gatedHandleWriter) snapshot() (string, bool) {
	w.mu.Lock()

	defer w.mu.Unlock()

	return w.data.String(), w.exited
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

func newTestManager(t *testing.T, mutate func(*Config), hostArgs ...string) *Manager {
	t.Helper()

	cfg := Config{
		Executable: os.Args[0],
		Args:       append([]string{fakeHostArg}, hostArgs...),
		Path:       "/test/bin",
	}

	if mutate != nil {
		mutate(&cfg)
	}

	manager := New(cfg)

	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)

		defer cancel()

		_ = manager.Stop(ctx)
	})

	return manager
}

func mustLoad(t *testing.T, manager *Manager, id string, args ...string) *Handle {
	t.Helper()

	handle, err := manager.Load(context.Background(), id, args, map[string]string{"MNDW_PLUGIN_ID": id}, nil)
	if err != nil {
		t.Fatalf("Load(%s): %v", id, err)
	}

	return handle
}

// endGuest unloads the guest and waits for its exit report.
func endGuest(t *testing.T, handle *Handle) {
	t.Helper()

	if err := handle.Terminate(); err != nil {
		t.Fatalf("Terminate: %v", err)
	}

	if err := handle.Wait(); err != nil {
		t.Fatalf("Wait after Terminate: %v", err)
	}
}

func processGone(pid int) bool {
	return errors.Is(syscall.Kill(pid, 0), syscall.ESRCH)
}

func TestFirstLoadStartsHost(t *testing.T) {
	var leases []int

	manager := newTestManager(t, func(cfg *Config) {
		cfg.WriteLease = func(pid int) error {
			leases = append(leases, pid)

			return nil
		}
	})

	first := mustLoad(t, manager, "a")
	second := mustLoad(t, manager, "b")

	// The fake host's guests carry the host's own pid, so equal pids are one host.
	if first.Pid() <= 0 || first.Pid() != second.Pid() {
		t.Fatalf("pids = %d and %d, want one positive host pid", first.Pid(), second.Pid())
	}

	if len(leases) != 1 || leases[0] != first.Pid() {
		t.Fatalf("leases = %v, want one for host pid %d", leases, first.Pid())
	}
}

func TestLeaseFailureFailsTheLoad(t *testing.T) {
	manager := newTestManager(t, func(cfg *Config) {
		cfg.WriteLease = func(int) error { return errors.New("disk full") }
	})

	_, err := manager.Load(context.Background(), "a", nil, map[string]string{}, nil)
	if err == nil || !strings.Contains(err.Error(), "disk full") {
		t.Fatalf("Load error = %v, want the lease error", err)
	}
}

func TestLastUnloadStopsHost(t *testing.T) {
	manager := newTestManager(t, nil)

	first := mustLoad(t, manager, "a")
	second := mustLoad(t, manager, "b")

	endGuest(t, first)

	// The host stays while one plugin is loaded.
	third := mustLoad(t, manager, "c")

	if third.Pid() != second.Pid() {
		t.Fatalf("host changed from %d to %d while a plugin was loaded", second.Pid(), third.Pid())
	}

	endGuest(t, second)
	endGuest(t, third)

	// The next Load waits for the old host to be gone, then starts a new one.
	// Plugin c was the only one left, so this is the update of the only plugin.
	fourth := mustLoad(t, manager, "c")

	if fourth.Pid() == first.Pid() || !processGone(first.Pid()) {
		t.Fatalf("old host %d still runs, or the new host reuses it (%d)", first.Pid(), fourth.Pid())
	}
}

func TestHostCrashEndsEveryHandleOnce(t *testing.T) {
	manager := newTestManager(t, nil)

	first := mustLoad(t, manager, "a")
	second := mustLoad(t, manager, "b", "crash")

	// This load is still waiting for its answer when the host dies.
	_, err := manager.Load(context.Background(), "waiting", []string{"die-on-load"}, map[string]string{}, nil)
	if !errors.Is(err, ErrHostGone) {
		t.Fatalf("waiting Load = %v, want ErrHostGone", err)
	}

	for _, handle := range []*Handle{first, second} {
		err := handle.Wait()
		if !errors.Is(err, ErrHostGone) {
			t.Fatalf("Wait = %v, want ErrHostGone", err)
		}

		if again := handle.Wait(); again != err {
			t.Fatalf("second Wait = %v, want the same %v", again, err)
		}
	}
}

func TestHostCrashKeepsFinalFrames(t *testing.T) {
	manager := newTestManager(t, nil)
	manager.beforeReceive = func(h *host) {
		<-h.procDone
	}

	var stderr lockedBuffer
	handle, err := manager.Load(context.Background(), "last", []string{"log-load-crash"}, map[string]string{}, &stderr)
	if err != nil {
		t.Fatalf("Load(last): %v", err)
	}

	if !strings.Contains(stderr.String(), "last log before crash") {
		t.Fatalf("stderr = %q, want final host log line", stderr.String())
	}

	if err := handle.Wait(); !errors.Is(err, ErrHostGone) {
		t.Fatalf("Wait = %v, want ErrHostGone", err)
	}
}

func TestLoadSendFailureIsHostGone(t *testing.T) {
	manager := newTestManager(t, nil)
	entered := make(chan struct{})
	release := make(chan struct{})
	manager.beforeReceive = func(*host) {
		close(entered)
		<-release
	}

	defer close(release)

	manager.mu.Lock()

	h, err := manager.startLocked()

	manager.mu.Unlock()

	if err != nil {
		t.Fatalf("start shared host: %v", err)
	}

	select {
	case <-h.ready:
	case <-time.After(5 * time.Second):
		t.Fatal("shared host did not finish its handshake")
	}

	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("reader did not reach the pre-receive seam")
	}

	if err := h.raw.Close(); err != nil {
		t.Fatalf("close host connection: %v", err)
	}

	select {
	case <-h.procDone:
	case <-time.After(5 * time.Second):
		t.Fatal("fake host did not exit after connection close")
	}

	if _, err := manager.Load(context.Background(), "send-failure", nil, map[string]string{}, nil); !errors.Is(err, ErrHostGone) {
		t.Fatalf("Load error = %v, want ErrHostGone", err)
	}
}

func TestHostGoneWritesALineToEveryWriter(t *testing.T) {
	manager := newTestManager(t, nil)
	var first lockedBuffer
	firstHandle, err := manager.Load(context.Background(), "first", nil, map[string]string{}, &first)
	if err != nil {
		t.Fatalf("Load(first): %v", err)
	}

	writer := &gatedHandleWriter{entered: make(chan struct{}), release: make(chan struct{})}
	loaded := make(chan *Handle, 1)
	loadErr := make(chan error, 1)

	go func() {
		handle, err := manager.Load(context.Background(), "crash", []string{"crash"}, map[string]string{}, writer)
		if err != nil {
			loadErr <- err

			return
		}

		loaded <- handle
	}()

	select {
	case <-writer.entered:
	case <-time.After(time.Second):
		t.Fatal("host crash did not write the plugin's stderr")
	}

	var second *Handle

	select {
	case second = <-loaded:
	case err := <-loadErr:
		t.Fatalf("Load(crash): %v", err)
	case <-time.After(time.Second):
		t.Fatal("the loaded guest did not return before the stderr write completed")
	}

	writer.setHandle(second)
	close(writer.release)

	for _, handle := range []*Handle{firstHandle, second} {
		if err := handle.Wait(); !errors.Is(err, ErrHostGone) {
			t.Fatalf("Wait = %v, want ErrHostGone", err)
		}
	}

	secondLine, exitedBeforeLine := writer.snapshot()

	if exitedBeforeLine {
		t.Fatal("the crashing handle was released before its stderr line was written")
	}

	if !strings.Contains(secondLine, "shared host exited:") {
		t.Fatalf("second stderr = %q, want shared-host exit cause", secondLine)
	}

	if !strings.Contains(first.String(), "shared host exited:") {
		t.Fatalf("first stderr = %q, want shared-host exit cause", first.String())
	}
}

func TestKillInAHostThatStoppedReadingEndsTheHost(t *testing.T) {
	manager := newTestManager(t, func(cfg *Config) { cfg.StopTimeout = 50 * time.Millisecond })

	handle := mustLoad(t, manager, "a", "deaf")

	if err := handle.Kill(); err != nil {
		t.Fatalf("Kill: %v", err)
	}

	if err := handle.Wait(); !errors.Is(err, ErrHostGone) {
		t.Fatalf("Wait = %v, want ErrHostGone", err)
	}

	if !processGone(handle.Pid()) {
		t.Fatalf("host %d still runs", handle.Pid())
	}
}

func TestFailedWriteClosesTheConnection(t *testing.T) {
	conn, child, err := controlPair()
	if err != nil {
		t.Fatal(err)
	}

	defer child.Close()

	// Nobody reads the other end, so the buffer fills and the write times out.
	writer := deadlineWriter{UnixConn: conn, timeout: 20 * time.Millisecond}

	if _, err := writer.Write(make([]byte, 8<<20)); err == nil {
		t.Fatal("write into a full socket succeeded")
	}

	if _, err := conn.Write([]byte{1}); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("write after a failed write = %v, want a closed connection", err)
	}
}

func TestLoadCancelledWhileTheHostAnswersKillsTheGuest(t *testing.T) {
	events := t.TempDir() + "/events"
	manager := newTestManager(t, nil, "-events", events)

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	// The fake host logs before it sleeps, so the Load is cancelled while the
	// host is still starting the guest.
	stderr := writerFunc(func() { cancel() })

	if _, err := manager.Load(ctx, "slow", []string{"slow"}, map[string]string{}, stderr); !errors.Is(err, context.Canceled) {
		t.Fatalf("Load = %v, want context.Canceled", err)
	}

	manager.mu.Lock()

	abandoned := manager.host.handles["slow"]

	manager.mu.Unlock()

	var exit *ExitError

	if err := abandoned.Wait(); !errors.As(err, &exit) || exit.Signal != "killed" {
		t.Fatalf("Wait = %v, want the guest killed once its load was answered", err)
	}

	// The id is free again.
	_ = mustLoad(t, manager, "slow")
}

func TestControlDropIsAHostCrash(t *testing.T) {
	manager := newTestManager(t, nil)

	handle := mustLoad(t, manager, "a", "drop")

	if err := handle.Wait(); !errors.Is(err, ErrHostGone) {
		t.Fatalf("Wait = %v, want ErrHostGone", err)
	}

	// The host kept running after it dropped the connection; the manager ended it.
	if !processGone(handle.Pid()) {
		t.Fatalf("host %d still runs after its control connection dropped", handle.Pid())
	}
}

func TestLoadAfterCrashStartsHostOnce(t *testing.T) {
	events := t.TempDir() + "/events"
	manager := newTestManager(t, nil, "-events", events)

	_ = mustLoad(t, manager, "crashy", "crash").Wait()

	var group sync.WaitGroup

	pids := make([]int, 3)

	for i := range pids {
		group.Add(1)

		go func() {
			defer group.Done()

			handle, err := manager.Load(context.Background(), string(rune('a'+i)), nil, map[string]string{}, nil)
			if err != nil {
				t.Errorf("Load %d: %v", i, err)

				return
			}

			pids[i] = handle.Pid()
		}()
	}

	group.Wait()

	if pids[0] <= 0 || pids[0] != pids[1] || pids[1] != pids[2] {
		t.Fatalf("pids = %v, want one host for all three", pids)
	}

	content, _ := os.ReadFile(events)

	if starts := strings.Count(string(content), "start\n"); starts != 2 {
		t.Fatalf("host started %d times, want 2 (the crashed one and one new)", starts)
	}
}

func TestLoadFailsWhenHostDoesNotSayHello(t *testing.T) {
	manager := newTestManager(t, func(cfg *Config) { cfg.HelloTimeout = 100 * time.Millisecond }, "-hello", "none")

	_, err := manager.Load(context.Background(), "a", nil, map[string]string{}, nil)
	if !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("Load error = %v, want a deadline error", err)
	}
}

// TestFailedStartLeavesALineForEveryWaitingPlugin: every Load that waited on a host that failed to start gets the
// reason in its own stderr, whichever of them got the failure first, and exactly one line of it: hostGone adds none
// for a host that never got ready.
func TestFailedStartLeavesALineForEveryWaitingPlugin(t *testing.T) {
	events := t.TempDir() + "/events"
	manager := newTestManager(t, func(cfg *Config) { cfg.HelloTimeout = 300 * time.Millisecond },
		"-hello", "none", "-events", events)

	ids := []string{"a", "b", "c"}
	writers := make([]*lockedBuffer, len(ids))
	errs := make([]error, len(ids))

	var group sync.WaitGroup

	for index, id := range ids {
		writers[index] = &lockedBuffer{}

		group.Add(1)

		go func() {
			defer group.Done()

			_, errs[index] = manager.Load(context.Background(), id, nil, map[string]string{}, writers[index])
		}()
	}

	group.Wait()

	content, _ := os.ReadFile(events)

	if starts := strings.Count(string(content), "start\n"); starts != 1 {
		t.Fatalf("host started %d times, want one host that all three waited on", starts)
	}

	for index, id := range ids {
		if errs[index] == nil {
			t.Fatalf("Load(%s) succeeded under a host that never says hello", id)
		}

		want := "shared host failed to start: wait for the shared host's hello: "
		got := writers[index].String()

		if strings.Count(got, "\n") != 1 || !strings.HasPrefix(got, want) {
			t.Errorf("stderr of %s = %q, want exactly one line starting %q", id, got, want)
		}
	}
}

// firstWriteGate blocks its first Write until release is closed and records every write.
type firstWriteGate struct {
	lockedBuffer
	entered chan struct{}
	release chan struct{}
	first   atomic.Bool
}

func (g *firstWriteGate) Write(data []byte) (int, error) {
	if g.first.CompareAndSwap(false, true) {
		close(g.entered)
		<-g.release
	}

	return g.lockedBuffer.Write(data)
}

// TestFailedStartIsNotReportedAgainByHostGone pins the order the real host only sometimes shows: Load is held in its
// own write, so its handle is still attached when hostGone runs and finds it. hostGone must add no line then.
func TestFailedStartIsNotReportedAgainByHostGone(t *testing.T) {
	manager := newTestManager(t, func(cfg *Config) { cfg.HelloTimeout = 100 * time.Millisecond }, "-hello", "none")
	writer := &firstWriteGate{entered: make(chan struct{}), release: make(chan struct{})}
	loadErr := make(chan error, 1)

	go func() {
		_, err := manager.Load(context.Background(), "a", nil, map[string]string{}, writer)
		loadErr <- err
	}()

	// Take the host before the hello timeout can end it: once Load is held in its write, hostGone may already have
	// cleared manager.host.
	var h *host

	for deadline := time.Now().Add(5 * time.Second); h == nil; {
		if time.Now().After(deadline) {
			t.Fatal("Load did not start a host")
		}

		manager.mu.Lock()

		h = manager.host

		manager.mu.Unlock()

		if h == nil {
			time.Sleep(time.Millisecond)
		}
	}

	select {
	case <-writer.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("Load did not write the start failure")
	}

	select {
	case <-h.done:
	case <-time.After(5 * time.Second):
		t.Fatal("hostGone did not finish while Load held its write")
	}

	close(writer.release)

	if err := <-loadErr; err == nil {
		t.Fatal("Load succeeded under a host that never says hello")
	}

	want := "shared host failed to start: wait for the shared host's hello: "

	if got := writer.String(); strings.Count(got, "\n") != 1 || !strings.HasPrefix(got, want) {
		t.Fatalf("stderr = %q, want exactly one line starting %q", got, want)
	}
}

// TestSpawnFailureLeavesOneLine: a host that cannot be spawned has no hostGone, so Load writes the line itself.
func TestSpawnFailureLeavesOneLine(t *testing.T) {
	manager := newTestManager(t, func(cfg *Config) { cfg.Executable = t.TempDir() + "/no-such-host" })

	var stderr lockedBuffer

	if _, err := manager.Load(context.Background(), "a", nil, map[string]string{}, &stderr); err == nil {
		t.Fatal("Load succeeded with a host that cannot be spawned")
	}

	want := "shared host failed to start: start the shared host: "

	if got := stderr.String(); strings.Count(got, "\n") != 1 || !strings.HasPrefix(got, want) {
		t.Fatalf("stderr = %q, want exactly one line starting %q", got, want)
	}
}

func TestVersionMismatchFailsLoadClearly(t *testing.T) {
	manager := newTestManager(t, nil, "-hello", "old")

	_, err := manager.Load(context.Background(), "a", nil, map[string]string{}, nil)
	if !errors.Is(err, control.ErrVersionMismatch) {
		t.Fatalf("Load error = %v, want ErrVersionMismatch", err)
	}
}

func TestStopUnloadsBeforeTerm(t *testing.T) {
	events := t.TempDir() + "/events"
	manager := newTestManager(t, nil, "-events", events)

	first := mustLoad(t, manager, "a")
	_ = mustLoad(t, manager, "b")

	if err := manager.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}

	if err := first.Wait(); err != nil {
		t.Fatalf("Wait after Stop: %v", err)
	}

	content, _ := os.ReadFile(events)
	lines := strings.Split(strings.TrimSpace(string(content)), "\n")

	// The two unloads may come in either order, but both before the TERM.
	if len(lines) != 4 || lines[0] != "start" || lines[3] != "term" {
		t.Fatalf("events = %q, want start, two unloads, term", lines)
	}

	if _, err := manager.Load(context.Background(), "c", nil, map[string]string{}, nil); !errors.Is(err, ErrStopped) {
		t.Fatalf("Load after Stop = %v, want ErrStopped", err)
	}
}

func TestLogLinesReachTheirPluginsWriter(t *testing.T) {
	manager := newTestManager(t, nil)

	var first, second lockedBuffer

	for id, writer := range map[string]*lockedBuffer{"a": &first, "b": &second} {
		if _, err := manager.Load(context.Background(), id, nil, map[string]string{}, writer); err != nil {
			t.Fatalf("Load(%s): %v", id, err)
		}
	}

	// The fake host logs both lines before it answers the load.
	if !strings.HasPrefix(first.String(), "plugin a\n") || strings.Contains(first.String(), "plugin b") {
		t.Fatalf("first writer = %q", first.String())
	}

	if !strings.HasPrefix(second.String(), "plugin b\n") || strings.Contains(second.String(), "plugin a") {
		t.Fatalf("second writer = %q", second.String())
	}
}

func TestRefusedLoadFailsOnlyThatLoad(t *testing.T) {
	manager := newTestManager(t, nil)

	kept := mustLoad(t, manager, "a")

	var stderr lockedBuffer

	_, err := manager.Load(context.Background(), "refused", nil, map[string]string{}, &stderr)
	if !errors.Is(err, ErrLoadRefused) || !strings.Contains(stderr.String(), "descriptor budget exhausted\n") {
		t.Fatalf("Load error = %v, stderr = %q, want a refusal with its reason written", err, stderr.String())
	}

	// The refusal left no handle behind: the same plugin is asked again, and the
	// host answers again instead of the manager reporting a duplicate.
	_, err = manager.Load(context.Background(), "refused", nil, map[string]string{}, nil)
	if !errors.Is(err, ErrLoadRefused) {
		t.Fatalf("second Load error = %v, want a refusal again", err)
	}

	endGuest(t, kept)
}

func TestLoadOfALoadedPluginIsRefused(t *testing.T) {
	manager := newTestManager(t, nil)

	_ = mustLoad(t, manager, "a")

	if _, err := manager.Load(context.Background(), "a", nil, map[string]string{}, nil); !errors.Is(err, ErrAlreadyLoaded) {
		t.Fatalf("Load error = %v, want ErrAlreadyLoaded", err)
	}
}

func TestOversizedLoadFailsAndLeavesTheHostAlone(t *testing.T) {
	manager := newTestManager(t, nil)

	kept := mustLoad(t, manager, "a")
	huge := map[string]string{"BIG": strings.Repeat("x", 70<<10)}

	_, err := manager.Load(context.Background(), "big", nil, huge, nil)
	if err == nil || !strings.Contains(err.Error(), "payload exceeds") {
		t.Fatalf("Load error = %v, want the size limit named", err)
	}

	// The failed id left no state behind: it loads again, small.
	_ = mustLoad(t, manager, "big")

	endGuest(t, kept)
}

func TestHandleOrdersAfterExitDoNothing(t *testing.T) {
	events := t.TempDir() + "/events"
	manager := newTestManager(t, nil, "-events", events)

	old := mustLoad(t, manager, "a", "exit")

	var exit *ExitError

	if err := old.Wait(); !errors.As(err, &exit) || exit.Code != 5 {
		t.Fatalf("Wait = %v, want exit code 5", err)
	}

	// The same plugin runs again; a late order on the old handle must not reach it.
	fresh := mustLoad(t, manager, "a")

	if old.Terminate() != nil || old.Kill() != nil {
		t.Fatal("orders on an exited handle returned an error")
	}

	endGuest(t, fresh)

	content, _ := os.ReadFile(events)

	if strings.Contains(string(content), "kill") || strings.Count(string(content), "unload a") != 1 {
		t.Fatalf("events = %q, want the one unload of the new copy and no kill", content)
	}
}

func hostEnvironment(t *testing.T, manager *Manager) []string {
	t.Helper()

	var stderr lockedBuffer

	if _, err := manager.Load(context.Background(), "env", nil, map[string]string{}, &stderr); err != nil {
		t.Fatalf("Load: %v", err)
	}

	lines := strings.Split(stderr.String(), "\n")

	var environ []string

	if err := json.Unmarshal([]byte(lines[1]), &environ); err != nil {
		t.Fatalf("host environment line %q: %v", lines[1], err)
	}

	return environ
}

func TestHostMemoryLimitReachesSharedHost(t *testing.T) {
	manager := newTestManager(t, func(cfg *Config) { cfg.HostMemoryLimit = "64MiB" })

	if got := hostEnvironment(t, manager); !contains(got, "GOMEMLIMIT=64MiB") {
		t.Fatalf("host environment = %q, want GOMEMLIMIT=64MiB", got)
	}
}

func TestSharedHostEnvironmentIsBuilt(t *testing.T) {
	t.Setenv("MNDW_DEV_EXEC_SSH", `{"target":"router"}`)
	t.Setenv("MNDWD_FRAMED_OWN_HOST", "1")
	t.Setenv("UNRELATED", "value")

	got := hostEnvironment(t, newTestManager(t, nil))

	if len(got) != 1 || got[0] != "PATH=/test/bin" {
		t.Fatalf("host environment = %q, want only PATH=/test/bin", got)
	}
}

func contains(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}

	return false
}
