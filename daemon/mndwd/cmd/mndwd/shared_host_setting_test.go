package main

import (
	"bytes"
	"context"
	"log/slog"
	"os"
	"reflect"
	"strings"
	"testing"

	"mndwd/internal/backend"
)

func TestDaemonBackendRuntimeConfigWiresSharedHostAndStderr(t *testing.T) {
	for _, test := range []struct {
		name string
		dev  bool
		env  string
		want bool
	}{
		{name: "dev ignores the setting", dev: true, env: "1", want: false},
		{name: "setting", env: "1", want: true},
		{name: "shipped default", want: false},
	} {
		t.Run(test.name, func(t *testing.T) {
			cfg := (Config{Dev: test.dev}).withDefaults()
			getenv := func(key string) string {
				if key == "MNDWD_SHARED_HOST" {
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

			if runtimeConfig.SharedHost != test.want {
				t.Errorf("SharedHost = %v, want %v", runtimeConfig.SharedHost, test.want)
			}

			if runtimeConfig.Supervisor.HostStderr != os.Stderr {
				t.Errorf("HostStderr = %v, want os.Stderr", runtimeConfig.Supervisor.HostStderr)
			}
		})
	}
}

func TestSharedHostSettingNeedsExactlyOne(t *testing.T) {
	for _, test := range []struct {
		value string
		want  bool
	}{
		{value: "", want: false},
		{value: "0", want: false},
		{value: "true", want: false},
		{value: "1", want: true},
	} {
		if got := sharedHost(false, func(string) string { return test.value }, nil); got != test.want {
			t.Errorf("sharedHost(dev=false, env=%q) = %v, want %v", test.value, got, test.want)
		}
	}
}

func TestSharedHostSettingReadsOnlyItsOwnVariable(t *testing.T) {
	for _, dev := range []bool{false, true} {
		var asked []string

		sharedHost(dev, func(key string) string {
			asked = append(asked, key)

			return "1"
		}, nil)

		if !reflect.DeepEqual(asked, []string{"MNDWD_SHARED_HOST"}) {
			t.Errorf("dev=%v: the daemon read %q, want only MNDWD_SHARED_HOST (no alias)", dev, asked)
		}
	}
}

func TestDevIgnoresSharedHostSettingWithALogLine(t *testing.T) {
	for _, test := range []struct {
		value   string
		wantLog bool
	}{
		{value: "1", wantLog: true},
		{value: "", wantLog: false},
		{value: "0", wantLog: false},
	} {
		var out bytes.Buffer

		logger := slog.New(slog.NewTextHandler(&out, nil))

		if sharedHost(true, func(string) string { return test.value }, logger) {
			t.Errorf("sharedHost(dev=true, env=%q) = true, want false", test.value)
		}

		if !test.wantLog {
			if out.Len() != 0 {
				t.Errorf("env=%q: logged %q, want nothing", test.value, out.String())
			}

			continue
		}

		lines := strings.Count(strings.TrimSpace(out.String()), "\n") + 1

		if lines != 1 || !strings.Contains(out.String(), "MNDWD_SHARED_HOST") {
			t.Errorf("env=%q: log = %q, want one line naming MNDWD_SHARED_HOST", test.value, out.String())
		}
	}
}
