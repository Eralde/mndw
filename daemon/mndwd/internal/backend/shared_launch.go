package backend

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"

	"mndwd/internal/sharedhost"
)

// sharedHostRuntimeDir cannot be a plugin id because it contains a period.
const sharedHostRuntimeDir = ".shared-host"

type sharedHostLoader interface {
	Load(context.Context, string, []string, map[string]string, io.Writer) (serviceProcess, error)
	Stop(context.Context) error
}

type guestHostProcess interface {
	HostPid() int
}

type managerLoader struct {
	manager *sharedhost.Manager
}

func newManagerLoader(cfg SupervisorConfig) sharedHostLoader {
	return managerLoader{manager: sharedhost.New(sharedHostConfig(cfg))}
}

func (l managerLoader) Load(
	ctx context.Context,
	id string,
	args []string,
	env map[string]string,
	stderr io.Writer,
) (serviceProcess, error) {
	handle, err := l.manager.Load(ctx, id, args, env, stderr)
	if err != nil {
		return nil, err
	}

	if handle == nil {
		return nil, errors.New("shared host returned no plugin handle")
	}

	return handle, nil
}

func (l managerLoader) Stop(ctx context.Context) error {
	return l.manager.Stop(ctx)
}

func sharedHostConfig(cfg SupervisorConfig) sharedhost.Config {
	logger := cfg.Logger

	if logger == nil {
		logger = slog.Default()
	}

	leasePath := filepath.Join(cfg.RuntimeRoot, sharedHostRuntimeDir, "service.lease")

	return sharedhost.Config{
		Executable:      cfg.HostExecutable,
		Path:            os.Getenv("PATH"),
		HostMemoryLimit: cfg.HostMemoryLimit,
		HostStderr:      cfg.HostStderr,
		StopTimeout:     cfg.StopTimeout,
		WriteLease: func(hostPID int) error {
			if err := writeProcessLease(leasePath, hostPID); err != nil {
				logger.Warn("shared host lease write failed", "pid", hostPID, "path", leasePath, "error", err)
			}

			return nil
		},
	}
}

var _ sharedHostLoader = managerLoader{}
var _ serviceProcess = (*sharedhost.Handle)(nil)
var _ guestHostProcess = (*sharedhost.Handle)(nil)
