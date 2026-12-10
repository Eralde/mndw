package mgmt

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func zipReader(t *testing.T, files map[string]string) *zip.Reader {
	t.Helper()

	data := makeZip(t, files)
	reader, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}

	return reader
}

func TestExtractZipRejectsNonLocalNames(t *testing.T) {
	absolute := filepath.Join(t.TempDir(), "outside.txt")

	for _, name := range []string{absolute, `..\outside.txt`} {
		t.Run(name, func(t *testing.T) {
			if err := extractZip(zipReader(t, map[string]string{name: "pwned"}), filepath.Join(t.TempDir(), "plugin")); err == nil {
				t.Fatalf("extractZip accepted unsafe archive path %q", name)
			}
		})
	}
}

func TestExtractZipDoesNotWriteThroughSymlinkOutsideDestination(t *testing.T) {
	dest := filepath.Join(t.TempDir(), "plugin")

	if err := os.MkdirAll(dest, 0o755); err != nil {
		t.Fatal(err)
	}

	outside := t.TempDir()

	if err := os.Symlink(outside, filepath.Join(dest, "link")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	if err := extractZip(zipReader(t, map[string]string{"link/pwned.txt": "pwned"}), dest); err != nil {
		t.Logf("extractZip refused symlink path: %v", err)
	}

	if _, err := os.Stat(filepath.Join(outside, "pwned.txt")); !os.IsNotExist(err) {
		t.Fatalf("archive wrote outside destination: stat error = %v", err)
	}
}
