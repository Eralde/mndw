package httpapi

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReadRSS(t *testing.T) {
	statusPath := filepath.Join(t.TempDir(), "status")

	if err := os.WriteFile(statusPath, []byte("Name:\ttraceroute\nVmRSS:\t    1840 kB\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if got := readRSS(statusPath); got == nil || *got != 1840 {
		t.Fatalf("readRSS() = %v, want 1840", got)
	}

	if got := readRSS(filepath.Join(t.TempDir(), "missing")); got != nil {
		t.Fatalf("readRSS(missing) = %v, want nil", *got)
	}
}
