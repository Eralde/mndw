package core

import (
	"context"
	"errors"
	"os/exec"
	"strconv"
	"testing"
	"time"
)

func TestConnectionScopeEndStopsItsProcess(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	scope := NewScope()
	harness := startProcessHarness(t, ProcessSpec{Path: "sh", Args: []string{"-c", "exec sleep 30"}, Scope: scope}, Config{
		ProcessStopGrace: 20 * time.Millisecond,
		PipeIdleLimit:    40 * time.Millisecond,
	}, nil, nil)

	defer harness.stop()

	scope.End()

	waitContext, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)

	defer cancel()

	if err := scope.Wait(waitContext); err != nil {
		t.Fatalf("connection scope did not stop its process within the bound: %v", err)
	}

	for {
		event := nextProcessEvent(t, harness.events)

		if event.Kind == EventProcessExited {
			if event.Signal == 0 {
				t.Fatalf("process exit = %#v, want a termination signal", event)
			}

			break
		}
	}
}

func TestStopSendsTermThenKillToGroup(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	command := `trap '' TERM; sh -c 'trap "" TERM; exec sleep 30' & child=$!; echo "$child"; wait`
	harness := startProcessHarness(t, ProcessSpec{Path: "sh", Args: []string{"-c", command}}, Config{
		ProcessStopGrace: 30 * time.Millisecond,
		PipeIdleLimit:    40 * time.Millisecond,
	}, func(host *Host, handle Handle) {
		if !host.ReadLine(handle) {
			t.Error("ReadLine refused the child pid")
		}
	}, nil)

	defer harness.stop()

	line := nextProcessEvent(t, harness.events)

	if line.Kind != EventProcessLine {
		t.Fatalf("first process event = %#v, want child pid line", line)
	}

	childPID, err := strconv.Atoi(line.Line)
	if err != nil {
		t.Fatalf("child pid line %q: %v", line.Line, err)
	}

	process := harnessProcess(t, harness)
	parentPID := process.process.PID()

	if !process.host.StopProcess(process.handle, 30*time.Millisecond) {
		t.Fatal("StopProcess did not send TERM")
	}

	for {
		event := nextProcessEvent(t, harness.events)

		if event.Kind == EventProcessExited {
			if event.Signal != 9 {
				t.Fatalf("process exit signal = %d, want KILL after TERM grace", event.Signal)
			}

			break
		}
	}

	assertProcessGone(t, childPID)
	assertProcessGone(t, parentPID)
}

func TestGrandchildHoldingPipeEndsAfterBound(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	harness := startProcessHarness(t, ProcessSpec{Path: "sh", Args: []string{"-c", "sleep 30 & echo $!; exit 0"}}, Config{
		ProcessStopGrace: 20 * time.Millisecond,
		PipeIdleLimit:    40 * time.Millisecond,
	}, func(host *Host, handle Handle) {
		if !host.ReadLine(handle) {
			t.Error("ReadLine refused the grandchild pid")
		}
	}, func(host *Host, event Event) {
		if event.Kind == EventProcessLine {
			host.ReadLine(event.Handle)
		}
	})

	defer harness.stop()

	line := nextProcessEvent(t, harness.events)

	if line.Kind != EventProcessLine {
		t.Fatalf("first process event = %#v, want grandchild pid line", line)
	}

	if _, err := strconv.Atoi(line.Line); err != nil {
		t.Fatalf("grandchild pid line %q: %v", line.Line, err)
	}

	started := time.Now()
	end := nextProcessEvent(t, harness.events)

	if end.Kind != EventProcessEnd {
		t.Fatalf("output end event = %#v, want before process exit", end)
	}

	if !harness.host.StopProcess(<-harness.started, 20*time.Millisecond) {
		t.Fatal("StopProcess did not clean up the grandchild holding the pipe")
	}

	exited := nextProcessEvent(t, harness.events)

	if exited.Kind != EventProcessExited || exited.ExitCode != 0 {
		t.Fatalf("exit event = %#v", exited)
	}

	if elapsed := time.Since(started); elapsed >= 400*time.Millisecond {
		t.Fatalf("grandchild pipe held process completion for %s", elapsed)
	}
}

func TestPermitRefusalIsNotPermitted(t *testing.T) {
	host := newCaptureHost(Config{ProcessPermit: func(string) error { return errors.New("denied by manifest") }})

	if _, err := host.StartProcess(ProcessSpec{Path: "sh"}); !isProcessError(err, ErrorNotPermitted) {
		t.Fatalf("StartProcess error = %v, want not_permitted", err)
	}
}

func TestProcessExitReasonsAndPID(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	tests := []struct {
		name       string
		spec       ProcessSpec
		wantReason ProcessReason
	}{
		{name: "normal exit", spec: ProcessSpec{Path: "sh", Args: []string{"-c", "exit 0"}}, wantReason: ProcessReasonExit},
		{name: "scope end", spec: ProcessSpec{Path: "sh", Args: []string{"-c", "exec sleep 30"}}, wantReason: ProcessReasonCanceled},
		{name: "deadline", spec: ProcessSpec{Path: "sh", Args: []string{"-c", "sleep 30 & echo $!; wait"}, Timeout: 80 * time.Millisecond}, wantReason: ProcessReasonTimeout},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			scope := NewScope()
			test.spec.Scope = scope
			pidResult := make(chan int, 1)
			descendantPID := make(chan int, 1)
			harness := startProcessHarness(t, test.spec, Config{
				ProcessStopGrace: 10 * time.Millisecond,
				PipeIdleLimit:    40 * time.Millisecond,
			}, func(host *Host, handle Handle) {
				pid, ok := host.ProcessPID(handle)

				if !ok || pid <= 0 {
					t.Errorf("ProcessPID(%d) = (%d, %t), want a positive pid", handle, pid, ok)
				}

				pidResult <- pid

				if test.wantReason == ProcessReasonExit {
					host.Wait(handle)
				}

				if test.wantReason == ProcessReasonTimeout && !host.ReadLine(handle) {
					t.Error("ReadLine refused the descendant pid")
				}
			}, func(host *Host, event Event) {
				if event.Kind == EventProcessLine {
					pid, parseErr := strconv.Atoi(event.Line)

					if parseErr != nil {
						t.Errorf("descendant pid %q: %v", event.Line, parseErr)
					} else {
						descendantPID <- pid
					}

					host.ReadLine(event.Handle)
				}

				if event.Kind == EventProcessEnd {
					host.Wait(event.Handle)
				}
			})

			defer harness.stop()

			processPID := <-pidResult

			<-harness.started

			if test.wantReason == ProcessReasonCanceled {
				scope.End()

				ctx, cancel := context.WithTimeout(context.Background(), time.Second)

				defer cancel()

				if err := scope.Wait(ctx); err != nil {
					t.Fatalf("scope did not finish: %v", err)
				}
			}

			var descendant int

			if test.wantReason == ProcessReasonTimeout {
				descendant = <-descendantPID
			}

			for {
				event := nextProcessEvent(t, harness.events)

				if event.Kind != EventProcessExited {
					continue
				}

				if event.Reason != test.wantReason {
					t.Fatalf("process exit reason = %q, want %q", event.Reason, test.wantReason)
				}

				if test.wantReason == ProcessReasonExit && event.ExitCode != 0 {
					t.Fatalf("normal process exit code = %d, want 0", event.ExitCode)
				}

				break
			}

			assertProcessGone(t, processPID)

			if descendant != 0 {
				assertProcessGone(t, descendant)
			}
		})
	}
}

func harnessProcess(t *testing.T, harness *processHarness) *managedProcess {
	t.Helper()

	handle := <-harness.started
	process := harness.host.process(handle)

	if process == nil {
		t.Fatal("started process was missing from the host")
	}

	return process
}
