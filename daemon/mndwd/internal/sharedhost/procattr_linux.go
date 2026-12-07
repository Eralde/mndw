//go:build linux

package sharedhost

import (
	"os/exec"
	"syscall"
)

// detach gives the host its own session, as a backend service has, and has the
// kernel TERM it when the daemon dies.
func detach(command *exec.Cmd) {
	command.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Pdeathsig: syscall.SIGTERM}
}
