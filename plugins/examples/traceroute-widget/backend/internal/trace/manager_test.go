package trace

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

const (
	eventWait = 10 * time.Second
	testWait  = 2 * time.Second
)

func newManagerFixture(t *testing.T, program string, timeout time.Duration) (*Manager, chan any) {
	t.Helper()
	t.Setenv("FAKE_TRACEROUTE_SLEEP", "0.05")
	t.Setenv("FAKE_TRACEROUTE_PID_FILE", filepath.Join(t.TempDir(), "traceroute.pid"))

	if program == "" {
		program = filepath.Join("..", "..", "..", "check", "fake-traceroute.sh")
	}

	manager := NewManager(Config{Program: program, RunTimeout: timeout, TickInterval: 20 * time.Millisecond})
	events := make(chan any, 256)

	t.Cleanup(func() {
		shutdownWithin(t, manager, testWait)
	})

	return manager, events
}

func writeTestScript(t *testing.T, body string) string {
	t.Helper()

	path := filepath.Join(t.TempDir(), "program.sh")

	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body), 0o755); err != nil {
		t.Fatalf("write script: %v", err)
	}

	return path
}

func startRun(t *testing.T, manager *Manager, events chan<- any, request Request) *Run {
	t.Helper()

	run, err := manager.Start(request, func(event any) {
		events <- event
	})
	if err != nil {
		t.Fatalf("Start(%+v): %v", request, err)
	}

	return run
}

func receive[T any](t *testing.T, events <-chan any) (T, []any) {
	t.Helper()

	timer := time.NewTimer(eventWait)

	defer timer.Stop()

	seen := make([]any, 0)

	for {
		select {
		case event := <-events:
			seen = append(seen, event)

			if received, ok := event.(T); ok {
				return received, seen
			}
		case <-timer.C:
			var zero T

			t.Fatalf("timed out waiting for %T", zero)
		}
	}
}

func shutdownWithin(t *testing.T, manager *Manager, deadline time.Duration) {
	t.Helper()

	finished := make(chan struct{})

	go func() {
		manager.Shutdown()
		close(finished)
	}()

	select {
	case <-finished:
	case <-time.After(deadline):
		t.Fatalf("manager did not shut down within %s", deadline)
	}
}

func receiveDoneChannel(t *testing.T, run *Run) {
	t.Helper()

	select {
	case <-run.Done():
	case <-time.After(eventWait):
		t.Fatal("timed out waiting for run.Done")
	}
}

func marshalString(t *testing.T, value any) string {
	t.Helper()

	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}

	return string(encoded)
}

func TestRunStreamsHopsAndCompletes(t *testing.T) {
	manager, events := newManagerFixture(t, "", 5*time.Second)

	startRun(t, manager, events, Request{Host: "slow.test", MaxHops: 30})

	done, seen := receive[Done](t, events)

	if len(seen) == 0 {
		t.Fatal("no events received")
	}

	started, ok := seen[0].(Started)

	if !ok || started != (Started{Host: "slow.test", MaxHops: 30}) {
		t.Fatalf("first event = %#v, want Started{Host: slow.test, MaxHops: 30}", seen[0])
	}

	wantHops := []string{
		`{"ttl":1,"probes":[{"address":"192.168.1.1","rttMs":0.412},{"address":"192.168.1.1","rttMs":0.301}]}`,
		`{"ttl":2,"probes":[{"address":"10.20.0.1","rttMs":1.2},{"timeout":true}]}`,
		`{"ttl":3,"probes":[{"timeout":true},{"timeout":true}]}`,
		`{"ttl":4,"probes":[{"address":"203.0.113.7","rttMs":8.1},{"address":"203.0.113.9","rttMs":8}]}`,
	}
	hopEvents := 0

	for _, event := range seen {
		if _, isHop := event.(Hop); isHop {
			hopEvents++
		}
	}

	if hopEvents != len(wantHops) {
		t.Fatalf("got %d Hop events, want %d", hopEvents, len(wantHops))
	}

	if done.Result.Status != StatusCompleted || len(done.Result.Hops) != 4 {
		t.Fatalf("Done result = %+v, want completed with four hops", done.Result)
	}

	if got, want := marshalString(t, done.Result.Hops), "["+strings.Join(wantHops, ",")+"]"; got != want {
		t.Fatalf("Done hops = %s, want %s", got, want)
	}

	snapshot := manager.Snapshot()

	if snapshot.ActiveRuns != 0 || snapshot.TotalRuns != 1 || snapshot.Last == nil {
		t.Fatalf("Snapshot() = %+v, want zero active, one total, and last result", snapshot)
	}

	if marshalString(t, snapshot.Last) != marshalString(t, done.Result) {
		t.Fatalf("Snapshot last = %s, want %s", marshalString(t, snapshot.Last), marshalString(t, done.Result))
	}

	select {
	case event := <-events:
		t.Fatalf("event after Done: %#v", event)
	case <-time.After(100 * time.Millisecond):
	}
}

func TestProgramArguments(t *testing.T) {
	argsFile := filepath.Join(t.TempDir(), "args.txt")

	t.Setenv("ARGS_FILE", argsFile)

	program := writeTestScript(t, `printf '%s' "$*" > "$ARGS_FILE"`)
	manager, events := newManagerFixture(t, program, 5*time.Second)

	startRun(t, manager, events, Request{Host: "example.com", MaxHops: 7})

	done, _ := receive[Done](t, events)

	if done.Result.Status != StatusCompleted {
		t.Fatalf("status = %q, want completed", done.Result.Status)
	}

	args, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatalf("read args: %v", err)
	}

	if string(args) != "-n -q 2 -w 1 -m 7 example.com" {
		t.Fatalf("arguments = %q", args)
	}
}

func TestTicksAndStop(t *testing.T) {
	manager, events := newManagerFixture(t, "", 5*time.Second)

	type doneObservation struct {
		runClosed bool
		snapshot  Snapshot
	}

	doneOrder := make(chan doneObservation, 1)
	var run *Run
	var err error
	run, err = manager.Start(Request{Host: "hang.test", MaxHops: 30}, func(event any) {
		events <- event

		if _, ok := event.(Done); ok {
			closed := false

			select {
			case <-run.Done():
				closed = true
			default:
			}

			doneOrder <- doneObservation{runClosed: closed, snapshot: manager.Snapshot()}
		}
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	var previous time.Duration
	ticks := 0

	for ticks < 2 {
		tick, _ := receive[Tick](t, events)

		if tick.Elapsed <= previous {
			t.Fatalf("tick elapsed %s after %s", tick.Elapsed, previous)
		}

		previous = tick.Elapsed
		ticks++
	}

	run.Stop()

	done, _ := receive[Done](t, events)

	if done.Result.Status != StatusStopped || len(done.Result.Hops) != 1 {
		t.Fatalf("Done result = %+v, want stopped with one hop", done.Result)
	}

	var observation doneObservation

	select {
	case observation = <-doneOrder:
	case <-time.After(eventWait):
		t.Fatal("timed out waiting for Done emit observation")
	}

	if !observation.runClosed {
		t.Fatal("run.Done was open when Done reached emit")
	}

	if snapshot := observation.snapshot; snapshot.ActiveRuns != 0 || snapshot.Last == nil || snapshot.Last.Status != StatusStopped {
		t.Fatalf("Snapshot() in Done emit = %+v, want stopped result and no active runs", snapshot)
	}

	run.Stop()

	pidPath := os.Getenv("FAKE_TRACEROUTE_PID_FILE")
	pidBytes, err := os.ReadFile(pidPath)
	if err != nil {
		t.Fatalf("read pid: %v", err)
	}

	pid, err := strconv.Atoi(strings.TrimSpace(string(pidBytes)))
	if err != nil {
		t.Fatalf("parse pid: %v", err)
	}

	if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("process %d still exists or could not be checked: %v", pid, err)
	}
}

func TestRunTimeout(t *testing.T) {
	manager, events := newManagerFixture(t, "", 100*time.Millisecond)

	startRun(t, manager, events, Request{Host: "hang.test", MaxHops: 30})

	done, _ := receive[Done](t, events)

	if done.Result.Status != StatusTimeout {
		t.Fatalf("status = %q, want timeout", done.Result.Status)
	}
}

func TestFailedCarriesLastStderrLine(t *testing.T) {
	manager, events := newManagerFixture(t, "", 5*time.Second)

	startRun(t, manager, events, Request{Host: "fail.test", MaxHops: 30})

	done, _ := receive[Done](t, events)

	if done.Result.Status != StatusFailed || done.Result.Message != "traceroute: bad address 'fail.test'" {
		t.Fatalf("result = %+v", done.Result)
	}
}

func TestFailedWithoutStderrReportsExitCode(t *testing.T) {
	manager, events := newManagerFixture(t, writeTestScript(t, "exit 3"), 5*time.Second)

	startRun(t, manager, events, Request{Host: "example.com", MaxHops: 1})

	done, _ := receive[Done](t, events)

	if done.Result.Status != StatusFailed || done.Result.Message != "exit code 3" {
		t.Fatalf("result = %+v", done.Result)
	}
}

func TestSignalDeathReportsShellExitCode(t *testing.T) {
	manager, events := newManagerFixture(t, writeTestScript(t, "kill -KILL $$"), 5*time.Second)

	startRun(t, manager, events, Request{Host: "example.com", MaxHops: 1})

	done, _ := receive[Done](t, events)

	if done.Result.Status != StatusFailed || done.Result.Message != "exit code 137" {
		t.Fatalf("result = %+v, want failed with exit code 137", done.Result)
	}
}

func TestStderrTailWithoutNewlineIsTheMessage(t *testing.T) {
	manager, events := newManagerFixture(t, writeTestScript(t, `printf 'boom' >&2; exit 1`), 5*time.Second)

	startRun(t, manager, events, Request{Host: "example.com", MaxHops: 1})

	done, _ := receive[Done](t, events)

	if done.Result.Status != StatusFailed || done.Result.Message != "boom" {
		t.Fatalf("result = %+v", done.Result)
	}
}

func TestStderrMessageIsCut(t *testing.T) {
	message := "a" + strings.Repeat("é", 300)
	program := writeTestScript(t, fmt.Sprintf("printf '%%s' '%s' >&2; exit 1", message))
	manager, events := newManagerFixture(t, program, 5*time.Second)

	startRun(t, manager, events, Request{Host: "example.com", MaxHops: 1})

	done, _ := receive[Done](t, events)

	if want := "a" + strings.Repeat("é", 99); done.Result.Message != want {
		t.Fatalf("message = %q, want %q", done.Result.Message, want)
	}
}

func TestOverlongLineIsSkipped(t *testing.T) {
	program := writeTestScript(t, `awk 'BEGIN { for (i = 0; i < 200000; i++) printf "x"; printf "\n" }'
printf ' 1  10.0.0.1  1.0 ms\n'
awk 'BEGIN { for (i = 0; i < 200000; i++) printf "y" }' >&2
exit 1`)
	manager, events := newManagerFixture(t, program, 5*time.Second)

	startRun(t, manager, events, Request{Host: "example.com", MaxHops: 1})

	done, _ := receive[Done](t, events)

	if done.Result.Status != StatusFailed || len(done.Result.Hops) != 1 || done.Result.Message != strings.Repeat("y", 200) {
		t.Fatalf("result = %+v, want failed with one hop and capped stderr prefix", done.Result)
	}

}

func TestLineWithoutNewlineIsNotParsed(t *testing.T) {
	manager, events := newManagerFixture(t, writeTestScript(t, `printf ' 1  10.0.0.1  1.0 ms'`), 5*time.Second)

	startRun(t, manager, events, Request{Host: "example.com", MaxHops: 1})

	done, _ := receive[Done](t, events)

	if done.Result.Status != StatusCompleted || len(done.Result.Hops) != 0 {
		t.Fatalf("result = %+v, want completed with no hops", done.Result)
	}

	if got := marshalString(t, done.Result); !strings.Contains(got, `"hops":[]`) {
		t.Fatalf("empty hops did not marshal as an array: %s", got)
	}
}

func TestMessageOnlyWhenFailed(t *testing.T) {
	program := writeTestScript(t, `printf 'warning\n' >&2
printf ' 1  10.0.0.1  1.0 ms\n'
exit 0`)
	manager, events := newManagerFixture(t, program, 5*time.Second)

	startRun(t, manager, events, Request{Host: "example.com", MaxHops: 1})

	completed, _ := receive[Done](t, events)

	if completed.Result.Status != StatusCompleted || completed.Result.Message != "" {
		t.Fatalf("completed result = %+v", completed.Result)
	}

	if strings.Contains(marshalString(t, completed.Result), `"message"`) {
		t.Fatalf("successful result contains a message: %s", marshalString(t, completed.Result))
	}

	stoppingManager, stoppingEvents := newManagerFixture(t, "", 5*time.Second)
	run := startRun(t, stoppingManager, stoppingEvents, Request{Host: "hang.test", MaxHops: 30})

	_, _ = receive[Hop](t, stoppingEvents)

	run.Stop()

	stopped, _ := receive[Done](t, stoppingEvents)

	if stopped.Result.Status != StatusStopped || stopped.Result.Message != "" {
		t.Fatalf("stopped result = %+v", stopped.Result)
	}
}

func killChildOnCleanup(t *testing.T) {
	t.Helper()

	path := filepath.Join(t.TempDir(), "child.pid")

	t.Setenv("CHILD_PID_FILE", path)
	t.Cleanup(func() {
		contents, err := os.ReadFile(path)
		if err != nil {
			return
		}

		pid, err := strconv.Atoi(strings.TrimSpace(string(contents)))
		if err == nil {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})

}

func TestDescendantHoldingThePipeDoesNotBlockStop(t *testing.T) {
	killChildOnCleanup(t)

	program := writeTestScript(t, `sleep 5 & child=$!
printf '%s\n' "$child" > "$CHILD_PID_FILE"
printf ' 1  10.0.0.1  1.0 ms\n'
wait`)
	manager, events := newManagerFixture(t, program, 5*time.Second)
	run := startRun(t, manager, events, Request{Host: "example.com", MaxHops: 1})

	_, _ = receive[Hop](t, events)

	stoppedAt := time.Now()

	run.Stop()

	done, _ := receive[Done](t, events)

	if elapsed := time.Since(stoppedAt); elapsed >= testWait || done.Result.Status != StatusStopped {
		t.Fatalf("stop took %s with result %+v", elapsed, done.Result)
	}

	shutdownWithin(t, manager, time.Second)
}

func TestDescendantHoldingThePipeDoesNotBlockExit(t *testing.T) {
	killChildOnCleanup(t)

	program := writeTestScript(t, `sleep 5 & child=$!
printf '%s\n' "$child" > "$CHILD_PID_FILE"
printf ' 1  10.0.0.1  1.0 ms\n'
exit 0`)
	manager, events := newManagerFixture(t, program, 5*time.Second)

	startRun(t, manager, events, Request{Host: "example.com", MaxHops: 1})

	_, _ = receive[Hop](t, events)
	startedAt := time.Now()

	done, _ := receive[Done](t, events)

	if elapsed := time.Since(startedAt); elapsed >= testWait || done.Result.Status != StatusCompleted || len(done.Result.Hops) != 1 {
		t.Fatalf("exit took %s with result %+v", elapsed, done.Result)
	}
}

func TestThirdStartIsBusy(t *testing.T) {
	manager, events := newManagerFixture(t, "", 5*time.Second)
	first := startRun(t, manager, events, Request{Host: "hang.test", MaxHops: 1})
	second := startRun(t, manager, events, Request{Host: "hang.test", MaxHops: 1})

	if _, err := manager.Start(Request{Host: "hang.test", MaxHops: 1}, func(any) {}); !errors.Is(err, ErrBusy) {
		t.Fatalf("third Start error = %v, want ErrBusy", err)
	}

	if got := manager.Snapshot().ActiveRuns; got != 2 {
		t.Fatalf("ActiveRuns = %d, want 2", got)
	}

	first.Stop()
	receiveDoneChannel(t, first)

	third := startRun(t, manager, events, Request{Host: "hang.test", MaxHops: 1})

	second.Stop()
	third.Stop()
	receiveDoneChannel(t, second)
	receiveDoneChannel(t, third)
}

func TestConcurrentStartsTakeTwoSlots(t *testing.T) {
	manager, events := newManagerFixture(t, "", 5*time.Second)

	type startResult struct {
		run *Run
		err error
	}

	results := make(chan startResult, 10)

	for range 10 {
		go func() {
			run, err := manager.Start(Request{Host: "hang.test", MaxHops: 1}, func(event any) {
				events <- event
			})
			results <- startResult{run: run, err: err}
		}()
	}

	runs := make([]*Run, 0, 2)
	busy := 0

	for range 10 {
		result := <-results

		if result.err == nil {
			runs = append(runs, result.run)
		} else if errors.Is(result.err, ErrBusy) {
			busy++
		} else {
			t.Errorf("Start error = %v, want nil or ErrBusy", result.err)
		}
	}

	if len(runs) != 2 || busy != 8 || manager.Snapshot().ActiveRuns != 2 {
		t.Fatalf("successful=%d busy=%d snapshot=%+v, want 2, 8, active 2", len(runs), busy, manager.Snapshot())
	}

	for _, run := range runs {
		run.Stop()
	}

	for _, run := range runs {
		receiveDoneChannel(t, run)
	}
}

func TestMissingProgramFreesSlot(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing")
	nonExecutable := filepath.Join(t.TempDir(), "not-executable")

	if err := os.WriteFile(nonExecutable, []byte("#!/bin/sh\nexit 0\n"), 0o644); err != nil {
		t.Fatalf("write non-executable file: %v", err)
	}

	for _, program := range []string{missing, nonExecutable} {
		t.Run(filepath.Base(program), func(t *testing.T) {
			manager, events := newManagerFixture(t, program, 5*time.Second)

			for attempt := 0; attempt < 3; attempt++ {
				if _, err := manager.Start(Request{Host: "example.com", MaxHops: 1}, func(event any) {
					events <- event
				}); !errors.Is(err, ErrMissingTool) {
					t.Fatalf("Start attempt %d error = %v, want ErrMissingTool", attempt+1, err)
				}
			}

			if snapshot := manager.Snapshot(); snapshot.ActiveRuns != 0 || snapshot.TotalRuns != 0 || snapshot.Last != nil {
				t.Fatalf("Snapshot() = %+v, want {0, 0, nil}", snapshot)
			}
		})
	}
}

func TestShutdownKillsRunsAndRefusesStarts(t *testing.T) {
	manager, events := newManagerFixture(t, "", 5*time.Second)

	startRun(t, manager, events, Request{Host: "hang.test", MaxHops: 1})
	startRun(t, manager, events, Request{Host: "hang.test", MaxHops: 1})
	shutdownWithin(t, manager, time.Second)

	statuses := make([]string, 0, 2)

	for len(statuses) < 2 {
		done, _ := receive[Done](t, events)
		statuses = append(statuses, done.Result.Status)
	}

	for _, status := range statuses {
		if status != StatusStopped {
			t.Fatalf("Done status = %q, want stopped", status)
		}
	}

	if _, err := manager.Start(Request{Host: "hang.test", MaxHops: 1}, func(any) {}); !errors.Is(err, ErrBusy) {
		t.Fatalf("Start after Shutdown error = %v, want ErrBusy", err)
	}
}
