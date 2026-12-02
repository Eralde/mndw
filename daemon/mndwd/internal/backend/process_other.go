//go:build !linux

package backend

import (
	"errors"
	"log/slog"
	"os"
	"time"
)

func readBootID() (string, error) { return "", errors.New("boot ID is unavailable on this platform") }

func ReadProcessIdentity(_ int) (ProcessIdentity, error) { return ProcessIdentity{}, os.ErrNotExist }

func recoverStaleRuntime(paths RuntimePaths, _ time.Duration, _ *slog.Logger) error {
	lease, err := ReadServiceLease(paths.ServiceLease)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		_ = removeIfExists(paths.ServiceLease)

		return err
	}

	if _, err := validateServiceLease(lease, systemProcessReader{}); err != nil {
		_ = removeRuntimeEvidence(paths)

		return err
	}

	return removeRuntimeEvidence(paths)
}
