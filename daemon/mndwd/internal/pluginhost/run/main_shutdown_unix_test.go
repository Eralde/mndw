//go:build !windows

package run

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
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

func TestTestHostMainHelperProcess(t *testing.T) {
	if os.Getenv("MNDW_TEST_HOST_MAIN_HELPER") != "1" {
		return
	}

	for index, argument := range os.Args {
		if argument == "--" {
			os.Exit(Main(os.Args[index+1:]))
		}
	}

	os.Exit(2)
}

func TestTestHostStdinEOFStopsHost(t *testing.T) {
	dir := t.TempDir()
	process := startTestHostProcess(t, dir)

	waitTestHostReady(t, process)

	if err := process.stdin.Close(); err != nil {
		t.Fatalf("close host stdin: %v", err)
	}

	if err := process.waitWithin(5 * time.Second); err != nil {
		t.Fatalf("host exit after stdin EOF: %v stderr=%q", err, process.stderr.String())
	}

	if process.cmd.ProcessState.ExitCode() != 0 {
		t.Fatalf("host exit code after stdin EOF = %d, want 0", process.cmd.ProcessState.ExitCode())
	}

	if got := process.stderr.String(); got != "test host: stdin closed, stopping\n" {
		t.Fatalf("stderr after stdin EOF = %q, want the one-line stop notice", got)
	}
}

func TestTestHostStdinNilStopsBeforeLoad(t *testing.T) {
	process := startTestHostProcessWithOptions(t, t.TempDir(), "--test", true, false)

	if err := process.waitWithin(5 * time.Second); err != nil {
		t.Fatalf("host exit with stdin at EOF before load: %v stderr=%q", err, process.stderr.String())
	}

	if code := process.cmd.ProcessState.ExitCode(); code != 0 {
		t.Fatalf("host exit code with stdin at EOF = %d, want 0; stderr=%q", code, process.stderr.String())
	}

	if strings.Contains(process.stderr.String(), "panic:") {
		t.Fatalf("host panicked with stdin at EOF: %q", process.stderr.String())
	}

	if got := process.stderr.String(); got != "test host: stdin closed, stopping\n" {
		t.Fatalf("stderr with stdin at EOF = %q, want the one-line stop notice", got)
	}
}

func TestTestHostSingleDashFlagStartsLifeline(t *testing.T) {
	process := startTestHostProcessWithOptions(t, t.TempDir(), "-test", false, false)

	waitTestHostReady(t, process)

	if err := process.stdin.Close(); err != nil {
		t.Fatalf("close host stdin: %v", err)
	}

	if err := process.waitWithin(5 * time.Second); err != nil {
		t.Fatalf("host exit after -test stdin EOF: %v stderr=%q", err, process.stderr.String())
	}

	if process.cmd.ProcessState.ExitCode() != 0 || process.stderr.String() != "test host: stdin closed, stopping\n" {
		t.Fatalf("-test host exit=%d stderr=%q, want clean exit and one stop notice", process.cmd.ProcessState.ExitCode(), process.stderr.String())
	}
}

func TestTestHostStdinEOFPreservesPreListenFailure(t *testing.T) {
	process := startTestHostProcessWithOptions(t, t.TempDir(), "--test", true, true)
	err := process.waitWithin(5 * time.Second)
	var exitErr *exec.ExitError

	if err == nil || !errors.As(err, &exitErr) {
		t.Fatalf("host exit after EOF and missing scenario = %v, want a non-zero exit; stderr=%q", err, process.stderr.String())
	}

	if code := exitErr.ExitCode(); code == 0 {
		t.Fatalf("host exit code after pre-listen failure and stdin EOF = 0, want non-zero; stderr=%q", process.stderr.String())
	}

	if got := process.stderr.String(); strings.Count(got, "\n") != 1 || !strings.Contains(got, "missing-scenario.json") {
		t.Fatalf("stderr after pre-listen failure and stdin EOF = %q, want its single failure line", got)
	}
}

func TestTestHostExitsCleanlyOnSignals(t *testing.T) {
	for _, test := range []struct {
		name   string
		signal os.Signal
	}{
		{name: "interrupt", signal: os.Interrupt},
		{name: "terminate", signal: syscall.SIGTERM},
	} {
		t.Run(test.name, func(t *testing.T) {
			process := startTestHostProcess(t, t.TempDir())

			waitTestHostReady(t, process)

			if err := process.cmd.Process.Signal(test.signal); err != nil {
				t.Fatalf("send %s: %v", test.name, err)
			}

			if err := process.waitWithin(5 * time.Second); err != nil {
				t.Fatalf("host exit after %s: %v stderr=%q", test.name, err, process.stderr.String())
			}

			if process.cmd.ProcessState.ExitCode() != 0 {
				t.Fatalf("host exit code after %s = %d, want 0", test.name, process.cmd.ProcessState.ExitCode())
			}
		})
	}
}

type testHostProcess struct {
	cmd    *exec.Cmd
	stdin  *os.File
	wait   chan error
	stderr bytes.Buffer
	socket string
}

func startTestHostProcess(t *testing.T, dir string) *testHostProcess {
	return startTestHostProcessWithOptions(t, dir, "--test", false, false)
}

func startTestHostProcessWithOptions(t *testing.T, dir, testFlag string, nilStdin, missingScenario bool) *testHostProcess {
	t.Helper()

	scriptPath := filepath.Join(dir, "main.lua")

	script := "local mndw = require(\"mndw\")\n" +
		"mndw.http(\"GET\", \"/test\", function() return {body = \"ready\"} end)\n"

	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	manifestPath := writeTestHostManifest(t, dir, "embedded-lua", nil, nil, nil)
	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"unused\"}")

	if missingScenario {
		scenarioPath = filepath.Join(dir, "missing-scenario.json")
	}

	environment := testHostEnvironment(dir)
	args := []string{testFlag, scenarioPath, "--manifest", manifestPath, "--lua", scriptPath}
	commandArgs := append([]string{"-test.run=^TestTestHostMainHelperProcess$", "--"}, args...)
	command := exec.Command(os.Args[0], commandArgs...)
	command.Env = append(os.Environ(), "MNDW_TEST_HOST_MAIN_HELPER=1")

	for name, value := range environment {
		command.Env = append(command.Env, name+"="+value)
	}

	command.Stdout = io.Discard
	process := &testHostProcess{cmd: command, wait: make(chan error, 1), socket: environment["MNDW_BACKEND_SOCKET"]}
	command.Stderr = &process.stderr
	var reader *os.File
	var err error

	if !nilStdin {
		var writer *os.File
		reader, writer, err = os.Pipe()
		if err != nil {
			t.Fatalf("create host stdin pipe: %v", err)
		}

		process.stdin = writer
		command.Stdin = reader
	}

	if err := command.Start(); err != nil {
		if reader != nil {
			_ = reader.Close()
			_ = process.stdin.Close()
		}

		t.Fatalf("start host process: %v", err)
	}

	if reader != nil {
		_ = reader.Close()
	}

	go func() { process.wait <- command.Wait() }()

	t.Cleanup(func() {
		if process.stdin != nil {
			_ = process.stdin.Close()
		}

		if process.cmd.ProcessState != nil {
			return
		}

		select {
		case <-process.wait:
		default:
			_ = process.cmd.Process.Kill()

			<-process.wait
		}
	})

	return process
}

func waitTestHostReady(t *testing.T, process *testHostProcess) {
	t.Helper()

	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{Timeout: 100 * time.Millisecond}).DialContext(ctx, "unix", process.socket)
	}}

	defer transport.CloseIdleConnections()

	client := &http.Client{Transport: transport, Timeout: 200 * time.Millisecond}
	deadline := time.NewTimer(3 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		select {
		case err := <-process.wait:
			t.Fatalf("host exited before readiness: %v stderr=%q", err, process.stderr.String())
		default:
		}

		response, err := client.Get("http://unix/_mndw/ready")
		if err == nil {
			_ = response.Body.Close()

			if response.StatusCode == http.StatusOK {
				return
			}
		}

		select {
		case <-deadline.C:
			t.Fatalf("host did not become ready: stderr=%q", process.stderr.String())
		case <-ticker.C:
		}
	}
}

func (process *testHostProcess) waitWithin(timeout time.Duration) error {
	timer := time.NewTimer(timeout)

	defer timer.Stop()

	select {
	case err := <-process.wait:
		return err
	case <-timer.C:
		return fmt.Errorf("host did not exit within %s", timeout)
	}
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

func TestTermClosesSocketsWith1012BeforeShutdownHook(t *testing.T) {
	dir := shortShutdownTempDir(t)
	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	source := `local mndw = require("mndw")
mndw.on_shutdown(function() mndw.log("shutdown-hook-start") end)
mndw.websocket("/updates", {}, function(ws)
  mndw.log("socket-handler-open")
  -- Keep the handler active after the marker so TERM lands before the receive yield.
  local receiveAt = mndw.now() + 0.05
  while mndw.now() < receiveAt do end
  local data, code = ws:receive()
  if data == nil then mndw.log("socket-closed-event:" .. tostring(code)) end
end)
`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	declarations := `{"hostApi":1,"routes":[{"id":"updates","transport":"websocket","path":"/updates"}]}`
	host := startShutdownHost(t, dir, script, socket, declarations, "")
	transport := shutdownHTTPTransport(socket)

	defer transport.CloseIdleConnections()

	client := &http.Client{Transport: transport, Timeout: 2 * time.Second}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	connection, _, err := websocket.Dial(ctx, "ws://unix/updates", &websocket.DialOptions{HTTPClient: client})

	cancel()

	if err != nil {
		t.Fatalf("dial /updates: %v", err)
	}

	defer connection.CloseNow()

	host.waitForLine(t, "socket-handler-open", 2*time.Second)

	if err := host.command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal host: %v", err)
	}

	readCtx, readCancel := context.WithTimeout(context.Background(), 2*time.Second)
	_, _, readErr := connection.Read(readCtx)

	readCancel()

	if websocket.CloseStatus(readErr) != 1012 {
		t.Fatalf("WebSocket close = %v (status %d), want 1012", readErr, websocket.CloseStatus(readErr))
	}

	if err := host.wait(t, 4*time.Second); err != nil {
		t.Fatalf("host exit after TERM: %v", err)
	}

	host.readRemainingLines()

	closedAt := host.lineIndex("socket-closed-event:")
	hookAt := host.lineIndex("shutdown-hook-start")

	if closedAt < 0 || hookAt < 0 || closedAt >= hookAt {
		t.Fatalf("shutdown output order = %q, want socket close event before shutdown hook", host.output())
	}
}

func TestTermClosesUnresponsiveSocketThenRunsStorageHook(t *testing.T) {
	dir := shortShutdownTempDir(t)
	dataDir := filepath.Join(dir, "data")
	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	source := `local mndw = require("mndw")
mndw.on_shutdown(function()
  mndw.log("shutdown-hook-start")
  assert(mndw.storage.write("shutdown.json", [[{"saved":true}]]))
  mndw.log("shutdown-hook-storage-written")
end)
mndw.websocket("/updates", {}, function(ws)
  mndw.log("socket-handler-open")
  local data, code = ws:receive()
  if data == nil then mndw.log("socket-handler-closed:" .. tostring(code)) end
end)
`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	declarations := `{"hostApi":1,"hostServices":{"storage":1},"routes":[{"id":"updates","transport":"websocket","path":"/updates"}]}`
	host := startShutdownHost(t, dir, script, socket, declarations, dataDir)
	transport := shutdownHTTPTransport(socket)
	client := &http.Client{Transport: transport, Timeout: 2 * time.Second}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	connection, _, err := websocket.Dial(ctx, "ws://unix/updates", &websocket.DialOptions{HTTPClient: client})

	cancel()
	transport.CloseIdleConnections()

	if err != nil {
		t.Fatalf("dial /updates: %v", err)
	}

	defer connection.CloseNow()

	host.waitForLine(t, "socket-handler-open", 2*time.Second)

	termSentAt := time.Now()

	if err := host.command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal host: %v", err)
	}

	if err := host.wait(t, 7*time.Second); err != nil {
		t.Fatalf("host exit after TERM with an unresponsive WebSocket peer: %v", err)
	}

	if elapsed := time.Since(termSentAt); elapsed >= 2500*time.Millisecond {
		t.Fatalf("host exited after %s with an unresponsive WebSocket peer, want under 2.5 seconds (1 s socket wait plus 1.5 s margin)", elapsed)
	}

	host.readRemainingLines()

	value, err := os.ReadFile(filepath.Join(dataDir, "shutdown.json"))
	if err != nil || string(value) != `{"saved":true}` {
		t.Fatalf("shutdown storage = %q err=%v, want saved document", value, err)
	}

	if host.lineIndex("shutdown-hook-storage-written") < 0 {
		t.Fatalf("shutdown hook log missing before exit: %q", host.output())
	}

	closedAt := host.lineIndex("socket-handler-closed:")
	hookAt := host.lineIndex("shutdown-hook-start")

	if closedAt < 0 || hookAt < 0 || closedAt >= hookAt {
		t.Fatalf("shutdown output order = %q, want socket scope closed before shutdown hook", host.output())
	}
}

func TestTermInterruptsBusyHandlerAfterGrace(t *testing.T) {
	dir := shortShutdownTempDir(t)
	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	source := `local mndw = require("mndw")
mndw.http("GET", "/busy", function()
  mndw.log("busy-handler-start")
  while true do end
end)
`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	declarations := `{"hostApi":1,"routes":[{"id":"busy","transport":"http","method":"GET","path":"/busy"}]}`
	host := startShutdownHost(t, dir, script, socket, declarations, "")
	transport := shutdownHTTPTransport(socket)

	defer transport.CloseIdleConnections()

	client := &http.Client{Transport: transport, Timeout: 2 * time.Second}
	requestDone := make(chan struct{}, 1)

	go func() {
		response, err := client.Get("http://unix/busy")

		if response != nil {
			_ = response.Body.Close()
		}

		_ = err
		requestDone <- struct{}{}
	}()

	host.waitForLine(t, "busy-handler-start", 2*time.Second)

	termSentAt := time.Now()

	if err := host.command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal host: %v", err)
	}

	if err := host.wait(t, 2*time.Second); err != nil {
		t.Fatalf("host exit after TERM with a busy handler: %v", err)
	}

	if elapsed := time.Since(termSentAt); elapsed >= time.Second {
		t.Fatalf("host exited after %s with a busy handler, want under 1 second", elapsed)
	}

	select {
	case <-requestDone:
	case <-time.After(time.Second):
		t.Fatal("HTTP request did not end after the busy handler was interrupted")
	}
}

func TestTermRefusesNewWorkWith503(t *testing.T) {
	dir := shortShutdownTempDir(t)
	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	source := `local mndw = require("mndw")
mndw.on_shutdown(function()
  mndw.log("shutdown-hook-start")
  mndw.sleep(0.3)
  mndw.log("shutdown-hook-finished")
end)
mndw.http("GET", "/state", function() return {body = "ready"} end)
mndw.websocket("/updates", {}, function() end)
`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	declarations := `{"hostApi":1,"routes":[{"id":"state","transport":"http","method":"GET","path":"/state"},{"id":"updates","transport":"websocket","path":"/updates"}]}`
	host := startShutdownHost(t, dir, script, socket, declarations, "")
	client := &http.Client{Transport: shutdownHTTPTransport(socket), Timeout: time.Second}

	if err := host.command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal host: %v", err)
	}

	host.waitForLine(t, "shutdown-hook-start", 2*time.Second)

	response, err := client.Get("http://unix/state")
	if err != nil {
		t.Fatalf("GET /state during shutdown: %v", err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("GET /state during shutdown status = %d, want 503", response.StatusCode)
	}

	websocketContext, websocketCancel := context.WithTimeout(context.Background(), time.Second)
	_, websocketResponse, websocketErr := websocket.Dial(websocketContext, "ws://unix/updates", &websocket.DialOptions{HTTPClient: client})

	websocketCancel()

	if websocketErr == nil || websocketResponse == nil || websocketResponse.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("WebSocket upgrade during shutdown = response %v err %v, want HTTP 503", websocketResponse, websocketErr)
	}

	_ = websocketResponse.Body.Close()

	host.waitForLine(t, "shutdown-hook-finished", time.Second)

	if err := host.wait(t, 4*time.Second); err != nil {
		t.Fatalf("host exit after TERM: %v", err)
	}
}

func TestTermRefusesInflightWorkBeforeShutdownHookEnds(t *testing.T) {
	dir := shortShutdownTempDir(t)
	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	source := `local mndw = require("mndw")
mndw.on_shutdown(function()
  mndw.log("shutdown-hook-start")
  mndw.sleep(3)
  mndw.log("shutdown-hook-finished")
end)
mndw.http("GET", "/pending", function()
  mndw.log("inflight-handler-started")
  mndw.sleep(10)
  return {body = "late"}
end)
`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	declarations := `{"hostApi":1,"routes":[{"id":"pending","transport":"http","method":"GET","path":"/pending"}]}`
	host := startShutdownHost(t, dir, script, socket, declarations, "")
	client := &http.Client{Transport: shutdownHTTPTransport(socket), Timeout: 5 * time.Second}
	responseDone := make(chan int, 1)
	requestErr := make(chan error, 1)

	go func() {
		response, err := client.Get("http://unix/pending")
		if err != nil {
			requestErr <- err

			return
		}

		_ = response.Body.Close()
		responseDone <- response.StatusCode
	}()

	host.waitForLine(t, "inflight-handler-started", time.Second)

	if err := host.command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal host: %v", err)
	}

	host.waitForLine(t, "shutdown-hook-start", time.Second)

	hookStartedAt := time.Now()

	select {
	case err := <-requestErr:
		t.Fatalf("in-flight request: %v", err)
	case status := <-responseDone:
		if status != http.StatusServiceUnavailable {
			t.Fatalf("in-flight request status = %d, want 503", status)
		}
	case <-time.After(750 * time.Millisecond):
		t.Fatal("in-flight request did not receive 503 while the shutdown hook was still running")
	}

	if time.Since(hookStartedAt) >= 3*time.Second {
		t.Fatal("shutdown hook finished before the in-flight response was checked")
	}

	host.waitForLine(t, "shutdown-hook-finished", 4*time.Second)

	if err := host.wait(t, 5*time.Second); err != nil {
		t.Fatalf("host exit after TERM: %v", err)
	}
}

func TestTermClosesIdleKeepAliveConnection(t *testing.T) {
	dir := shortShutdownTempDir(t)
	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	source := `local mndw = require("mndw")
mndw.http("GET", "/state", function() return {body = "ready"} end)
`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	declarations := `{"hostApi":1,"routes":[{"id":"state","transport":"http","method":"GET","path":"/state"}]}`
	host := startShutdownHost(t, dir, script, socket, declarations, "")
	transport := shutdownHTTPTransport(socket)
	client := &http.Client{Transport: transport}

	t.Cleanup(transport.CloseIdleConnections)

	for index := 0; index < 2; index++ {
		reused := false
		request, err := http.NewRequest(http.MethodGet, "http://unix/state", nil)
		if err != nil {
			t.Fatal(err)
		}

		trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) { reused = info.Reused }}
		response, err := client.Do(request.WithContext(httptrace.WithClientTrace(request.Context(), trace)))
		if err != nil {
			t.Fatalf("GET state %d: %v", index, err)
		}

		body, readErr := io.ReadAll(response.Body)
		_ = response.Body.Close()

		if readErr != nil || response.StatusCode != http.StatusOK || string(body) != "ready" {
			t.Fatalf("GET state %d = %d %q err=%v", index, response.StatusCode, body, readErr)
		}

		if index == 1 && !reused {
			t.Fatal("second request did not reuse the keep-alive connection")
		}
	}

	termSentAt := time.Now()

	if err := host.command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal host: %v", err)
	}

	if err := host.wait(t, 3*time.Second); err != nil {
		t.Fatalf("host exit after TERM with idle keep-alive connection: %v", err)
	}

	if elapsed := time.Since(termSentAt); elapsed >= 3*time.Second {
		t.Fatalf("host exited after %s with idle keep-alive connection, want under 3 seconds", elapsed)
	}

	if _, err := os.Stat(socket); !os.IsNotExist(err) {
		t.Fatalf("socket exists after host exit: stat error %v", err)
	}
}

func TestTermWaitsForSocketRemovalBeforeExit(t *testing.T) {
	dir := shortShutdownTempDir(t)
	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	source := `local mndw = require("mndw")
mndw.http("GET", "/state", function() return {body = "ready"} end)
`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	declarations := `{"hostApi":1,"routes":[{"id":"state","transport":"http","method":"GET","path":"/state"}]}`
	host := startShutdownHost(t, dir, script, socket, declarations, "")
	termSentAt := time.Now()

	if err := host.command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal host: %v", err)
	}

	if err := host.wait(t, 2*time.Second); err != nil {
		t.Fatalf("host exit after TERM with no shutdown hook: %v", err)
	}

	host.readRemainingLines()

	if elapsed := time.Since(termSentAt); elapsed >= time.Second {
		t.Fatalf("host exited after %s with no shutdown hook, want under 1 second; output: %q", elapsed, host.output())
	}

	if _, err := os.Stat(socket); !os.IsNotExist(err) {
		t.Fatalf("socket exists after host exit: stat error %v", err)
	}
}

func TestShutdownHookGetsFiveSeconds(t *testing.T) {
	t.Run("finishes delayed storage write", func(t *testing.T) {
		dir := shortShutdownTempDir(t)
		dataDir := filepath.Join(dir, "data")
		script := filepath.Join(dir, "main.lua")
		socket := filepath.Join(dir, "s")
		source := `local mndw = require("mndw")
mndw.on_shutdown(function()
  mndw.log("shutdown-hook-start")
  mndw.sleep(3)
  assert(mndw.storage.write("shutdown.json", [[{"saved":true}]]))
  mndw.log("shutdown-hook-storage-written")
end)
`

		if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
			t.Fatal(err)
		}

		declarations := `{"hostApi":1,"hostServices":{"storage":1}}`
		host := startShutdownHost(t, dir, script, socket, declarations, dataDir)
		termSentAt := time.Now()

		if err := host.command.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatalf("signal host: %v", err)
		}

		host.waitForLine(t, "shutdown-hook-start", 2*time.Second)

		if err := host.wait(t, 6*time.Second); err != nil {
			t.Fatalf("host exit after TERM: %v", err)
		}

		elapsed := time.Since(termSentAt)

		if elapsed < 2500*time.Millisecond || elapsed >= 5*time.Second {
			t.Fatalf("host exit after TERM = %s, want the 3 s hook to finish before its 5 s deadline", elapsed)
		}

		host.readRemainingLines()

		value, err := os.ReadFile(filepath.Join(dataDir, "shutdown.json"))
		if err != nil || string(value) != `{"saved":true}` {
			t.Fatalf("shutdown storage = %q err=%v, want saved document", value, err)
		}

		if host.lineIndex("shutdown-hook-storage-written") < 0 {
			t.Fatalf("shutdown log missing before exit: %q", host.output())
		}

		if _, err := os.Stat(socket); !os.IsNotExist(err) {
			t.Fatalf("socket exists after host exit: stat error %v", err)
		}
	})

	t.Run("cuts off unfinished hook at deadline", func(t *testing.T) {
		dir := shortShutdownTempDir(t)
		script := filepath.Join(dir, "main.lua")
		socket := filepath.Join(dir, "s")
		source := `local mndw = require("mndw")
mndw.on_shutdown(function()
  mndw.log("shutdown-hook-loop-start")
  while true do mndw.sleep(0.1) end
end)
`

		if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
			t.Fatal(err)
		}

		host := startShutdownHost(t, dir, script, socket, `{"hostApi":1}`, "")
		termSentAt := time.Now()

		if err := host.command.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatalf("signal host: %v", err)
		}

		host.waitForLine(t, "shutdown-hook-loop-start", 2*time.Second)

		if err := host.wait(t, 7*time.Second); err != nil {
			t.Fatalf("host exit after TERM: %v", err)
		}

		elapsed := time.Since(termSentAt)

		if elapsed < 4500*time.Millisecond || elapsed > 7*time.Second {
			t.Fatalf("host exit after TERM = %s, want hook deadline near 5 s and below 7 s", elapsed)
		}

		if _, err := os.Stat(socket); !os.IsNotExist(err) {
			t.Fatalf("socket exists after host exit: stat error %v", err)
		}
	})
}

type shutdownHost struct {
	command  *exec.Cmd
	waitDone chan error
	lines    chan string
	observed []string
}

func shortShutdownTempDir(t *testing.T) string {
	t.Helper()

	directory, err := os.MkdirTemp("", "mndw-shutdown-")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(directory) })

	return directory
}

func startShutdownHost(t *testing.T, dir, script, socket, declarations, dataDir string) *shutdownHost {
	t.Helper()

	command := exec.Command(os.Args[0], "-test.run=^TestMainShutdownHelperProcess$")
	command.Env = append(shutdownHostEnvironment(),
		"MNDW_LUA_SHUTDOWN_HELPER=1",
		"MNDW_LUA_SHUTDOWN_SCRIPT="+script,
		"MNDW_BACKEND_SOCKET="+socket,
		"MNDW_BACKEND_PROTOCOL=1",
		"MNDW_PLUGIN_ID=test.shutdown",
		"MNDW_PLUGIN_DIR="+dir,
		"MNDW_PLUGIN_DATA_DIR="+dataDir,
		services.DeclarationsEnv+"="+declarations,
	)
	command.Stdout = io.Discard
	stderr, err := command.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}

	if err := command.Start(); err != nil {
		t.Fatal(err)
	}

	host := &shutdownHost{command: command, waitDone: make(chan error, 1), lines: make(chan string, 64)}

	go func() {
		scanner := bufio.NewScanner(stderr)

		for scanner.Scan() {
			host.lines <- scanner.Text()
		}

		close(host.lines)
	}()

	go func() { host.waitDone <- command.Wait() }()

	t.Cleanup(func() {
		select {
		case <-host.waitDone:
		default:
			_ = command.Process.Kill()

			<-host.waitDone
		}
	})

	transport := shutdownHTTPTransport(socket)

	defer transport.CloseIdleConnections()

	client := &http.Client{Transport: transport, Timeout: 100 * time.Millisecond}
	deadline := time.NewTimer(2 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		response, requestErr := client.Get("http://unix/_mndw/ready")

		if requestErr == nil {
			response.Body.Close()

			if response.StatusCode == http.StatusOK {
				return host
			}
		}

		select {
		case <-deadline.C:
			t.Fatalf("shutdown host did not become ready")
		case <-ticker.C:
		}
	}
}

// Race-enabled helper processes otherwise sleep for one second after shutdown,
// which would measure the race runtime's exit delay instead of host shutdown.
func shutdownHostEnvironment() []string {
	environment := os.Environ()
	options := strings.Fields(os.Getenv("GORACE"))
	filtered := options[:0]

	for _, option := range options {
		if !strings.HasPrefix(option, "atexit_sleep_ms=") {
			filtered = append(filtered, option)
		}
	}

	filtered = append(filtered, "atexit_sleep_ms=0")
	raceOptions := "GORACE=" + strings.Join(filtered, " ")

	for index, variable := range environment {
		if strings.HasPrefix(variable, "GORACE=") {
			environment[index] = raceOptions

			return environment
		}
	}

	return append(environment, raceOptions)
}

func shutdownHTTPTransport(socket string) *http.Transport {
	return &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{Timeout: 100 * time.Millisecond}).DialContext(ctx, "unix", socket)
	}}
}

func (host *shutdownHost) waitForLine(t *testing.T, contains string, timeout time.Duration) {
	t.Helper()

	timer := time.NewTimer(timeout)

	defer timer.Stop()

	for {
		select {
		case line, ok := <-host.lines:
			if !ok {
				t.Fatalf("host exited before writing %q: %s", contains, host.output())
			}

			host.observed = append(host.observed, line)

			if strings.Contains(line, contains) {
				return
			}
		case <-timer.C:
			t.Fatalf("host did not write %q: %s", contains, host.output())
		}
	}
}

func (host *shutdownHost) wait(t *testing.T, timeout time.Duration) error {
	t.Helper()

	timer := time.NewTimer(timeout)

	defer timer.Stop()

	select {
	case err := <-host.waitDone:
		host.waitDone <- err

		return err
	case <-timer.C:
		_ = host.command.Process.Kill()
		err := <-host.waitDone
		host.waitDone <- err

		host.readRemainingLines()

		return fmt.Errorf("host did not exit within %s; output: %s", timeout, host.output())
	}
}

func (host *shutdownHost) readRemainingLines() {
	for line := range host.lines {
		host.observed = append(host.observed, line)
	}
}

func (host *shutdownHost) lineIndex(contains string) int {
	for index, line := range host.observed {
		if strings.Contains(line, contains) {
			return index
		}
	}

	return -1
}

func (host *shutdownHost) output() string {
	return strings.Join(host.observed, "\n")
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
