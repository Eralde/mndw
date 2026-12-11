package main

import (
	"context"
	"log/slog"
	"testing"

	"mndwd/internal/backend"
	"mndwd/internal/pluginhost/services"
)

func runtimeConfigFor(t *testing.T, cfg Config, environment map[string]string) backend.RuntimeConfig {
	t.Helper()

	getenv := func(name string) string { return environment[name] }

	return daemonBackendRuntimeConfig(cfg, getenv, "/opt/bin/mndwd", backend.NewActivationGateRegistry(), slog.Default(), context.Background())
}

func TestDevExecSSHIsReadOnlyWithDev(t *testing.T) {
	const setting = `{"target":"root@router.test","control":"/tmp/mndw/m"}`

	environment := map[string]string{services.DevExecSSHEnv: setting}

	if got := runtimeConfigFor(t, Config{Dev: true}, environment).DevExecSSH; got != setting {
		t.Errorf("under --dev: DevExecSSH = %q, want the daemon's own %s", got, services.DevExecSSHEnv)
	}

	if got := runtimeConfigFor(t, Config{Dev: false}, environment).DevExecSSH; got != "" {
		t.Errorf("without --dev: DevExecSSH = %q, want none: the remote runner never works on a device", got)
	}

	if got := runtimeConfigFor(t, Config{Dev: true}, nil).DevExecSSH; got != "" {
		t.Errorf("under --dev without the variable: DevExecSSH = %q, want none", got)
	}
}

func TestPluginChildrenKeepTheDaemonPathOnlyWithDev(t *testing.T) {
	environment := map[string]string{"PATH": "/home/dev/bin:/usr/bin"}

	if got := runtimeConfigFor(t, Config{Dev: true}, environment).ChildPath; got != "/home/dev/bin:/usr/bin" {
		t.Errorf("under --dev: ChildPath = %q, want the developer's PATH", got)
	}

	if got := runtimeConfigFor(t, Config{Dev: false}, environment).ChildPath; got != "" {
		t.Errorf("without --dev: ChildPath = %q, want none, so the backend default (Entware only) holds", got)
	}
}
