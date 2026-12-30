package backend

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"mndwd/internal/manifest"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/registry"
)

func TestDefaultLimits(t *testing.T) {
	if got, want := DefaultLimits(), (Limits{
		MaxConcurrentExecTotal:     8,
		MaxConcurrentExecPerPlugin: 4,
		MaxSupervisedServices:      8,
	}); got != want {
		t.Fatalf("DefaultLimits() = %+v, want %+v", got, want)
	}
}

func TestLimitsWithDefaultsPreservesOverridesAndFillsZeroValues(t *testing.T) {
	got := (Limits{MaxConcurrentExecTotal: 2}).WithDefaults()
	want := Limits{
		MaxConcurrentExecTotal:     2,
		MaxConcurrentExecPerPlugin: 4,
		MaxSupervisedServices:      8,
	}

	if got != want {
		t.Fatalf("WithDefaults() = %+v, want %+v", got, want)
	}
}

func TestNewExecRunnerUsesDefaultLimits(t *testing.T) {
	runner := NewExecRunner(ExecRunnerConfig{})
	defaults := DefaultLimits()

	if runner.cfg.Limits.MaxConcurrentExecTotal != defaults.MaxConcurrentExecTotal ||
		runner.cfg.Limits.MaxConcurrentExecPerPlugin != defaults.MaxConcurrentExecPerPlugin {
		t.Fatalf("exec runner limits = total:%d plugin:%d, want total:%d plugin:%d",
			runner.cfg.Limits.MaxConcurrentExecTotal, runner.cfg.Limits.MaxConcurrentExecPerPlugin,
			defaults.MaxConcurrentExecTotal, defaults.MaxConcurrentExecPerPlugin)
	}
}

func TestRuntimePathsAreDeterministicAndPrivate(t *testing.T) {
	root := filepath.Join(t.TempDir(), "plugin-runtime")
	paths, err := NewRuntimePaths(root, "demo-plugin")
	if err != nil {
		t.Fatal(err)
	}

	if paths.PluginDir != filepath.Join(root, "demo-plugin") {
		t.Fatalf("PluginDir = %q", paths.PluginDir)
	}

	if paths.BackendSocket != filepath.Join(paths.PluginDir, "backend.sock") {
		t.Fatalf("BackendSocket = %q", paths.BackendSocket)
	}

	if paths.ShutdownReasonFile != filepath.Join(paths.PluginDir, ".mndw-shutdown-reason") {
		t.Fatalf("ShutdownReasonFile = %q", paths.ShutdownReasonFile)
	}

	if paths.RCISessionSocket != filepath.Join(paths.PluginDir, "rci-session.sock") {
		t.Fatalf("RCISessionSocket = %q", paths.RCISessionSocket)
	}

	if paths.HistorySocket != filepath.Join(paths.PluginDir, "history.sock") {
		t.Fatalf("HistorySocket = %q", paths.HistorySocket)
	}

	if paths.EventsSocket != filepath.Join(paths.PluginDir, "events.sock") {
		t.Fatalf("EventsSocket = %q", paths.EventsSocket)
	}

	if paths.ServiceLease != filepath.Join(paths.PluginDir, "service.lease") {
		t.Fatalf("ServiceLease = %q", paths.ServiceLease)
	}

	if err := paths.Ensure(); err != nil {
		t.Fatal(err)
	}

	info, err := os.Stat(paths.PluginDir)
	if err != nil {
		t.Fatal(err)
	}

	if info.Mode().Perm() != 0o700 {
		t.Fatalf("runtime directory mode = %o, want 700", info.Mode().Perm())
	}
}

func TestRuntimePathsRejectInvalidPluginIDs(t *testing.T) {
	for _, pluginID := range []string{"", ".", "..", "../escape", "nested/plugin", "bad\\id"} {
		if _, err := NewRuntimePaths(t.TempDir(), pluginID); err == nil {
			t.Errorf("NewRuntimePaths(%q) succeeded", pluginID)
		}
	}
}

func TestPluginDataDir(t *testing.T) {
	root := t.TempDir()

	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir(), PluginDataRoot: root})

	if dir, ok := runtime.PluginDataDir("demo"); !ok || dir != filepath.Join(root, "demo") {
		t.Fatalf("PluginDataDir(demo) = %q, %t", dir, ok)
	}

	withoutRoot := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	if dir, ok := withoutRoot.PluginDataDir("demo"); ok {
		t.Errorf("PluginDataDir without a data root = %q, accepted", dir)
	}
}

// A delete waits for the plugin's running exec calls: a held reservation keeps the wait from succeeding, and its
// release ends it; another plugin's reservation does not matter.
func TestAdmissionWaitExecIdle(t *testing.T) {
	admission := NewAdmission(DefaultLimits())

	other, _ := admission.TryAcquireExec("other")

	defer other.Release()

	held, _ := admission.TryAcquireExec("demo")

	expired, cancel := context.WithCancel(context.Background())

	cancel()

	if admission.WaitExecIdle(expired, "demo") {
		t.Fatal("WaitExecIdle succeeded while an exec reservation was held")
	}

	result := make(chan bool, 1)

	go func() { result <- admission.WaitExecIdle(context.Background(), "demo") }()

	held.Release()

	if !<-result {
		t.Fatal("WaitExecIdle failed after the reservation was released")
	}

	if !admission.WaitExecIdle(expired, "demo") {
		t.Fatal("WaitExecIdle on an idle plugin must succeed at once")
	}
}

func TestAdmissionChecksGlobalBeforePluginAndReleasesImmediately(t *testing.T) {
	admission := NewAdmission(Limits{MaxConcurrentExecTotal: 1, MaxConcurrentExecPerPlugin: 1, MaxSupervisedServices: 1})

	first, ok := admission.TryAcquireExec("one")

	if !ok {
		t.Fatal("first exec reservation rejected")
	}

	if _, ok := admission.TryAcquireExec("two"); ok {
		t.Fatal("global exec ceiling did not reject second plugin")
	}

	first.Release()

	second, ok := admission.TryAcquireExec("two")

	if !ok {
		t.Fatal("global reservation was not released")
	}

	second.Release()

}

func TestChildEnvironmentIsFreshAndAllowlisted(t *testing.T) {
	env := BuildChildEnvironment(EnvironmentSpec{
		Path:               "/opt/bin",
		PluginID:           "demo",
		PluginDir:          "/plugins/demo",
		PluginDataDir:      "/data/demo",
		PluginRuntimeDir:   "/runtime/demo",
		BackendSocket:      "/runtime/demo/backend.sock",
		ShutdownReasonFile: "/runtime/demo/.mndw-shutdown-reason",
		ProtocolVersion:    1,
		RCISessionSocket:   "/runtime/demo/rci-session.sock",
		HistorySocket:      "/runtime/demo/history.sock",
		EventsSocket:       "/runtime/demo/events.sock",
		Service:            true,
	})
	joined := strings.Join(env, "\n")

	for _, expected := range []string{
		"PATH=/opt/bin",
		"MNDW_PLUGIN_ID=demo",
		"MNDW_PLUGIN_DIR=/plugins/demo",
		"MNDW_PLUGIN_DATA_DIR=/data/demo",
		"MNDW_PLUGIN_RUNTIME_DIR=/runtime/demo",
		"MNDW_BACKEND_SOCKET=/runtime/demo/backend.sock",
		services.ShutdownReasonFileEnv + "=/runtime/demo/.mndw-shutdown-reason",
		"MNDW_BACKEND_PROTOCOL=1",
		"MNDW_RCI_SESSION_SOCKET=/runtime/demo/rci-session.sock",
		"MNDW_HISTORY_SOCKET=/runtime/demo/history.sock",
		"MNDW_EVENTS_SOCKET=/runtime/demo/events.sock",
	} {
		if !strings.Contains(joined, expected) {
			t.Errorf("environment missing %q: %s", expected, joined)
		}
	}

	if strings.Contains(joined, "HOME=") || strings.Contains(joined, "SECRET=") {
		t.Fatalf("environment inherited arbitrary values: %s", joined)
	}
}

func TestEventsSocketEnvironmentRequiresAServiceSocketPath(t *testing.T) {
	for _, test := range []struct {
		name         string
		service      bool
		eventsSocket string
		want         string
	}{
		{name: "service with events", service: true, eventsSocket: "/runtime/demo/events.sock", want: "MNDW_EVENTS_SOCKET=/runtime/demo/events.sock"},
		{name: "service without events", service: true},
		{name: "exec route", eventsSocket: "/runtime/demo/events.sock"},
	} {
		t.Run(test.name, func(t *testing.T) {
			environment := strings.Join(BuildChildEnvironment(EnvironmentSpec{
				Service:      test.service,
				EventsSocket: test.eventsSocket,
			}), "\n")

			if test.want != "" && !strings.Contains(environment, test.want) {
				t.Fatalf("environment missing %q: %s", test.want, environment)
			}

			if test.want == "" && strings.Contains(environment, "MNDW_EVENTS_SOCKET=") {
				t.Fatalf("environment unexpectedly contains MNDW_EVENTS_SOCKET: %s", environment)
			}
		})
	}
}

func TestHostGOMAXPROCSEnvironment(t *testing.T) {
	value := func(env []string) string {
		for _, item := range env {
			if strings.HasPrefix(item, "GOMAXPROCS=") {
				return item
			}
		}

		return ""
	}

	for _, test := range []struct {
		name  string
		value int
		want  string
	}{
		{"default", 2, "GOMAXPROCS=2"},
		{"configured", 5, "GOMAXPROCS=5"},
	} {
		t.Run(test.name, func(t *testing.T) {
			env := BuildChildEnvironment(EnvironmentSpec{HostDeclarations: "{}", HostGOMAXPROCS: test.value})

			if got := value(env); got != test.want {
				t.Errorf("host environment %v does not contain %q", env, test.want)
			}
		})
	}

	if env := BuildChildEnvironment(EnvironmentSpec{HostDeclarations: "{}", HostGOMAXPROCS: 0}); value(env) != "" {
		t.Errorf("host environment set GOMAXPROCS for zero: %v", env)
	}

	if env := BuildChildEnvironment(EnvironmentSpec{HostGOMAXPROCS: 2}); value(env) != "" {
		t.Errorf("non-host environment got GOMAXPROCS: %v", env)
	}
}

func TestPersistentRCISocketPathIsDeclarationGated(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime")
	declared, err := manifest.Validate([]byte(`{"manifestVersion":1,"name":"declared","version":"1.0.0","type":"widget","label":"Declared","entry":"index.js","size":{"w":2,"h":2},"capabilities":["persistent-rci-session:read"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`))
	if err != nil {
		t.Fatalf("validate declared manifest: %v", err)
	}

	undeclared, err := manifest.Validate([]byte(`{"manifestVersion":1,"name":"undeclared","version":"1.0.0","type":"widget","label":"Undeclared","entry":"index.js","size":{"w":2,"h":2},"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`))
	if err != nil {
		t.Fatalf("validate undeclared manifest: %v", err)
	}

	if got := persistentRCISocket(root, &registry.Plugin{Name: "declared", Manifest: declared}); got == "" {
		t.Fatal("declared capability did not produce a deterministic socket path")
	}

	if got := persistentRCISocket(root, &registry.Plugin{Name: "undeclared", Manifest: undeclared}); got != "" {
		t.Fatalf("undeclared capability produced socket path %q", got)
	}
}

func TestValidateCommandRejectsSymlinkAndMalformedShebangWithoutSpawning(t *testing.T) {
	pluginDir := t.TempDir()

	if err := os.Mkdir(filepath.Join(pluginDir, "backend"), 0o755); err != nil {
		t.Fatal(err)
	}

	command := filepath.Join(pluginDir, "backend", "command.sh")

	if err := os.WriteFile(command, []byte("#!/definitely/missing\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := ValidateCommand(pluginDir, "backend/command.sh"); err == nil {
		t.Fatal("missing interpreter accepted")
	}

	if err := os.Symlink(command, filepath.Join(pluginDir, "backend", "link.sh")); err != nil {
		t.Fatal(err)
	}

	if _, err := ValidateCommand(pluginDir, "backend/link.sh"); err == nil {
		t.Fatal("symlink command accepted")
	}
}

func TestValidateCommandRejectsNonLocalPaths(t *testing.T) {
	pluginDir := t.TempDir()

	for _, relative := range []string{"../outside.sh", filepath.Join(string(filepath.Separator), "outside.sh"), `backend\command.sh`} {
		if _, err := ValidateCommand(pluginDir, relative); err == nil {
			t.Errorf("ValidateCommand(%q) accepted unsafe path", relative)
		}
	}
}

func TestValidateCommandRejectsSymlinkEscape(t *testing.T) {
	pluginDir := t.TempDir()
	backendDir := filepath.Join(pluginDir, "backend")

	if err := os.Mkdir(backendDir, 0o755); err != nil {
		t.Fatal(err)
	}

	outsideCommand := filepath.Join(t.TempDir(), "command.sh")

	if err := os.WriteFile(outsideCommand, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink(outsideCommand, filepath.Join(backendDir, "command.sh")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	if _, err := ValidateCommand(pluginDir, "backend/command.sh"); err == nil {
		t.Fatal("command symlink escaping plugin directory was accepted")
	}
}

func TestValidateBuiltinCommandAllowsSymlinkedBuiltinRoot(t *testing.T) {
	sourceDir := t.TempDir()
	pluginRoot := t.TempDir()
	commandDir := filepath.Join(sourceDir, "backend")
	command := filepath.Join(commandDir, "command.sh")

	if err := os.Mkdir(commandDir, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(command, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	symlinkedPlugin := filepath.Join(pluginRoot, "sample")

	if err := os.Symlink(sourceDir, symlinkedPlugin); err != nil {
		t.Fatal(err)
	}

	if _, err := ValidateCommand(symlinkedPlugin, "backend/command.sh"); err == nil {
		t.Fatal("regular command validation accepted a symlinked plugin root")
	}

	if _, err := validateBuiltinCommand(symlinkedPlugin, "backend/command.sh"); err != nil {
		t.Fatalf("builtin command validation rejected a symlinked plugin root: %v", err)
	}
}

func TestValidateCommandAcceptsExecutableWithoutEarlyNewline(t *testing.T) {
	pluginDir := t.TempDir()

	if err := os.Mkdir(filepath.Join(pluginDir, "backend"), 0o755); err != nil {
		t.Fatal(err)
	}

	command := filepath.Join(pluginDir, "backend", "binary")

	if err := os.WriteFile(command, bytes.Repeat([]byte{0x7f}, 4096), 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := ValidateCommand(pluginDir, "backend/binary"); err != nil {
		t.Fatalf("newline-free executable rejected: %v", err)
	}
}
