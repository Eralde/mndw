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

// The host asks for index.css only when the list entry says the plugin has one, so a gzip-only stylesheet must
// count and a directory of that name must not.
func TestPluginHasFile(t *testing.T) {
	plain := t.TempDir()
	gzipOnly := t.TempDir()
	directory := t.TempDir()

	if err := os.WriteFile(filepath.Join(plain, "index.css"), []byte("body{}"), 0o644); err != nil {
		t.Fatal(err)
	}

	writeGzipFile(t, filepath.Join(gzipOnly, "index.css.gz"), "body{}")

	if err := os.Mkdir(filepath.Join(directory, "index.css"), 0o755); err != nil {
		t.Fatal(err)
	}

	for name, tc := range map[string]struct {
		dir  string
		want bool
	}{
		"plain":     {dir: plain, want: true},
		"gzip only": {dir: gzipOnly, want: true},
		"directory": {dir: directory, want: false},
		"missing":   {dir: t.TempDir(), want: false},
	} {
		if got := pluginHasFile(tc.dir, "index.css"); got != tc.want {
			t.Errorf("%s: pluginHasFile() = %v, want %v", name, got, tc.want)
		}
	}
}
