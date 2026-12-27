//go:build darwin || linux

package backend

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/httpx"
)

// startOwnedExecProcess starts a child and returns it wrapped, with no waiter of its own: the cleanup is the
// only other caller of Wait, and Wait is consumed once.
func startOwnedExecProcess(t *testing.T, command *exec.Cmd) *execProcess {
	t.Helper()

	configureServiceCommand(command)

	if err := command.Start(); err != nil {
		t.Fatalf("start child: %v", err)
	}

	process := newExecProcess(command, time.Second, backendTestLogger())

	t.Cleanup(func() {
		_ = process.Kill()
		_ = process.Wait()
	})

	return process
}

func TestExecProcessTerminateAsksToStop(t *testing.T) {
	process := startOwnedExecProcess(t, exec.Command("sleep", "60"))
	exited := make(chan error, 1)

	go func() { exited <- process.Wait() }()

	if err := process.Terminate(); err != nil {
		t.Fatalf("Terminate: %v", err)
	}

	select {
	case err := <-exited:
		var exitErr *exec.ExitError

		if !errors.As(err, &exitErr) {
			t.Fatalf("Wait = %v, want an exit error", err)
		}

		if status, ok := exitErr.Sys().(syscall.WaitStatus); !ok || status.Signal() != syscall.SIGTERM {
			t.Fatalf("exit status = %v, want death by SIGTERM", exitErr.Sys())
		}
	case <-time.After(2 * time.Second):
		t.Fatal("process did not stop after Terminate")
	}
}

func TestExecProcessTerminateThenKill(t *testing.T) {
	// The helper ignores SIGTERM, so only Kill can end it.
	command := exec.Command(os.Args[0], "-test.run=^TestShutdownTermIgnoringHelper$")
	command.Env = append(os.Environ(), "MNDW_BACKEND_IGNORE_TERM_HELPER=1")

	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}

	process := startOwnedExecProcess(t, command)

	// Terminate before the helper installs its handler would end it, so wait for its READY line. Wait starts
	// after the read: a pipe must be read out before Wait.
	if ready, err := bufio.NewReader(stdout).ReadString('\n'); err != nil || ready != "READY\n" {
		t.Fatalf("helper readiness = %q, %v", ready, err)
	}

	exited := make(chan error, 1)

	go func() { exited <- process.Wait() }()

	if err := process.Terminate(); err != nil {
		t.Fatalf("Terminate: %v", err)
	}

	select {
	case err := <-exited:
		t.Fatalf("process ended after Terminate alone: %v", err)
	case <-time.After(100 * time.Millisecond):
	}

	if err := process.Kill(); err != nil {
		t.Fatalf("Kill: %v", err)
	}

	select {
	case err := <-exited:
		if err == nil {
			t.Fatal("Wait after Kill = nil, want the signal exit")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("process did not end after Kill")
	}
}

func TestExecProcessWaitIsConsumedOnce(t *testing.T) {
	command := exec.Command("sh", "-c", "exit 3")

	if err := command.Start(); err != nil {
		t.Fatal(err)
	}

	process := newExecProcess(command, time.Second, backendTestLogger())
	first := process.Wait()

	if first == nil {
		t.Fatal("first Wait = nil, want the exit status")
	}

	// exec.Cmd.Wait fails on a second call; the handle must give every observer the first result.
	if second := process.Wait(); second != first {
		t.Fatalf("second Wait = %v, want %v", second, first)
	}
}

const (
	execOutputHolderEnv    = "MNDW_EXEC_OUTPUT_HOLDER"
	execOutputHolderPIDEnv = "MNDW_EXEC_OUTPUT_HOLDER_PID"
)

// TestExecOutputHolderHelper runs in a child process started by the exec route tests. In session mode it leaves the
// route command's process group; in group mode it stays in the group and ignores TERM. It holds the inherited output
// pipes open until the test kills it or the 30-second cap ends.
func TestExecOutputHolderHelper(t *testing.T) {
	mode := os.Getenv(execOutputHolderEnv)

	if mode == "" {
		return
	}

	switch mode {
	case "session":
		if _, err := syscall.Setsid(); err != nil {
			fmt.Fprintf(os.Stderr, "setsid: %v\n", err)
			os.Exit(2)
		}
	case "group":
		signal.Ignore(syscall.SIGTERM)
	default:
		fmt.Fprintf(os.Stderr, "unknown holder mode %q\n", mode)
		os.Exit(2)
	}

	pidFile := os.Getenv(execOutputHolderPIDEnv)

	if err := os.WriteFile(pidFile, []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
		fmt.Fprintf(os.Stderr, "write pid file: %v\n", err)
		os.Exit(2)
	}

	time.Sleep(30 * time.Second)
}

func shellQuoteForExecTest(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

func writeExecOutputHolderRoute(t *testing.T, dir, mode, tail string) (string, string) {
	t.Helper()

	command := filepath.Join(dir, "route.sh")
	pidFile := filepath.Join(dir, "holder.pid")
	script := fmt.Sprintf(`#!/bin/sh
%s=%s %s=%s %s -test.run=^TestExecOutputHolderHelper$ &
while [ ! -s %s ]; do sleep 0.01; done
%s
`, execOutputHolderEnv, mode, execOutputHolderPIDEnv, shellQuoteForExecTest(pidFile), shellQuoteForExecTest(os.Args[0]), shellQuoteForExecTest(pidFile), tail)

	if err := os.WriteFile(command, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { killExecOutputHolder(pidFile) })

	return command, pidFile
}

func readExecOutputHolderPID(pidFile string) (int, bool) {
	data, err := os.ReadFile(pidFile)
	if err != nil {
		return 0, false
	}

	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 0 || pid == os.Getpid() {
		return 0, false
	}

	return pid, true
}

func killExecOutputHolder(pidFile string) {
	pid, ok := readExecOutputHolderPID(pidFile)

	if !ok {
		return
	}

	_ = syscall.Kill(-pid, syscall.SIGKILL)
	_ = syscall.Kill(pid, syscall.SIGKILL)
}

func waitForExecOutputHolderGone(t *testing.T, pidFile string) {
	t.Helper()

	deadline := time.Now().Add(time.Second)

	for {
		if pid, ok := readExecOutputHolderPID(pidFile); ok && errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			return
		}

		if time.Now().After(deadline) {
			t.Fatal("output holder is still running")
		}

		time.Sleep(10 * time.Millisecond)
	}
}

func TestExecRunnerHeldOutput(t *testing.T) {
	tests := []struct {
		name        string
		mode        string
		tail        string
		timeout     time.Duration
		killGrace   time.Duration
		outputDelay time.Duration
		withLogger  bool
		runtime     bool
		wantTimeout bool
		wantGone    bool
		wantBody    string
	}{
		{
			name:        "normal exit delivers response and warns",
			mode:        "session",
			tail:        "printf 'Content-Type: text/plain\\n\\nok'",
			timeout:     5 * time.Second,
			killGrace:   100 * time.Millisecond,
			outputDelay: 50 * time.Millisecond,
			withLogger:  true,
			wantBody:    "ok",
		},
		{
			name:        "normal exit with nil logger",
			mode:        "session",
			tail:        "printf 'Content-Type: text/plain\\n\\nok'",
			timeout:     5 * time.Second,
			killGrace:   100 * time.Millisecond,
			outputDelay: 50 * time.Millisecond,
			wantBody:    "ok",
		},
		{
			name:        "time limit returns timeout",
			mode:        "session",
			tail:        "exec sleep 30",
			timeout:     200 * time.Millisecond,
			killGrace:   100 * time.Millisecond,
			outputDelay: 50 * time.Millisecond,
			wantTimeout: true,
		},
		{
			name:        "runtime delete wait returns idle",
			mode:        "session",
			tail:        "exec sleep 30",
			timeout:     200 * time.Millisecond,
			killGrace:   100 * time.Millisecond,
			outputDelay: 300 * time.Millisecond,
			runtime:     true,
			wantTimeout: true,
		},
		{
			name:        "time limit kills same group TERM-ignoring holder",
			mode:        "group",
			tail:        "exec sleep 30",
			timeout:     300 * time.Millisecond,
			killGrace:   500 * time.Millisecond,
			outputDelay: 50 * time.Millisecond,
			wantTimeout: true,
			wantGone:    true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			command, pidFile := writeExecOutputHolderRoute(t, dir, tc.mode, tc.tail)

			var logs bytes.Buffer
			var logger *slog.Logger

			if tc.withLogger {
				logger = slog.New(slog.NewTextHandler(&logs, nil))
			}

			cfg := ExecRunnerConfig{
				Timeout:         tc.timeout,
				KillGrace:       tc.killGrace,
				OutputWaitDelay: tc.outputDelay,
				Logger:          logger,
			}
			recorder := httptest.NewRecorder()
			request := ExecRequest{PluginID: "demo", RouteID: "x", Dir: dir, Command: command}

			var err *httpx.APIError

			if tc.runtime {
				runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir(), Exec: cfg})

				t.Cleanup(func() { _ = runtime.Shutdown(context.Background()) })

				reservation, ok := runtime.TryAcquireExec("demo")

				if !ok {
					t.Fatal("TryAcquireExec rejected")
				}

				idle := make(chan bool, 1)

				go func() { idle <- runtime.WaitExecIdle(context.Background(), "demo") }()

				err = runtime.ServeExec(context.Background(), request, recorder, reservation)

				reservation.Release()

				if !<-idle {
					t.Fatal("WaitExecIdle = false, want true")
				}
			} else {
				runner := NewExecRunner(cfg)
				result := make(chan *httpx.APIError, 1)

				go func() {
					result <- runner.Serve(context.Background(), request, recorder)
				}()

				select {
				case err = <-result:
				case <-time.After(tc.timeout + tc.killGrace + tc.outputDelay + time.Second):
					killExecOutputHolder(pidFile)

					select {
					case <-result:
					case <-time.After(time.Second):
					}

					t.Fatal("Serve did not return within the limit and output delay")
				}
			}

			if tc.wantTimeout {
				if err == nil || err.Code != httpx.CodeScriptTimeout || err.Status != http.StatusGatewayTimeout {
					t.Fatalf("Serve error = %v, want %s with status %d", err, httpx.CodeScriptTimeout, http.StatusGatewayTimeout)
				}
			} else if err != nil {
				t.Fatalf("Serve error = %v, want nil", err)
			}

			if tc.wantBody != "" {
				if got := recorder.Body.String(); got != tc.wantBody {
					t.Fatalf("response body = %q, want %q", got, tc.wantBody)
				}
			}

			if tc.withLogger {
				text := logs.String()

				for _, want := range []string{
					`msg="exec output cut: a background process still holds it"`,
					"plugin=demo",
					"route=x",
					"waited=" + tc.outputDelay.String(),
					"stdoutBytes=28",
				} {
					if !strings.Contains(text, want) {
						t.Fatalf("log %q does not contain %q", text, want)
					}
				}
			}

			if tc.wantGone {
				waitForExecOutputHolderGone(t, pidFile)
			}
		})
	}
}
