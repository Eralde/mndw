//go:build linux

package sharedhost

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestHostCrashDrainDeadline(t *testing.T) {
	enableDrainTestSubreaper(t)

	childPIDFile := filepath.Join(t.TempDir(), "child.pid")
	manager := newTestManager(t, func(cfg *Config) { cfg.Path = "/bin:/usr/bin" }, "--child-pid-file", childPIDFile)
	var childPID int

	t.Cleanup(func() {
		if childPID == 0 {
			data, err := os.ReadFile(childPIDFile)
			if errors.Is(err, os.ErrNotExist) {
				return
			}

			if err != nil {
				t.Errorf("read child PID: %v", err)

				return
			}

			childPID, err = strconv.Atoi(strings.TrimSpace(string(data)))
			if err != nil {
				t.Errorf("parse child PID %q: %v", data, err)

				return
			}
		}

		killAndReapDrainChild(t, childPID)
	})

	handle, err := manager.Load(context.Background(), "drain", []string{"crash-with-child"}, nil, nil)
	if err != nil {
		t.Fatalf("Load(drain): %v", err)
	}

	childPID = handle.Pid()

	waited := make(chan error, 1)

	go func() { waited <- handle.Wait() }()

	select {
	case err := <-waited:
		if !errors.Is(err, ErrHostGone) {
			t.Fatalf("Wait = %v, want ErrHostGone", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Wait did not wrap ErrHostGone within 3 seconds")
	}
}

func TestHostCrashAfterHelloKeepsDrainDeadline(t *testing.T) {
	enableDrainTestSubreaper(t)

	childPIDFile := filepath.Join(t.TempDir(), "child.pid")
	var childPID int
	var manager *Manager
	manager = newTestManager(t, func(cfg *Config) { cfg.Path = "/bin:/usr/bin" }, "--die-after-hello-with-child", "--child-pid-file", childPIDFile)
	manager.afterHello = func(h *host) {
		select {
		case <-h.procDone:
		case <-time.After(5 * time.Second):
			t.Error("fake host did not exit after hello")
		}
	}

	t.Cleanup(func() {
		if childPID == 0 {
			data, err := os.ReadFile(childPIDFile)
			if err != nil {
				t.Errorf("read child PID: %v", err)

				return
			}

			childPID, err = strconv.Atoi(strings.TrimSpace(string(data)))
			if err != nil {
				t.Errorf("parse child PID %q: %v", data, err)

				return
			}
		}

		killAndReapDrainChild(t, childPID)
	})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancel()

	started := time.Now()
	_, err := manager.Load(ctx, "after-hello", nil, nil, nil)
	if !errors.Is(err, ErrHostGone) {
		t.Fatalf("Load after host exit = %v, want ErrHostGone", err)
	}

	if elapsed := time.Since(started); elapsed >= 3*time.Second {
		t.Fatalf("Load took %s, want the bounded drain to finish within 3 seconds", elapsed)
	}
}

func enableDrainTestSubreaper(t *testing.T) {
	t.Helper()

	if err := unix.Prctl(unix.PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0); err != nil {
		t.Fatalf("set test process as subreaper: %v", err)
	}

	t.Cleanup(func() {
		if err := unix.Prctl(unix.PR_SET_CHILD_SUBREAPER, 0, 0, 0, 0); err != nil {
			t.Errorf("clear test subreaper setting: %v", err)
		}
	})
}

func killAndReapDrainChild(t *testing.T, pid int) {
	t.Helper()

	if err := unix.Kill(pid, unix.SIGKILL); err != nil && !errors.Is(err, unix.ESRCH) {
		t.Errorf("kill drain child %d: %v", pid, err)
	}

	var status unix.WaitStatus

	for {
		waited, err := unix.Wait4(pid, &status, 0, nil)
		if errors.Is(err, unix.EINTR) {
			continue
		}

		if err != nil {
			t.Errorf("reap drain child %d: %v", pid, err)

			return
		}

		if waited != pid {
			t.Errorf("reaped PID = %d, want drain child %d", waited, pid)
		}

		return
	}
}
