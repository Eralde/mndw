package services

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"testing"
)

var updateHostServices = flag.Bool("update", false, "rewrite contracts/hostproto/host-services.json from the service table")

// hostServicesGoldenPath is the contracts/ source of truth. The CLI reads a copy that pnpm generate-contracts
// makes, so -update writes only here.
var hostServicesGoldenPath = filepath.Join("..", "..", "..", "..", "..", "contracts", "hostproto", "host-services.json")

// TestHostServicesGolden pins the service table that mndw validate compares a manifest with. Go is the table's
// authority, so a change to Versions must show up as a change to the generated file.
func TestHostServicesGolden(t *testing.T) {
	want, err := json.MarshalIndent(struct {
		Services map[string]int `json:"services"`
	}{Versions()}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}

	want = append(want, '\n')

	if *updateHostServices {
		if err := os.WriteFile(hostServicesGoldenPath, want, 0o644); err != nil {
			t.Fatal(err)
		}

		return
	}

	got, err := os.ReadFile(hostServicesGoldenPath)
	if err != nil {
		t.Fatal(err)
	}

	if !bytes.Equal(got, want) {
		t.Fatalf("contracts/hostproto/host-services.json is stale; run go test ./internal/pluginhost/services -run TestHostServicesGolden -update\nwant:\n%s\ngot:\n%s", want, got)
	}
}

func TestCoreIsInTheServiceTable(t *testing.T) {
	if got := Versions()["core"]; got != 1 {
		t.Fatalf("core version = %d, want 1", got)
	}
}
