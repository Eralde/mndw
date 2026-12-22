package mgmt

import (
	"archive/zip"
	"bytes"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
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

type zipTestEntry struct {
	name    string
	content string
	mode    fs.FileMode
}

func makeZipEntries(t *testing.T, entries ...zipTestEntry) []byte {
	t.Helper()

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	for _, entry := range entries {
		header := &zip.FileHeader{Name: entry.name}
		if entry.mode != 0 {
			header.SetMode(entry.mode)
		}

		file, err := zw.CreateHeader(header)
		if err != nil {
			t.Fatalf("zip create %s: %v", entry.name, err)
		}

		if _, err := file.Write([]byte(entry.content)); err != nil {
			t.Fatalf("zip write %s: %v", entry.name, err)
		}
	}

	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}

	return buf.Bytes()
}

func TestValidateArchivePathsRejectsAmbiguousEntries(t *testing.T) {
	manifest := `{"manifestVersion":1}`
	tests := []struct {
		name    string
		entries []zipTestEntry
		wantErr string
	}{
		{
			name: "duplicate manifest",
			entries: []zipTestEntry{
				{name: "manifest.json", content: manifest},
				{name: "manifest.json", content: manifest},
			},
			wantErr: "clean to the same path",
		},
		{
			name: "dot path aliases manifest",
			entries: []zipTestEntry{
				{name: "manifest.json", content: manifest},
				{name: "./manifest.json", content: manifest},
			},
			wantErr: "clean to the same path",
		},
		{
			name: "parent path aliases manifest",
			entries: []zipTestEntry{
				{name: "manifest.json", content: manifest},
				{name: "a/../manifest.json", content: manifest},
			},
			wantErr: "clean to the same path",
		},
		{
			name: "duplicate ordinary file",
			entries: []zipTestEntry{
				{name: "manifest.json", content: manifest},
				{name: "index.js", content: "first"},
				{name: "index.js", content: "second"},
			},
			wantErr: "clean to the same path",
		},
		{
			name: "file and directory use same path",
			entries: []zipTestEntry{
				{name: "assets", content: "file"},
				{name: "assets/", content: ""},
			},
			wantErr: "clean to the same path",
		},
		{
			name: "file is parent of another entry",
			entries: []zipTestEntry{
				{name: "assets", content: "file"},
				{name: "assets/icon.png", content: "image"},
			},
			wantErr: "also a parent directory",
		},
		{
			name: "file is parent of directory entry",
			entries: []zipTestEntry{
				{name: "a", content: "file"},
				{name: "a/b/", content: ""},
			},
			wantErr: "also a parent directory",
		},
		{
			name: "directory entry precedes file parent",
			entries: []zipTestEntry{
				{name: "a/b/", content: ""},
				{name: "a", content: "file"},
			},
			wantErr: "also a parent directory",
		},
		{
			name: "manifest must use exact spelling",
			entries: []zipTestEntry{
				{name: "./manifest.json", content: manifest},
			},
			wantErr: "regular file named exactly",
		},
		{
			name: "manifest must be regular file",
			entries: []zipTestEntry{
				{name: "manifest.json", content: manifest, mode: fs.ModeDir | 0o755},
			},
			wantErr: "regular file named exactly",
		},
		{
			name: "directory mode requires trailing slash",
			entries: []zipTestEntry{
				{name: "assets", content: "", mode: fs.ModeDir | 0o755},
			},
			wantErr: "directory flag does not match trailing slash",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			data := makeZipEntries(t, test.entries...)
			reader, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
			if err != nil {
				t.Fatalf("zip.NewReader: %v", err)
			}

			if err := validateArchivePaths(reader); err == nil || !strings.Contains(err.Error(), test.wantErr) {
				t.Fatalf("validateArchivePaths error = %v, want substring %q", err, test.wantErr)
			}
		})
	}
}

func TestValidateArchivePathsAcceptsNormalArchive(t *testing.T) {
	if err := validateArchivePaths(zipReader(t, map[string]string{
		"manifest.json":   `{"manifestVersion":1}`,
		"assets/icon.png": "image",
	})); err != nil {
		t.Fatalf("validateArchivePaths rejected normal archive: %v", err)
	}

	data := makeZipEntries(t,
		zipTestEntry{name: "manifest.json", content: `{"manifestVersion":1}`},
		zipTestEntry{name: "assets/", content: ""},
		zipTestEntry{name: "assets/icon.png", content: "image"},
	)
	reader, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	if err := validateArchivePaths(reader); err != nil {
		t.Fatalf("validateArchivePaths rejected normal directory entry: %v", err)
	}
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
