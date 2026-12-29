package redact

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
)

type fixtureCase struct {
	Name     string `json:"name"`
	Input    string `json:"input"`
	Expected string `json:"expected"`
}

func loadFixtures(t *testing.T) []fixtureCase {
	t.Helper()

	entries, err := os.ReadDir("fixtures")
	if err != nil {
		t.Fatalf("read redact fixtures: %v", err)
	}

	cases := make([]fixtureCase, 0)
	files := 0
	seen := make(map[string]string)

	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" {
			continue
		}

		files++

		raw, err := os.ReadFile(filepath.Join("fixtures", entry.Name()))
		if err != nil {
			t.Fatalf("read redact fixture %s: %v", entry.Name(), err)
		}

		decoder := json.NewDecoder(bytes.NewReader(raw))

		decoder.DisallowUnknownFields()

		var fileCases []fixtureCase

		if err := decoder.Decode(&fileCases); err != nil {
			t.Fatalf("decode redact fixture %s: %v", entry.Name(), err)
		}

		var trailing any

		if err := decoder.Decode(&trailing); err != io.EOF {
			t.Fatalf("redact fixture %s has trailing data", entry.Name())
		}

		if len(fileCases) == 0 {
			t.Fatalf("redact fixture %s has no cases", entry.Name())
		}

		for _, testCase := range fileCases {
			if testCase.Name == "" {
				t.Fatalf("redact fixture %s has a case without a name", entry.Name())
			}

			if previous, ok := seen[testCase.Name]; ok {
				t.Fatalf("redact fixture case %q appears in both %s and %s", testCase.Name, previous, entry.Name())
			}

			seen[testCase.Name] = entry.Name()
			cases = append(cases, testCase)
		}
	}

	if files == 0 {
		t.Fatal("redact fixture directory has no cases")
	}

	return cases
}

func TestRedactFixtures(t *testing.T) {
	for _, testCase := range loadFixtures(t) {
		t.Run(testCase.Name, func(t *testing.T) {
			if got := Text(testCase.Input, "[REDACTED]"); got != testCase.Expected {
				t.Fatalf("Text(%q) = %q, want %q", testCase.Input, got, testCase.Expected)
			}
		})
	}
}

func TestIsSecretName(t *testing.T) {
	tests := []struct {
		name string
		want bool
	}{
		{"token", true},
		{"Authorization", true},
		{"Proxy-Authorization", true},
		{"set-cookie", true},
		{"X-NDMA-TKN", true},
		{"access_token", true},
		{"client_secret", true},
		{"token_count", false},
		{"cookies", false},
		{"status", false},
	}

	for _, test := range tests {
		if got := IsSecretName(test.name); got != test.want {
			t.Errorf("IsSecretName(%q) = %v, want %v", test.name, got, test.want)
		}
	}
}
