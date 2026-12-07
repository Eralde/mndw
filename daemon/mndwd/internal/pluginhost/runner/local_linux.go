//go:build linux

package runner

import (
	"syscall"
)

func setParentDeathSignal(attributes *syscall.SysProcAttr) {
	// Use KILL as the fast path when the host dies.
	attributes.Pdeathsig = syscall.SIGKILL
}
