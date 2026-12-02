//go:build linux

package runner

import (
	"syscall"
)

func setParentDeathSignal(attributes *syscall.SysProcAttr) {
	// Spec section 4.7 uses KILL as the fast path when the host dies.
	attributes.Pdeathsig = syscall.SIGKILL
}
