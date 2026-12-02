//go:build !windows

package services

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// A FIFO that a helper left in the data directory must not block the host: Get refuses it at once.
func TestStorageRefusesFifo(t *testing.T) {
	storage, dir := newTestStorage(t)

	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}

	if err := syscall.Mkfifo(filepath.Join(dir, "pipe"), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := storage.Get("pipe"); CodeOf(err) != CodeNotPermitted {
		t.Fatalf("Get of a FIFO = %v, want not_permitted", err)
	}
}
