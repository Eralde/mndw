package main

import (
	"bytes"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"mndwd/internal/pluginrepo"
)

func TestSettingsHaveNoDuplicateNamesOrVariables(t *testing.T) {
	seen := map[string]bool{}

	for _, row := range settings(&Config{}, new(bool)) {
		for _, name := range append([]string{"--" + row.name}, row.variables()...) {
			if seen[name] {
				t.Errorf("%s appears twice in the settings table", name)
			}

			seen[name] = true
		}
	}

	// The names operators already use, spelled out so a typo in a row cannot drop one.
	for _, old := range []string{
		"MNDW_USER_PLUGINS_DIR", "MNDW_PLUGIN_RUNTIME_ROOT", "MNDW_HOST_DEVICE",
		"MNDWD_MAX_CONCURRENT_EXEC_TOTAL", "MNDWD_MAX_CONCURRENT_EXEC_PER_PLUGIN", "MNDWD_MAX_SUPERVISED_SERVICES",
		"MNDW_REPOSITORY_URL", "MNDW_REPOSITORY_KEYS", "MNDW_REPOSITORY_CA_FILE",
	} {
		if !seen[old] {
			t.Errorf("no setting reads %s", old)
		}
	}
}

func TestRepositorySettingsDefaultsAndKeyListParsing(t *testing.T) {
	cfg, _, err := resolveConfig([]string{"--data-dir", filepath.Join(t.TempDir(), "state")}, environment(), io.Discard)
	if err != nil {
		t.Fatalf("resolve defaults: %v", err)
	}

	wantKeys := strings.Join(pluginrepo.DefaultKeys, ",")

	if cfg.RepositoryURL != pluginrepo.DefaultURL || cfg.RepositoryKeys != wantKeys {
		t.Fatalf("repository defaults = url %q keys %q, want %q %q",
			cfg.RepositoryURL, cfg.RepositoryKeys, pluginrepo.DefaultURL, wantKeys)
	}

	if cfg.RepositoryCAFile != defaultRepositoryCAFile {
		t.Fatalf("repository CA file = %q, want %q", cfg.RepositoryCAFile, defaultRepositoryCAFile)
	}

	keyPath := filepath.Join("..", "..", "internal", "pluginrepo", "testdata", "repository", "signatures", "test.pub")
	firstBytes, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("read first test key: %v", err)
	}

	otherPath := filepath.Join("..", "..", "internal", "pluginrepo", "testdata", "repository", "signatures", "other.pub")
	secondBytes, err := os.ReadFile(otherPath)
	if err != nil {
		t.Fatalf("read second test key: %v", err)
	}

	first, second := strings.TrimSpace(string(firstBytes)), strings.TrimSpace(string(secondBytes))
	lookup := environment(
		"MNDW_REPOSITORY_URL", "http://127.0.0.1:8080/plugins/",
		"MNDW_REPOSITORY_KEYS", first+","+second,
		"MNDW_REPOSITORY_CA_FILE", "/tmp/repository-roots.pem",
	)
	cfg, _, err = resolveConfig(nil, lookup, io.Discard)
	if err != nil {
		t.Fatalf("resolve repository variables: %v", err)
	}

	keys, err := parseRepositoryKeyList(cfg.RepositoryKeys)
	if err != nil || len(keys) != 2 || keys[0] != first || keys[1] != second {
		t.Fatalf("repository key list = %#v, %v", keys, err)
	}

	if cfg.RepositoryURL != "http://127.0.0.1:8080/plugins/" || cfg.RepositoryCAFile != "/tmp/repository-roots.pem" {
		t.Fatalf("repository settings = url %q roots %q", cfg.RepositoryURL, cfg.RepositoryCAFile)
	}

	for _, raw := range []string{first + ",", first + ",," + second, "invalid"} {
		if _, err := parseRepositoryKeyList(raw); err == nil {
			t.Errorf("parseRepositoryKeyList(%q) succeeded", raw)
		}
	}
}

func TestHelpListsEverySettingAndItsVariables(t *testing.T) {
	var out bytes.Buffer

	rows := settings(&Config{}, new(bool))

	if _, err := parseSettings(rows, []string{"--help"}, environment(), &out); !errors.Is(err, flag.ErrHelp) {
		t.Fatalf("--help error = %v, want flag.ErrHelp", err)
	}

	for _, row := range rows {
		for _, name := range append([]string{"  -" + row.name}, row.variables()...) {
			if !strings.Contains(out.String(), name) {
				t.Errorf("--help does not list %s", name)
			}
		}
	}
}

func TestEveryVariableSetsItsSetting(t *testing.T) {
	for index, row := range settings(&Config{}, new(bool)) {
		for _, variable := range row.variables() {
			rows := settings(&Config{}, new(bool))
			from, err := parseSettings(rows, nil, environment(variable, "7"), io.Discard)
			got := fmt.Sprint(reflect.ValueOf(rows[index].target).Elem())

			if err != nil || got != "7" || from[row.name] != variable {
				t.Errorf("%s gave --%s = %q from %q, %v", variable, row.name, got, from[row.name], err)
			}
		}
	}
}

func TestFlagBeatsVariableBeatsOldNameBeatsDefault(t *testing.T) {
	for _, test := range []struct {
		args   []string
		lookup func(string) (string, bool)
		want   int
	}{
		{nil, environment("MNDW_MAX_SUPERVISED_SERVICES", ""), 8},
		{nil, environment("MNDWD_MAX_SUPERVISED_SERVICES", "3"), 3},
		{nil, environment("MNDWD_MAX_SUPERVISED_SERVICES", "3", "MNDW_MAX_SUPERVISED_SERVICES", "5"), 5},
		{[]string{"--max-supervised-services", "0x9"}, environment("MNDW_MAX_SUPERVISED_SERVICES", "5"), 9},
	} {
		cfg, _, err := resolveConfig(test.args, test.lookup, io.Discard)
		if err != nil || cfg.MaxSupervisedServices != test.want {
			t.Errorf("resolveConfig(%v) gave %d, %v, want %d", test.args, cfg.MaxSupervisedServices, err, test.want)
		}
	}
}

func TestHostGOMAXPROCSSetting(t *testing.T) {
	for _, test := range []struct {
		name   string
		args   []string
		lookup func(string) (string, bool)
		want   int
	}{
		{"default", nil, environment(), 2},
		{"variable", nil, environment("MNDW_HOST_GOMAXPROCS", "5"), 5},
		{"flag wins", []string{"--host-gomaxprocs", "7"}, environment("MNDW_HOST_GOMAXPROCS", "5"), 7},
		{"zero disables setting", nil, environment("MNDW_HOST_GOMAXPROCS", "0"), 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			rows := settings(&Config{}, new(bool))
			var hostGOMAXPROCS *int

			for _, row := range rows {
				if row.name == "host-gomaxprocs" {
					hostGOMAXPROCS = row.target.(*int)
				}
			}

			if hostGOMAXPROCS == nil {
				t.Fatal("settings table has no host-gomaxprocs row")
			}

			if _, err := parseSettings(rows, test.args, test.lookup, io.Discard); err != nil {
				t.Fatalf("parseSettings() error = %v", err)
			}

			if *hostGOMAXPROCS != test.want {
				t.Errorf("host-gomaxprocs = %d, want %d", *hostGOMAXPROCS, test.want)
			}
		})
	}
}

func TestInvalidValuesNameTheirSource(t *testing.T) {
	for _, test := range []struct {
		args   []string
		lookup func(string) (string, bool)
		want   string
	}{
		{[]string{"--max-output-bytes", "0"}, environment(), "--max-output-bytes must be positive"},
		{[]string{"--max-output-bytes", "big"}, environment(), "flag -max-output-bytes"},
		{nil, environment("MNDWD_MAX_SUPERVISED_SERVICES", "-1"), "MNDWD_MAX_SUPERVISED_SERVICES must be positive"},
		{nil, environment("MNDW_HOST_GOMAXPROCS", "-1"), "MNDW_HOST_GOMAXPROCS must be zero or positive"},
		{nil, environment("MNDW_MAX_REQUEST_BYTES", "big"), `invalid value "big" for MNDW_MAX_REQUEST_BYTES`},
		{[]string{"--csp", "warn"}, environment(), `--csp must be enforce, report or off, got "warn"`},
		{nil, environment("MNDW_CONTROLLER_URL", "http://192.0.2.1"), "MNDW_CONTROLLER_URL is available only in --dev mode"},
	} {
		if _, _, err := resolveConfig(test.args, test.lookup, io.Discard); err == nil || !strings.Contains(err.Error(), test.want) {
			t.Errorf("resolveConfig(%v) error = %v, want %q", test.args, err, test.want)
		}
	}
}

func TestSwitchesIgnoreTheEnvironment(t *testing.T) {
	lookup := environment("MNDW_DEV", "true", "MNDW_VERSION", "true", "MNDW_PRINT_PLUGIN_PACKAGES", "true")

	cfg, showVersion, err := resolveConfig(nil, lookup, io.Discard)
	if err != nil || cfg.Dev || showVersion || cfg.PrintPluginPackages {
		t.Fatalf("dev = %v, version = %v, print = %v, %v: a variable turned on a command-line switch", cfg.Dev, showVersion, cfg.PrintPluginPackages, err)
	}
}
