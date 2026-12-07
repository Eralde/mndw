//go:build !windows

package luabind

import (
	"errors"
	"syscall"
	"testing"
	"time"
)

func waitForProcessExit(t *testing.T, pid int) bool {
	t.Helper()

	deadline := time.NewTimer(time.Second)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		err := syscall.Kill(pid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return true
		}

		select {
		case <-deadline.C:
			return false
		case <-ticker.C:
		}
	}
}
