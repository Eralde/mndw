package plugincatalog

import (
	"compress/gzip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestReadMessagesReadsPlainGzipAndFlatKeys(t *testing.T) {
	for _, test := range []struct {
		name       string
		compressed bool
		contents   string
		want       string
	}{
		{name: "plain nested", contents: `{"manifest":{"label":"Nested"}}`, want: "Nested"},
		{name: "plain flat", contents: `{"manifest.label":"Flat"}`, want: "Flat"},
		{name: "gzip flat", compressed: true, contents: `{"manifest.label":"Compressed"}`, want: "Compressed"},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()

			writeCatalog(t, dir, "i18n/en.json", test.contents, test.compressed)

			messages, err := ReadMessages(dir, "i18n/en.json")
			if err != nil {
				t.Fatal(err)
			}

			if messages["manifest.label"] != test.want {
				t.Fatalf("manifest.label = %q, want %q", messages["manifest.label"], test.want)
			}
		})
	}
}

func TestReadMessagesRejectsEscapingAndInvalidCatalogFiles(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	outsideFile := filepath.Join(outside, "en.json")

	if err := os.WriteFile(outsideFile, []byte(`{"manifest.label":"Outside"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.Mkdir(filepath.Join(dir, "i18n"), 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink(outsideFile, filepath.Join(dir, "i18n", "linked.json")); err != nil {
		t.Fatal(err)
	}

	for _, test := range []struct {
		name string
		path string
	}{
		{name: "parent path", path: "../" + filepath.Base(outside) + "/en.json"},
		{name: "link out", path: "i18n/linked.json"},
	} {
		t.Run(test.name, func(t *testing.T) {
			if messages, err := ReadMessages(dir, test.path); err == nil {
				t.Fatalf("ReadMessages() = %#v, want refusal", messages)
			}
		})
	}

	writeCatalog(t, dir, "i18n/duplicate.json", `{"manifest":{"label":"Nested"},"manifest.label":"Flat"}`, false)

	if messages, err := ReadMessages(dir, "i18n/duplicate.json"); err == nil {
		t.Fatalf("duplicate flattened key returned %#v, want refusal", messages)
	}
}

func TestReadMessagesLimitsPlainAndExpandedGzipBytes(t *testing.T) {
	for _, test := range []struct {
		name       string
		compressed bool
	}{
		{name: "plain"},
		{name: "gzip", compressed: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			contents := `{"manifest.label":"` + strings.Repeat("x", MaxCatalogBytes) + `"}`

			writeCatalog(t, dir, "i18n/en.json", contents, test.compressed)

			if messages, err := ReadMessages(dir, "i18n/en.json"); err == nil {
				t.Fatalf("ReadMessages() returned label of %d bytes, want oversized catalog refusal", len(messages["manifest.label"]))
			}
		})
	}
}

func TestReadMessagesRefusesNamedPipeWithoutBlocking(t *testing.T) {
	dir := t.TempDir()

	if err := os.Mkdir(filepath.Join(dir, "i18n"), 0o700); err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(dir, "i18n", "en.json")

	if err := makeNamedPipe(path); err != nil {
		t.Skipf("create named pipe: %v", err)
	}

	result := make(chan error, 1)

	go func() {
		_, err := ReadMessages(dir, "i18n/en.json")
		result <- err
	}()

	select {
	case err := <-result:
		if err == nil {
			t.Fatal("ReadMessages accepted a named pipe")
		}
	case <-time.After(100 * time.Millisecond):
		t.Fatal("ReadMessages blocked while opening a named pipe")
	}
}

func TestHasRegularFileRejectsNonregularAndEscapingPaths(t *testing.T) {
	dir := t.TempDir()

	writeCatalog(t, dir, "i18n/en.json.gz", `{"manifest.label":"Gzip"}`, false)

	if !HasRegularFile(dir, "i18n/en.json") {
		t.Fatal("HasRegularFile missed a regular gzip sibling")
	}

	if HasRegularFile(dir, "../outside.json") {
		t.Fatal("HasRegularFile accepted a path outside plugin root")
	}
}

func writeCatalog(t *testing.T, dir, name, contents string, compressed bool) {
	t.Helper()

	path := filepath.Join(dir, filepath.FromSlash(name))

	if compressed {
		path += ".gz"
	}

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}

	if !compressed {
		if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}

		return
	}

	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}

	writer := gzip.NewWriter(file)

	if _, err := writer.Write([]byte(contents)); err != nil {
		t.Fatal(err)
	}

	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
}
