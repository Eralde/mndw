package rci

import (
	"encoding/json"
	"errors"
	"testing"
)

func FuzzExtract(f *testing.F) {
	f.Add([]byte(`{"show":{"version":1,"name":"router"}}`), "show.version")
	f.Add([]byte(`{"show":{"items":[{"version":1}],"null":null}}`), "show.items.version")
	f.Add([]byte(`{"show":`), "show.version")
	f.Add([]byte(`{"show":{}}`), "show..version")
	f.Add([]byte(`null`), "show.version")

	f.Fuzz(func(t *testing.T, raw []byte, path string) {
		value, err := Extract(json.RawMessage(raw), path)
		if err != nil {
			if value != nil {
				t.Fatalf("Extract returned value %q with error %v", value, err)
			}

			if !errors.Is(err, ErrInvalidPath) && !errors.Is(err, ErrInvalidResponse) {
				t.Fatalf("Extract() error = %v, want ErrInvalidPath or ErrInvalidResponse", err)
			}

			return
		}

		if value != nil && !json.Valid(value) {
			t.Fatalf("Extract returned invalid JSON: %q", value)
		}
	})
}
