package services

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const testManifest = `{
  "manifestVersion": 1,
  "name": "host-lua",
  "version": "1.0.0",
  "type": "page",
  "label": "host-lua",
  "entry": "index.js",
  "route": "/host-lua",
  "capabilities": ["exec:traceroute", "persistent-rci-session:read"],
  "history": {"series": [{"id": "wan", "kind": "gauge", "step": "1m", "fields": [{"name": "up"}]}]},
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "runtime": "embedded-lua",
    "hostServices": {"process": 1, "storage": 1, "history": 1},
    "command": "backend/traceroute.lua",
    "routes": [{"id": "state", "transport": "http", "method": "GET", "path": "state", "maxBodyBytes": 1024}]
  }
}`

func writeManifest(t *testing.T) string {
	t.Helper()

	dir := t.TempDir()

	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(testManifest), 0o600); err != nil {
		t.Fatal(err)
	}

	return dir
}

func TestUndeclaredServiceIsNotPermitted(t *testing.T) {
	declarations := Declarations{HostServices: map[string]int{ServiceProcess: 1, "dns": 1}}

	if err := declarations.Gate(ServiceProcess); err != nil {
		t.Errorf("declared service: %v", err)
	}

	if err := declarations.Gate(ServiceHistory); CodeOf(err) != CodeNotPermitted {
		t.Errorf("a service the manifest does not name = %v, want not_permitted", err)
	}

	if err := declarations.Gate("dns"); CodeOf(err) != CodeUnsupported {
		t.Errorf("a declared service this host lacks = %v, want unsupported", err)
	}

	newer := Declarations{HostServices: map[string]int{ServiceProcess: Versions()[ServiceProcess] + 1}}

	if err := newer.Gate(ServiceProcess); CodeOf(err) != CodeUnsupported {
		t.Errorf("a version above this host's = %v, want unsupported", err)
	}

	newer = Declarations{HostServices: map[string]int{ServiceHistory: Versions()[ServiceHistory] + 1}}

	if err := newer.Gate(ServiceHistory); CodeOf(err) != CodeUnsupported {
		t.Errorf("history above the served version = %v, want unsupported", err)
	}
}

// A plugin that only sends notices declares the events service and no events: grant. The validators accept it and
// the host serves it; reading stays behind the grant.
func TestEventsServiceNeedsNoGrantToBeServed(t *testing.T) {
	declarations, err := Load(Source{ManifestPath: filepath.Join("..", "..", "..", "..", "..", "contracts", "manifest", "fixtures", "valid", "backend-host-events-without-grant.json")})
	if err != nil {
		t.Fatal(err)
	}

	if len(declarations.Capabilities) != 0 || declarations.HostServices[ServiceEvents] != 1 {
		t.Fatalf("declarations = %+v, want events 1 and no capability", declarations)
	}

	if err := declarations.Gate(ServiceEvents); err != nil {
		t.Fatalf("events without a grant = %v, want served", err)
	}

	if _, _, err := NarrowEventTopics(declarations.Capabilities, []string{"wan"}); CodeOf(err) != CodeNotPermitted {
		t.Fatalf("subscribe without a grant = %v, want not_permitted", err)
	}
}

func TestCoreIsAlwaysGranted(t *testing.T) {
	if err := (Declarations{}).Gate("core"); err != nil {
		t.Fatalf("core without an explicit declaration = %v, want allowed", err)
	}
}

func TestLoadReadsDaemonVariableOrManifest(t *testing.T) {
	dir := writeManifest(t)

	fromManifest, err := Load(Source{PluginDir: dir})
	if err != nil {
		t.Fatal(err)
	}

	if fromManifest.HostServices["core"] != 1 || fromManifest.HostServices[ServiceStorage] != 1 || len(fromManifest.Routes) != 1 ||
		len(fromManifest.History) != 1 || fromManifest.History[0].ID != "wan" {
		t.Fatalf("declarations from the manifest = %+v", fromManifest)
	}

	if fromManifest.Routes[0].MaxBodyBytes != 1024 {
		t.Fatalf("route limit from the manifest = %d, want 1024", fromManifest.Routes[0].MaxBodyBytes)
	}

	if list, ok := fromManifest.ExecList(); !ok || list != "traceroute" {
		t.Fatalf("ExecList = %q, %v", list, ok)
	}

	encoded, err := json.Marshal(fromManifest)
	if err != nil {
		t.Fatal(err)
	}

	variable := string(encoded)

	fromVariable, err := Load(Source{Variable: &variable})
	if err != nil {
		t.Fatal(err)
	}

	// The limit travels with the route: a variable that dropped it would start the host with the defaults.
	if !reflect.DeepEqual(fromManifest, fromVariable) {
		t.Fatalf("variable = %+v, manifest = %+v", fromVariable, fromManifest)
	}

	names := make([]string, 33)

	for index := range names {
		names[index] = "p" + strings.Repeat("x", index)
	}

	tooMany := `{"capabilities":["exec:` + strings.Join(names, ",") + `"]}`

	for _, bad := range []string{
		"", "{", `{"hostApi":1}`, `{"hostServices":{"process":0}}`, `{"capabilities":["exec:*,traceroute"]}`,
		tooMany,
		`{"capabilities":["exec:a,b,a"]}`,
		`{"capabilities":["persistent-rci-session:read","persistent-rci-session:read"]}`,
	} {
		if _, err := Load(Source{Variable: &bad}); err == nil {
			t.Errorf("Load accepted the variable %q", bad)
		}
	}
}

func TestExecFlagReplacesTheManifestEntry(t *testing.T) {
	dir := writeManifest(t)
	star := "*"

	declarations, err := Load(Source{PluginDir: dir, ExecList: &star})
	if err != nil {
		t.Fatal(err)
	}

	if list, _ := declarations.ExecList(); list != "*" || !declarations.HasCapability("persistent-rci-session:read") {
		t.Fatalf("capabilities after --exec * = %v", declarations.Capabilities)
	}

	none := ""

	declarations, err = Load(Source{PluginDir: dir, ExecList: &none})
	if err != nil {
		t.Fatal(err)
	}

	if _, ok := declarations.ExecList(); ok {
		t.Fatalf("--exec '' kept the entry: %v", declarations.Capabilities)
	}

	for _, invalid := range []string{"*,traceroute", "a,b,a"} {
		if _, err := Load(Source{PluginDir: dir, ExecList: &invalid}); err == nil {
			t.Fatalf("Load accepted the --exec list %q", invalid)
		}
	}
}

func TestFlagsRefusedWhenDaemonVariableIsSet(t *testing.T) {
	variable := `{"hostServices":{"core":1}}`
	star := "*"

	if _, err := Load(Source{Variable: &variable, ExecList: &star}); err == nil {
		t.Error("--exec was accepted next to the daemon's variable")
	}

	if _, err := Load(Source{Variable: &variable, ManifestPath: "manifest.json"}); err == nil {
		t.Error("--manifest was accepted next to the daemon's variable")
	}

	if _, err := Load(Source{Variable: &variable}); err != nil {
		t.Errorf("the variable alone: %v", err)
	}
}

func TestHostWithoutManifestRefusesToStart(t *testing.T) {
	if _, err := Load(Source{}); err == nil {
		t.Error("Load started with no variable and no plugin directory")
	}

	if _, err := Load(Source{PluginDir: t.TempDir()}); err == nil {
		t.Error("Load started with no manifest in the plugin directory")
	}

	if _, err := Load(Source{ManifestPath: filepath.Join(t.TempDir(), "other.json")}); err == nil {
		t.Error("Load started with a --manifest that does not exist")
	}
}
