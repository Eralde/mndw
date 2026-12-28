//go:build unix

package main

import (
	"bytes"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// Rule: only a data directory that is in use stops the daemon. A lock that cannot be taken for any other reason is
// one warning, and the daemon starts as it did before the lock existed.
func TestLockForServingStopsTheDaemonOnlyForABusyDirectory(t *testing.T) {
	t.Run("a directory in use", func(t *testing.T) {
		dir := t.TempDir()

		release, err := lockDataDir(dir, lockForRun)
		if err != nil {
			t.Fatal(err)
		}

		defer release()

		if _, err := lockForServing(dir, slog.New(slog.DiscardHandler)); !errors.Is(err, errDataDirBusy) {
			t.Fatalf("lock of a busy directory: %v, want errDataDirBusy", err)
		}
	})

	t.Run("a lock that cannot be opened", func(t *testing.T) {
		dir := t.TempDir()

		if err := os.Mkdir(filepath.Join(dir, "mndwd.lock"), 0o755); err != nil {
			t.Fatal(err)
		}

		var logged bytes.Buffer

		release, err := lockForServing(dir, slog.New(slog.NewTextHandler(&logged, nil)))
		if err != nil || release == nil {
			t.Fatalf("lock that cannot be opened: %v, want the daemon to go on", err)
		}

		release()

		if !strings.Contains(logged.String(), "could not be locked") {
			t.Fatalf("log = %q, want a warning", logged.String())
		}
	})
}

// Rule: the serving daemon writes its pid into the lock file for the init script; a run writes none, and wipes the
// pid an earlier holder left.
func TestTheLockFileNamesTheServingDaemon(t *testing.T) {
	dir := t.TempDir()
	lockFile := filepath.Join(dir, "mndwd.lock")

	release, err := lockDataDir(dir, lockForDaemon)
	if err != nil {
		t.Fatal(err)
	}

	got, _ := os.ReadFile(lockFile)

	if want := strconv.Itoa(os.Getpid()) + "\n"; string(got) != want {
		t.Fatalf("lock file of the daemon = %q, want %q", got, want)
	}

	release()

	release, err = lockDataDir(dir, lockForRun)
	if err != nil {
		t.Fatal(err)
	}

	defer release()

	if got, _ := os.ReadFile(lockFile); len(got) != 0 {
		t.Fatalf("lock file of a run = %q, want it empty", got)
	}
}
