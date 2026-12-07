//go:build unix

package run

import (
	"errors"
	"syscall"
)

func processGroupExists(pgid int) bool {
	if pgid <= 1 {
		return false
	}

	err := syscall.Kill(-pgid, 0)

	return err == nil || !errors.Is(err, syscall.ESRCH)
}
