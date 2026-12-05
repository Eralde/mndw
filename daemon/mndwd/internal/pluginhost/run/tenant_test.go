package run

import (
	"errors"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	"mndwd/internal/pluginhost/control"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/runner"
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

func TestDescriptorBudgetConstantMatchesCap(t *testing.T) {
	if shared.TenantDescriptorLimit != core.DefaultDescriptorLimit {
		t.Fatalf("shared tenant descriptor limit = %d, core cap = %d", shared.TenantDescriptorLimit, core.DefaultDescriptorLimit)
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
