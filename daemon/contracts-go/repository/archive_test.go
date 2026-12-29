package repository

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
	"testing"
)

func TestCheckArchiveMatchesManifestByParsedJSON(t *testing.T) {
	manifest := `{"manifestVersion":1,"name":"sample-widget","version":"1.2.3","type":"widget","label":"Sample","entry":"index.js"}`
	archive := makeZipArchive(t, manifest)
	expected := Version{
		Name:     "sample-widget",
		Version:  "1.2.3",
		Manifest: []byte(`{ "entry":"index.js", "label":"Sample", "type":"widget", "version":"1.2.3", "name":"sample-widget", "manifestVersion":1 }`),
	}

	if err := CheckArchive(archive, expected, "sample-widget", "1.2.3"); err != nil {
		t.Fatalf("reordered manifest properties failed: %v", err)
	}
}

func TestCheckArchiveRejectsDuplicateManifestBackendInRealArchive(t *testing.T) {
	manifest := `{"manifestVersion":1,"name":"sample-widget","version":"1.2.3","type":"page","label":"Sample","entry":"index.js","route":"/sample","backend":{"kind":"service","packages":["openssh-server"],"removeCommand":"backend/remove.sh","routes":[{"id":"session","transport":"http","method":"GET","path":"session","access":"public"}]},"backend":{"kind":"service"}}`
	want := `{"manifestVersion":1,"name":"sample-widget","version":"1.2.3","type":"page","label":"Sample","entry":"index.js","route":"/sample","backend":{"kind":"service"}}`
	version := Version{Name: "sample-widget", Version: "1.2.3", Manifest: []byte(want)}

	if err := CheckArchive(makeZipArchive(t, manifest), version, "sample-widget", "1.2.3"); !errors.Is(err, ErrArchiveMismatch) {
		t.Fatalf("CheckArchive() error = %v, want mismatch for an archive containing a repeated backend key", err)
	}
}

func TestCheckArchiveRejectsWrongCaseRouteFieldInRealArchive(t *testing.T) {
	manifest := `{"manifestVersion":1,"name":"sample-widget","version":"1.2.3","type":"page","label":"Sample","entry":"index.js","route":"/sample","backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"state","transport":"http","Method":"GET","path":"state"}]}}`
	version := Version{Name: "sample-widget", Version: "1.2.3", Manifest: []byte(manifest)}

	if err := CheckArchive(makeZipArchive(t, manifest), version, "sample-widget", "1.2.3"); !errors.Is(err, ErrArchiveMismatch) {
		t.Fatalf("CheckArchive() error = %v, want mismatch for wrong-case route field", err)
	}
}

func TestCheckArchiveRejectsIdentityAndManifestMismatches(t *testing.T) {
	validManifest := `{"manifestVersion":1,"name":"sample-widget","version":"1.2.3","type":"widget","label":"Sample","entry":"index.js"}`
	tests := []struct {
		name     string
		manifest string
		identity Version
		wantName string
		wantVer  string
	}{
		{name: "wrong name", manifest: `{"manifestVersion":1,"name":"other","version":"1.2.3"}`, identity: Version{Name: "sample-widget", Version: "1.2.3", Manifest: []byte(validManifest)}, wantName: "sample-widget", wantVer: "1.2.3"},
		{name: "wrong version", manifest: `{"manifestVersion":1,"name":"sample-widget","version":"1.2.4"}`, identity: Version{Name: "sample-widget", Version: "1.2.3", Manifest: []byte(validManifest)}, wantName: "sample-widget", wantVer: "1.2.3"},
		{name: "manifest differs", manifest: `{"manifestVersion":1,"name":"sample-widget","version":"1.2.3","label":"Changed"}`, identity: Version{Name: "sample-widget", Version: "1.2.3", Manifest: []byte(validManifest)}, wantName: "sample-widget", wantVer: "1.2.3"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if err := CheckArchive(makeZipArchive(t, test.manifest), test.identity, test.wantName, test.wantVer); !errors.Is(err, ErrArchiveMismatch) {
				t.Fatalf("CheckArchive() error = %v, want mismatch", err)
			}
		})
	}
}

func TestCheckArchiveRejectsEveryManifestAliasAndDuplicate(t *testing.T) {
	manifest := `{"manifestVersion":1,"name":"sample-widget","version":"1.2.3"}`
	expected := Version{Name: "sample-widget", Version: "1.2.3", Manifest: []byte(manifest)}

	for _, names := range [][]string{
		{"manifest.json", "manifest.json"},
		{"./manifest.json"},
		{"a/../manifest.json"},
	} {
		t.Run(strings.Join(names, "+"), func(t *testing.T) {
			if err := CheckArchive(makeZipArchiveNames(t, names, manifest), expected, expected.Name, expected.Version); !errors.Is(err, ErrArchiveMismatch) {
				t.Fatalf("CheckArchive() error = %v, want mismatch", err)
			}
		})
	}
}

func TestEqualJSONPreservesIntegerPrecision(t *testing.T) {
	equal, err := equalJSON([]byte(`{"value":9007199254740993}`), []byte(`{"value":9007199254740992}`))
	if err != nil {
		t.Fatal(err)
	}

	if equal {
		t.Fatal("different integers above JavaScript's safe range compared equal")
	}
}

func TestEqualJSONComparesNumberValues(t *testing.T) {
	for _, test := range []struct {
		name  string
		left  string
		right string
		want  bool
	}{
		{name: "decimal integer", left: `{"value":1.0}`, right: `{"value":1}`, want: true},
		{name: "exponent", left: `{"value":1e2}`, right: `{"value":100}`, want: true},
		{name: "decimal fraction", left: `{"value":0.10}`, right: `{"value":0.1}`, want: true},
		{name: "negative zero", left: `{"value":-0}`, right: `{"value":0}`, want: true},
		{name: "large integers differ", left: `{"value":9007199254740993}`, right: `{"value":9007199254740992}`, want: false},
	} {
		t.Run(test.name, func(t *testing.T) {
			got, err := equalJSON([]byte(test.left), []byte(test.right))
			if err != nil || got != test.want {
				t.Fatalf("equalJSON() = %t, %v; want %t", got, err, test.want)
			}
		})
	}
}

func TestCheckArchiveIdentityUsesExactManifestKeys(t *testing.T) {
	manifest := `{"Name":"sample-widget","VERSION":"1.2.3"}`
	version := Version{Name: "sample-widget", Version: "1.2.3", Manifest: []byte(manifest)}

	if err := CheckArchive(makeZipArchive(t, manifest), version, "sample-widget", "1.2.3"); !errors.Is(err, ErrArchiveMismatch) {
		t.Fatalf("case-folded archive identity error = %v, want mismatch", err)
	}
}

func TestVerifyArchiveBytesChecksDeclaredSizeAndDigest(t *testing.T) {
	data := []byte("archive bytes")
	sum := sha256.Sum256(data)
	archive := Archive{Size: int64(len(data)), SHA256: hex.EncodeToString(sum[:])}

	if err := VerifyArchiveBytes(data, archive); err != nil {
		t.Fatalf("valid archive bytes failed: %v", err)
	}

	archive.Size++

	if err := VerifyArchiveBytes(data, archive); !errors.Is(err, ErrArchiveMismatch) {
		t.Fatalf("wrong size error = %v, want mismatch", err)
	}

	archive.Size = int64(len(data))
	archive.SHA256 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

	if err := VerifyArchiveBytes(data, archive); !errors.Is(err, ErrArchiveMismatch) {
		t.Fatalf("wrong digest error = %v, want mismatch", err)
	}
}

func makeZipArchive(t *testing.T, manifest string) []byte {
	return makeZipArchiveNames(t, []string{"manifest.json"}, manifest)
}

func makeZipArchiveNames(t *testing.T, names []string, manifest string) []byte {
	t.Helper()

	var buffer bytes.Buffer
	writer := zip.NewWriter(&buffer)

	for _, name := range names {
		file, err := writer.Create(name)
		if err != nil {
			t.Fatal(err)
		}

		if _, err := file.Write([]byte(manifest)); err != nil {
			t.Fatal(err)
		}
	}

	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	return append([]byte(nil), buffer.Bytes()...)
}
