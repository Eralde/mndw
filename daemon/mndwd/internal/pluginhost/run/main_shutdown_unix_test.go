//go:build !windows

package run

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/pluginhost/services"
)

// Core's shutdown timeout is 1.5 s (core/host.go); leave margin for scheduling while detecting early exit.
const minimumShutdownElapsed = 1200 * time.Millisecond

func TestMainShutdownHelperProcess(t *testing.T) {
	if os.Getenv("MNDW_LUA_SHUTDOWN_HELPER") != "1" {
		return
	}

	time.AfterFunc(15*time.Second, func() { os.Exit(3) })

	os.Exit(Main([]string{"--lua", os.Getenv("MNDW_LUA_SHUTDOWN_SCRIPT")}))
}

func TestMainShutdownChildProcessHelper(t *testing.T) {
	if os.Getenv("MNDW_SHUTDOWN_CHILD_HELPER") != "1" {
		return
	}

	time.AfterFunc(15*time.Second, func() { os.Exit(3) })
	signal.Ignore(syscall.SIGTERM)

	fifo, err := os.OpenFile(os.Getenv("CHILD_FIFO"), os.O_WRONLY, 0)
	if err != nil {
		t.Fatalf("open child FIFO: %v", err)
	}

	defer fifo.Close()

	if err := os.WriteFile(os.Getenv("CHILD_PID_FILE"), []byte(strconv.Itoa(os.Getpid())), 0o600); err != nil {
		t.Fatalf("write child pid: %v", err)
	}

	<-make(chan struct{})
}

func TestMainSignalDuringStartupErrorReturnsZero(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	status := mainWithSignalStatus([]string{"--lua", "main.lua"}, func(string) (string, bool) {
		return "", false
	}, ctx, cancelContextWriter{cancel: cancel}, make(chan struct{}))

	if ctx.Err() == nil {
		t.Fatal("startup error writer did not cancel the context")
	}

	if status != 0 {
		t.Fatalf("startup error status after signal = %d, want 0", status)
	}
}

type cancelContextWriter struct {
	cancel context.CancelFunc
}

func (writer cancelContextWriter) Write(data []byte) (int, error) {
	writer.cancel()

	return len(data), nil
}

func TestMainExitsWhenShutdownInterruptsGoLibraryCall(t *testing.T) {
	dir, err := os.MkdirTemp("", "lua3stop")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	pidPath := filepath.Join(dir, "child.pid")
	fifoPath := filepath.Join(dir, "child.fifo")

	// The managed child holds the FIFO open so EOF is a kernel event tied to its death.

	if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
		t.Fatalf("create child FIFO: %v", err)
	}

	childFIFO, err := os.OpenFile(fifoPath, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		t.Fatalf("open child FIFO reader: %v", err)
	}

	defer childFIFO.Close()

	testBinary, err := os.Executable()
	if err != nil {
		t.Fatalf("test executable: %v", err)
	}

	childPID := 0

	t.Cleanup(func() {
		if childPID == 0 {
			childPID = readShutdownChild(pidPath, 100*time.Millisecond)
		}

		if childPID > 0 {
			_ = syscall.Kill(childPID, syscall.SIGKILL)
		}
	})

	source := fmt.Sprintf(`
local mndw = require("mndw")
mndw.http("GET", "/block", function()
  local proc, code, message = mndw.process.start({
    path = %s,
    args = {"-test.run=^TestMainShutdownChildProcessHelper$"},
    env = {
      MNDW_SHUTDOWN_CHILD_HELPER = "1",
      CHILD_PID_FILE = %s,
      CHILD_FIFO = %s
    },
    stdout = "discard",
    scope = "plugin"
  })
  assert(proc ~= nil, tostring(code) .. ":" .. tostring(message))
  mndw.log("library-call-entered")
  local result = string.find(string.rep("a", 3000), ".-.-.-.-b")
  return {body = tostring(result)}
end)
`, strconv.Quote(testBinary), strconv.Quote(pidPath), strconv.Quote(fifoPath))

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	command := exec.Command(os.Args[0], "-test.run=^TestMainShutdownHelperProcess$")
	command.Env = append(os.Environ(),
		"MNDW_LUA_SHUTDOWN_HELPER=1",
		"MNDW_LUA_SHUTDOWN_SCRIPT="+script,
		"MNDW_BACKEND_SOCKET="+socket,
		"MNDW_BACKEND_PROTOCOL=1",
		"MNDW_PLUGIN_ID=test.plugin",
		"MNDW_PLUGIN_DIR="+dir,
		services.DeclarationsEnv+`={"hostApi":1,"capabilities":["exec:*"],"hostServices":{"process":1},"routes":[{"id":"block","transport":"http","method":"GET","path":"/block"}]}`,
	)
	command.Stdout = io.Discard
	stderr, err := command.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}

	if err := command.Start(); err != nil {
		t.Fatal(err)
	}

	waitDone := make(chan struct{})
	var waitErr error
	var waitExitedAt time.Time

	go func() {
		waitErr = command.Wait()
		waitExitedAt = time.Now()

		close(waitDone)
	}()

	defer func() {
		select {
		case <-waitDone:
		default:
			_ = command.Process.Kill()

			<-waitDone
		}
	}()

	enteredLibraryCall := make(chan struct{}, 1)

	go func() {
		scanner := bufio.NewScanner(stderr)

		for scanner.Scan() {
			if strings.Contains(scanner.Text(), "library-call-entered") {
				enteredLibraryCall <- struct{}{}

				return
			}
		}
	}()

	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 100 * time.Millisecond}).DialContext(ctx, "unix", socket)
		},
	}

	defer transport.CloseIdleConnections()

	client := &http.Client{Transport: transport, Timeout: 250 * time.Millisecond}
	requestDone := make(chan error, 1)

	go func() {
		deadline := time.NewTimer(3 * time.Second)
		ticker := time.NewTicker(10 * time.Millisecond)

		defer deadline.Stop()

		defer ticker.Stop()

		for {
			response, requestErr := client.Get("http://unix/block")

			if requestErr == nil {
				if response.StatusCode != http.StatusServiceUnavailable {
					_, requestErr = io.Copy(io.Discard, response.Body)
					_ = response.Body.Close()
					requestDone <- requestErr

					return
				}

				_ = response.Body.Close()
			}

			if errors.Is(requestErr, context.DeadlineExceeded) {
				requestDone <- requestErr

				return
			}

			select {
			case <-deadline.C:
				requestDone <- requestErr

				return
			case <-ticker.C:
			}
		}
	}()

	select {
	case <-enteredLibraryCall:
	case <-waitDone:
		t.Fatalf("Main helper exited before entering the library call: %v", waitErr)
	case <-time.After(3 * time.Second):
		t.Fatal("handler did not enter the library call")
	}

	select {
	case requestErr := <-requestDone:
		if !errors.Is(requestErr, context.DeadlineExceeded) {
			t.Fatalf("blocked request error = %v, want the client deadline while Lua is in string.find", requestErr)
		}
	case <-time.After(time.Second):
		t.Fatal("library call returned before the client deadline")
	}

	childPID = waitForShutdownChild(t, pidPath)

	if err := syscall.Kill(childPID, 0); err != nil {
		t.Fatalf("child was not alive before shutdown: %v", err)
	}

	type fifoReadResult struct {
		at  time.Time
		n   int
		err error
	}

	fifoEOF := make(chan fifoReadResult, 1)

	go func() {
		var buffer [1]byte
		n, readErr := childFIFO.Read(buffer[:])
		fifoEOF <- fifoReadResult{at: time.Now(), n: n, err: readErr}
	}()

	termSentAt := time.Now()

	if err := command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal Main helper: %v", err)
	}

	var fifoClosedAt time.Time

	select {
	case readResult := <-fifoEOF:
		if readResult.n != 0 || !errors.Is(readResult.err, io.EOF) {
			t.Fatalf("read child FIFO at shutdown = %d bytes, %v; want (0, EOF)", readResult.n, readResult.err)
		}

		fifoClosedAt = readResult.at
	case <-time.After(4 * time.Second):
		t.Fatal("child FIFO did not reach EOF after the managed child exited")
	}

	select {
	case <-waitDone:
		if waitErr != nil {
			t.Fatalf("Main helper exit = %v, want exit status 0", waitErr)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("Main did not exit after shutdown interrupted a Go library call")
	}

	if !fifoClosedAt.Before(waitExitedAt) {
		t.Fatalf("child FIFO EOF observed at %s, not before helper exit at %s", fifoClosedAt, waitExitedAt)
	}

	if elapsed := time.Since(termSentAt); elapsed < minimumShutdownElapsed {
		t.Fatalf("Main exited %s after TERM, want at least %s for the host's 1.5 s process shutdown", elapsed, minimumShutdownElapsed)
	}

	if err := syscall.Kill(childPID, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("managed child remained after Main exited: pid=%d signal error=%v", childPID, err)
	}
}

func waitForShutdownChild(t *testing.T, path string) int {
	t.Helper()

	if pid := readShutdownChild(path, time.Second); pid > 0 {
		return pid
	}

	t.Fatalf("child pid file %q was not written", path)

	return 0
}

func readShutdownChild(path string, timeout time.Duration) int {
	deadline := time.Now().Add(timeout)

	for time.Now().Before(deadline) {
		data, err := os.ReadFile(path)
		if err == nil {
			pid, parseErr := strconv.Atoi(strings.TrimSpace(string(data)))

			if parseErr == nil {
				return pid
			}
		}

		time.Sleep(time.Millisecond)
	}

	return 0
}
