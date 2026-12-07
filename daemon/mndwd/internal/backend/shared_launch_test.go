//go:build darwin || linux

package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	goruntime "runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/registry"
	"mndwd/internal/sharedhost"
	"mndwd/internal/state"
)

type fakeSharedHost struct {
	mu              sync.Mutex
	loads           []sharedLoad
	processes       map[string]*fakeSharedProcess
	refusals        map[string]string
	logLines        map[string]string
	ignoreTerminate bool
	startChild      bool
	events          []string
	loadStarted     chan struct{}
	loadGate        <-chan struct{}
	startedOnce     sync.Once
}

type sharedLoad struct {
	id   string
	args []string
	env  map[string]string
}

func newFakeSharedHost() *fakeSharedHost {
	return &fakeSharedHost{
		processes: make(map[string]*fakeSharedProcess),
		refusals:  make(map[string]string),
		logLines:  make(map[string]string),
	}
}

func (h *fakeSharedHost) Load(
	ctx context.Context,
	id string,
	args []string,
	env map[string]string,
	stderr io.Writer,
) (serviceProcess, error) {
	if h.loadStarted != nil {
		h.startedOnce.Do(func() { close(h.loadStarted) })
	}

	if h.loadGate != nil {
		select {
		case <-h.loadGate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}

	copyEnv := make(map[string]string, len(env))

	for key, value := range env {
		copyEnv[key] = value
	}

	load := sharedLoad{id: id, args: append([]string(nil), args...), env: copyEnv}

	h.mu.Lock()

	h.loads = append(h.loads, load)
	refusal := h.refusals[id]
	logLine := h.logLines[id]
	ignoreTerminate := h.ignoreTerminate
	startChild := h.startChild

	h.mu.Unlock()

	if logLine != "" {
		_, _ = fmt.Fprintln(stderr, logLine)
	}

	if refusal != "" {
		_, _ = fmt.Fprintf(stderr, "shared host refused the load: %s\n", refusal)

		return nil, fmt.Errorf("shared host refused the load: %s", refusal)
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}

	listener, err := net.Listen("unix", env["MNDW_BACKEND_SOCKET"])
	if err != nil {
		return nil, fmt.Errorf("listen for %s: %w", id, err)
	}

	server := &http.Server{Handler: http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/_mndw/ready" {
			writer.Header().Set("Content-Type", "application/json")

			_ = json.NewEncoder(writer).Encode(map[string]any{"pluginId": id, "protocolVersion": 1})

			return
		}

		if request.URL.Path == "/state" {
			_, _ = fmt.Fprintf(writer, "served:%s", id)

			return
		}

		http.NotFound(writer, request)
	})}

	go func() { _ = server.Serve(listener) }()

	// An invalid pid prevents stale-lease recovery from ever signaling the backend test process.
	pid := 0
	var command *exec.Cmd

	if startChild {
		command = exec.Command("sh", "-c", "exec sleep 2")

		if err := command.Start(); err != nil {
			_ = server.Close()
			_ = listener.Close()

			return nil, fmt.Errorf("start lease guest: %w", err)
		}

		pid = command.Process.Pid
	}

	process := &fakeSharedProcess{pid: pid, done: make(chan struct{})}
	var finishOnce sync.Once
	finish := func(waitErr error) {

		finishOnce.Do(func() { process.waitErr = waitErr; _ = server.Close(); _ = listener.Close(); close(process.done) })
	}
	process.terminate = func() error {
		h.record("terminate:" + id)

		if ignoreTerminate {
			return nil
		}

		if command != nil {
			return command.Process.Signal(syscall.SIGTERM)
		}

		finish(nil)

		return nil
	}
	process.kill = func() error {
		h.record("kill:" + id)

		if command != nil {
			return command.Process.Kill()
		}

		finish(errors.New("killed by fake shared host"))

		return nil
	}

	if command != nil {
		go func() { finish(command.Wait()) }()
	}

	h.mu.Lock()

	h.processes[id] = process

	h.mu.Unlock()

	return process, nil
}

func (h *fakeSharedHost) Stop(context.Context) error {
	h.mu.Lock()

	processes := make([]*fakeSharedProcess, 0, len(h.processes))

	for _, process := range h.processes {
		processes = append(processes, process)
	}

	h.mu.Unlock()

	for _, process := range processes {
		_ = process.Kill()
	}

	return nil
}

func (h *fakeSharedHost) loadSnapshot() []sharedLoad {
	h.mu.Lock()

	defer h.mu.Unlock()

	loads := make([]sharedLoad, len(h.loads))

	for index, load := range h.loads {
		loads[index] = sharedLoad{id: load.id, args: append([]string(nil), load.args...), env: make(map[string]string, len(load.env))}

		for key, value := range load.env {
			loads[index].env[key] = value
		}
	}

	return loads
}

func (h *fakeSharedHost) process(id string) *fakeSharedProcess {
	h.mu.Lock()

	defer h.mu.Unlock()

	return h.processes[id]
}

func (h *fakeSharedHost) record(event string) {
	h.mu.Lock()

	defer h.mu.Unlock()

	h.events = append(h.events, event)
}

func (h *fakeSharedHost) eventSnapshot() []string {
	h.mu.Lock()

	defer h.mu.Unlock()

	return append([]string(nil), h.events...)
}

type fakeSharedProcess struct {
	pid       int
	done      chan struct{}
	waitErr   error
	terminate func() error
	kill      func() error
}

func (p *fakeSharedProcess) Pid() int { return p.pid }

func (p *fakeSharedProcess) Wait() error { <-p.done; return p.waitErr }

func (p *fakeSharedProcess) Terminate() error { return p.terminate() }

func (p *fakeSharedProcess) Kill() error { return p.kill() }

func newNativeGuestTestPlugin(t *testing.T, name string) (*registry.Registry, *registry.Plugin) {
	t.Helper()

	root := t.TempDir()
	userDir := filepath.Join(root, "plugins")
	pluginDir := filepath.Join(userDir, name)

	writeHostFile(t, filepath.Join(pluginDir, "backend", "guest"), "guest\n", 0o755)

	manifestBytes := []byte(fmt.Sprintf(`{"manifestVersion":1,"name":%q,"version":"1.0.0","type":"page","label":%q,"entry":"index.js","route":"/%s","backend":{"kind":"service","protocolVersion":1,"runtime":"native-guest","hostServices":{"process":1,"storage":1},"command":"backend/guest","routes":[{"id":"state","transport":"http","method":"GET","path":"state","access":"public"}]}}`, name, name, name))
	store, err := state.Open(filepath.Join(root, "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	if err := store.Mutate(func(current *state.State) error {
		current.Plugins[name] = &state.Plugin{
			Name:     name,
			Source:   state.SourceUpload,
			Approval: state.ApprovalApproved,
			Enabled:  true,
			Manifest: manifestBytes,
		}

		return nil
	}); err != nil {
		t.Fatalf("seed plugin state: %v", err)
	}

	reg := registry.NewWithLogger(store, userDir, "", backendTestLogger())
	plugin, ok := reg.Resolve(name)

	if !ok {
		t.Fatalf("registry did not resolve plugin %q", name)
	}

	return reg, plugin
}

func runtimeWithFakeSharedHost(t *testing.T, host *fakeSharedHost, limits Limits) *Runtime {
	t.Helper()

	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot:    shortUnixSocketDir(t),
		HostExecutable: "/not-started-by-fake",
		SharedHost:     true,
		Limits:         limits,
		Supervisor: SupervisorConfig{
			ReadinessTimeout: time.Second,
			StopTimeout:      25 * time.Millisecond,
			FinalReapTimeout: time.Second,
			Logger:           backendTestLogger(),
		},
	})
	runtime.supervisor.sharedHost = host

	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

		defer cancel()

		if err := runtime.Shutdown(ctx); err != nil {
			t.Errorf("runtime shutdown: %v", err)
		}
	})

	return runtime
}

func TestNativeGuestPluginIsLoadedIntoSharedHost(t *testing.T) {
	host := newFakeSharedHost()
	reg, plugin := newNativeGuestTestPlugin(t, "native")
	runtime := runtimeWithFakeSharedHost(t, host, Limits{MaxSupervisedServices: 2})

	runtime.Reconcile(context.Background(), []*registry.Plugin{plugin})
	waitForServiceState(t, runtime, plugin.Name, StateReady, time.Second)

	loads := host.loadSnapshot()

	if len(loads) != 1 || loads[0].id != plugin.Name {
		t.Fatalf("shared host loads = %+v, want one load for %q", loads, plugin.Name)
	}

	mux := http.NewServeMux()

	NewGateway(GatewayConfig{ServiceHTTPTimeout: time.Second}, reg, nil, runtime, backendTestLogger()).Register(mux)

	response := httptest.NewRecorder()

	mux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/plugins/native/state", nil))

	if response.Code != http.StatusOK || response.Body.String() != "served:native" {
		t.Fatalf("gateway response = %d %q, want 200 served:native", response.Code, response.Body.String())
	}
}

func TestCanceledRunEndsPendingSharedLoad(t *testing.T) {
	host := newFakeSharedHost()
	host.loadStarted = make(chan struct{})
	host.loadGate = make(chan struct{})
	_, plugin := newNativeGuestTestPlugin(t, "pending")
	supervisor := newSupervisor(SupervisorConfig{
		RuntimeRoot:      shortUnixSocketDir(t),
		HostExecutable:   "/not-started-by-fake",
		SharedHost:       true,
		ReadinessTimeout: 2 * time.Second,
		Logger:           backendTestLogger(),
	}, NewAdmission(Limits{MaxSupervisedServices: 1}))
	supervisor.sharedHost = host
	spec, ok := serviceSpec(plugin, nil)

	if !ok {
		t.Fatal("native-guest plugin has no service spec")
	}

	outcome := supervisor.beginLifecycle(spec.PluginID, OpStarting, IntentRun)
	result := make(chan error, 1)

	go func() {
		result <- supervisor.startService(outcome.run, spec)

		close(outcome.run.workDone)
	}()

	awaitTestSignal(t, host.loadStarted, "shared host load to start")
	outcome.run.cancel()

	var loadErr error

	select {
	case loadErr = <-result:
	case <-time.After(300 * time.Millisecond):
		t.Fatal("shared load did not end after run cancellation")
	}

	if !errors.Is(loadErr, context.Canceled) {
		t.Fatalf("canceled shared load error = %v, want context.Canceled", loadErr)
	}

	supervisor.failLifecycle(&lifecycleToken{run: outcome.run}, loadErr)
}

func TestSharedLoadTimesOutAtReadinessTimeout(t *testing.T) {
	host := newFakeSharedHost()
	host.loadStarted = make(chan struct{})
	host.loadGate = make(chan struct{})
	_, plugin := newNativeGuestTestPlugin(t, "loadtimeout")
	runtime := runtimeWithFakeSharedHost(t, host, Limits{})
	runtime.supervisor.cfg.ReadinessTimeout = 100 * time.Millisecond

	runtime.Reconcile(context.Background(), []*registry.Plugin{plugin})
	awaitTestSignal(t, host.loadStarted, "shared host load to start")
	waitForServiceState(t, runtime, plugin.Name, StateBackoff, time.Second)

	status := runtime.Status(plugin.Name)

	if status.LastError != context.DeadlineExceeded.Error() {
		t.Fatalf("load timeout error = %q, want %q", status.LastError, context.DeadlineExceeded)
	}
}

func TestSharedHostSettingOffSelectsOwnHost(t *testing.T) {
	spec := hostSpec(t, "native-guest", "backend/guest", 0o755)
	host := newFakeSharedHost()
	dump, loads := launchOwnPathForTest(t, spec, false, host)

	want := []string{"backend", "host", "--guest", filepath.Join(spec.Dir, "backend", "guest")}

	if !reflect.DeepEqual(dump.args, want) {
		t.Fatalf("own-host args = %q, want %q", dump.args, want)
	}

	if loads != 0 {
		t.Fatalf("shared-host load count = %d, want zero", loads)
	}
}

func TestNativeGuestGetsOwnHostByDefault(t *testing.T) {
	spec := hostSpec(t, "native-guest", "backend/guest", 0o755)
	host := newFakeSharedHost()
	runtimeRoot := shortUnixSocketDir(t)

	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)

		defer cancel()

		_ = host.Stop(ctx)
	})

	// A zero config: no setting names the shared host.
	dump := launchAndDumpWithSharedHost(t, SupervisorConfig{RuntimeRoot: runtimeRoot}, spec, host)
	want := []string{"backend", "host", "--guest", filepath.Join(spec.Dir, "backend", "guest")}

	if !reflect.DeepEqual(dump.args, want) {
		t.Fatalf("default host args = %q, want %q", dump.args, want)
	}

	if loads := host.loadSnapshot(); len(loads) != 0 {
		t.Fatalf("shared-host loads = %+v, want none", loads)
	}

	if _, err := os.Stat(filepath.Join(runtimeRoot, sharedHostRuntimeDir)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("shared-host runtime directory: stat error = %v, want not exist", err)
	}
}

func TestSharedHostSettingSelectsSharedHost(t *testing.T) {
	spec := hostSpec(t, "native-guest", "backend/guest", 0o755)
	host := newFakeSharedHost()
	runtimeRoot := shortUnixSocketDir(t)
	hostExecutable := filepath.Join(t.TempDir(), "host")

	writeHostFile(t, hostExecutable, dumpScript, 0o755)

	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)

		defer cancel()

		_ = host.Stop(ctx)
	})

	supervisor := newSupervisor(SupervisorConfig{
		RuntimeRoot:    runtimeRoot,
		HostExecutable: hostExecutable,
		SharedHost:     true,
		Logger:         backendTestLogger(),
	}, NewAdmission(Limits{}))
	supervisor.sharedHost = host

	paths, err := NewRuntimePaths(runtimeRoot, spec.PluginID)
	if err != nil {
		t.Fatal(err)
	}

	validated, err := supervisor.prepareStart(paths, spec)
	if err != nil {
		t.Fatal(err)
	}

	process, _, err := supervisor.launchService(context.Background(), spec, paths, validated)
	if err != nil {
		t.Fatalf("launchService: %v", err)
	}

	if err := process.Terminate(); err != nil {
		t.Fatalf("terminate shared load: %v", err)
	}

	if err := waitServiceProcessForTest(t, process, time.Second); err != nil {
		t.Fatalf("wait for shared load: %v", err)
	}

	if loads := host.loadSnapshot(); len(loads) != 1 {
		t.Fatalf("shared-host loads = %+v, want one", loads)
	}

	if _, err := os.Stat(filepath.Join(paths.PluginDir, "dump")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("an own host ran beside the shared host: stat error = %v", err)
	}
}

func TestLuaPluginNeverUsesSharedHost(t *testing.T) {
	spec := hostSpec(t, "embedded-lua", "backend/main.lua", 0o644)
	host := newFakeSharedHost()
	dump, loads := launchOwnPathForTest(t, spec, true, host)

	want := []string{"backend", "host", "--lua", filepath.Join(spec.Dir, "backend", "main.lua")}

	if !reflect.DeepEqual(dump.args, want) {
		t.Fatalf("Lua-host args = %q, want %q", dump.args, want)
	}

	if loads != 0 {
		t.Fatalf("shared-host load count = %d, want zero", loads)
	}
}

func TestLoadEnvironmentMatchesSingleHost(t *testing.T) {
	spec := hostSpec(t, "native-guest", "backend/guest", 0o755)
	spec.RCISessionSocket = filepath.Join(t.TempDir(), "rci=socket")
	spec.HostServices = map[string]int{"process": 1, "storage": 1}
	dump, load := launchBothPathsForTest(t, spec, "64MiB")

	for key, value := range dump.env {
		if key == "GOMEMLIMIT" || key == "PWD" || key == "SHLVL" || key == "_" || key == "OLDPWD" {
			continue
		}

		if got, ok := load.env[key]; !ok || got != value {
			t.Errorf("load environment %s = %q (present %v), own-host dump has %q", key, got, ok, value)
		}
	}

	for key, value := range load.env {
		if key == "GOMEMLIMIT" {
			t.Errorf("shared load got process-only GOMEMLIMIT=%q", value)

			continue
		}

		if key == "PWD" || key == "SHLVL" || key == "_" || key == "OLDPWD" {
			continue
		}

		if got, ok := dump.env[key]; !ok || got != value {
			t.Errorf("own-host dump %s = %q (present %v), shared load has %q", key, got, ok, value)
		}
	}

	if got := dump.env["GOMEMLIMIT"]; got != "64MiB" {
		t.Errorf("own host GOMEMLIMIT = %q, want 64MiB", got)
	}
}

func TestLoadArgumentsMatchSingleHost(t *testing.T) {
	spec := hostSpec(t, "native-guest", "backend/guest", 0o755)
	spec.Args = []string{"space value", "--", "tail"}
	dump, load := launchBothPathsForTest(t, spec, "")

	if len(dump.args) < 2 || !reflect.DeepEqual(load.args, dump.args[2:]) {
		t.Fatalf("load args = %q, own-host args after backend host = %q", load.args, dump.args[2:])
	}
}

func TestHostedPluginLogLinesReachRecentStderr(t *testing.T) {
	host := newFakeSharedHost()
	host.logLines["logged"] = "guest log line"
	_, plugin := newNativeGuestTestPlugin(t, "logged")
	runtime := runtimeWithFakeSharedHost(t, host, Limits{})

	runtime.Reconcile(context.Background(), []*registry.Plugin{plugin})
	waitForServiceState(t, runtime, plugin.Name, StateReady, time.Second)

	if got := strings.Join(runtime.Status(plugin.Name).RecentStderr, "\n"); !strings.Contains(got, "guest log line") {
		t.Fatalf("recent stderr = %q, want guest log line", got)
	}
}

func TestRefusedLoadReasonIsInRecentStderr(t *testing.T) {
	host := newFakeSharedHost()
	host.refusals["refused"] = "descriptor budget exhausted"
	_, refused := newNativeGuestTestPlugin(t, "refused")
	_, ready := newNativeGuestTestPlugin(t, "ready")
	runtime := runtimeWithFakeSharedHost(t, host, Limits{MaxSupervisedServices: 2})

	runtime.Reconcile(context.Background(), []*registry.Plugin{refused, ready})
	waitForServiceState(t, runtime, refused.Name, StateBackoff, time.Second)
	waitForServiceState(t, runtime, ready.Name, StateReady, time.Second)

	status := runtime.Status(refused.Name)

	if !strings.Contains(strings.Join(status.RecentStderr, "\n"), "descriptor budget exhausted") {
		t.Fatalf("refused plugin recent stderr = %q, want refusal reason", status.RecentStderr)
	}

	if got := runtime.Status(ready.Name).State; got != StateReady {
		t.Fatalf("unrelated plugin state = %q, want ready", got)
	}
}

func TestStopOfHostedPluginIsUnloadThenKill(t *testing.T) {
	host := newFakeSharedHost()
	host.ignoreTerminate = true
	_, plugin := newNativeGuestTestPlugin(t, "stuck")
	supervisor := newSupervisor(SupervisorConfig{
		RuntimeRoot:        shortUnixSocketDir(t),
		HostExecutable:     "/not-started-by-fake",
		SharedHost:         true,
		ReadinessTimeout:   time.Second,
		StopTimeout:        25 * time.Millisecond,
		FinalReapTimeout:   time.Second,
		SupportedProtocols: []int{1},
		Logger:             backendTestLogger(),
	}, NewAdmission(Limits{MaxSupervisedServices: 1}))
	supervisor.sharedHost = host

	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)

		defer cancel()

		_ = host.Stop(ctx)
	})

	spec, ok := serviceSpec(plugin, nil)

	if !ok {
		t.Fatal("native-guest plugin has no service spec")
	}

	if err := startSupervisorForTest(supervisor, spec); err != nil {
		t.Fatalf("start hosted plugin: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := supervisor.stopProcess(ctx, spec.PluginID, stopRelease); err != nil {
		t.Fatalf("stop hosted plugin: %v", err)
	}

	process := host.process(spec.PluginID)

	if process == nil {
		t.Fatal("fake host has no process for stopped plugin")
	}

	if got := host.loadSnapshot(); len(got) == 0 {
		t.Fatal("fake host did not receive a load")
	}

	if process.waitErr == nil {
		t.Fatal("forced kill did not end the fake process")
	}

	if got, want := host.eventSnapshot(), []string{"terminate:stuck", "kill:stuck"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("stop orders = %v, want %v", got, want)
	}
}

func TestSharedHostTakesNoSlot(t *testing.T) {
	host := newFakeSharedHost()
	_, first := newNativeGuestTestPlugin(t, "a")
	_, second := newNativeGuestTestPlugin(t, "b")
	_, third := newNativeGuestTestPlugin(t, "c")
	runtime := runtimeWithFakeSharedHost(t, host, Limits{MaxSupervisedServices: 2})

	runtime.Reconcile(context.Background(), []*registry.Plugin{first, second, third})
	waitForServiceState(t, runtime, first.Name, StateReady, time.Second)
	waitForServiceState(t, runtime, second.Name, StateReady, time.Second)
	waitForServiceState(t, runtime, third.Name, StateCapacityBlocked, time.Second)

	if got := runtime.Limits().ReservedServices; got != 2 {
		t.Fatalf("reserved services = %d, want 2", got)
	}

	if got := len(host.loadSnapshot()); got != 2 {
		t.Fatalf("shared-host load count = %d, want 2", got)
	}
}

func TestHostedPluginLeaseNamesGuest(t *testing.T) {
	if goruntime.GOOS != "linux" {
		t.Skip("service lease process identity is Linux-specific")
	}

	host := newFakeSharedHost()
	host.startChild = true
	_, plugin := newNativeGuestTestPlugin(t, "leaseguest")
	runtime := runtimeWithFakeSharedHost(t, host, Limits{MaxSupervisedServices: 1})

	runtime.Reconcile(context.Background(), []*registry.Plugin{plugin})
	waitForServiceState(t, runtime, plugin.Name, StateReady, time.Second)

	paths, err := NewRuntimePaths(runtime.supervisor.cfg.RuntimeRoot, plugin.Name)
	if err != nil {
		t.Fatal(err)
	}

	lease, err := ReadServiceLease(paths.ServiceLease)
	if err != nil {
		t.Fatalf("read plugin lease: %v", err)
	}

	process := host.process(plugin.Name)

	if process == nil || lease.PID != process.Pid() {
		t.Fatalf("plugin lease pid = %d, fake guest pid = %v", lease.PID, process)
	}
}

func TestSharedLaunchFailsWithoutHostExecutable(t *testing.T) {
	spec := hostSpec(t, "native-guest", "backend/guest", 0o755)
	supervisor := newSupervisor(SupervisorConfig{RuntimeRoot: t.TempDir(), SharedHost: true, ReadinessTimeout: time.Second}, NewAdmission(Limits{}))
	paths, err := NewRuntimePaths(supervisor.cfg.RuntimeRoot, spec.PluginID)
	if err != nil {
		t.Fatal(err)
	}

	validated, err := supervisor.prepareStart(paths, spec)
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	process, stderr, err := supervisor.launchService(ctx, spec, paths, validated)
	if process != nil || stderr == nil || err == nil || !strings.Contains(err.Error(), "host executable is unknown") {
		t.Fatalf("launch = (%v, %v, %v), want no process, stderr ring and host-executable error", process, stderr, err)
	}
}

func TestSharedHostConfigTakesDaemonSettings(t *testing.T) {
	stderr := &strings.Builder{}
	stopTimeout := 350 * time.Millisecond
	config := sharedHostConfig(SupervisorConfig{
		HostExecutable:  "/opt/bin/mndwd",
		HostMemoryLimit: "64MiB",
		HostStderr:      stderr,
		StopTimeout:     stopTimeout,
	})

	if config.Executable != "/opt/bin/mndwd" || config.Path != os.Getenv("PATH") || config.HostMemoryLimit != "64MiB" || config.HostStderr != stderr || config.StopTimeout != stopTimeout {
		t.Fatalf("shared host config = %+v, want daemon executable, PATH, memory limit, stderr and stop timeout", config)
	}
}

func TestManagerLoaderReturnsNilProcessOnLoadError(t *testing.T) {
	loader := managerLoader{manager: sharedhost.New(sharedhost.Config{Executable: filepath.Join(t.TempDir(), "missing-host")})}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	process, err := loader.Load(ctx, "native", nil, nil, io.Discard)
	if process != nil || err == nil {
		t.Fatalf("failed load = (%v, %v), want a nil process and an error", process, err)
	}
}

func TestFailedLaunchStderrUpdateIsCurrentAndNonEmpty(t *testing.T) {
	previous := NewStderrRing(4<<10, 64)
	_, _ = previous.Write([]byte("previous guest panic\n"))
	empty := NewStderrRing(4<<10, 64)
	launch := &launchIdentity{done: make(chan struct{})}
	record := &pluginRecord{service: &serviceState{
		recentStderr: previous,
		proc:         procLaunching{launch: launch},
	}}
	supervisor := &Supervisor{
		plugins:            map[string]*pluginRecord{"plugin": record},
		invariantChecksOff: true,
	}

	supervisor.finishFailedLaunch("plugin", record, launch, empty)

	if record.service.recentStderr != previous {
		t.Fatal("empty failed-load ring replaced the previous guest stderr")
	}

	if record.service.proc != nil {
		t.Fatal("failed launch remained in progress")
	}

	select {
	case <-launch.done:
	default:
		t.Fatal("failed launch did not release its waiters")
	}

	liveLaunch := &launchIdentity{done: make(chan struct{})}
	liveStderr := NewStderrRing(4<<10, 64)
	_, _ = liveStderr.Write([]byte("current guest output\n"))
	staleStderr := NewStderrRing(4<<10, 64)
	_, _ = staleStderr.Write([]byte("stale launch failure\n"))
	record.service.proc = procLaunching{launch: liveLaunch}
	record.service.recentStderr = liveStderr

	supervisor.finishFailedLaunch("plugin", record, launch, staleStderr)

	if record.service.recentStderr != liveStderr || record.service.launching() != liveLaunch {
		t.Fatal("stale failed launch replaced the current process or stderr")
	}
}

func launchOwnPathForTest(t *testing.T, spec ServiceSpec, sharedHost bool, host *fakeSharedHost) (launchDump, int) {
	t.Helper()

	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)

		defer cancel()

		_ = host.Stop(ctx)
	})

	runtimeRoot := shortUnixSocketDir(t)
	hostExecutable := filepath.Join(t.TempDir(), "host")

	writeHostFile(t, hostExecutable, dumpScript, 0o755)

	dump := launchAndDumpWithSharedHost(t, SupervisorConfig{
		RuntimeRoot:    runtimeRoot,
		HostExecutable: hostExecutable,
		SharedHost:     sharedHost,
	}, spec, host)

	return dump, len(host.loadSnapshot())
}

func launchBothPathsForTest(t *testing.T, spec ServiceSpec, memoryLimit string) (launchDump, sharedLoad) {
	t.Helper()

	runtimeRoot := shortUnixSocketDir(t)
	hostExecutable := filepath.Join(t.TempDir(), "host")

	writeHostFile(t, hostExecutable, dumpScript, 0o755)

	config := SupervisorConfig{
		RuntimeRoot:     runtimeRoot,
		PluginDataRoot:  filepath.Join(t.TempDir(), "plugin-data"),
		HostExecutable:  hostExecutable,
		HostMemoryLimit: memoryLimit,
		Logger:          backendTestLogger(),
	}

	dump := launchAndDumpWithSharedHost(t, config, spec, nil)

	host := newFakeSharedHost()

	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)

		defer cancel()

		_ = host.Stop(ctx)
	})

	sharedConfig := config
	sharedConfig.SharedHost = true

	shared := newSupervisor(sharedConfig, NewAdmission(Limits{}))
	shared.sharedHost = host
	sharedPaths, err := NewRuntimePaths(runtimeRoot, spec.PluginID)
	if err != nil {
		t.Fatal(err)
	}

	sharedValidated, err := shared.prepareStart(sharedPaths, spec)
	if err != nil {
		t.Fatal(err)
	}

	sharedProcess, _, err := shared.launchService(context.Background(), spec, sharedPaths, sharedValidated)
	if err != nil {
		t.Fatalf("load into shared host: %v", err)
	}

	if sharedProcess == nil {
		t.Fatal("shared host returned a nil process")
	}

	if err := sharedProcess.Terminate(); err != nil {
		t.Fatalf("terminate shared load: %v", err)
	}

	if err := waitServiceProcessForTest(t, sharedProcess, time.Second); err != nil {
		t.Fatalf("wait for shared load: %v", err)
	}

	loads := host.loadSnapshot()

	if len(loads) != 1 {
		t.Fatalf("shared loads = %+v, want one", loads)
	}

	if got, want := loads[0].env["MNDW_PLUGIN_DATA_DIR"], filepath.Join(config.PluginDataRoot, spec.PluginID); got != want {
		t.Fatalf("load data dir = %q, want %q", got, want)
	}

	return dump, loads[0]
}

func readLaunchDump(t *testing.T, path string) launchDump {
	t.Helper()

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read launch dump: %v", err)
	}

	dump := launchDump{env: make(map[string]string)}

	for _, line := range strings.Split(strings.TrimSuffix(string(data), "\n"), "\n") {
		switch {
		case strings.HasPrefix(line, "arg:"):
			dump.args = append(dump.args, strings.TrimPrefix(line, "arg:"))
		case strings.HasPrefix(line, "env:"):
			key, value, ok := strings.Cut(strings.TrimPrefix(line, "env:"), "=")

			if ok {
				dump.env[key] = value
			}
		}
	}

	return dump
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
