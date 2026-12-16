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

func TestPendingStartExitRecordsWaitStatusInLastExit(t *testing.T) {
	supervisor, _ := newAdmissionSupervisorForTest(t)
	spec := enabledSpec("pending")
	done := newProcessExit()

	seedRegisteredServiceForTest(supervisor, spec, RuntimeStatus{State: StateReady}, nil, done)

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

	if status.LastExit != "exit status 3" {
		t.Fatalf("LastExit = %q, want %q", status.LastExit, "exit status 3")
	}

	if status.LastError != "" {
		t.Fatalf("LastError = %q, want empty", status.LastError)
	}
}
