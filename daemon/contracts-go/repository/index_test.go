package repository

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestParseIndexMatchesContractCorpus(t *testing.T) {
	var expected struct {
		Invalid     map[string]string `json:"invalid"`
		Unsupported map[string]any    `json:"unsupported"`
	}

	if err := json.Unmarshal(readRepositoryFixture(t, "index/expected.json"), &expected); err != nil {
		t.Fatal(err)
	}

	validFiles, err := filepath.Glob(filepath.Join("testdata", "repository", "index", "valid", "*.json"))
	if err != nil {
		t.Fatal(err)
	}

	for _, path := range validFiles {
		name := filepath.Base(path)

		t.Run("valid/"+name, func(t *testing.T) {
			data, readErr := os.ReadFile(path)

			if readErr != nil {
				t.Fatal(readErr)
			}

			if _, parseErr := ParseIndex(data); parseErr != nil {
				t.Fatalf("ParseIndex() error = %v", parseErr)
			}
		})
	}

	for name := range expected.Invalid {
		t.Run("invalid/"+name, func(t *testing.T) {
			data := readRepositoryFixture(t, filepath.Join("index", "invalid", name))

			if _, parseErr := ParseIndex(data); parseErr == nil || !errors.Is(parseErr, errInvalidIndex) {
				t.Fatalf("ParseIndex() error = %v, want invalid index", parseErr)
			}
		})
	}

	for name := range expected.Unsupported {
		t.Run("unsupported/"+name, func(t *testing.T) {
			data := readRepositoryFixture(t, filepath.Join("index", "unsupported", name))

			if _, parseErr := ParseIndex(data); !errors.Is(parseErr, ErrUnsupportedFormat) {
				t.Fatalf("ParseIndex() error = %v, want unsupported format", parseErr)
			}
		})
	}

	checkInventory := func(category string, listed map[string]struct{}) {
		files, globErr := filepath.Glob(filepath.Join("testdata", "repository", "index", category, "*.json"))

		if globErr != nil {
			t.Fatal(globErr)
		}

		for _, path := range files {
			if _, ok := listed[filepath.Base(path)]; !ok {
				t.Errorf("%s fixture %q is not listed in expected.json", category, filepath.Base(path))
			}
		}
	}
	invalidNames := make(map[string]struct{}, len(expected.Invalid))

	for name := range expected.Invalid {
		invalidNames[name] = struct{}{}
	}

	checkInventory("invalid", invalidNames)

	unsupportedNames := make(map[string]struct{}, len(expected.Unsupported))

	for name := range expected.Unsupported {
		unsupportedNames[name] = struct{}{}
	}

	checkInventory("unsupported", unsupportedNames)
}

func TestParseIndexSetsVersionParentNameAndIgnoresUnknownFields(t *testing.T) {
	index, err := ParseIndex(readRepositoryFixture(t, "index/valid/unknown-fields.json"))
	if err != nil {
		t.Fatal(err)
	}

	if len(index.Plugins) == 0 || len(index.Plugins[0].Versions) == 0 {
		t.Fatal("expected fixture plugin version")
	}

	if got := index.Plugins[0].Versions[0].Name; got != index.Plugins[0].Name {
		t.Fatalf("version name = %q, want parent plugin name %q", got, index.Plugins[0].Name)
	}
}

func TestParseIndexMatchesExactCaseVariantFields(t *testing.T) {
	index, err := ParseIndex(readRepositoryFixture(t, "index/valid/case-variant-fields.json"))
	if err != nil {
		t.Fatal(err)
	}

	if index.Serial != 42 || len(index.Plugins) != 1 {
		t.Fatalf("root values = serial %d, plugins %d", index.Serial, len(index.Plugins))
	}

	plugin := index.Plugins[0]

	if plugin.Name != "sample-widget" || len(plugin.Versions) != 1 {
		t.Fatalf("plugin values = name %q, versions %d", plugin.Name, len(plugin.Versions))
	}

	version := plugin.Versions[0]

	if version.Version != "1.2.3" || version.Yanked == nil || version.Yanked.Reason != "withdrawn" || version.Yanked.Security {
		t.Fatalf("version values = %#v", version)
	}

	archive := version.Archives["any"]

	if archive.Path != "archives/sample.zip" || archive.SHA256 != "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" {
		t.Fatalf("archive values = %#v", archive)
	}

	var manifest map[string]string

	if err := json.Unmarshal(version.Manifest, &manifest); err != nil || manifest["name"] != "sample-widget" || manifest["version"] != "1.2.3" {
		t.Fatalf("manifest values = %s, error = %v", version.Manifest, err)
	}
}
