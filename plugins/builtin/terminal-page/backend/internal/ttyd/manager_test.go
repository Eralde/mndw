package ttyd

import (
	"bytes"
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeTimer struct {
	clock    *fakeClock
	duration time.Duration
	callback func()
	stopped  bool
	fired    bool
}

func (timer *fakeTimer) Stop() bool {
	timer.clock.mu.Lock()

	defer timer.clock.mu.Unlock()

	if timer.stopped || timer.fired {
		return false
	}

	timer.stopped = true

	return true
}

type fakeClock struct {
	mu     sync.Mutex
	timers []*fakeTimer
}

func (clock *fakeClock) AfterFunc(duration time.Duration, callback func()) Timer {
	clock.mu.Lock()

	defer clock.mu.Unlock()

	timer := &fakeTimer{clock: clock, duration: duration, callback: callback}
	clock.timers = append(clock.timers, timer)

	return timer
}

// fire runs the first pending timer with the requested duration and reports
// whether one was found.
func (clock *fakeClock) fire(duration time.Duration) bool {
	clock.mu.Lock()

	var target *fakeTimer

	for _, timer := range clock.timers {
		if !timer.stopped && !timer.fired && timer.duration == duration {
			target = timer

			break
		}
	}

	if target == nil {
		clock.mu.Unlock()

		return false
	}

	target.fired = true

	clock.mu.Unlock()

	target.callback()

	return true
}

// fireStale invokes a timer callback even though Stop already replaced it.
func (clock *fakeClock) fireStale(timer *fakeTimer) {
	clock.mu.Lock()

	timer.fired = true

	clock.mu.Unlock()

	timer.callback()
}

func (clock *fakeClock) last() *fakeTimer {
	clock.mu.Lock()

	defer clock.mu.Unlock()

	if len(clock.timers) == 0 {
		return nil
	}

	return clock.timers[len(clock.timers)-1]
}

func (clock *fakeClock) pending(duration time.Duration) int {
	clock.mu.Lock()

	defer clock.mu.Unlock()

	count := 0

	for _, timer := range clock.timers {
		if !timer.stopped && !timer.fired && timer.duration == duration {
			count++
		}
	}

	return count
}

func newTestManager(t *testing.T) (*Manager, *fakeClock) {
	t.Helper()

	return newManagerWithScript(t, "trap 'exit 0' TERM\nwhile true; do sleep 1; done\n")
}

func TestParseConsoleAcceptsLegacyAliasAndRejectsUnknown(t *testing.T) {
	for input, want := range map[string]Console{
		"":        ConsoleNDMC,
		"ndmc":    ConsoleNDMC,
		"router":  ConsoleNDMC,
		"entware": ConsoleEntware,
	} {
		got, ok := ParseConsole(input)

		if !ok || got != want {
			t.Fatalf("ParseConsole(%q) = (%q, %v), want (%q, true)", input, got, ok, want)
		}
	}

	if _, ok := ParseConsole("serial"); ok {
		t.Fatal("ParseConsole(serial) accepted an unknown console")
	}
}

func TestManagerStartsConsolesIndependently(t *testing.T) {
	manager, _ := newTestManager(t)
	ctx := context.Background()

	if err := manager.Start(ctx, ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	if err := manager.Start(ctx, ConsoleEntware); err != nil {
		t.Fatal(err)
	}

	if !manager.Running(ConsoleNDMC) {
		t.Fatal("starting entware stopped ndmc")
	}

	if !manager.Running(ConsoleEntware) {
		t.Fatal("entware is not running")
	}
}

func TestManagerStopsSpawnedConsoleWithoutConnectionsAfterSpawnTimeout(t *testing.T) {
	manager, clock := newTestManager(t)

	if err := manager.Start(context.Background(), ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	if clock.pending(SpawnIdleTimeout) != 1 {
		t.Fatalf("pending spawn timers = %d, want 1", clock.pending(SpawnIdleTimeout))
	}

	if !clock.fire(SpawnIdleTimeout) {
		t.Fatal("spawn idle timer did not fire")
	}

	if manager.Running(ConsoleNDMC) {
		t.Fatal("ttyd still running after spawn idle timeout")
	}
}

func TestManagerIgnoresReplacedTimerCallback(t *testing.T) {
	manager, clock := newTestManager(t)
	ctx := context.Background()

	if err := manager.Start(ctx, ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	stale := clock.last()

	if stale == nil {
		t.Fatal("Start() did not schedule a timer")
	}

	if err := manager.Start(ctx, ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	if clock.pending(SpawnIdleTimeout) != 1 {
		t.Fatalf("pending spawn timers = %d, want 1", clock.pending(SpawnIdleTimeout))
	}

	clock.fireStale(stale)

	if !manager.Running(ConsoleNDMC) {
		t.Fatal("stale timer callback stopped a freshly spawned console")
	}

	if clock.pending(SpawnIdleTimeout) != 1 {
		t.Fatalf("replaced timer was orphaned: pending spawn timers = %d, want 1", clock.pending(SpawnIdleTimeout))
	}
}

func TestManagerStopsConsoleAfterGracePeriodWhenLastConnectionCloses(t *testing.T) {
	manager, clock := newTestManager(t)

	if err := manager.Start(context.Background(), ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	if !manager.Acquire(ConsoleNDMC) {
		t.Fatal("Acquire() = false, want true")
	}

	manager.Release(ConsoleNDMC)

	if clock.pending(GracePeriod) != 1 {
		t.Fatalf("pending grace timers = %d, want 1", clock.pending(GracePeriod))
	}

	if !clock.fire(GracePeriod) {
		t.Fatal("grace timer did not fire")
	}

	if manager.Running(ConsoleNDMC) {
		t.Fatal("ttyd still running after grace period")
	}
}

func TestManagerNewConnectionCancelsGraceStop(t *testing.T) {
	manager, clock := newTestManager(t)

	if err := manager.Start(context.Background(), ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	if !manager.Acquire(ConsoleNDMC) {
		t.Fatal("first Acquire() = false, want true")
	}

	manager.Release(ConsoleNDMC)

	if !manager.Acquire(ConsoleNDMC) {
		t.Fatal("second Acquire() = false, want true")
	}

	if clock.fire(GracePeriod) {
		t.Fatal("stopped timer fired after a new connection arrived")
	}

	if !manager.Running(ConsoleNDMC) {
		t.Fatal("ttyd stopped even though a new connection arrived")
	}
}

func TestManagerKeepsConsoleRunningWhileAnotherConnectionRemains(t *testing.T) {
	manager, clock := newTestManager(t)

	if err := manager.Start(context.Background(), ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	if !manager.Acquire(ConsoleNDMC) || !manager.Acquire(ConsoleNDMC) {
		t.Fatal("Acquire() = false, want true")
	}

	manager.Release(ConsoleNDMC)

	if clock.pending(GracePeriod) != 0 {
		t.Fatalf("pending grace timers = %d, want 0 while one connection remains", clock.pending(GracePeriod))
	}

	if !manager.Running(ConsoleNDMC) {
		t.Fatal("ttyd stopped while one connection remained")
	}

	manager.Release(ConsoleNDMC)

	if clock.pending(GracePeriod) != 1 {
		t.Fatalf("pending grace timers = %d, want 1 after last release", clock.pending(GracePeriod))
	}
}

func TestManagerStopIfIdleLeavesActiveConsoleRunning(t *testing.T) {
	manager, clock := newTestManager(t)

	if err := manager.Start(context.Background(), ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	if !manager.Acquire(ConsoleNDMC) {
		t.Fatal("Acquire() = false, want true")
	}

	if manager.StopIfIdle(ConsoleNDMC) {
		t.Fatal("StopIfIdle() stopped a console with a live connection")
	}

	if !manager.Running(ConsoleNDMC) {
		t.Fatal("ttyd stopped while a connection was live")
	}

	manager.Release(ConsoleNDMC)

	if !manager.StopIfIdle(ConsoleNDMC) {
		t.Fatal("StopIfIdle() = false for an idle console")
	}

	if manager.Running(ConsoleNDMC) {
		t.Fatal("ttyd still running after StopIfIdle()")
	}

	if clock.pending(GracePeriod) != 0 {
		t.Fatalf("pending grace timers = %d, want 0 after an explicit idle stop", clock.pending(GracePeriod))
	}
}

func TestManagerShutdownStopsAllConsoles(t *testing.T) {
	manager, _ := newTestManager(t)
	ctx := context.Background()

	if err := manager.Start(ctx, ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	if err := manager.Start(ctx, ConsoleEntware); err != nil {
		t.Fatal(err)
	}

	if !manager.Acquire(ConsoleNDMC) {
		t.Fatal("Acquire() = false, want true")
	}

	if err := manager.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}

	if manager.Running(ConsoleNDMC) || manager.Running(ConsoleEntware) {
		t.Fatal("Shutdown() left a console running")
	}

	if manager.Acquire(ConsoleNDMC) {
		t.Fatal("Acquire() succeeded after Shutdown()")
	}

	if err := manager.Start(ctx, ConsoleNDMC); err != errManagerClosed {
		t.Fatalf("Start() after Shutdown() error = %v, want %v", err, errManagerClosed)
	}
}

func TestManagerShutdownReturnsWhenAnExistingStopStalls(t *testing.T) {
	manager := NewManager(func(string) string { return "" }, shortSocketDir(t))
	manager.consoles[ConsoleNDMC] = &consoleState{
		process:  New(func(string) string { return "" }, ConsoleNDMC, manager.SocketPath(ConsoleNDMC)),
		stopping: make(chan struct{}),
	}

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)

	defer cancel()

	started := time.Now()
	err := manager.Shutdown(ctx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Shutdown() error = %v, want context deadline", err)
	}

	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("Shutdown() took %s, want it to return within the 50ms context deadline", elapsed)
	}
}

func TestManagerSocketPathsMatchConsoles(t *testing.T) {
	dir := t.TempDir()
	manager := NewManager(func(string) string { return "" }, dir)

	if got, want := manager.SocketPath(ConsoleNDMC), filepath.Join(dir, "ttyd-ndmc.sock"); got != want {
		t.Fatalf("ndmc socket path = %q, want %q", got, want)
	}

	if got, want := manager.SocketPath(ConsoleEntware), filepath.Join(dir, "ttyd-entware.sock"); got != want {
		t.Fatalf("entware socket path = %q, want %q", got, want)
	}
}

func TestWaitReadySucceedsWhenOwnProcessListens(t *testing.T) {
	manager, _ := newTestManager(t)

	if err := manager.Start(context.Background(), ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	listener, err := net.Listen("unix", manager.SocketPath(ConsoleNDMC))
	if err != nil {
		t.Fatal(err)
	}

	defer func() { _ = listener.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	if err := manager.WaitReady(ctx, ConsoleNDMC); err != nil {
		t.Fatalf("WaitReady() error = %v", err)
	}

	info, err := os.Stat(manager.SocketPath(ConsoleNDMC))
	if err != nil {
		t.Fatal(err)
	}

	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("socket mode = %04o, want 0600", got)
	}
}

func TestWaitReadyReportsExitWithStderr(t *testing.T) {
	manager, _ := newManagerWithScript(t, "echo 'lws: bind failed' >&2; exit 1\n")

	if err := manager.Start(context.Background(), ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)

	defer cancel()

	started := time.Now()
	err := manager.WaitReady(ctx, ConsoleNDMC)
	var exitErr *ExitError

	if !errors.As(err, &exitErr) {
		t.Fatalf("WaitReady() error = %v, want *ExitError", err)
	}

	if !strings.Contains(exitErr.Stderr, "lws: bind failed") {
		t.Fatalf("ExitError.Stderr = %q, want binding error", exitErr.Stderr)
	}

	if elapsed := time.Since(started); elapsed >= time.Second {
		t.Fatalf("WaitReady() took %s, want under 1s", elapsed)
	}
}

func TestWaitReadyIgnoresSocketAfterOwnProcessExited(t *testing.T) {
	manager, _ := newManagerWithScript(t, "exit 0\n")

	if err := manager.Start(context.Background(), ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	state := manager.consoles[ConsoleNDMC]

	waitForProcessExit(t, state.process, 2*time.Second)

	listener, err := net.Listen("unix", manager.SocketPath(ConsoleNDMC))
	if err != nil {
		t.Fatal(err)
	}

	defer func() { _ = listener.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	err = manager.WaitReady(ctx, ConsoleNDMC)
	var exitErr *ExitError

	if !errors.As(err, &exitErr) {
		t.Fatalf("WaitReady() error = %v, want *ExitError despite foreign listener", err)
	}
}

func TestWaitReadyAfterStopIsNotExitError(t *testing.T) {
	manager, _ := newTestManager(t)

	if err := manager.Start(context.Background(), ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	if !manager.StopIfIdle(ConsoleNDMC) {
		t.Fatal("StopIfIdle() = false, want true")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)

	defer cancel()

	startedAt := time.Now()
	err := manager.WaitReady(ctx, ConsoleNDMC)
	elapsed := time.Since(startedAt)
	var exitErr *ExitError

	if !errors.Is(err, ErrNotReady) || errors.As(err, &exitErr) {
		t.Fatalf("WaitReady() error = %v, want ErrNotReady and not *ExitError", err)
	}

	if elapsed >= 250*time.Millisecond {
		t.Fatalf("WaitReady() returned after %s, want under 250 ms", elapsed)
	}
}

func TestWaitReadyTimesOutWhileProcessRuns(t *testing.T) {
	manager, _ := newTestManager(t)

	if err := manager.Start(context.Background(), ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)

	defer cancel()

	err := manager.WaitReady(ctx, ConsoleNDMC)
	if !errors.Is(err, ErrNotReady) {
		t.Fatalf("WaitReady() error = %v, want ErrNotReady", err)
	}

	if !manager.Running(ConsoleNDMC) {
		t.Fatal("process stopped after WaitReady timeout")
	}
}

func newManagerWithScript(t *testing.T, scriptBody string) (*Manager, *fakeClock) {
	t.Helper()

	return newManagerWithOptions(t, scriptBody, ManagerOptions{})
}

func newManagerWithOptions(t *testing.T, scriptBody string, options ManagerOptions) (*Manager, *fakeClock) {
	t.Helper()

	bin := filepath.Join(t.TempDir(), "ttyd")

	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+scriptBody), 0o755); err != nil {
		t.Fatal(err)
	}

	clock := &fakeClock{}
	options.AfterFunc = clock.AfterFunc
	manager := NewManager(func(name string) string {
		if name == "MNDW_TTYD_BIN" {
			return bin
		}

		return ""
	}, shortSocketDir(t), options)

	t.Cleanup(func() { _ = manager.Shutdown(context.Background()) })

	return manager, clock
}

func TestConsolesShareOneForwardBudget(t *testing.T) {
	var out bytes.Buffer

	wall := &fakeNow{current: time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)}
	manager, _ := newManagerWithOptions(t, "for i in 1 2 3 4 5; do echo \"ttyd line $i\" >&2; done\nexit 1\n",
		ManagerOptions{Log: &out, Now: wall.now})

	exitAndWait := func(console Console) {
		t.Helper()

		if err := manager.Start(context.Background(), console); err != nil {
			t.Fatal(err)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

		defer cancel()

		var exitErr *ExitError

		if err := manager.WaitReady(ctx, console); !errors.As(err, &exitErr) {
			t.Fatalf("WaitReady(%s) error = %v, want *ExitError", console, err)
		}
	}

	exitAndWait(ConsoleNDMC)
	exitAndWait(ConsoleEntware)

	if got := outputLines(&out); len(got) != 8 {
		t.Fatalf("forwarded %d lines %q, want 8 for both consoles together", len(got), got)
	}

	wall.current = wall.current.Add(10 * time.Minute)

	exitAndWait(ConsoleNDMC)

	got := outputLines(&out)

	if len(got) != 8+1+5 || got[8] != "ttyd: 2 lines not shown" || got[9] != "ttyd: ttyd line 1" {
		t.Fatalf("lines after the window = %q", got[8:])
	}
}

func TestForwardsAnUnterminatedLastLineWhenTtydExits(t *testing.T) {
	var out bytes.Buffer

	manager, _ := newManagerWithOptions(t, "printf 'fatal: no newline' >&2\nexit 1\n", ManagerOptions{Log: &out})

	if err := manager.Start(context.Background(), ConsoleNDMC); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	var exitErr *ExitError

	if err := manager.WaitReady(ctx, ConsoleNDMC); !errors.As(err, &exitErr) {
		t.Fatalf("WaitReady() error = %v, want *ExitError", err)
	}

	if got := outputLines(&out); len(got) != 1 || got[0] != "ttyd: fatal: no newline" {
		t.Fatalf("lines = %q, want the unterminated line forwarded", got)
	}
}
