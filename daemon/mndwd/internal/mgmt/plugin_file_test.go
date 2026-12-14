package mgmt

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// readPluginFile reads one byte past the limit so callers can reject an oversized file; the limit also covers the
// bytes a gzip sibling expands to, not only its compressed size.
func TestReadPluginFileBoundsPlainAndGzipReads(t *testing.T) {
	const (
		maxBytes = 16
		fileSize = 1 << 10
	)

	for _, tc := range []struct {
		name string
		gzip bool
	}{
		{name: "plain"},
		{name: "gzip", gzip: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			body := strings.Repeat("x", fileSize)

			if tc.gzip {
				writeGzipFile(t, filepath.Join(dir, "catalog.json.gz"), body)
			} else if err := os.WriteFile(filepath.Join(dir, "catalog.json"), []byte(body), 0o644); err != nil {
				t.Fatal(err)
			}

			got, err := readPluginFile(dir, "catalog.json", maxBytes)
			if err != nil {
				t.Fatalf("readPluginFile() error = %v", err)
			}

			if len(got) != maxBytes+1 {
				t.Fatalf("readPluginFile() read %d bytes, want %d", len(got), maxBytes+1)
			}
		})
	}
}
