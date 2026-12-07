package backend

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"time"
)

type ServiceLease struct {
	BootID         string `json:"bootId"`
	PID            int    `json:"pid"`
	PGID           int    `json:"pgid"`
	StartTimeTicks uint64 `json:"startTimeTicks"`
	ExecutablePath string `json:"executablePath"`
	ExecutableDev  uint64 `json:"executableDev"`
	ExecutableIno  uint64 `json:"executableIno"`
	Guest          bool   `json:"guest,omitempty"`
	SessionID      int    `json:"sessionId,omitempty"`
}

func WriteServiceLease(path string, lease ServiceLease) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("create lease directory: %w", err)
	}

	data, err := json.Marshal(lease)
	if err != nil {
		return fmt.Errorf("encode lease: %w", err)
	}

	data = append(data, '\n')

	if err := writeServiceLeaseAtomic(path, data); err != nil {
		return fmt.Errorf("persist lease: %w", err)
	}

	return nil
}

// writeServiceLeaseAtomic writes a temporary file and renames it into place without syncing the file or directory,
// unlike fsutil.WriteFileAtomic. A lease is valid only within the boot that wrote it and is read through the page
// cache, so syncing would add flash writes and time under Supervisor.mu during readiness refresh.
func writeServiceLeaseAtomic(path string, data []byte) error {
	temporary, err := os.CreateTemp(filepath.Dir(path), ".service-lease-*")
	if err != nil {
		return fmt.Errorf("create temporary file: %w", err)
	}

	temporaryPath := temporary.Name()

	defer func() {
		_ = temporary.Close()
		_ = os.Remove(temporaryPath)
	}()

	if err := temporary.Chmod(0o600); err != nil {
		return fmt.Errorf("chmod temporary file: %w", err)
	}

	if written, err := temporary.Write(data); err != nil {
		return fmt.Errorf("write temporary file: %w", err)
	} else if written != len(data) {
		return fmt.Errorf("write temporary file: %w", io.ErrShortWrite)
	}

	if err := temporary.Close(); err != nil {
		return fmt.Errorf("close temporary file: %w", err)
	}

	if err := os.Rename(temporaryPath, path); err != nil {
		return fmt.Errorf("rename temporary file: %w", err)
	}

	return nil
}

func ReadServiceLease(path string) (ServiceLease, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return ServiceLease{}, err
	}

	if !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 {
		return ServiceLease{}, fmt.Errorf("lease is not a private regular file")
	}

	file, err := os.Open(path)
	if err != nil {
		return ServiceLease{}, err
	}

	defer file.Close()

	var lease ServiceLease

	if err := json.NewDecoder(file).Decode(&lease); err != nil {
		return ServiceLease{}, fmt.Errorf("decode lease: %w", err)
	}

	return lease, nil
}

func recoverStaleRuntimeRoot(runtimeRoot string, timeout time.Duration, logger *slog.Logger) {
	if logger == nil {
		logger = slog.Default()
	}

	err := recoverStaleRuntimeRootWith(runtimeRoot,
		func(paths RuntimePaths) error { return recoverStaleRuntime(paths, timeout, logger) },
		func(pluginID string, err error) {
			logger.Warn("stale service recovery failed", "plugin", pluginID, "error", err)
		},
	)
	if err != nil {
		logger.Warn("scan stale service leases failed", "runtimeRoot", runtimeRoot, "error", err)
	}
}

// recoverStaleRuntimeRootWith visits the shared-host lease before plugin leases, then each plugin directory.
func recoverStaleRuntimeRootWith(
	runtimeRoot string,
	recover func(RuntimePaths) error,
	onError func(string, error),
) error {
	entries, err := os.ReadDir(runtimeRoot)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return err
	}

	recoverLease := func(paths RuntimePaths) {
		if _, err := os.Lstat(paths.ServiceLease); errors.Is(err, os.ErrNotExist) {
			return
		} else if err != nil {
			onError(paths.PluginID, err)

			return
		}

		if err := recover(paths); err != nil {
			onError(paths.PluginID, err)
		}
	}

	if sharedHostPaths, pathsErr := NewRuntimePaths(runtimeRoot, sharedHostRuntimeDir); pathsErr == nil {
		if info, err := os.Lstat(sharedHostPaths.PluginDir); err == nil && info.IsDir() {
			recoverLease(sharedHostPaths)
		} else if err != nil && !errors.Is(err, os.ErrNotExist) {
			onError(sharedHostRuntimeDir, err)
		}
	}

	for _, entry := range entries {
		if !entry.IsDir() || entry.Name() == sharedHostRuntimeDir {
			continue
		}

		paths, err := NewRuntimePaths(runtimeRoot, entry.Name())
		if err != nil {
			continue
		}

		recoverLease(paths)
	}

	return nil
}
