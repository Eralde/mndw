//go:build !linux && !darwin

package backend

import "os/exec"

func configureServiceCommand(command *exec.Cmd) {
	configureExecCommand(command)
}
