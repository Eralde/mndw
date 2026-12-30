//go:build darwin || linux

package backend

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// An exit reports the real wait status in LastExit and does not repeat it in LastError.
func TestExitedBackendRecordsWaitStatusInLastExit(t *testing.T) {
	for _, tc := range []struct {
		name    string
		command string
		wantErr bool
		want    string
	}{
		{name: "exit status", command: "exit 1", wantErr: true, want: "exit status 1"},
		{name: "clean exit", command: "exit 0", want: "exit status 0"},
		{name: "signal kill", command: "kill -KILL $$", wantErr: true, want: "signal: killed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			exitErr := exec.Command("sh", "-c", tc.command).Run()

			if (exitErr != nil) != tc.wantErr {
				t.Fatalf("helper command error = %v, want error = %t", exitErr, tc.wantErr)
			}

			supervisor, _ := newAdmissionSupervisorForTest(t)
			spec := enabledSpec("crashed")
			done := newProcessExit()

			seedRegisteredServiceForTest(supervisor, spec, RuntimeStatus{State: StateReady, LastError: "earlier"}, nil, done)

			done.err = exitErr

			close(done.done)
			supervisor.observeExit(spec.PluginID, done)

			status := supervisor.Status(spec.PluginID)

			if status.LastExit != tc.want {
				t.Fatalf("LastExit = %q, want %q", status.LastExit, tc.want)
			}

			if status.LastError != "" {
				t.Fatalf("LastError = %q, want empty", status.LastError)
			}
		})
	}
}

func TestStartFailureRecordsExitStatusOnlyWhenBackendExitedBeforeReady(t *testing.T) {
	for _, tc := range []struct {
		name     string
		body     string
		wantExit string
	}{
		{name: "exited before ready", body: "echo bad config >&2\nexit 3\n", wantExit: "exit status 3"},
		{name: "alive at timeout", body: "exec sleep 60\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pluginDir := t.TempDir()
			commandPath := filepath.Join(pluginDir, "backend", "server.sh")

			if err := os.MkdirAll(filepath.Dir(commandPath), 0o700); err != nil {
				t.Fatal(err)
			}

			if err := os.WriteFile(commandPath, []byte("#!/bin/sh\n"+tc.body), 0o700); err != nil {
				t.Fatal(err)
			}

			supervisor := NewSupervisor(SupervisorConfig{
				RuntimeRoot:        shortUnixSocketDir(t),
				SupportedProtocols: []int{1},
				Limits:             Limits{MaxSupervisedServices: 1},
				ReadinessTimeout:   50 * time.Millisecond,
				StopTimeout:        200 * time.Millisecond,
				FinalReapTimeout:   200 * time.Millisecond,
			})

			t.Cleanup(func() { _ = supervisor.StopAll(context.Background()) })

			spec := ServiceSpec{
				PluginID:        "crashed-start",
				Dir:             pluginDir,
				Command:         "backend/server.sh",
				ProtocolVersion: 1,
				Enabled:         true,
			}

			if err := startSupervisorForTest(supervisor, spec); err == nil {
				t.Fatal("start with a backend that never becomes ready succeeded")
			}

			status := supervisor.Status(spec.PluginID)

			if status.LastExit != tc.wantExit {
				t.Fatalf("LastExit = %q, want %q", status.LastExit, tc.wantExit)
			}

			if !strings.Contains(status.LastError, "readiness request:") {
				t.Fatalf("LastError = %q, want the readiness cause", status.LastError)
			}
		})
	}
}

func TestPendingStartExitAtRetryCutoffNotifiesFailure(t *testing.T) {
	supervisor, _ := newAdmissionSupervisorForTest(t)
	spec := enabledSpec("pending")
	done := newProcessExit()
	failureCount := 0
	failurePlugin := ""
	failureText := ""
	supervisor.cfg.OnFailure = func(pluginID string, text string) {
		failureCount++
		failurePlugin = pluginID
		failureText = text
	}

	seedRegisteredServiceForTest(supervisor, spec, RuntimeStatus{
		State: StateReady, ConsecutiveFailures: maxConsecutiveFailures - 1,
	}, nil, done)

	supervisor.mu.Lock()

	record := supervisor.plugins[spec.PluginID]
	record.service.pending = &startRequest{spec: spec, generation: supervisor.transitionGenerationLocked(spec.PluginID)}

	supervisor.mu.Unlock()

	exitErr := exec.Command("sh", "-c", "exit 3").Run()

	if exitErr == nil {
		t.Fatal("helper command succeeded")
	}

	done.err = exitErr

	close(done.done)
	supervisor.observeExit(spec.PluginID, done)

	status := supervisor.Status(spec.PluginID)

	if status.State != StateFailed {
		t.Fatalf("state = %q, want %q", status.State, StateFailed)
	}

	if status.LastExit != "exit status 3" {
		t.Fatalf("LastExit = %q, want %q", status.LastExit, "exit status 3")
	}

	if status.LastError != "" {
		t.Fatalf("LastError = %q, want empty", status.LastError)
	}

	if failureCount != 1 || failurePlugin != spec.PluginID || failureText != "exit status 3" {
		t.Fatalf("failure callback = (%d, %q, %q), want one terminal failure for %q", failureCount, failurePlugin, failureText, spec.PluginID)
	}
}

func TestSupervisorNotifiesOnceEachTimePluginGivesUp(t *testing.T) {
	supervisor, _ := newAdmissionSupervisorForTest(t)
	var failures []struct {
		plugin string
		exit   string
	}
	supervisor.cfg.OnFailure = func(pluginID string, lastExit string) {
		failures = append(failures, struct {
			plugin string
			exit   string
		}{plugin: pluginID, exit: lastExit})
	}
	spec := enabledSpec("failed-service")
	intermediate := newProcessExit()

	seedRegisteredServiceForTest(supervisor, spec, RuntimeStatus{
		State: StateReady, ConsecutiveFailures: maxConsecutiveFailures - 2,
	}, nil, intermediate)

	intermediate.err = exec.Command("sh", "-c", "exit 1").Run()

	if intermediate.err == nil {
		t.Fatal("helper command succeeded")
	}

	close(intermediate.done)
	supervisor.observeExit(spec.PluginID, intermediate)

	if len(failures) != 0 {
		t.Fatalf("failure events before retry cutoff = %d, want 0", len(failures))
	}

	supervisor.mu.Lock()
	supervisor.stopRetryTimerLocked(spec.PluginID)
	supervisor.mu.Unlock()

	for attempt := 0; attempt < 2; attempt++ {
		if attempt > 0 {
			plan := supervisor.planStart(spec, RuntimePaths{})

			if plan.action != startProceed || plan.err != nil {
				t.Fatalf("manual start plan = (%d, %v), want start", plan.action, plan.err)
			}
		}

		done := newProcessExit()

		seedRegisteredServiceForTest(supervisor, spec, RuntimeStatus{
			State: StateReady, ConsecutiveFailures: maxConsecutiveFailures - 1 + attempt,
		}, nil, done)

		exitErr := exec.Command("sh", "-c", "exit 1").Run()

		if exitErr == nil {
			t.Fatal("helper command succeeded")
		}

		done.err = exitErr

		close(done.done)
		supervisor.observeExit(spec.PluginID, done)

		if len(failures) != attempt+1 {
			t.Fatalf("failure events after give-up %d = %d, want %d", attempt+1, len(failures), attempt+1)
		}

		if failures[attempt].plugin != spec.PluginID || failures[attempt].exit != "exit status 1" {
			t.Fatalf("failure event %d = %+v, want plugin and final exit", attempt+1, failures[attempt])
		}
	}
}
