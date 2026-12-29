package repository

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"path"
	"reflect"
	"testing"

	"github.com/eralde/mndw/daemon/contracts-go/repository/drafttest"
)

func readDraftFixture(t testing.TB, name string) []byte {
	t.Helper()

	data, err := fs.ReadFile(drafttest.Corpus(), name)
	if err != nil {
		t.Fatal(err)
	}

	return data
}

func draftFixtureNames(t testing.TB, directory string) []string {
	t.Helper()

	entries, err := fs.ReadDir(drafttest.Corpus(), directory)
	if err != nil {
		t.Fatal(err)
	}

	names := make([]string, 0, len(entries))

	for _, entry := range entries {
		names = append(names, entry.Name())
	}

	return names
}

func duplicateTopLevelDraftMember(t *testing.T, data []byte, key string) []byte {
	t.Helper()

	needle := []byte(`"` + key + `":`)
	keyStart := bytes.Index(data, needle)

	if keyStart < 0 {
		t.Fatalf("draft fixture did not contain %q", key)
	}

	valueStart := keyStart + len(needle)
	decoder := json.NewDecoder(bytes.NewReader(data[valueStart:]))
	var value json.RawMessage

	if err := decoder.Decode(&value); err != nil {
		t.Fatalf("decode original %q value: %v", key, err)
	}

	valueEnd := valueStart + int(decoder.InputOffset())
	duplicate := append([]byte(nil), data[:valueEnd]...)
	duplicate = append(duplicate, []byte(",\n  \""+key+"\": ")...)
	duplicate = append(duplicate, value...)
	duplicate = append(duplicate, data[valueEnd:]...)

	return duplicate
}

func TestParseDraftMatchesContractCorpus(t *testing.T) {
	var expected struct {
		Invalid     map[string]string `json:"invalid"`
		Unsupported map[string]any    `json:"unsupported"`
	}

	if err := json.Unmarshal(readDraftFixture(t, "expected.json"), &expected); err != nil {
		t.Fatal(err)
	}

	for _, name := range draftFixtureNames(t, "valid") {
		t.Run("valid/"+name, func(t *testing.T) {
			if _, err := ParseDraft(readDraftFixture(t, path.Join("valid", name))); err != nil {
				t.Fatalf("ParseDraft() error = %v", err)
			}
		})
	}

	for _, name := range draftFixtureNames(t, "invalid") {
		t.Run("invalid/"+name, func(t *testing.T) {
			wantPath, listed := expected.Invalid[name]

			if !listed {
				t.Fatalf("%s is not listed in expected.json", name)
			}

			_, err := ParseDraft(readDraftFixture(t, path.Join("invalid", name)))

			if !errors.Is(err, ErrInvalidDraft) {
				t.Fatalf("ParseDraft() error = %v, want an invalid draft", err)
			}

			if got := InvalidDraftPath(err); got != wantPath {
				t.Fatalf("InvalidDraftPath() = %q, want %q", got, wantPath)
			}
		})
	}

	for _, name := range draftFixtureNames(t, "unsupported") {
		t.Run("unsupported/"+name, func(t *testing.T) {
			if _, listed := expected.Unsupported[name]; !listed {
				t.Fatalf("%s is not listed in expected.json", name)
			}

			if _, err := ParseDraft(readDraftFixture(t, path.Join("unsupported", name))); !errors.Is(err, ErrUnsupportedDraftFormat) {
				t.Fatalf("ParseDraft() error = %v, want an unsupported format", err)
			}
		})
	}

	if len(expected.Invalid) != len(draftFixtureNames(t, "invalid")) || len(expected.Unsupported) != len(draftFixtureNames(t, "unsupported")) {
		t.Fatal("expected.json lists a file that is not in the corpus")
	}
}

func TestParseDraftRefusesADocumentOverTheCap(t *testing.T) {
	valid := readDraftFixture(t, "valid/add-version.json")
	padded := append(bytes.TrimRight(valid, "\n"), bytes.Repeat([]byte(" "), MaxDraftBytes)...)

	if _, err := ParseDraft(padded); !errors.Is(err, ErrInvalidDraft) || InvalidDraftPath(err) != "" {
		t.Fatalf("ParseDraft() error = %v, want an invalid draft without a path", err)
	}
}

func TestParseDraftRejectsRepeatedOuterMembersBeforeDecoding(t *testing.T) {
	base := readDraftFixture(t, "valid/add-version.json")

	for _, key := range []string{"index", "changes"} {
		t.Run(key, func(t *testing.T) {
			duplicate := duplicateTopLevelDraftMember(t, base, key)

			if _, err := ParseDraft(duplicate); !errors.Is(err, ErrInvalidDraft) || InvalidDraftPath(err) != "" {
				t.Fatalf("ParseDraft() error = %v, path = %q; want invalid document without a field path", err, InvalidDraftPath(err))
			}
		})
	}
}

func TestParseDraftChecksFormatBeforeRepeatedMembers(t *testing.T) {
	base := bytes.Replace(readDraftFixture(t, "valid/add-version.json"), []byte(`"formatVersion": 1`), []byte(`"formatVersion": 2`), 1)
	data := duplicateTopLevelDraftMember(t, base, "index")

	if _, err := ParseDraft(data); !errors.Is(err, ErrUnsupportedDraftFormat) {
		t.Fatalf("ParseDraft() error = %v; want unsupported format before repeated member", err)
	}
}

func TestParseIndexStillRefusesAPendingVersion(t *testing.T) {
	var draft struct {
		Index json.RawMessage `json:"index"`
	}

	if err := json.Unmarshal(readDraftFixture(t, "valid/add-version.json"), &draft); err != nil {
		t.Fatal(err)
	}

	_, err := ParseIndex(draft.Index)

	if !errors.Is(err, errInvalidIndex) || InvalidIndexPath(err) != "plugins.0.versions.1.publishedAt" {
		t.Fatalf("ParseIndex() error = %v, want publishedAt refused", err)
	}
}

func TestParseDraftReadsChangesAndWritesThemBack(t *testing.T) {
	draft, err := ParseDraft(readDraftFixture(t, "valid/yank-and-add-in-one-plugin.json"))
	if err != nil {
		t.Fatal(err)
	}

	if draft.BasedOnSerial != 41 || len(draft.Changes) != 2 {
		t.Fatalf("draft = serial %d, %d changes", draft.BasedOnSerial, len(draft.Changes))
	}

	yanked, added := draft.Changes[0], draft.Changes[1]

	if added.Kind != ChangeAdd || added.Plugin != "clock-widget" || added.Version != "1.1.0" || added.Submission != 21 ||
		added.ApprovedBy.ID != "dana-admin" || added.ApprovedAt.Format(contractTimeLayout) != "2026-11-25T10:00:00Z" {
		t.Fatalf("add = %#v", added)
	}

	if yanked.Kind != ChangeYank || yanked.Reason != "Shows the wrong time zone" || yanked.Security || yanked.RequestedBy.ID != "dana-admin" {
		t.Fatalf("yank = %#v", yanked)
	}

	written, err := json.Marshal(draft)
	if err != nil {
		t.Fatal(err)
	}

	again, err := ParseDraft(written)
	if err != nil {
		t.Fatalf("a written draft does not parse: %v", err)
	}

	if !reflect.DeepEqual(again.Changes, draft.Changes) || !reflect.DeepEqual(decodeAny(t, again.Index), decodeAny(t, draft.Index)) {
		t.Fatal("the draft changed on the way out and in")
	}

	var wire struct {
		Changes []map[string]json.RawMessage `json:"changes"`
	}

	if err := json.Unmarshal(written, &wire); err != nil {
		t.Fatal(err)
	}

	if _, has := wire.Changes[1]["reason"]; has {
		t.Fatal("an add change carries a yank field")
	}

	if _, has := wire.Changes[0]["submission"]; has {
		t.Fatal("a yank change carries an add field")
	}

	if _, has := wire.Changes[0]["security"]; !has {
		t.Fatal("a yank change with security false must still say so")
	}
}

// decodeAny reads a document into plain values, so two documents compare field for field.
func decodeAny(t *testing.T, data []byte) any {
	t.Helper()

	var value any

	if err := json.Unmarshal(data, &value); err != nil {
		t.Fatal(err)
	}

	return value
}

func FuzzParseDraft(f *testing.F) {
	for _, directory := range []string{"valid", "invalid", "unsupported"} {
		for _, name := range draftFixtureNames(f, directory) {
			f.Add(readDraftFixture(f, path.Join(directory, name)))
		}
	}

	f.Fuzz(func(t *testing.T, data []byte) {
		draft, err := ParseDraft(data)

		if err != nil {
			if !errors.Is(err, ErrInvalidDraft) && !errors.Is(err, ErrUnsupportedDraftFormat) {
				t.Fatalf("error %v is neither invalid nor unsupported", err)
			}

			return
		}

		written, err := json.Marshal(draft)
		if err != nil {
			t.Fatalf("an accepted draft cannot be written: %v", err)
		}

		again, err := ParseDraft(written)
		if err != nil {
			t.Fatalf("an accepted draft does not parse after it is written: %v", err)
		}

		if !reflect.DeepEqual(again.Changes, draft.Changes) || again.BasedOnSerial != draft.BasedOnSerial {
			t.Fatal("an accepted draft changed on the way out and in")
		}
	})
}
