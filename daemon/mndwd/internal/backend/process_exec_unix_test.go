//go:build darwin || linux

package backend

import (
	"bufio"
	"errors"
	"os"
	"os/exec"
	"syscall"
	"testing"
	"time"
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
