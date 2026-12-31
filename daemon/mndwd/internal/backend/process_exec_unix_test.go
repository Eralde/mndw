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
					case resultErr := <-result:
						_ = resultErr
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

// blockedResponseWriter is a client that has stopped reading: the first write of the answer does not return until
// the test releases it.
type blockedResponseWriter struct {
	header  http.Header
	reached chan struct{}
	release chan struct{}
}

func (w *blockedResponseWriter) Header() http.Header { return w.header }

func (w *blockedResponseWriter) WriteHeader(int) {}

func (w *blockedResponseWriter) Write(data []byte) (int, error) {
	close(w.reached)

	<-w.release

	return len(data), nil
}

// A delete waits for the processes of a plugin's exec calls, not for their clients. A call whose process has ended is
// over for that wait, but it keeps its slot until the answer is written: a stalled client must not make it possible to
// start more processes than the limits allow, or to hold more answers in memory.
func TestExecCallWhoseClientDoesNotReadIsIdleForADeleteButKeepsItsSlot(t *testing.T) {
	dir := t.TempDir()
	command := filepath.Join(dir, "route.sh")

	if err := os.WriteFile(command, []byte("#!/bin/sh\nprintf 'Status: 200\\r\\n\\r\\nanswer'\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir(), Limits: Limits{MaxConcurrentExecPerPlugin: 1}})
	reservation, _ := runtime.TryAcquireExec("demo")
	writer := &blockedResponseWriter{header: http.Header{}, reached: make(chan struct{}), release: make(chan struct{})}
	served := make(chan struct{})

	go func() {
		defer close(served)

		defer reservation.Release()

		_ = runtime.ServeExec(context.Background(), ExecRequest{PluginID: "demo", RouteID: "x", Dir: dir, Command: command}, writer, reservation)
	}()

	// The answer is written after the process has ended, so the writer being reached means the process is gone.
	<-writer.reached

	ended, cancel := context.WithCancel(context.Background())

	cancel()

	if !runtime.WaitExecIdle(ended, "demo") {
		t.Fatal("a call whose process has ended still holds up the wait of a delete")
	}

	if _, admitted := runtime.TryAcquireExec("demo"); admitted || runtime.Limits().CurrentExec != 1 {
		t.Fatalf("a stalled answer must keep its slot: admitted another call = %t, current = %d", admitted, runtime.Limits().CurrentExec)
	}

	close(writer.release)
	<-served

	if runtime.Limits().CurrentExec != 0 {
		t.Fatalf("current exec calls after the answer = %d, want 0", runtime.Limits().CurrentExec)
	}
}

// After the time limit a delete still waits for the group's grace and the KILL: a background process that ignored
// TERM and does not hold the output can write for that long. The run ends with the whole of it, not with the leader.
func TestWaitExecIdleOutlastsTheGraceOfAGroupAfterTheTimeLimit(t *testing.T) {
	dir := t.TempDir()
	command := filepath.Join(dir, "route.sh")
	pidFile := filepath.Join(dir, "holder.pid")
	script := fmt.Sprintf(`#!/bin/sh
%s=group %s=%s %s -test.run=^TestExecOutputHolderHelper$ >/dev/null 2>&1 </dev/null &
while [ ! -s %s ]; do sleep 0.01; done
exec sleep 30
`, execOutputHolderEnv, execOutputHolderPIDEnv, shellQuoteForExecTest(pidFile), shellQuoteForExecTest(os.Args[0]), shellQuoteForExecTest(pidFile))

	if err := os.WriteFile(command, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { killExecOutputHolder(pidFile) })

	const limit = 200 * time.Millisecond

	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot: t.TempDir(),
		Exec:        ExecRunnerConfig{Timeout: limit, KillGrace: limit},
	})
	reservation, _ := runtime.TryAcquireExec("demo")
	started := time.Now()
	served := make(chan struct{})

	go func() {
		defer close(served)

		_ = runtime.ServeExec(context.Background(), ExecRequest{PluginID: "demo", RouteID: "x", Dir: dir, Command: command}, httptest.NewRecorder(), reservation)
	}()

	patience, giveUp := context.WithTimeout(context.Background(), 10*time.Second)

	defer giveUp()

	if !runtime.WaitExecIdle(patience, "demo") {
		t.Fatal("WaitExecIdle gave up")
	}

	if took := time.Since(started); took < 2*limit {
		t.Fatalf("idle after %s, want at least the limit plus the grace (%s): the group was not killed yet", took, 2*limit)
	}

	<-served

	reservation.Release()

	ended, cancel := context.WithCancel(context.Background())

	cancel()

	if !runtime.WaitExecIdle(ended, "demo") {
		t.Fatal("the plugin is not idle after the release: the run was counted wrongly")
	}

	waitForExecOutputHolderGone(t, pidFile)
}
