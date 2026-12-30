//go:build darwin || linux

package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"mndwd/internal/manifest"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/registry"
)

// dumpScript stands in for the host executable and for a plain service: it writes its arguments and its
// environment into the plugin's runtime directory and exits.
const dumpScript = `#!/bin/sh
{
  for argument in "$@"; do printf 'arg:%s\n' "$argument"; done
  env | sed 's/^/env:/'
} > "$MNDW_PLUGIN_RUNTIME_DIR/dump"
`

type launchDump struct {
	args []string
	env  map[string]string
}

func waitServiceProcessForTest(t *testing.T, process serviceProcess, timeout time.Duration) error {
	t.Helper()

	done := make(chan error, 1)

	go func() { done <- process.Wait() }()

	select {
	case err := <-done:
		return err
	case <-time.After(timeout):
		return fmt.Errorf("process wait exceeded %s", timeout)
	}
}

func writeHostFile(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}

// launchAndDump prepares and launches spec the way startService does, then returns what the child wrote.
func launchAndDump(t *testing.T, config SupervisorConfig, spec ServiceSpec) launchDump {
	t.Helper()

	config.RuntimeRoot = t.TempDir()

	// The dump script stands in for the host; the test binary never does (see TestMain).
	if config.HostExecutable == "" {
		config.HostExecutable = filepath.Join(t.TempDir(), "host")

		writeHostFile(t, config.HostExecutable, dumpScript, 0o755)
	}

	config.Logger = backendTestLogger()

	supervisor := newSupervisor(config, NewAdmission(Limits{MaxSupervisedServices: 4}))

	paths, err := NewRuntimePaths(config.RuntimeRoot, spec.PluginID)
	if err != nil {
		t.Fatal(err)
	}

	validated, err := supervisor.prepareStart(paths, spec)
	if err != nil {
		t.Fatalf("prepareStart: %v", err)
	}

	process, _, err := supervisor.launchService(context.Background(), spec, paths, validated)
	if err != nil {
		t.Fatalf("launchService: %v", err)
	}

	if err := waitServiceProcessForTest(t, process, time.Second); err != nil {
		t.Fatalf("child: %v", err)
	}

	data, err := os.ReadFile(filepath.Join(paths.PluginDir, "dump"))
	if err != nil {
		t.Fatal(err)
	}

	dump := launchDump{env: map[string]string{}}

	for _, line := range strings.Split(strings.TrimSuffix(string(data), "\n"), "\n") {
		switch {
		case strings.HasPrefix(line, "arg:"):
			dump.args = append(dump.args, strings.TrimPrefix(line, "arg:"))
		case strings.HasPrefix(line, "env:"):
			name, value, _ := strings.Cut(strings.TrimPrefix(line, "env:"), "=")
			dump.env[name] = value
		}
	}

	return dump
}

func hostSpec(t *testing.T, runtime, command string, mode os.FileMode) ServiceSpec {
	t.Helper()

	dir := t.TempDir()

	writeHostFile(t, filepath.Join(dir, command), "-- plugin file\n", mode)

	return ServiceSpec{
		PluginID:        "svc",
		Dir:             dir,
		Command:         command,
		ProtocolVersion: 1,
		Enabled:         true,
		Runtime:         runtime,
		HostServices:    map[string]int{"core": 1, "process": 1},
		Capabilities:    []string{"exec:traceroute,./run.sh"},
		Routes:          []manifest.BackendRoute{{ID: "state", Transport: "http", Method: "GET", Path: "state"}},
	}
}

func TestLaunchBuildsHostCommandForLua(t *testing.T) {
	spec := hostSpec(t, "embedded-lua", "backend/main.lua", 0o644)

	script := filepath.Join(spec.Dir, "backend", "main.lua")

	tests := []struct {
		name string
		args []string
		want []string
	}{
		{"no arguments", nil, []string{"backend", "host", "--lua", script}},
		{"arguments follow the separator", []string{"--traceroute=/x", "plain"}, []string{"backend", "host", "--lua", script, "--", "--traceroute=/x", "plain"}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			spec.Args = test.args

			if got := launchAndDump(t, SupervisorConfig{}, spec).args; !reflect.DeepEqual(got, test.want) {
				t.Fatalf("host arguments = %q, want %q", got, test.want)
			}
		})
	}
}

func TestLaunchBuildsHostCommandForNativeGuest(t *testing.T) {
	spec := hostSpec(t, "native-guest", "backend/guest", 0o755)
	spec.Args = []string{"space value", "--", "tail"}

	guest := filepath.Join(spec.Dir, "backend", "guest")
	want := []string{"backend", "host", "--guest", guest, "--", "space value", "--", "tail"}

	if got := launchAndDump(t, SupervisorConfig{}, spec).args; !reflect.DeepEqual(got, want) {
		t.Fatalf("host arguments = %q, want %q", got, want)
	}
}

func TestLaunchFailsWithoutHostExecutable(t *testing.T) {
	spec := hostSpec(t, "embedded-lua", "backend/main.lua", 0o644)
	config := SupervisorConfig{RuntimeRoot: t.TempDir()}
	supervisor := newSupervisor(config, NewAdmission(Limits{MaxSupervisedServices: 4}))

	supervisor.cfg.HostExecutable = ""

	paths, err := NewRuntimePaths(config.RuntimeRoot, spec.PluginID)
	if err != nil {
		t.Fatal(err)
	}

	validated, err := supervisor.prepareStart(paths, spec)
	if err != nil {
		t.Fatal(err)
	}

	if _, _, err := supervisor.launchService(context.Background(), spec, paths, validated); err == nil {
		t.Fatal("launch without a host executable succeeded")
	}
}

func TestLuaCommandNeedsNoExecBit(t *testing.T) {
	supervisor := newSupervisor(SupervisorConfig{RuntimeRoot: t.TempDir()}, NewAdmission(Limits{MaxSupervisedServices: 4}))

	prepare := func(spec ServiceSpec) error {
		paths, err := NewRuntimePaths(supervisor.cfg.RuntimeRoot, spec.PluginID)
		if err != nil {
			t.Fatal(err)
		}

		_, err = supervisor.prepareStart(paths, spec)

		return err
	}

	lua := hostSpec(t, "embedded-lua", "backend/main.lua", 0o644)

	if err := prepare(lua); err != nil {
		t.Errorf("a .lua script without the executable bit was refused: %v", err)
	}

	// A guest is executed by the host, so it keeps the rule, and so does a service that is its own process.
	for _, runtime := range []string{"native-guest", ""} {
		if err := prepare(hostSpec(t, runtime, "backend/guest", 0o644)); err == nil || !strings.Contains(err.Error(), "not executable") {
			t.Errorf("runtime %q: a command without the executable bit: err = %v, want a refusal", runtime, err)
		}
	}

	// The gateway validates an exec route's command with ValidateCommand; a .lua file there is still a program.
	if _, err := ValidateCommand(lua.Dir, lua.Command); err == nil {
		t.Error("ValidateCommand accepted a .lua file without the executable bit")
	}

	// Every path rule stays for a script.
	if err := os.Symlink(filepath.Join(lua.Dir, lua.Command), filepath.Join(lua.Dir, "backend", "link.lua")); err != nil {
		t.Fatal(err)
	}

	linked := lua
	linked.Command = "backend/link.lua"

	if err := prepare(linked); err == nil {
		t.Error("a symlinked .lua script was accepted")
	}

	missing := lua
	missing.Command = "backend/missing.lua"

	if err := prepare(missing); err == nil {
		t.Error("a missing .lua script was accepted")
	}
}

func TestEnvironmentCarriesDeclarations(t *testing.T) {
	spec := hostSpec(t, "native-guest", "backend/guest", 0o755)
	spec.RCISessionSocket = filepath.Join(t.TempDir(), "rci.sock")
	pluginDataRoot := t.TempDir()
	dump := launchAndDump(t, SupervisorConfig{PluginDataRoot: pluginDataRoot}, spec)

	value, present := dump.env[services.DeclarationsEnv]

	if !present {
		t.Fatalf("the host environment has no %s", services.DeclarationsEnv)
	}

	// The host reads it with services.Load, so the test does too: what the daemon writes is what the host accepts.
	got, err := services.Load(services.Source{Variable: &value})
	if err != nil {
		t.Fatalf("the host refuses the declarations: %v", err)
	}

	want := services.Declarations{Capabilities: spec.Capabilities, HostServices: spec.HostServices, Routes: spec.Routes}

	if !reflect.DeepEqual(got, want) {
		t.Fatalf("declarations = %+v, want %+v", got, want)
	}

	for key, value := range map[string]string{
		"MNDW_BACKEND_PROTOCOL":   "1",
		"MNDW_PLUGIN_ID":          spec.PluginID,
		"MNDW_PLUGIN_DIR":         spec.Dir,
		"MNDW_PLUGIN_DATA_DIR":    filepath.Join(pluginDataRoot, spec.PluginID),
		"MNDW_RCI_SESSION_SOCKET": spec.RCISessionSocket,
	} {
		if got := dump.env[key]; got != value {
			t.Errorf("native guest host environment %s = %q, want %q", key, got, value)
		}
	}

	runtimeDir := dump.env["MNDW_PLUGIN_RUNTIME_DIR"]

	if filepath.Base(runtimeDir) != spec.PluginID || filepath.Dir(dump.env["MNDW_BACKEND_SOCKET"]) != runtimeDir {
		t.Errorf("native guest runtime paths = runtime %q, backend socket %q", runtimeDir, dump.env["MNDW_BACKEND_SOCKET"])
	}

	plain := launchAndDump(t, SupervisorConfig{}, hostSpecWithoutRuntime(t))

	if _, present := plain.env[services.DeclarationsEnv]; present {
		t.Errorf("a service that is its own process got %s", services.DeclarationsEnv)
	}

	if env := BuildChildEnvironment(EnvironmentSpec{Service: true}); strings.Contains(strings.Join(env, "\n"), services.DeclarationsEnv) {
		t.Errorf("an environment without declarations names %s: %v", services.DeclarationsEnv, env)
	}
}

func hostSpecWithoutRuntime(t *testing.T) ServiceSpec {
	t.Helper()

	spec := hostSpec(t, "", "backend/server", 0o755)

	writeHostFile(t, filepath.Join(spec.Dir, spec.Command), dumpScript, 0o755)

	spec.HostServices = nil
	spec.Capabilities = nil
	spec.Routes = nil

	return spec
}

func TestHostSettingsReachOnlyHostProcesses(t *testing.T) {
	// These settings travel the way the daemon sends them: RuntimeConfig, then the supervisor's config.
	configured := (RuntimeConfig{HostMemoryLimit: "64MiB", HostGOMAXPROCS: 5}).withDefaults().Supervisor

	for _, host := range []ServiceSpec{
		hostSpec(t, "embedded-lua", "backend/main.lua", 0o644),
		hostSpec(t, "native-guest", "backend/guest", 0o755),
	} {
		host.EventsSocket = "/runtime/svc/events.sock"
		host.Capabilities = append(host.Capabilities, "events:wan")
		dump := launchAndDump(t, configured, host)

		if got := dump.env["GOMEMLIMIT"]; got != "64MiB" {
			t.Errorf("%s host: GOMEMLIMIT = %q, want 64MiB", host.Runtime, got)
		}

		if got := dump.env["GOMAXPROCS"]; got != "5" {
			t.Errorf("%s host: GOMAXPROCS = %q, want 5", host.Runtime, got)
		}

		if got := dump.env["MNDW_EVENTS_SOCKET"]; got != host.EventsSocket {
			t.Errorf("%s host: MNDW_EVENTS_SOCKET = %q, want %q", host.Runtime, got, host.EventsSocket)
		}
	}

	plain := launchAndDump(t, configured, hostSpecWithoutRuntime(t)).env

	if got, present := plain["GOMEMLIMIT"]; present {
		t.Errorf("a service that is its own process got GOMEMLIMIT=%q", got)
	}

	if got, present := plain["GOMAXPROCS"]; present {
		t.Errorf("a service that is its own process got GOMAXPROCS=%q", got)
	}

	unconfigured := launchAndDump(t, SupervisorConfig{}, hostSpec(t, "embedded-lua", "backend/main.lua", 0o644)).env

	if got, present := unconfigured["GOMEMLIMIT"]; present {
		t.Errorf("a host got GOMEMLIMIT=%q without a configured limit", got)
	}

	if got, present := unconfigured["GOMAXPROCS"]; present {
		t.Errorf("a host got GOMAXPROCS=%q without a configured value", got)
	}

	// The exec runner builds its environment from the same function and never sets the field.
	execEnv := strings.Join(BuildChildEnvironment(EnvironmentSpec{PluginID: "x", HostGOMAXPROCS: 5}), "\n")

	if strings.Contains(execEnv, "GOMEMLIMIT") {
		t.Errorf("an exec environment names GOMEMLIMIT: %s", execEnv)
	}

	if strings.Contains(execEnv, "GOMAXPROCS") {
		t.Errorf("an exec environment names GOMAXPROCS: %s", execEnv)
	}
}

// There is no default host executable: a test binary that defaulted to itself would start itself as a host.
func TestRuntimeConfigPassesHostExecutable(t *testing.T) {
	if got := (RuntimeConfig{HostExecutable: "/opt/bin/mndwd"}).withDefaults().Supervisor.HostExecutable; got != "/opt/bin/mndwd" {
		t.Errorf("HostExecutable = %q, want the configured path", got)
	}

	if got := (RuntimeConfig{}).withDefaults().Supervisor.HostExecutable; got != "" {
		t.Errorf("default HostExecutable = %q, want none", got)
	}

	if got := (SupervisorConfig{}).withDefaults().HostExecutable; got != "" {
		t.Errorf("default SupervisorConfig.HostExecutable = %q, want none", got)
	}
}

func TestServiceSpecFillsHostFieldsFromManifest(t *testing.T) {
	parsed, err := manifest.Validate([]byte(`{"manifestVersion":1,"name":"svc","version":"1.0.0","type":"page","label":"Svc","entry":"index.js","route":"/svc","capabilities":["exec:traceroute"],"backend":{"kind":"service","protocolVersion":1,"runtime":"embedded-lua","hostServices":{"process":1},"command":"backend/main.lua","routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}}`))
	if err != nil {
		t.Fatal(err)
	}

	spec, ok := serviceSpec(&registry.Plugin{Name: "svc", Dir: "/plugins/svc", Manifest: parsed}, nil)

	if !ok {
		t.Fatal("no service spec for a Lua plugin")
	}

	if spec.Runtime != "embedded-lua" || !reflect.DeepEqual(spec.HostServices, map[string]int{"core": 1, "process": 1}) ||
		!reflect.DeepEqual(spec.Capabilities, []string{"exec:traceroute"}) || len(spec.Routes) != 1 || spec.Routes[0].ID != "state" {
		t.Fatalf("host fields = %+v", spec)
	}

	encoded, err := json.Marshal(spec.Routes)
	if err != nil || !strings.Contains(string(encoded), `"path":"state"`) {
		t.Fatalf("routes = %s, err %v", encoded, err)
	}
}

func TestServiceSpecLeavesHostFieldsEmptyForPlainService(t *testing.T) {
	parsed, err := manifest.Validate([]byte(`{"manifestVersion":1,"name":"svc","version":"1.0.0","type":"page","label":"Svc","entry":"index.js","route":"/svc","capabilities":["exec:traceroute"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}}`))
	if err != nil {
		t.Fatal(err)
	}

	plugin := &registry.Plugin{Name: "svc", Dir: "/plugins/svc", Manifest: parsed}
	spec, ok := serviceSpec(plugin, nil)

	if !ok {
		t.Fatal("no service spec for a plain service")
	}

	if spec.Runtime != "" || spec.HostServices != nil || spec.Capabilities != nil || spec.Routes != nil {
		t.Fatalf("a plain service got host fields: %+v", spec)
	}

	// A change of routes or capabilities leaves the spec equal, so Reconcile does not restart the service.
	changed := *parsed

	changed.Capabilities = []string{"exec:*"}
	changed.Backend.Routes = nil

	other, _ := serviceSpec(&registry.Plugin{Name: "svc", Dir: "/plugins/svc", Manifest: &changed}, nil)

	if !spec.Equal(other) {
		t.Error("a plain service's spec changed with its routes and capabilities")
	}
}

func TestServiceSpecProvidesHistorySocketOnlyForDeclaredHistory(t *testing.T) {
	parsed, err := manifest.Validate([]byte(`{"manifestVersion":1,"name":"svc","version":"1.0.0","type":"page","label":"Svc","entry":"index.js","route":"/svc","history":{"series":[{"id":"wan","kind":"gauge","step":"1m","fields":[{"name":"up","unit":"ratio"}]}]},"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}}`))
	if err != nil {
		t.Fatal(err)
	}

	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: "/runtime"})
	spec, ok := runtime.serviceSpec(&registry.Plugin{Name: "svc", Dir: "/plugins/svc", Manifest: parsed})

	if !ok || spec.HistorySocket != filepath.Join("/runtime", "svc", "history.sock") {
		t.Fatalf("service spec history socket = %q, ok=%t", spec.HistorySocket, ok)
	}

	plain, ok := serviceSpec(&registry.Plugin{Name: "svc", Dir: "/plugins/svc", Manifest: &manifest.Manifest{
		Backend: manifest.Backend{Kind: manifest.BackendKindService, Command: "backend/server"},
	}}, nil)

	if !ok || historySocket("/runtime", &registry.Plugin{Name: "svc", Manifest: &manifest.Manifest{}}) != "" || plain.HistorySocket != "" {
		t.Fatalf("plain service spec includes history socket: %+v, ok=%t", plain, ok)
	}
}

func TestServiceSpecTreatsExplicitNativeStandaloneLikeAbsentRuntime(t *testing.T) {
	parsed, err := manifest.Validate([]byte(`{"manifestVersion":1,"name":"svc","version":"1.0.0","type":"page","label":"Svc","entry":"index.js","route":"/svc","backend":{"kind":"service","protocolVersion":1,"runtime":"native-standalone","command":"backend/server","routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}}`))
	if err != nil {
		t.Fatal(err)
	}

	spec, ok := serviceSpec(&registry.Plugin{Name: "svc", Dir: "/plugins/svc", Manifest: parsed}, nil)

	if !ok {
		t.Fatal("no service spec for a native-standalone service")
	}

	if spec.Runtime != "" || spec.HostServices != nil || spec.Capabilities != nil || spec.Routes != nil {
		t.Fatalf("native-standalone service got host fields: %+v", spec)
	}
}

func TestRemoteSettingReachesHostOnlyWhenConfigured(t *testing.T) {
	const setting = `{"target":"root@router.test","control":"/tmp/mndw/m"}`

	// The daemon's own environment holds the variable, as it does under `mndw dev --ssh`; only the field sends it on.
	t.Setenv(services.DevExecSSHEnv, setting)

	configured := (RuntimeConfig{DevExecSSH: setting}).withDefaults().Supervisor

	for _, host := range []ServiceSpec{
		hostSpec(t, "embedded-lua", "backend/main.lua", 0o644),
		hostSpec(t, "native-guest", "backend/guest", 0o755),
	} {
		if got := launchAndDump(t, configured, host).env[services.DevExecSSHEnv]; got != setting {
			t.Errorf("%s host: %s = %q, want the configured value", host.Runtime, services.DevExecSSHEnv, got)
		}

		if got, present := launchAndDump(t, (RuntimeConfig{}).withDefaults().Supervisor, host).env[services.DevExecSSHEnv]; present {
			t.Errorf("%s host got %s=%q although the field is empty", host.Runtime, services.DevExecSSHEnv, got)
		}
	}

	if got, present := launchAndDump(t, configured, hostSpecWithoutRuntime(t)).env[services.DevExecSSHEnv]; present {
		t.Errorf("a service that is its own process got %s=%q", services.DevExecSSHEnv, got)
	}

	if env := BuildChildEnvironment(EnvironmentSpec{PluginID: "x"}); strings.Contains(strings.Join(env, "\n"), services.DevExecSSHEnv) {
		t.Errorf("an exec environment names %s: %v", services.DevExecSSHEnv, env)
	}
}

// productionChildPath is defaultChildPath as the package sets it, read before TestMain swaps in the machine's PATH.
var productionChildPath = defaultChildPath

func TestPluginChildrenGetEntwareOnlyOnADevice(t *testing.T) {
	if productionChildPath != services.EntwarePath {
		t.Fatalf("default child PATH = %q, want Entware only, %q", productionChildPath, services.EntwarePath)
	}
}

func TestChildPathReachesEveryPluginChild(t *testing.T) {
	// The configured PATH must still find the dump script's env and sed on this machine; the marker tells it apart.
	childPath := os.Getenv("PATH") + string(os.PathListSeparator) + "/mndw-child-path-marker"
	config := (RuntimeConfig{ChildPath: childPath, RuntimeRoot: t.TempDir()}).withDefaults()

	for _, spec := range []ServiceSpec{
		hostSpec(t, "embedded-lua", "backend/main.lua", 0o644),
		hostSpec(t, "native-guest", "backend/guest", 0o755),
		hostSpecWithoutRuntime(t),
	} {
		if got := launchAndDump(t, config.Supervisor, spec).env["PATH"]; got != childPath {
			t.Errorf("%q service: PATH = %q, want %q", spec.Runtime, got, childPath)
		}
	}

	dir := t.TempDir()
	command := filepath.Join(dir, "route.sh")

	writeHostFile(t, command, "#!/bin/sh\nprintf 'Content-Type: text/plain\\n\\n%s' \"$PATH\"\n", 0o755)

	recorder := httptest.NewRecorder()
	request := ExecRequest{PluginID: "demo", RouteID: "path", Dir: dir, Command: command, Method: http.MethodGet}

	if err := NewExecRunner(config.Exec).Serve(context.Background(), request, recorder); err != nil {
		t.Fatal(err)
	}

	if got := recorder.Body.String(); got != childPath {
		t.Errorf("exec route: PATH = %q, want %q", got, childPath)
	}
}
