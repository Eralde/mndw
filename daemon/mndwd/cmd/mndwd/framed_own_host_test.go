package main

import (
	"context"
	"os"
	"testing"

	"mndwd/internal/backend"
)

func TestDaemonBackendRuntimeConfigWiresFramedOwnHostAndStderr(t *testing.T) {
	for _, test := range []struct {
		name string
		dev  bool
		env  string
		want bool
	}{
		{name: "dev default", dev: true, want: true},
		{name: "setting", env: "1", want: true},
		{name: "shipped default", want: false},
	} {
		t.Run(test.name, func(t *testing.T) {
			cfg := (Config{Dev: test.dev}).withDefaults()
			getenv := func(key string) string {
				if key == "MNDWD_FRAMED_OWN_HOST" {
					return test.env
				}

				return ""
			}
			runtimeConfig := daemonBackendRuntimeConfig(
				cfg,
				getenv,
				"/opt/bin/mndwd",
				backend.NewActivationGateRegistry(),
				nil,
				context.Background(),
			)

			if runtimeConfig.FramedOwnHost != test.want {
				t.Errorf("FramedOwnHost = %v, want %v", runtimeConfig.FramedOwnHost, test.want)
			}

			if runtimeConfig.Supervisor.HostStderr != os.Stderr {
				t.Errorf("HostStderr = %v, want os.Stderr", runtimeConfig.Supervisor.HostStderr)
			}
		})
	}
}

func TestDevDaemonStartsFramedPluginWithOwnHost(t *testing.T) {
	for _, value := range []string{"", "0", "1"} {
		if !framedOwnHost(true, func(string) string { return value }) {
			t.Errorf("framedOwnHost(dev=true, env=%q) = false, want true", value)
		}
	}
}

func TestFramedOwnHostIsReadFromEnvironment(t *testing.T) {
	for _, test := range []struct {
		value string
		want  bool
	}{
		{value: "", want: false},
		{value: "0", want: false},
		{value: "true", want: false},
		{value: "1", want: true},
	} {
		if got := framedOwnHost(false, func(string) string { return test.value }); got != test.want {
			t.Errorf("framedOwnHost(dev=false, env=%q) = %v, want %v", test.value, got, test.want)
		}
	}
}
