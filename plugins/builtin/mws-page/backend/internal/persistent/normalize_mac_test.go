package persistent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// TestNormalizeMACCoversSharedAddressTable locks the shared MAC rule: every
// entry of the table copied from contracts/mws-member/mac-addresses.json must
// normalize exactly as expected, and the same table drives the daemon's
// mwsmembers test, so the two sides cannot diverge.
func TestNormalizeMACCoversSharedAddressTable(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("testdata", "mac-addresses.json"))
	if err != nil {
		t.Fatal(err)
	}

	var cases []struct {
		Input string  `json:"input"`
		Want  *string `json:"want"`
	}

	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}

	if len(cases) == 0 {
		t.Fatal("shared MAC address table is empty")
	}

	for _, test := range cases {
		t.Run(test.Input, func(t *testing.T) {
			mac, ok := normalizeMAC(test.Input)

			if test.Want == nil {
				if ok {
					t.Fatalf("normalizeMAC(%q) = %q, true; want invalid", test.Input, mac)
				}

				return
			}

			if !ok || mac != *test.Want {
				t.Fatalf("normalizeMAC(%q) = %q, %t; want %q", test.Input, mac, ok, *test.Want)
			}
		})
	}
}
