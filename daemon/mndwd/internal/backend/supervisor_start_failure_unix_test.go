//go:build darwin || linux

package backend

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type failureNotification struct {
	pluginID string
	text     string
}

func seedFailureCountForStartTest(supervisor *Supervisor, spec ServiceSpec, count int) {
	supervisor.mu.Lock()

	record := supervisor.ensureServiceRecordLocked(spec.PluginID)
	record.service.spec = spec
	record.service.status = RuntimeStatus{State: StateBackoff, ConsecutiveFailures: count}

	supervisor.unlock()
}

func allowRetryNowForStartTest(supervisor *Supervisor, pluginID string) {
	supervisor.mu.Lock()

	record := supervisor.serviceRecordLocked(pluginID)

	supervisor.stopRetryTimerOnlyLocked(record)

	record.service.status.NextAttemptAt = nil

	supervisor.unlock()
}

func TestFailStartNotifiesAtRetryCutoff(t *testing.T) {
	for _, test := range []struct {
		name      string
		command   string
		launcher  bool
		wantError string
		fileBody  string
	}{
		{name: "missing command", command: "backend/missing.sh", wantError: "no such file"},
		{name: "launcher failure", command: "backend/server.sh", launcher: true, wantError: "launcher refused", fileBody: "#!/bin/sh\nexit 0\n"},
		{name: "readiness timeout", command: "backend/server.sh", wantError: "readiness request", fileBody: "#!/bin/sh\nexec sleep 60\n"},
	} {
		t.Run(test.name, func(t *testing.T) {
			pluginDir := t.TempDir()

			if test.fileBody != "" {
				writeHostFile(t, filepath.Join(pluginDir, test.command), test.fileBody, 0o700)
			}

			notifications := make(chan failureNotification, 2)
			config := testSupervisorConfig(t)
			config.RuntimeRoot = shortUnixSocketDir(t)
			config.ReadinessTimeout = 30 * time.Millisecond
			config.StopTimeout = 100 * time.Millisecond
			config.FinalReapTimeout = 100 * time.Millisecond
			config.OnFailure = func(pluginID string, failureText string) {
				notifications <- failureNotification{pluginID: pluginID, text: failureText}
			}

			supervisor := newSupervisor(config, NewAdmission(config.Limits))

			t.Cleanup(func() {
				if err := supervisor.StopAll(context.Background()); err != nil {
					t.Errorf("stop supervisor: %v", err)
				}
			})

			spec := ServiceSpec{
				PluginID: "failed-start", Dir: pluginDir, Command: test.command, ProtocolVersion: 1, Enabled: true,
			}

			seedFailureCountForStartTest(supervisor, spec, maxConsecutiveFailures-1)

			if test.launcher {
				supervisor.launchServiceFunc = func(context.Context, ServiceSpec, RuntimePaths, ValidatedCommand) (serviceProcess, *StderrRing, error) {
					return nil, nil, errors.New("launcher refused process")
				}
			}

			if err := startSupervisorForTest(supervisor, spec); err == nil {
				t.Fatal("start succeeded, want final start failure")
			}

			select {
			case notification := <-notifications:
				if notification.pluginID != spec.PluginID {
					t.Fatalf("failure plugin = %q, want %q", notification.pluginID, spec.PluginID)
				}

				if !strings.Contains(notification.text, test.wantError) {
					t.Fatalf("failure text = %q, want substring %q", notification.text, test.wantError)
				}
			case <-time.After(time.Second):
				t.Fatal("final start failure did not notify")
			}

			if status := supervisor.Status(spec.PluginID); status.State != StateFailed {
				t.Fatalf("status = %q, want %q", status.State, StateFailed)
			}

			select {
			case notification := <-notifications:
				t.Fatalf("duplicate failure notification: %+v", notification)
			default:
			}
		})
	}
}

func TestStartFailuresBeforeReadyThenReadyExitNotifyOnce(t *testing.T) {
	pluginDir := t.TempDir()

	writeHostFile(t, filepath.Join(pluginDir, "backend/server.sh"), "#!/bin/sh\nexec sleep 60\n", 0o700)

	notifications := make(chan failureNotification, 2)
	config := testSupervisorConfig(t)
	config.RuntimeRoot = shortUnixSocketDir(t)
	config.ReadinessTimeout = 100 * time.Millisecond
	config.StopTimeout = 100 * time.Millisecond
	config.FinalReapTimeout = 100 * time.Millisecond
	config.OnFailure = func(pluginID string, failureText string) {
		notifications <- failureNotification{pluginID: pluginID, text: failureText}
	}

	supervisor := newSupervisor(config, NewAdmission(config.Limits))

	t.Cleanup(func() {
		if err := supervisor.StopAll(context.Background()); err != nil {
			t.Errorf("stop supervisor: %v", err)
		}
	})

	spec := ServiceSpec{
		PluginID: "mixed-start", Dir: pluginDir, Command: "backend/server.sh", ProtocolVersion: 1, Enabled: true,
	}

	seedFailureCountForStartTest(supervisor, spec, maxConsecutiveFailures-3)

	launch := supervisor.launchServiceFunc
	launchCount := 0
	var server *http.Server
	var listener net.Listener

	t.Cleanup(func() {
		if server != nil {
			_ = server.Close()
		}

		if listener != nil {
			_ = listener.Close()
		}
	})

	supervisor.launchServiceFunc = func(ctx context.Context, startSpec ServiceSpec, paths RuntimePaths, validated ValidatedCommand) (serviceProcess, *StderrRing, error) {
		launchCount++

		if launchCount < 3 {
			return nil, nil, errors.New("launcher refused process")
		}

		listener = listenUnixForTest(t, paths.BackendSocket)
		server = &http.Server{Handler: http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
			if request.URL.Path != "/_mndw/ready" {
				http.NotFound(writer, request)

				return
			}

			_, _ = fmt.Fprintf(writer, `{"pluginId":%q,"protocolVersion":1}`, spec.PluginID)
		})}

		go func() { _ = server.Serve(listener) }()

		return launch(ctx, startSpec, paths, validated)
	}

	for attempt := 1; attempt <= 2; attempt++ {
		if err := startSupervisorForTest(supervisor, spec); err == nil {
			t.Fatalf("start attempt %d succeeded, want launch failure", attempt)
		}

		select {
		case notification := <-notifications:
			t.Fatalf("start attempt %d notified before terminal failure: %+v", attempt, notification)
		default:
		}

		allowRetryNowForStartTest(supervisor, spec.PluginID)
	}

	if err := startSupervisorForTest(supervisor, spec); err != nil {
		t.Fatalf("third start attempt: %v", err)
	}

	if status := supervisor.Status(spec.PluginID); status.State != StateReady {
		t.Fatalf("status before ready process exit = %q, want %q", status.State, StateReady)
	}

	select {
	case notification := <-notifications:
		t.Fatalf("ready process notified before exit: %+v", notification)
	default:
	}

	supervisor.mu.Lock()

	process := supervisor.plugins[spec.PluginID].service.process()

	supervisor.unlock()

	if process == nil {
		t.Fatal("ready service has no registered process")
	}

	if err := process.handle.Kill(); err != nil {
		t.Fatalf("end ready process: %v", err)
	}

	select {
	case notification := <-notifications:
		if notification.pluginID != spec.PluginID || notification.text == "" {
			t.Fatalf("terminal failure notification = %+v", notification)
		}
	case <-time.After(time.Second):
		t.Fatal("terminal process exit did not notify")
	}

	if status := supervisor.Status(spec.PluginID); status.State != StateFailed {
		t.Fatalf("status after ready process exit = %q, want %q", status.State, StateFailed)
	}

	select {
	case notification := <-notifications:
		t.Fatalf("duplicate terminal failure notification: %+v", notification)
	default:
	}
}

func TestFailureEventTextUsesErrorFallbackAndCapsAtRuneBoundary(t *testing.T) {
	if got := failureEventText("exit status 1", "ignored error"); got != "exit status 1" {
		t.Fatalf("failure text = %q, want exit status", got)
	}

	lastError := strings.Repeat("界", 301)
	got := failureEventText("", lastError)

	if got != strings.Repeat("界", 300) {
		t.Fatalf("fallback failure text has %d runes, want 300", len([]rune(got)))
	}

	if got := failureEventText("", ""); got == "" {
		t.Fatal("empty failure text, want fallback")
	}
}
