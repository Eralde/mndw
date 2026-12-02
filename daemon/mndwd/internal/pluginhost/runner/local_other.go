//go:build !unix

package runner

import (
	"errors"
	"os"
	"os/exec"
)

func configureCommand(_ *exec.Cmd) {}

func signalProcess(_ int, signal Signal, process *os.Process) error {
	switch signal {
	case SignalTerm:
		return process.Signal(os.Interrupt)
	case SignalKill:
		return process.Kill()
	default:
		return errors.New("runner: unsupported process signal")
	}
}

func exitSignal(error) int {
	return 0
}
