package opkg

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestAssessRemovalReadsInstalledAndReverseDependencies(t *testing.T) {
	statusPath := filepath.Join(t.TempDir(), "status")
	status := "Package: mndw\nStatus: install ok installed\nDepends: base-dep, helper (>= 1.0)\n\n" +
		"Package: app\nStatus: install ok installed\nDepends: helper | helper-alt, shared-lib\n\n" +
		"Package: curl\nStatus: install ok installed\nDepends: libcurl\n\n" +
		"Package: base-dep\nStatus: install ok installed\n\n" +
		"Package: helper\nStatus: install ok installed\n\n" +
		"Package: helper-alt\nStatus: install user installed\n\n" +
		"Package: libcurl\nStatus: install ok installed\n\n" +
		"Package: shared-lib\nStatus: install ok installed\n\n" +
		"Package: removable\nStatus: install ok installed\n\n" +
		"Package: configured-only\nStatus: deinstall ok config-files\n\n"

	if err := os.WriteFile(statusPath, []byte(status), 0o600); err != nil {
		t.Fatal(err)
	}

	manager := &execManager{statusPath: statusPath}
	got, err := manager.AssessRemoval(context.Background(), []string{
		"base-dep", "helper", "helper-alt", "shared-lib", "removable", "configured-only", "missing", "mndw",
		"curl", "libcurl",
	})
	if err != nil {
		t.Fatal(err)
	}

	want := []RemovalAssessment{
		{Name: "base-dep", Installed: true, Required: true, Dependents: []string{"mndw"}},
		{Name: "helper", Installed: true, Required: true, Dependents: []string{"mndw", "app"}},
		{Name: "helper-alt", Installed: true, Required: true, Dependents: []string{"app"}},
		{Name: "shared-lib", Installed: true, Required: true, Dependents: []string{"app"}},
		{Name: "removable", Installed: true},
		{Name: "configured-only"},
		{Name: "missing"},
		{Name: "mndw", Installed: true, Required: true},
		{Name: "curl", Installed: true},
		{Name: "libcurl", Installed: true, Required: true, Dependents: []string{"curl"}},
	}

	if !reflect.DeepEqual(got, want) {
		t.Fatalf("AssessRemoval() = %#v, want %#v", got, want)
	}
}

func TestParseInstalledStatusRejectsInstalledRecordWithoutName(t *testing.T) {
	_, _, err := parseInstalledStatus("Status: install ok installed\nDepends: curl\n")
	if err == nil {
		t.Fatal("parseInstalledStatus() error = nil, want malformed installed record")
	}
}
