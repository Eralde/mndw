package pluginnotice

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/manifest"
)

func TestLabelForManifestUsesDefaultLocaleAndCleansCodePoints(t *testing.T) {
	directory := t.TempDir()

	if err := os.Mkdir(filepath.Join(directory, "i18n"), 0o700); err != nil {
		t.Fatal(err)
	}

	label := strings.Repeat("a", 159) + "🙂b\n"
	locale, err := json.Marshal(map[string]any{"manifest": map[string]string{"label": label}})
	if err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(directory, "i18n", "en.json"), locale, 0o600); err != nil {
		t.Fatal(err)
	}

	pluginManifest := &manifest.Manifest{
		Label: "fallback label",
		I18n:  manifest.I18n{DefaultLocale: "en", Locales: map[string]string{"en": "i18n/en.json"}},
	}
	got := LabelForManifest("plugin-id", directory, pluginManifest)

	if want := strings.Repeat("a", 159) + "🙂"; got != want {
		t.Fatalf("LabelForManifest() = %q, want %q", got, want)
	}

	if count := utf8.RuneCountInString(got); count != MaxLabelCodePoints {
		t.Fatalf("label has %d code points, want %d", count, MaxLabelCodePoints)
	}
}

func TestLabelForManifestFallsBackToManifestLabelAndPluginID(t *testing.T) {
	if got := LabelForManifest("plugin-id", t.TempDir(), &manifest.Manifest{Label: "Base label"}); got != "Base label" {
		t.Fatalf("base label fallback = %q, want Base label", got)
	}

	if got := LabelForManifest("plugin-id", t.TempDir(), &manifest.Manifest{Label: "\n\u202e"}); got != "plugin-id" {
		t.Fatalf("plugin ID fallback = %q, want plugin-id", got)
	}
}

func TestLabelForManifestUsesSharedCatalogReader(t *testing.T) {
	for _, test := range []struct {
		name       string
		path       string
		contents   string
		compressed bool
		linkOut    bool
		want       string
	}{
		{name: "flat key", path: "i18n/en.json", contents: `{"manifest.label":"Flat label"}`, want: "Flat label"},
		{name: "gzip only", path: "i18n/en.json", contents: `{"manifest.label":"Gzip label"}`, compressed: true, want: "Gzip label"},
		{name: "outside link", path: "i18n/en.json", contents: `{"manifest.label":"Linked label"}`, linkOut: true, want: "Manifest label"},
		{name: "parent path", path: "../outside.json", contents: `{"manifest.label":"Outside label"}`, want: "Manifest label"},
	} {
		t.Run(test.name, func(t *testing.T) {
			directory := t.TempDir()
			path := filepath.Join(directory, filepath.FromSlash(test.path))

			if test.linkOut {
				outside := filepath.Join(t.TempDir(), "outside.json")

				writeLabelFile(t, outside, test.contents, false)

				if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
					t.Fatal(err)
				}

				if err := os.Symlink(outside, path); err != nil {
					t.Fatal(err)
				}
			} else {
				writeLabelFile(t, path, test.contents, test.compressed)
			}

			pluginManifest := &manifest.Manifest{
				Version: "1.0.0",
				Label:   "Manifest label",
				I18n:    manifest.I18n{DefaultLocale: "en", Locales: map[string]string{"en": test.path}},
			}

			if got := LabelForManifest("plugin-id", directory, pluginManifest); got != test.want {
				t.Fatalf("LabelForManifest() = %q, want %q", got, test.want)
			}
		})
	}
}

func TestLabelForManifestCachesByPluginVersion(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, "i18n", "en.json")

	writeLabelFile(t, path, `{"manifest.label":"First label"}`, false)

	pluginManifest := &manifest.Manifest{
		Version: "1.0.0",
		Label:   "Manifest label",
		I18n:    manifest.I18n{DefaultLocale: "en", Locales: map[string]string{"en": "i18n/en.json"}},
	}

	if got := LabelForManifest("plugin-id", directory, pluginManifest); got != "First label" {
		t.Fatalf("initial localized label = %q, want First label", got)
	}

	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}

	if got := LabelForManifest("plugin-id", directory, pluginManifest); got != "First label" {
		t.Fatalf("cached label after temporary read failure = %q, want First label", got)
	}

	pluginManifest.Version = "1.0.1"

	writeLabelFile(t, path, `{"manifest.label":"Updated label"}`, false)

	if got := LabelForManifest("plugin-id", directory, pluginManifest); got != "Updated label" {
		t.Fatalf("updated-version label = %q, want Updated label", got)
	}
}

func TestLabelForManifestDoesNotCacheFailedCatalogRead(t *testing.T) {
	directory := t.TempDir()
	pluginManifest := &manifest.Manifest{
		Version: "1.0.0",
		Label:   "Manifest label",
		I18n:    manifest.I18n{DefaultLocale: "en", Locales: map[string]string{"en": "i18n/en.json"}},
	}

	if got := LabelForManifest("plugin-id", directory, pluginManifest); got != "Manifest label" {
		t.Fatalf("fallback after failed catalog read = %q, want Manifest label", got)
	}

	writeLabelFile(t, filepath.Join(directory, "i18n", "en.json"), `{"manifest.label":"Recovered label"}`, false)

	if got := LabelForManifest("plugin-id", directory, pluginManifest); got != "Recovered label" {
		t.Fatalf("label after catalog became readable = %q, want Recovered label", got)
	}
}

func TestLabelForManifestCachesFallbackAfterReadableCatalogWithoutLabel(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, "i18n", "en.json")

	writeLabelFile(t, path, `{"other.key":"Value"}`, false)

	pluginManifest := &manifest.Manifest{
		Version: "1.0.0",
		Label:   "Manifest label",
		I18n:    manifest.I18n{DefaultLocale: "en", Locales: map[string]string{"en": "i18n/en.json"}},
	}

	if got := LabelForManifest("plugin-id", directory, pluginManifest); got != "Manifest label" {
		t.Fatalf("fallback for catalog without a label = %q, want Manifest label", got)
	}

	writeLabelFile(t, path, `{"manifest.label":"Later label"}`, false)

	if got := LabelForManifest("plugin-id", directory, pluginManifest); got != "Manifest label" {
		t.Fatalf("cached fallback after successful catalog read = %q, want Manifest label", got)
	}
}

func TestParsePublishAcceptsNoticeWithTranslations(t *testing.T) {
	maximumText := strings.Repeat("🙂", MaxTextCodePoints)
	frame, err := json.Marshal(map[string]any{
		"type": "publish",
		"notice": map[string]any{
			"key": "backup.failed", "level": "error", "text": maximumText,
			"texts": map[string]string{"en": maximumText, "ru": "Не удалось"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	encoded, err := ParsePublish(frame, "backup-plugin", "Backup")
	if err != nil {
		t.Fatal(err)
	}

	var payload contractEvents.PluginNoticePayload

	if err := json.Unmarshal(encoded, &payload); err != nil {
		t.Fatal(err)
	}

	if payload.Plugin != "backup-plugin" || payload.Label != "Backup" || payload.Key != "backup.failed" || payload.Level != "error" ||
		payload.Text != maximumText || payload.Texts["en"] != maximumText || payload.Texts["ru"] != "Не удалось" {
		t.Fatalf("ParsePublish() = %#v", payload)
	}
}

func TestParsePublishRejectsEachContractViolation(t *testing.T) {
	base := `"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Failed"}`
	tests := []struct {
		name      string
		frame     string
		wantError string
	}{
		{name: "missing notice", frame: `{"type":"publish"}`, wantError: "notice is required"},
		{name: "unexpected top-level field", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Failed"},"extra":true}`, wantError: "invalid publish message"},
		{name: "notice is not an object", frame: `{"type":"publish","notice":[]}`, wantError: "notice must be an object"},
		{name: "missing key", frame: `{"type":"publish","notice":{"level":"error","text":"Failed"}}`, wantError: "key is required"},
		{name: "missing level", frame: `{"type":"publish","notice":{"key":"backup.failed","text":"Failed"}}`, wantError: "level is required"},
		{name: "missing text", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error"}}`, wantError: "text is required"},
		{name: "plugin supplied", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"private value","plugin":"other"}}`, wantError: "plugin is supplied by mndwd"},
		{name: "label supplied", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Failed","label":"Other"}}`, wantError: "label is supplied by mndwd"},
		{name: "unknown notice field", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Failed","secret\u0000field":true}}`, wantError: "notice has an unsupported field"},
		{name: "key is not a string", frame: `{"type":"publish","notice":{"key":7,"level":"error","text":"Failed"}}`, wantError: "key must be a string"},
		{name: "bad key", frame: `{"type":"publish","notice":{"key":"Backup.failed","level":"error","text":"Failed"}}`, wantError: "key must contain 1 to 64 lowercase ASCII letters and digits, start with a letter, and use single '.', '_' or '-' separators"},
		{name: "key too long", frame: `{"type":"publish","notice":{"key":"a` + strings.Repeat("a", 64) + `","level":"error","text":"Failed"}}`, wantError: "key must contain 1 to 64 lowercase ASCII letters and digits, start with a letter, and use single '.', '_' or '-' separators"},
		{name: "level is not a string", frame: `{"type":"publish","notice":{"key":"backup.failed","level":7,"text":"Failed"}}`, wantError: "level must be a string"},
		{name: "bad level", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"fatal","text":"Failed"}}`, wantError: "level must be info, warning or error"},
		{name: "text is not a string", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":7}}`, wantError: "text must be a string"},
		{name: "empty text", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":""}}`, wantError: "text is empty"},
		{name: "long text", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"` + strings.Repeat("a", 241) + `"}}`, wantError: "text is longer than 240 characters"},
		{name: "text control", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"one\ntwo"}}`, wantError: "text contains a control, separator or bidirectional formatting character"},
		{name: "text separator", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"one\u2028two"}}`, wantError: "text contains a control, separator or bidirectional formatting character"},
		{name: "text bidi formatting", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"one\u2066two"}}`, wantError: "text contains a control, separator or bidirectional formatting character"},
		{name: "null translations", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Failed","texts":null}}`, wantError: "texts must be an object of translations"},
		{name: "translations are not an object", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Failed","texts":[]}}`, wantError: "texts must be an object of translations"},
		{name: "translation is not a string", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Failed","texts":{"en":7}}}`, wantError: "texts values must be strings"},
		{name: "bad language", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Failed","texts":{"EN":"Failed"}}}`, wantError: "texts contains an invalid language tag"},
		{name: "long language", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Failed","texts":{"en-12345678-12345678-12345678-12345678":"Failed"}}}`, wantError: "texts language tag is longer than 35 characters"},
		{name: "empty translation", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Failed","texts":{"ru":""}}}`, wantError: "texts.ru is empty"},
		{name: "long translation", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Failed","texts":{"en":"` + strings.Repeat("a", 241) + `"}}}`, wantError: "texts.en is longer than 240 characters"},
		{name: "translation control", frame: `{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Failed","texts":{"en":"one\ntwo"}}}`, wantError: "texts.en contains a control, separator or bidirectional formatting character"},
		{name: "invalid JSON", frame: `{"type":"publish","notice":`, wantError: "invalid publish message"},
		{name: "wrong type", frame: `{"type":"subscribe","notice":{"key":"backup.failed","level":"error","text":"Failed"}}`, wantError: "invalid publish message"},
	}

	if _, err := ParsePublish([]byte("{"+base+"}"), "backup-plugin", "Backup"); err != nil {
		t.Fatalf("base frame must be valid: %v", err)
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := ParsePublish([]byte(test.frame), "backup-plugin", "Backup")

			if err == nil || err.Error() != test.wantError {
				t.Fatalf("ParsePublish() error = %v, want %q", err, test.wantError)
			}

			if len(err.Error()) > 160 {
				t.Fatalf("refusal message has %d bytes, want at most 160", len(err.Error()))
			}
		})
	}
}

func TestParsePublishEnforcesEnrichedPayloadByteLimit(t *testing.T) {
	for _, test := range []struct {
		name     string
		fixture  string
		wantErr  bool
		wantSize int
	}{
		{name: "4096 bytes", fixture: "valid/plugin-notice-max-payload.json", wantSize: MaxPayloadBytes},
		{name: "4097 bytes", fixture: "invalid/plugin-notice-payload-too-large.json", wantErr: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			frame, pluginID, label := publishFrameFromFixture(t, test.fixture)
			encoded, err := ParsePublish(frame, pluginID, label)

			if (err != nil) != test.wantErr {
				t.Fatalf("ParsePublish() error = %v, wantErr %t", err, test.wantErr)
			}

			if err == nil {
				if len(encoded) != test.wantSize {
					t.Fatalf("payload size = %d, want %d", len(encoded), test.wantSize)
				}
			} else if err.Error() != "notice exceeds the 4096 byte payload limit" {
				t.Fatalf("ParsePublish() error = %q, want the payload size rule", err)
			}
		})
	}
}

func TestParsePublishAllowsJoinersAndLeftToRightMarks(t *testing.T) {
	for _, text := range []string{"a\u200db", "a\u200eb"} {
		frame, err := json.Marshal(map[string]any{
			"type":   "publish",
			"notice": map[string]any{"key": "a.b", "level": "warning", "text": text},
		})
		if err != nil {
			t.Fatal(err)
		}

		if _, err := ParsePublish(frame, "plugin-id", "Plugin"); err != nil {
			t.Errorf("ParsePublish() refused allowed text %q: %v", text, err)
		}
	}
}

func publishFrameFromFixture(t *testing.T, name string) ([]byte, string, string) {
	t.Helper()

	path := filepath.Join("..", "..", "..", "..", "contracts", "events", "fixtures", filepath.FromSlash(name))
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	var fixture struct {
		Payload map[string]json.RawMessage `json:"payload"`
	}

	if fixtureErr := json.Unmarshal(data, &fixture); fixtureErr != nil {
		t.Fatal(fixtureErr)
	}

	var pluginID string

	if pluginErr := json.Unmarshal(fixture.Payload["plugin"], &pluginID); pluginErr != nil {
		t.Fatal(pluginErr)
	}

	var label string

	if labelErr := json.Unmarshal(fixture.Payload["label"], &label); labelErr != nil {
		t.Fatal(labelErr)
	}

	delete(fixture.Payload, "plugin")
	delete(fixture.Payload, "label")

	notice, err := json.Marshal(fixture.Payload)
	if err != nil {
		t.Fatal(err)
	}

	frame, err := json.Marshal(map[string]json.RawMessage{
		"type":   json.RawMessage(`"publish"`),
		"notice": notice,
	})
	if err != nil {
		t.Fatal(err)
	}

	return frame, pluginID, label
}

func writeLabelFile(t *testing.T, path, contents string, compressed bool) {
	t.Helper()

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
