//go:build !windows

package core

import (
	"bytes"
	"context"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestShutdownKillsChildAndClosesListener(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	pidPath := filepath.Join(filepath.Dir(socketPath), "child.pid")
	descendantPIDPath := filepath.Join(filepath.Dir(socketPath), "descendant.pid")

	ctx, cancel := context.WithCancel(context.Background())
	callbackEntered := make(chan struct{})
	callbackRelease := make(chan struct{})
	releaseCallback := func() {
		select {
		case <-callbackRelease:
		default:
			close(callbackRelease)
		}
	}

	t.Cleanup(cancel)
	t.Cleanup(releaseCallback)

	guest := &testGuest{}
	guest.load = func(host *Host) error {
		if err := host.Route(http.MethodGet, "/start", 1, RouteOptions{}); err != nil {
			return err
		}

		return host.Route(http.MethodGet, "/block", 2, RouteOptions{})
	}
	guest.request = func(route int, request Handle) {
		if route == 2 {
			close(callbackEntered)
			<-callbackRelease
			guest.host.Respond(request, Response{Status: http.StatusOK})

			return
		}

		command := "sh -c 'trap \"\" TERM; echo $$ > \"$CORE_DESCENDANT_PID_FILE\"; exec sleep 2' 1>/dev/null & echo $$ > \"$CORE_PID_FILE\"; exec sleep 3600"

		if _, err := guest.host.StartProcess(ProcessSpec{Path: "sh", Args: []string{"-c", command}, Env: []string{"CORE_PID_FILE=" + pidPath, "CORE_DESCENDANT_PID_FILE=" + descendantPIDPath}}); err != nil {
			t.Errorf("StartProcess: %v", err)
		}

		guest.host.Respond(request, Response{Status: http.StatusAccepted})
	}
	runDone := make(chan error, 1)

	go func() {
		runDone <- Run(ctx, Config{SocketPath: socketPath, RequestTimeout: 75 * time.Millisecond}, guest)
	}()

	waitForSocket(t, socketPath)

	client := unixHTTPClient(socketPath)
	response, err := client.Get("http://unix/start")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("start response = %d", response.StatusCode)
	}

	childPID := waitForPIDFile(t, pidPath)
	descendantPID := waitForPIDFile(t, descendantPIDPath)

	t.Cleanup(func() { _ = syscall.Kill(descendantPID, syscall.SIGKILL) })

	blockResponse := make(chan struct{}, 1)

	go func() {
		response, requestErr := client.Get("http://unix/block")

		if response != nil {
			response.Body.Close()
		}

		if requestErr != nil {
			blockResponse <- struct{}{}

			return
		}

		blockResponse <- struct{}{}
	}()

	<-callbackEntered

	shutdownStarted := time.Now()

	cancel()

	deadline := time.Now().Add(time.Second)
	listenerClosed := false

	for time.Now().Before(deadline) {
		connection, dialErr := net.DialTimeout("unix", socketPath, 20*time.Millisecond)

		if dialErr != nil {
			listenerClosed = true

			break
		}

		_ = connection.Close()

		runtime.Gosched()
	}

	if !listenerClosed {
		t.Fatal("listener remained open after shutdown started")
	}

	assertProcessGone(t, childPID)
	releaseCallback()

	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("Run() error = %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not stop within 2 seconds")
	}

	<-blockResponse

	assertProcessGoneImmediately(t, childPID)

	elapsed := time.Since(shutdownStarted)

	if elapsed < 400*time.Millisecond {
		t.Fatalf("Run returned after %s before process-pipe shutdown completed", elapsed)
	}

	if elapsed >= time.Second {
		t.Fatalf("Run returned after %s, want the pipe-idle bound to end the wait before the KILL deadline", elapsed)
	}

	if err := syscall.Kill(descendantPID, 0); err != nil {
		t.Fatalf("descendant was killed before Run returned: %v", err)
	}

	if connection, err := net.DialTimeout("unix", socketPath, 20*time.Millisecond); err == nil {
		connection.Close()
		t.Fatal("listener accepted a connection after shutdown")
	}
}

func TestShutdownSignalHelperProcess(t *testing.T) {
	if os.Getenv("CORE_SHUTDOWN_HELPER") != "1" {
		return
	}

	time.AfterFunc(15*time.Second, func() { os.Exit(3) })

	ctx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)

	defer stopSignals()

	guest := &testGuest{}
	guest.load = func(host *Host) error { return host.Route(http.MethodGet, "/stuck", 1, RouteOptions{}) }
	guest.request = func(_ int, request Handle) {
		if _, err := guest.host.StartProcess(ProcessSpec{Path: "sh", Args: []string{"-c", "echo $$ > \"$CORE_PID_FILE\"; exec sleep 30"}, Env: []string{"CORE_PID_FILE=" + os.Getenv("CORE_PID_FILE")}}); err != nil {
			t.Errorf("StartProcess: %v", err)
		}

		<-make(chan struct{})
	}

	if err := Run(ctx, Config{SocketPath: os.Getenv("CORE_SOCKET_PATH"), RequestTimeout: 75 * time.Millisecond}, guest); err != nil {
		t.Errorf("Run() error = %v", err)
	}

	t.Fatal("Run returned while the guest callback was stuck")
}

func TestShutdownWithStuckLoopCleansChildWithoutExitingProcess(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	runtimeDir := shortTempDir(t)
	socketPath := filepath.Join(runtimeDir, "backend.sock")
	pidPath := filepath.Join(runtimeDir, "child.pid")
	var output bytes.Buffer
	command := exec.Command(os.Args[0], "-test.run=^TestShutdownSignalHelperProcess$")
	command.Env = append(os.Environ(), "CORE_SHUTDOWN_HELPER=1", "CORE_SOCKET_PATH="+socketPath, "CORE_PID_FILE="+pidPath)
	command.Stdout = &output
	command.Stderr = &output

	if err := command.Start(); err != nil {
		t.Fatal(err)
	}

	waitDone := make(chan struct{})
	var waitErr error

	go func() {
		waitErr = command.Wait()

		close(waitDone)
	}()

	defer func() {
		if data, err := os.ReadFile(pidPath); err == nil {
			if pid, parseErr := strconv.Atoi(strings.TrimSpace(string(data))); parseErr == nil {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}

		select {
		case <-waitDone:
		default:
			_ = command.Process.Kill()

			<-waitDone
		}
	}()

	waitForSocket(t, socketPath)

	response, err := unixHTTPClient(socketPath).Get("http://unix/stuck")
	if err == nil {
		response.Body.Close()
	}

	childPID := waitForPIDFile(t, pidPath)

	if err := command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal helper: %v", err)
	}

	select {
	case <-waitDone:
		t.Fatalf("host process exited while a guest callback was stuck (wait error %v): %s", waitErr, output.String())
	case <-time.After(100 * time.Millisecond):
	}

	assertProcessGone(t, childPID)

	if connection, err := net.DialTimeout("unix", socketPath, 20*time.Millisecond); err == nil {
		connection.Close()
		t.Fatal("stuck-loop helper left the listener open")
	}
}

func waitForPIDFile(t *testing.T, path string) int {
	t.Helper()

	deadline := time.Now().Add(time.Second)

	for time.Now().Before(deadline) {
		data, err := os.ReadFile(path)
		if err == nil {
			pid, parseErr := strconv.Atoi(strings.TrimSpace(string(data)))

			if parseErr == nil {
				return pid
			}
		}

		runtime.Gosched()
	}

	t.Fatalf("child pid file %q was not written", path)

	return 0
}

func assertProcessGone(t *testing.T, pid int) {
	t.Helper()

	deadline := time.Now().Add(time.Second)

	for time.Now().Before(deadline) {
		err := syscall.Kill(pid, 0)
		if err == syscall.ESRCH {
			return
		}

		runtime.Gosched()
	}

	t.Fatalf("process %d still exists after shutdown", pid)
}

func assertProcessGoneImmediately(t *testing.T, pid int) {
	t.Helper()

	if err := syscall.Kill(pid, 0); err != syscall.ESRCH {
		t.Fatalf("process %d still exists immediately after Run returned: %v", pid, err)
	}
}
