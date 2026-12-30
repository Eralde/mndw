package services

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
)

const (
	manifestFileName = "manifest.json"
	maxExecNames     = 32
)

// Declarations are what a plugin's manifest says about its host: the capabilities, the services it uses, and its
// routes. The daemon sends them as JSON in DeclarationsEnv.
type Declarations struct {
	Capabilities []string                 `json:"capabilities,omitempty"`
	HostServices map[string]int           `json:"hostServices,omitempty"`
	History      []manifest.HistorySeries `json:"history,omitempty"`
	Routes       []manifest.BackendRoute  `json:"routes,omitempty"`
}

// Source is everything Load needs. The caller reads the environment and the flags; Load reads only the
// manifest file.
type Source struct {
	// Variable is the value of DeclarationsEnv, or nil when the daemon did not set it.
	Variable *string
	// ManifestPath is the --manifest flag. Empty means PluginDir/manifest.json.
	ManifestPath string
	// ExecList is the --exec flag: the list that replaces the manifest's exec: entry, without the prefix. An
	// empty list removes the entry. Nil means the flag was not given.
	ExecList *string
	// PluginDir is MNDW_PLUGIN_DIR; it only locates the default manifest.
	PluginDir string
}

// Load returns the declarations of one host. With the daemon's variable it reads that, and refuses the two
// flags that exist for runs without a daemon, so they cannot widen anything on a device. Without it, it reads
// a manifest and refuses to start when there is none.
func Load(source Source) (Declarations, error) {
	if source.Variable != nil {
		if source.ManifestPath != "" || source.ExecList != nil {
			return Declarations{}, fmt.Errorf("--manifest and --exec cannot be used when %s is set", DeclarationsEnv)
		}

		return parseVariable(*source.Variable)
	}

	path := source.ManifestPath

	if path == "" {
		if source.PluginDir == "" {
			return Declarations{}, fmt.Errorf("no declarations: %s is not set and there is no manifest (use --manifest)", DeclarationsEnv)
		}

		path = filepath.Join(source.PluginDir, manifestFileName)
	}

	declarations, err := readManifest(path)
	if err != nil {
		return Declarations{}, err
	}

	if source.ExecList != nil {
		return declarations.withExec(*source.ExecList)
	}

	return declarations, nil
}

func parseVariable(value string) (Declarations, error) {
	var declarations Declarations
	decoder := json.NewDecoder(strings.NewReader(value))

	decoder.DisallowUnknownFields()

	if err := decoder.Decode(&declarations); err != nil {
		return Declarations{}, fmt.Errorf("%s is not valid JSON: %w", DeclarationsEnv, err)
	}

	var trailing any

	if err := decoder.Decode(&trailing); err != io.EOF {
		if err == nil {
			return Declarations{}, fmt.Errorf("%s is not valid JSON: trailing value", DeclarationsEnv)
		}

		return Declarations{}, fmt.Errorf("%s is not valid JSON: %w", DeclarationsEnv, err)
	}

	declarations.HostServices = WithCore(declarations.HostServices)

	if err := declarations.check(); err != nil {
		return Declarations{}, fmt.Errorf("%s: %w", DeclarationsEnv, err)
	}

	return declarations, nil
}

func readManifest(path string) (Declarations, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Declarations{}, fmt.Errorf("read manifest: %w", err)
	}

	parsed, err := manifest.Validate(data)
	if err != nil {
		return Declarations{}, fmt.Errorf("manifest %s: %w", path, err)
	}

	declarations := Declarations{
		Capabilities: parsed.Capabilities,
		HostServices: WithCore(parsed.Backend.HostServices),
		History:      parsed.History.Series,
		Routes:       parsed.Backend.Routes,
	}

	if err := declarations.check(); err != nil {
		return Declarations{}, fmt.Errorf("manifest %s: %w", path, err)
	}

	return declarations, nil
}

// check holds what a host needs whatever the source: service declarations and capabilities of a known form.
func (d Declarations) check() error {
	for _, name := range slices.Sorted(maps.Keys(d.HostServices)) {
		if !validHostServiceName(name) {
			return fmt.Errorf("invalid host service name %q", name)
		}

		if d.HostServices[name] <= 0 {
			return fmt.Errorf("host service version for %q must be positive", name)
		}
	}

	seen := make(map[string]struct{}, len(d.Capabilities))
	execEntries := 0

	for _, capability := range d.Capabilities {
		if !manifest.IsCapability(capability) {
			return fmt.Errorf("unknown capability %q", capability)
		}

		if _, duplicate := seen[capability]; duplicate {
			return fmt.Errorf("duplicate capability %q", capability)
		}

		seen[capability] = struct{}{}

		if manifest.IsExecCapability(capability) {
			execEntries++

			if err := checkExecList(strings.TrimPrefix(capability, "exec:")); err != nil {
				return err
			}
		}
	}

	if execEntries > 1 {
		return errors.New("more than one exec: capability")
	}

	return nil
}

func validHostServiceName(name string) bool {
	if len(name) == 0 || name[0] < 'a' || name[0] > 'z' {
		return false
	}

	for index := 1; index < len(name); index++ {
		character := name[index]

		if (character < 'a' || character > 'z') && (character < '0' || character > '9') {
			return false
		}
	}

	return true
}

// checkExecList repeats the two rules that the manifest validator checks beside the pattern: at most 32
// names, none twice (`*` is not a name). The validator keeps them inline, so there is no function to call.
func checkExecList(list string) error {
	names := strings.Split(list, ",")

	if names[0] == "*" {
		names = names[1:]
	}

	if len(names) > maxExecNames {
		return fmt.Errorf("exec: declares %d names, at most %d", len(names), maxExecNames)
	}

	seen := make(map[string]struct{}, len(names))

	for _, name := range names {
		if _, duplicate := seen[name]; duplicate {
			return fmt.Errorf("exec: contains the name %q twice", name)
		}

		seen[name] = struct{}{}
	}

	return nil
}

func (d Declarations) withExec(list string) (Declarations, error) {
	list = strings.TrimPrefix(list, "exec:")

	capabilities := slices.DeleteFunc(slices.Clone(d.Capabilities), manifest.IsExecCapability)

	if list != "" {
		entry := "exec:" + list

		if !manifest.IsExecCapability(entry) {
			return Declarations{}, fmt.Errorf("--exec %q is not a valid exec: list", list)
		}

		if err := checkExecList(list); err != nil {
			return Declarations{}, fmt.Errorf("--exec: %w", err)
		}

		capabilities = append(capabilities, entry)
	}

	d.Capabilities = capabilities

	return d, nil
}

// Gate says whether the plugin may call a service. A service the manifest does not name fails with
// not_permitted on every mndwd, so a forgotten entry shows at the first test run. A service the manifest
// names but this host lacks, or serves only at a lower version, fails with unsupported.
func (d Declarations) Gate(service string) error {
	declared, exists := d.HostServices[service]

	if !exists && service == ServiceCore {
		declared = versions[ServiceCore]
		exists = true
	}

	if !exists {
		return newError(CodeNotPermitted, fmt.Sprintf("service %q is not declared in hostServices", service))
	}

	served, known := versions[service]

	if !known {
		return newError(CodeUnsupported, fmt.Sprintf("service %q is not served by this host", service))
	}

	// Under the daemon the supervisor already refuses such a plugin as incompatible. Without a daemon
	// (check.js, the test host) nobody does, and the plugin would fail later in odd ways.
	if declared > served {
		return newError(CodeUnsupported, fmt.Sprintf("service %q is declared at version %d, this host serves version %d", service, declared, served))
	}

	return nil
}

// HasCapability reports whether the manifest declares capability exactly.
func (d Declarations) HasCapability(capability string) bool {
	return slices.Contains(d.Capabilities, capability)
}

// ExecList returns the declared exec: entry without its prefix, and whether there is one.
func (d Declarations) ExecList() (string, bool) {
	for _, capability := range d.Capabilities {
		if manifest.IsExecCapability(capability) {
			return strings.TrimPrefix(capability, "exec:"), true
		}
	}

	return "", false
}

// ExecPolicy builds the matcher for the plugin's exec: entry. backendDir is the plugin's backend directory
// and must be absolute. A plugin without the entry may start nothing.
func (d Declarations) ExecPolicy(backendDir string) (*ExecPolicy, error) {
	list, _ := d.ExecList()

	return NewExecPolicy(list, backendDir)
}
