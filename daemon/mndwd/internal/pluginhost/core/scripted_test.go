package core

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/testhost"
)

func TestLateStartAnswer(t *testing.T) {
	directory := t.TempDir()

	writeCoreScenario(t, directory, `{"program":"slow","startDelayMs":60,"output":[]}`)

	clock := testhost.NewClock()
	processRunner, err := runner.NewScripted(directory, clock)
	if err != nil {
		t.Fatalf("NewScripted: %v", err)
	}

	requestCtx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)

	defer cancel()

	host := newCaptureHost(Config{Clock: clock, ProcessRunner: processRunner, ProcessStopGrace: 10 * time.Millisecond})
	host.events = make(chan internalEvent, 16)

	host.requestMu.Lock()

	host.requests = map[Handle]requestState{
		1: {requestCtx: requestCtx, response: make(chan Response, 1)},
	}

	host.requestMu.Unlock()

	defer host.stopProcesses(100 * time.Millisecond)

	answer := make(chan bool, 1)
	startErr := make(chan error, 1)

	go func() {
		if _, err := host.StartProcess(ProcessSpec{Path: "slow"}); err != nil {
			startErr <- err

			return
		}

		answer <- host.Respond(1, Response{Status: 200})
	}()

	select {
	case <-requestCtx.Done():
	case <-time.After(time.Second):
		t.Fatal("request did not reach its real-clock deadline")
	}

	select {
	case err := <-startErr:
		t.Fatalf("StartProcess: %v", err)
	case accepted := <-answer:
		if accepted {
			t.Fatal("late process start answer was accepted after the request deadline")
		}
	case <-time.After(time.Second):
		t.Fatal("late start answer did not finish before the deadline")
	}
}

func TestStepOverTimeoutGivesTimeoutNotAKill(t *testing.T) {
	directory := t.TempDir()

	writeCoreScenario(t, directory, `{"program":"monitor","output":[]}`)

	clock := testhost.NewClock()
	processRunner, err := runner.NewScripted(directory, clock)
	if err != nil {
		t.Fatalf("NewScripted: %v", err)
	}

	host := newCaptureHost(Config{Clock: clock, ProcessRunner: processRunner, ProcessStopGrace: time.Second})
	host.events = make(chan internalEvent, 16)
	handle, err := host.StartProcess(ProcessSpec{Path: "monitor", Timeout: 90 * time.Second})
	if err != nil {
		t.Fatalf("StartProcess: %v", err)
	}

	if !host.Wait(handle) {
		t.Fatal("Wait refused the live scripted process")
	}

	defer host.stopProcesses(100 * time.Millisecond)

	if err := clock.Step(90 * time.Second); err != nil {
		t.Fatalf("Step: %v", err)
	}

	deadline := time.NewTimer(time.Second)

	defer deadline.Stop()

	for {
		select {
		case event := <-host.events:
			if event.kind != internalProcessExited {
				continue
			}

			if event.exit.reason != ProcessReasonTimeout || event.exit.signal != 15 {
				t.Fatalf("process exit = %#v, want timeout after TERM signal 15", event.exit)
			}

			return
		case <-deadline.C:
			t.Fatal("90-second process timeout did not fire after fake time stepped forward")
		}
	}
}

func TestCaptureTimeoutUsesFakeClock(t *testing.T) {
	directory := t.TempDir()

	writeCoreScenario(t, directory, `{"program":"capture","output":[]}`)

	clock := testhost.NewClock()
	processRunner, err := runner.NewScripted(directory, clock)
	if err != nil {
		t.Fatalf("NewScripted: %v", err)
	}

	startedRunner := &startNotifyingRunner{Runner: processRunner, started: make(chan struct{})}
	host := newCaptureHost(Config{Clock: clock, ProcessRunner: startedRunner, ProcessStopGrace: 10 * time.Millisecond})
	result := make(chan error, 1)

	go func() {
		_, err := host.Capture(context.Background(), CaptureSpec{
			ProcessSpec: ProcessSpec{Path: "capture"},
			Timeout:     90 * time.Second,
		})
		result <- err
	}()

	select {
	case <-startedRunner.started:
	case <-time.After(time.Second):
		t.Fatal("capture process did not start before the deadline")
	}

	if err := clock.Step(90 * time.Second); err != nil {
		t.Fatalf("Step: %v", err)
	}

	select {
	case err := <-result:
		if !isProcessError(err, ErrorTimeout) {
			t.Fatalf("Capture error = %v, want timeout", err)
		}
	case <-time.After(time.Second):
		t.Fatal("90-second capture timeout did not fire after fake time stepped forward")
	}
}

type startNotifyingRunner struct {
	runner.Runner
	started chan struct{}
}

func (notifier *startNotifyingRunner) Start(program runner.Program) (runner.Process, error) {
	process, err := notifier.Runner.Start(program)
	if err == nil {
		close(notifier.started)
	}

	return process, err
}

func writeCoreScenario(t *testing.T, directory, contents string) {
	t.Helper()

	if err := os.WriteFile(filepath.Join(directory, "scenario.json"), []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
}
