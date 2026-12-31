//go:build unix

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// lockDataDir takes the exclusive lock of the data directory, which every writer of state.json holds for its whole
// life: the serving daemon and the run of the removal scripts. It does not wait. The lock goes when the process
// ends, however it ends, and the file is not inherited by the plugin processes (Go opens it close-on-exec).
func lockDataDir(dir string, kind lockKind) (release func(), err error) {
	flags := os.O_RDWR

	if kind != lockIfPresent {
		flags |= os.O_CREATE

		if mkdirErr := os.MkdirAll(dir, 0o755); mkdirErr != nil {
			return nil, fmt.Errorf("create data directory: %w", mkdirErr)
		}
	}

	file, err := os.OpenFile(filepath.Join(dir, "mndwd.lock"), flags, 0o600)

	if kind == lockIfPresent && errors.Is(err, os.ErrNotExist) {
		return func() {}, nil
	}

	if err != nil {
		return nil, fmt.Errorf("open data directory lock: %w", err)
	}

	if err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = file.Close()

		if errors.Is(err, unix.EWOULDBLOCK) || errors.Is(err, unix.EAGAIN) {
			return nil, fmt.Errorf("%w: %s", errDataDirBusy, dir)
		}

		return nil, fmt.Errorf("lock data directory: %w", err)
	}

	// The file names the holder. A pid left by an earlier holder is wiped, so that the file never names a process
	// that is not in the directory now.
	_ = file.Truncate(0)

	if kind == lockForDaemon {
		_, _ = fmt.Fprintf(file, "%d\n", os.Getpid())
	}

	return func() { _ = file.Close() }, nil
}
