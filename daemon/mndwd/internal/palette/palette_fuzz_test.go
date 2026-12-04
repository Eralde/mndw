package palette

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func FuzzLoadPalette(f *testing.F) {
	encodedValid, err := json.Marshal(document{Version: schemaVersion, Palette: palettePointer(valid())})
	if err != nil {
		f.Fatalf("marshal valid palette seed: %v", err)
	}

	f.Add(encodedValid)
	f.Add([]byte(`{"version":1,"palette":{`))
	f.Add([]byte(`{"version":99,"palette":null}`))
	f.Add([]byte(`{"version":1,"palette":{"dark":{"bg":"nope"},"light":{}}}`))
	f.Add([]byte(`{"version":1,"palette":null,"extra":true}`))
	f.Add([]byte(`{"version":1,"palette":null} null`))

	for _, kind := range []string{"valid", "invalid"} {
		entries, err := os.ReadDir(filepath.Join(paletteFixturesDir, kind))
		if err != nil {
			f.Fatalf("read %s palette fixtures: %v", kind, err)
		}

		for _, entry := range entries {
			if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" {
				continue
			}

			paletteData, err := os.ReadFile(filepath.Join(paletteFixturesDir, kind, entry.Name()))
			if err != nil {
				f.Fatalf("read %s palette fixture %q: %v", kind, entry.Name(), err)
			}

			data := append([]byte(`{"version":1,"palette":`), paletteData...)
			data = append(data, '}')

			f.Add(data)
		}
	}

	f.Fuzz(func(t *testing.T, data []byte) {
		path := filepath.Join(t.TempDir(), "palette.json")

		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatalf("write palette input: %v", err)
		}

		palette, err := load(path, slog.New(slog.DiscardHandler))
		if err != nil {
			t.Fatalf("load fuzz input: %v", err)
		}

		backups, err := filepath.Glob(path + ".bak-*")
		if err != nil {
			t.Fatalf("list palette backups: %v", err)
		}

		for _, backup := range backups {
			if err := os.Remove(backup); err != nil {
				t.Fatalf("remove palette backup: %v", err)
			}
		}

		if palette == nil {
			return
		}

		if err := validate(*palette); err != nil {
			t.Fatalf("load returned invalid palette: %v", err)
		}

		encoded, err := json.Marshal(palette)
		if err != nil {
			t.Fatalf("marshal loaded palette: %v", err)
		}

		var roundTripped Palette

		if err := json.Unmarshal(encoded, &roundTripped); err != nil {
			t.Fatalf("unmarshal loaded palette: %v", err)
		}

		if !reflect.DeepEqual(roundTripped, *palette) || !bytes.Equal(encoded, mustMarshalPalette(t, roundTripped)) {
			t.Fatalf("loaded palette did not round-trip: %+v", *palette)
		}
	})
}

func palettePointer(palette Palette) *Palette {
	return &palette
}

func mustMarshalPalette(t *testing.T, palette Palette) []byte {
	t.Helper()

	encoded, err := json.Marshal(palette)
	if err != nil {
		t.Fatalf("marshal round-tripped palette: %v", err)
	}

	return encoded
}
