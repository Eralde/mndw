//go:build unix

package run

import (
	"errors"
	"os"
	"syscall"
)

func processGroupExists(pgid int) bool {
	if pgid <= 1 {
		return false
	}

	err := syscall.Kill(-pgid, 0)

	return err == nil || !errors.Is(err, syscall.ESRCH)
}

func guestExitStatus(state *os.ProcessState) (int, string) {
	if state == nil {
		return 0, ""
	}

	status, ok := state.Sys().(syscall.WaitStatus)

	if ok && status.Signaled() {
		return -1, status.Signal().String()
	}

	return state.ExitCode(), ""
}
