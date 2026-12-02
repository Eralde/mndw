//go:build !linux

package backend

import (
	"log/slog"
	"os/exec"
	"time"
)

func waitServiceProcess(command *exec.Cmd, _ time.Duration, _ *slog.Logger) error {
	return command.Wait()
}
