package repository

import (
	"encoding/json"
	"testing"
)

func TestCompatibilityLevelMatchesContractTable(t *testing.T) {
	var entries []struct {
		SDKVersion string  `json:"sdkVersion"`
		Level      *string `json:"level"`
	}

	if err := json.Unmarshal(readRepositoryFixture(t, "levels.json"), &entries); err != nil {
		t.Fatal(err)
	}

	for _, entry := range entries {
		level, ok := CompatibilityLevel(entry.SDKVersion)

		if entry.Level == nil {
			if ok {
				t.Errorf("CompatibilityLevel(%q) = %q, want unsupported", entry.SDKVersion, level)
			}

			continue
		}

		if !ok || level != *entry.Level {
			t.Errorf("CompatibilityLevel(%q) = %q, %t; want %q", entry.SDKVersion, level, ok, *entry.Level)
		}
	}
}
