package run

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mndwd/internal/pluginhost/control"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginhost/shared"
)

func TestLoadWithHostOnlyFlagsIsRefused(t *testing.T) {
	tests := []struct {
		name string
		args []string
		flag string
	}{
		{name: "lua", args: []string{"--lua", "plugin.lua"}, flag: "--lua"},
		{name: "test", args: []string{"--test", "scenario.json", "--guest", "/guest"}, flag: "--test"},
		{name: "manifest", args: []string{"--manifest", "manifest.json", "--guest", "/guest"}, flag: "--manifest"},
		{name: "exec", args: []string{"--exec", "sh", "--guest", "/guest"}, flag: "--exec"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := NewTenant(control.Load{Plugin: "test.plugin", Args: test.args}, shared.TenantLogs{Host: io.Discard, Guest: io.Discard})
			if err == nil || !strings.Contains(err.Error(), test.flag) {
				t.Fatalf("NewTenant error = %v, want refusal mentioning %s", err, test.flag)
			}
		})
	}
}

func TestBuildHostGivesEachRuntimeItsFields(t *testing.T) {
	dir := t.TempDir()
	environment := map[string]string{
		"MNDW_BACKEND_SOCKET":     filepath.Join(dir, "socket"),
		"MNDW_BACKEND_PROTOCOL":   "3",
		"MNDW_PLUGIN_ID":          "build.plugin",
		"MNDW_PLUGIN_DIR":         dir,
		"MNDW_PLUGIN_DATA_DIR":    filepath.Join(dir, "data"),
		"MNDW_PLUGIN_RUNTIME_DIR": filepath.Join(dir, "run"),
		"MNDW_LUA_START_LOG":      "1",
		services.DeclarationsEnv:  `{"hostServices":{"storage":1}}`,
		"MNDW_DEV_EXEC_SSH":       "{}",
		"MNDW_RCI_SESSION_SOCKET": filepath.Join(dir, "rci"),
		"MNDW_UNRELATED_VARIABLE": "x",
	}

	for _, test := range []struct {
		name           string
		args           []string
		nativeGuest    bool
		wantDescriptor int
	}{
		{name: "lua", args: []string{"--lua", "main.lua", "one"}, wantDescriptor: core.DefaultDescriptorLimit},
		{name: "native guest", args: []string{"--guest", "guest", "one"}, nativeGuest: true, wantDescriptor: core.DefaultDescriptorLimit - 4},
	} {
		t.Run(test.name, func(t *testing.T) {
			options, err := parseHostArguments(test.args, io.Discard)
			if err != nil {
				t.Fatal(err)
			}

			asked := map[string]bool{}
			lookup := func(name string) (string, bool) {
				asked[name] = true
				value, ok := environment[name]

				return value, ok
			}
			built, err := buildHost(options, lookup, io.Discard, hostSettings{})
			if err != nil {
				t.Fatalf("buildHost: %v", err)
			}

			defer built.release()

			config := built.config

			if config.SocketPath != environment["MNDW_BACKEND_SOCKET"] || config.ProtocolVersion != 3 || config.PluginID != "build.plugin" ||
				config.PluginDir != dir || len(config.Args) != 1 || config.Args[0] != "one" ||
				built.dataDir != environment["MNDW_PLUGIN_DATA_DIR"] || built.runtimeDir != environment["MNDW_PLUGIN_RUNTIME_DIR"] {
				t.Fatalf("host fields = %+v, data %q, runtime %q", config, built.dataDir, built.runtimeDir)
			}

			if config.ProcessResolve == nil || config.PluginScope == nil || config.Limiter == nil || built.rci == nil || built.storage == nil {
				t.Fatalf("host is missing its resolver, scope, limiter, RCI or storage: %+v", built)
			}

			if asked["MNDW_DEV_EXEC_SSH"] {
				t.Fatal("buildHost read MNDW_DEV_EXEC_SSH")
			}

			if (built.processes != nil) != test.nativeGuest || (built.releaseDescriptors != nil) != test.nativeGuest {
				t.Fatalf("processes = %v, descriptors reserved = %v, want both %v", built.processes != nil, built.releaseDescriptors != nil, test.nativeGuest)
			}

			if !test.nativeGuest {
				// The binding and core must end the same scope at shutdown.
				if luaConfig(context.Background(), options, built).PluginScope != config.PluginScope {
					t.Fatal("the Lua binding got a plugin scope other than core's")
				}
			}

			if tracked, isTracked := config.ProcessRunner.(*trackedRunner); isTracked != test.nativeGuest || tracked != built.processes {
				t.Fatalf("config runner = %T, want the tracked runner exactly for a native guest (%v)", config.ProcessRunner, test.nativeGuest)
			}

			if config.LogProcessStarts == test.nativeGuest {
				t.Fatalf("LogProcessStarts = %v with the start-log variable set, want %v", config.LogProcessStarts, !test.nativeGuest)
			}

			if _, err := config.Limiter.AcquireDescriptors(test.wantDescriptor + 1); err == nil {
				t.Fatalf("limiter handed out %d descriptors, want at most %d", test.wantDescriptor+1, test.wantDescriptor)
			}

			release, err := config.Limiter.AcquireDescriptors(test.wantDescriptor)
			if err != nil {
				t.Fatalf("limiter refused %d descriptors: %v", test.wantDescriptor, err)
			}

			release()
		})
	}
}

type blockingStartRunner struct {
	started chan struct{}
	release chan struct{}
	process runner.Process
}

func (base *blockingStartRunner) Start(runner.Program) (runner.Process, error) {
	close(base.started)
	<-base.release

	return base.process, nil
}

type trackedTestProcess struct {
	pid     int
	signals chan runner.Signal
}

func (process *trackedTestProcess) PID() int  { return process.pid }
func (*trackedTestProcess) Stdout() *os.File  { return nil }
func (*trackedTestProcess) Stderr() *os.File  { return nil }
func (*trackedTestProcess) Wait() runner.Exit { return runner.Exit{} }
func (*trackedTestProcess) Close() error      { return nil }

func (process *trackedTestProcess) Signal(signal runner.Signal) error {
	process.signals <- signal

	return nil
}

func TestTrackedRunnerKillsProcessStartedDuringKillLive(t *testing.T) {
	process := &trackedTestProcess{pid: 12345, signals: make(chan runner.Signal, 1)}
	base := &blockingStartRunner{started: make(chan struct{}), release: make(chan struct{}), process: process}
	tracked := newTrackedRunner(base)
	result := make(chan error, 1)

	go func() {
		started, err := tracked.Start(runner.Program{})
		if err == nil && started == nil {
			err = errors.New("tracked runner returned a nil process")
		}

		result <- err
	}()

	select {
	case <-base.started:
	case <-time.After(time.Second):
		t.Fatal("runner Start did not block")
	}

	tracked.KillLive()
	close(base.release)

	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("runner Start did not return after release")
	}

	select {
	case signal := <-process.signals:
		if signal != runner.SignalKill {
			t.Fatalf("signal = %q, want kill", signal)
		}
	case <-time.After(time.Second):
		t.Fatal("process started during KillLive was not killed")
	}
}
