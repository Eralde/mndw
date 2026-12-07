//go:build unix

package runner

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
)

func configureCommand(command *exec.Cmd) {
	attributes := &syscall.SysProcAttr{Setpgid: true}

	setParentDeathSignal(attributes)

	command.SysProcAttr = attributes
}

func signalProcess(pid int, signal Signal, _ *os.Process) error {
	switch signal {
	case SignalTerm:
		return syscall.Kill(-pid, syscall.SIGTERM)
	case SignalKill:
		return syscall.Kill(-pid, syscall.SIGKILL)
	default:
		return errors.New("runner: unsupported process signal")
	}
}

func exitSignal(err error) int {
	var exitError *exec.ExitError

	if !errors.As(err, &exitError) {
		return 0
	}

	status, ok := exitError.Sys().(syscall.WaitStatus)

	if !ok || !status.Signaled() {
		return 0
	}

	return int(status.Signal())
}
