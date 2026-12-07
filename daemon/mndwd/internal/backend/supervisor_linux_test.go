//go:build linux

package backend

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestSupervisorRefreshesServiceLeaseAfterWrapperExec(t *testing.T) {
	runtimeRoot := shortUnixSocketDir(t)
	pluginDir := t.TempDir()
	serviceBinary := filepath.Join(pluginDir, "backend", "service-helper")

	if err := os.MkdirAll(filepath.Dir(serviceBinary), 0o755); err != nil {
		t.Fatal(err)
	}

	buildServiceHelper(t, serviceBinary)

	wrapper := filepath.Join(pluginDir, "backend", "wrapper.sh")

	if err := os.WriteFile(
		wrapper,
		[]byte("#!/bin/sh\nwhile [ ! -f \"$MNDW_PLUGIN_RUNTIME_DIR/service.lease\" ]; do sleep 0.01; done\nexec ./backend/service-helper\n"),
		0o755,
	); err != nil {
		t.Fatal(err)
	}

	supervisor := NewSupervisor(SupervisorConfig{
		RuntimeRoot:        runtimeRoot,
		SupportedProtocols: []int{1},
		Limits:             Limits{MaxSupervisedServices: 1},
		ReadinessTimeout:   2 * time.Second,
		StopTimeout:        2 * time.Second,
		FinalReapTimeout:   time.Second,
		Logger:             backendTestLogger(),
	})
	spec := ServiceSpec{
		PluginID:        "wrapper",
		Dir:             pluginDir,
		Command:         "backend/wrapper.sh",
		ProtocolVersion: 1,
		Enabled:         true,
	}

	if err := startSupervisorForTest(supervisor, spec); err != nil {
		t.Fatalf("start wrapper service: %v; status=%+v", err, supervisor.Status(spec.PluginID))
	}

	t.Cleanup(func() {
		if err := stopSupervisorForTest(supervisor, spec.PluginID); err != nil {
			t.Errorf("stop wrapper service: %v", err)
		}
	})

	if status := supervisor.Status(spec.PluginID); status.State != StateReady {
		t.Fatalf("service state = %q, want ready", status.State)
	}

	paths, err := NewRuntimePaths(runtimeRoot, spec.PluginID)
	if err != nil {
		t.Fatal(err)
	}

	lease, err := ReadServiceLease(paths.ServiceLease)
	if err != nil {
		t.Fatalf("read ready service lease: %v", err)
	}

	resolvedBinary, err := filepath.EvalSymlinks(serviceBinary)
	if err != nil {
		t.Fatalf("resolve backend executable: %v", err)
	}

	if lease.ExecutablePath != resolvedBinary {
		t.Fatalf("lease executable = %q, want backend %q", lease.ExecutablePath, resolvedBinary)
	}

	matched, err := validateServiceLease(lease, systemProcessReader{})
	if err != nil || !matched {
		t.Fatalf("ready service lease validation = %v, %v; want true, nil", matched, err)
	}
}

// pidOverride makes a started service report another pid, as a hosted service (whose process is not the
// daemon's child) does. It keeps the lease on disk at its second call: Pid is read once by the registration
// write and once by the refresh write, so the file then holds what registration wrote.
type pidOverride struct {
	serviceProcess
	pid        int
	leasePath  string
	mu         sync.Mutex
	calls      int
	afterFirst ServiceLease
}

func (p *pidOverride) Pid() int {
	p.mu.Lock()

	defer p.mu.Unlock()

	p.calls++

	if p.calls == 2 {
		p.afterFirst, _ = ReadServiceLease(p.leasePath)
	}

	return p.pid
}

func TestLeaseCarriesProcessPid(t *testing.T) {
	runtimeRoot := shortUnixSocketDir(t)
	pluginDir := t.TempDir()
	serviceBinary := filepath.Join(pluginDir, "backend", "service-helper")

	if err := os.MkdirAll(filepath.Dir(serviceBinary), 0o755); err != nil {
		t.Fatal(err)
	}

	buildServiceHelper(t, serviceBinary)

	// A process of its own, in its own session: a lease that names it never names the test run.
	sleeper := startOwnedExecProcess(t, exec.Command("sleep", "60"))

	supervisor := NewSupervisor(SupervisorConfig{
		RuntimeRoot:        runtimeRoot,
		SupportedProtocols: []int{1},
		Limits:             Limits{MaxSupervisedServices: 1},
		ReadinessTimeout:   2 * time.Second,
		StopTimeout:        2 * time.Second,
		FinalReapTimeout:   time.Second,
		Logger:             backendTestLogger(),
	})
	spec := ServiceSpec{
		PluginID:        "lease-pid",
		Dir:             pluginDir,
		Command:         "backend/service-helper",
		ProtocolVersion: 1,
		Enabled:         true,
	}

	paths, err := NewRuntimePaths(runtimeRoot, spec.PluginID)
	if err != nil {
		t.Fatal(err)
	}

	override := &pidOverride{pid: sleeper.Pid(), leasePath: paths.ServiceLease}
	launch := supervisor.launchServiceFunc
	supervisor.launchServiceFunc = func(ctx context.Context, spec ServiceSpec, paths RuntimePaths, validated ValidatedCommand) (serviceProcess, *StderrRing, error) {
		process, stderr, err := launch(ctx, spec, paths, validated)
		if err != nil {
			return nil, nil, err
		}

		override.serviceProcess = process

		return override, stderr, nil
	}

	if err := startSupervisorForTest(supervisor, spec); err != nil {
		t.Fatalf("start service: %v; status=%+v", err, supervisor.Status(spec.PluginID))
	}

	t.Cleanup(func() {
		if err := stopSupervisorForTest(supervisor, spec.PluginID); err != nil {
			t.Errorf("stop service: %v", err)
		}
	})

	lease, err := ReadServiceLease(paths.ServiceLease)
	if err != nil {
		t.Fatalf("read service lease: %v", err)
	}

	if lease.PID != sleeper.Pid() {
		t.Fatalf("lease pid after the refresh write = %d, want the handle's pid %d", lease.PID, sleeper.Pid())
	}

	override.mu.Lock()

	defer override.mu.Unlock()

	if override.afterFirst.PID != sleeper.Pid() {
		t.Fatalf("lease pid after the registration write = %d, want the handle's pid %d", override.afterFirst.PID, sleeper.Pid())
	}
}
