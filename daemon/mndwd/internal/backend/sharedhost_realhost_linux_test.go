//go:build realhost && linux

package backend

import (
	"bytes"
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
	goruntime "runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndw.local/rcisock"

	manifestpkg "mndwd/internal/manifest"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// The rows of this file run the real shared host (the test binary, started as `backend shared-host` and dispatched by
// TestMain to run.SharedMain) with the Go test guest, through the supervisor and the gateway. The fake host of the
// ordinary suite stays where it is: under the tag this file replaces it.

// sharedGuestSelfExit is every test guest's own end: a guest that nobody stopped leaves after this long.
const sharedGuestSelfExit = 120000

var (
	sharedGuestOnce  sync.Once
	sharedGuestBytes []byte
	sharedGuestErr   error
)

// sharedTestGuest builds the test guest once for the test binary and returns its bytes; each plugin gets a copy.
func sharedTestGuest(t *testing.T) []byte {
	t.Helper()

	sharedGuestOnce.Do(func() {
		_, testFile, _, ok := goruntime.Caller(0)

		if !ok {
			sharedGuestErr = errors.New("resolve the backend test source path")

			return
		}

		directory, err := os.MkdirTemp("", "mndw-shared-guest-")
		if err != nil {
			sharedGuestErr = err

			return
		}

		defer os.RemoveAll(directory)

		output := filepath.Join(directory, "guest")
		build := exec.Command("go", "build", "-o", output, "./internal/pluginhost/guest/testguest")
		build.Dir = filepath.Clean(filepath.Join(filepath.Dir(testFile), "..", ".."))

		if combined, buildErr := build.CombinedOutput(); buildErr != nil {
			sharedGuestErr = fmt.Errorf("build the test guest: %v\n%s", buildErr, combined)

			return
		}

		sharedGuestBytes, sharedGuestErr = os.ReadFile(output)
	})

	if sharedGuestErr != nil {
		t.Fatal(sharedGuestErr)
	}

	return sharedGuestBytes
}

// lockedBuffer is the shared host's stderr in tests: the daemon writes to it from its own goroutine.
type lockedBuffer struct {
	mu   sync.Mutex
	data bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()

	defer b.mu.Unlock()

	return b.data.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()

	defer b.mu.Unlock()

	return b.data.String()
}

// sharedPluginSpec describes one framed plugin that runs under the shared host.
type sharedPluginSpec struct {
	name string
	// script is the test guest's behavior. eventFile, pidFile and exitAfterMs are filled in unless the spec has them.
	script       map[string]any
	capabilities []string
	hostServices map[string]int
}

// sharedPlugin is an installed plugin: where its test guest writes.
type sharedPlugin struct {
	spec       sharedPluginSpec
	eventsPath string
	pidPath    string
}

type sharedFixture struct {
	t              *testing.T
	root           string
	runtimeRoot    string
	runtime        *Runtime
	registry       *registry.Registry
	store          *state.Store
	userDir        string
	stderr         *lockedBuffer
	hostExecutable string
	plugins        map[string]*sharedPlugin
	mux            *http.ServeMux
	front          *httptest.Server

	mu      sync.Mutex
	tracked []int
}

// newSharedFixture builds a runtime over the real shared host: the test binary as the host executable, framed plugins
// on the shared host, short stop, reap and readiness times.
func newSharedFixture(t *testing.T) *sharedFixture {
	t.Helper()

	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	return newSharedFixtureWith(t, self)
}

func newSharedFixtureWith(t *testing.T, hostExecutable string) *sharedFixture {
	t.Helper()

	root := shortUnixSocketDir(t)
	userDir := filepath.Join(root, "plugins")

	store, err := state.Open(filepath.Join(root, "state.json"))
	if err != nil {
		t.Fatal(err)
	}

	fixture := &sharedFixture{
		t:           t,
		root:        root,
		runtimeRoot: filepath.Join(root, "rt"),
		store:       store,
		userDir:     userDir,
		stderr:      &lockedBuffer{},
		plugins:     map[string]*sharedPlugin{},
	}

	fixture.registry = registry.NewWithLogger(store, userDir, "", backendTestLogger())
	fixture.hostExecutable = hostExecutable
	fixture.runtime = NewRuntime(sharedRuntimeConfig(root, hostExecutable, fixture.stderr))

	t.Cleanup(func() {
		fixture.killTracked()

		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)

		defer cancel()

		if err := fixture.runtime.Shutdown(ctx); err != nil {
			t.Errorf("shut down the shared-host runtime: %v", err)
		}

		fixture.killTracked()
	})

	fixture.mux = http.NewServeMux()

	NewGateway(GatewayConfig{MaxRequestBytes: 1 << 20, ServiceHTTPTimeout: 10 * time.Second}, fixture.registry, nil, fixture.runtime, backendTestLogger()).Register(fixture.mux)

	fixture.front = httptest.NewServer(fixture.mux)

	t.Cleanup(fixture.front.Close)

	return fixture
}

// sharedRuntimeConfig is the runtime of the rows: the given executable as the host, framed plugins on the shared host,
// short stop, reap and readiness times. root holds the runtime directory, the data directory and the plugins.
func sharedRuntimeConfig(root, hostExecutable string, hostStderr io.Writer) RuntimeConfig {
	return RuntimeConfig{
		RuntimeRoot:    filepath.Join(root, "rt"),
		PluginDataRoot: filepath.Join(root, "data"),
		HostExecutable: hostExecutable,
		SharedHost:     true,
		Limits:         Limits{MaxConcurrentExecTotal: 2, MaxConcurrentExecPerPlugin: 2, MaxSupervisedServices: 8},
		Supervisor: SupervisorConfig{
			ReadinessTimeout: 10 * time.Second,
			StopTimeout:      2 * time.Second,
			FinalReapTimeout: 2 * time.Second,
			HostStderr:       hostStderr,
			Logger:           backendTestLogger(),
		},
	}
}

// restartDaemon builds a new runtime over the same directories, as a restarted daemon does: its start recovers what
// the old one left. The fixture's gateway keeps the first runtime, so no row may use the gateway after a restart.
func (f *sharedFixture) restartDaemon() {
	f.t.Helper()

	f.runtime = NewRuntime(sharedRuntimeConfig(f.root, f.hostExecutable, f.stderr))
}

// track remembers a pid that the test may have to kill at its end. A pid that is not above 1 is a test failure: it
// would reach kill(0) or kill(1).
func (f *sharedFixture) track(pid int) {
	f.t.Helper()

	if pid <= 1 {
		f.t.Fatalf("refusing to track pid %d", pid)
	}

	f.mu.Lock()

	defer f.mu.Unlock()

	f.tracked = append(f.tracked, pid)
}

// killTracked sends KILL to every tracked pid that is still there. KILL works on a stopped process, so no CONT is sent.
func (f *sharedFixture) killTracked() {
	f.mu.Lock()

	pids := append([]int(nil), f.tracked...)

	f.mu.Unlock()

	for _, pid := range pids {
		if pid > 1 && !testPIDExited(pid) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	}
}

// install writes the plugin's directory (the test guest's copy, its script, the state entry) and returns it.
func (f *sharedFixture) install(spec sharedPluginSpec) *sharedPlugin {
	f.t.Helper()

	dir := filepath.Join(f.userDir, spec.name)
	plugin := &sharedPlugin{
		spec:       spec,
		eventsPath: filepath.Join(f.root, spec.name+"-events.jsonl"),
		pidPath:    filepath.Join(f.root, spec.name+"-guest.pid"),
	}

	scriptPath := f.writeScript(plugin, spec.script, "")

	if err := os.MkdirAll(filepath.Join(dir, "backend"), 0o700); err != nil {
		f.t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(dir, "backend", "guest"), sharedTestGuest(f.t), 0o755); err != nil {
		f.t.Fatal(err)
	}

	manifestBytes := f.manifestFor(spec, scriptPath, "1.0.0")

	if err := f.store.Mutate(func(current *state.State) error {
		current.Plugins[spec.name] = &state.Plugin{
			Name: spec.name, Source: state.SourceUpload, Version: "1.0.0", Type: "page", Label: spec.name,
			Approval: state.ApprovalApproved, Enabled: true, Manifest: manifestBytes,
		}

		return nil
	}); err != nil {
		f.t.Fatal(err)
	}

	f.plugins[spec.name] = plugin

	return plugin
}

// writeScript writes the test guest's script for a plugin, with the files it writes filled in unless the spec has them.
// A suffix gives another file, for an update that changes the manifest's argument.
func (f *sharedFixture) writeScript(plugin *sharedPlugin, extra map[string]any, suffix string) string {
	f.t.Helper()

	script := map[string]any{"eventFile": plugin.eventsPath, "pidFile": plugin.pidPath, "exitAfterMs": sharedGuestSelfExit}

	for key, value := range extra {
		script[key] = value
	}

	encoded, err := json.Marshal(script)
	if err != nil {
		f.t.Fatal(err)
	}

	scriptPath := filepath.Join(f.root, plugin.spec.name+"-guest"+suffix+".json")

	if err := os.WriteFile(scriptPath, encoded, 0o600); err != nil {
		f.t.Fatal(err)
	}

	return scriptPath
}

// manifestFor builds and validates the manifest of a framed plugin whose guest takes the script.
func (f *sharedFixture) manifestFor(spec sharedPluginSpec, scriptPath, version string) []byte {
	f.t.Helper()

	hostServices := spec.hostServices

	if hostServices == nil {
		hostServices = map[string]int{"process": 1, "storage": 1}
	}

	manifest := map[string]any{
		"manifestVersion": 1, "name": spec.name, "version": version, "type": "page", "label": spec.name,
		"entry": "index.js", "route": "/" + spec.name,
		"backend": map[string]any{
			"kind": "service", "protocolVersion": 1, "runtime": "native-guest", "hostApi": 1,
			"hostServices": hostServices, "command": "backend/guest", "args": []string{scriptPath},
			"routes": []map[string]any{
				{"id": "state", "transport": "http", "method": "GET", "path": "state", "access": "public"},
				{"id": "ws", "transport": "websocket", "path": "ws"},
			},
		},
	}

	if len(spec.capabilities) > 0 {
		manifest["capabilities"] = spec.capabilities
	}

	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		f.t.Fatal(err)
	}

	if _, err := manifestpkg.Validate(manifestBytes); err != nil {
		f.t.Fatalf("validate the manifest of %s: %v", spec.name, err)
	}

	return manifestBytes
}

// update gives a plugin another script file and a new version: the manifest differs, so Reconcile restarts it.
func (f *sharedFixture) update(name string) {
	f.t.Helper()

	plugin := f.plugins[name]
	scriptPath := f.writeScript(plugin, plugin.spec.script, "-v2")
	manifestBytes := f.manifestFor(plugin.spec, scriptPath, "1.0.1")

	if err := f.store.Mutate(func(current *state.State) error {
		current.Plugins[name].Version = "1.0.1"
		current.Plugins[name].Manifest = manifestBytes

		return nil
	}); err != nil {
		f.t.Fatal(err)
	}
}

// setEnabled flips the plugin's enabled flag in the state.
func (f *sharedFixture) setEnabled(name string, enabled bool) {
	f.t.Helper()

	if err := f.store.Mutate(func(current *state.State) error {
		current.Plugins[name].Enabled = enabled

		return nil
	}); err != nil {
		f.t.Fatal(err)
	}
}

// desired resolves the named installed plugins, in the given order.
func (f *sharedFixture) desired(names ...string) []*registry.Plugin {
	f.t.Helper()

	var plugins []*registry.Plugin

	for _, name := range names {
		resolved, ok := f.registry.Resolve(name)

		if !ok {
			f.t.Fatalf("plugin %s did not resolve", name)
		}

		plugins = append(plugins, resolved)
	}

	return plugins
}

// start reconciles the named plugins and waits until each is ready.
func (f *sharedFixture) start(names ...string) {
	f.t.Helper()

	f.runtime.Reconcile(context.Background(), f.desired(names...))

	for _, name := range names {
		waitForServiceState(f.t, f.runtime, name, StateReady, 15*time.Second)
	}
}

// hostPID is the shared host's pid, from its lease.
func (f *sharedFixture) hostPID() int {
	f.t.Helper()

	lease, err := ReadServiceLease(filepath.Join(f.runtimeRoot, sharedHostRuntimeDir, "service.lease"))
	if err != nil {
		f.t.Fatalf("read the shared host's lease: %v", err)
	}

	if lease.PID <= 1 {
		f.t.Fatalf("the shared host's lease names pid %d", lease.PID)
	}

	return lease.PID
}

// guestPID is the guest's pid from its own pid file, which it writes before it speaks.
func (f *sharedFixture) guestPID(name string) int {
	f.t.Helper()

	return readPIDFile(f.t, f.plugins[name].pidPath)
}

func readPIDFile(t *testing.T, path string) int {
	t.Helper()

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read pid file %s: %v", path, err)
	}

	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 1 {
		t.Fatalf("pid file %s holds %q", path, data)
	}

	return pid
}

// processParent returns the parent pid of a live process, from /proc.
func processParent(t *testing.T, pid int) int {
	t.Helper()

	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		t.Fatalf("read the stat of process %d: %v", pid, err)
	}

	text := string(data)
	fields := strings.Fields(text[strings.LastIndexByte(text, ')')+1:])

	if len(fields) < 2 {
		t.Fatalf("stat of process %d is %q", pid, text)
	}

	parent, err := strconv.Atoi(fields[1])
	if err != nil {
		t.Fatalf("parent of process %d: %v", pid, err)
	}

	return parent
}

// testBinaryProcesses lists the live processes that run this test binary, with their arguments (after the program).
func testBinaryProcesses(t *testing.T) map[int][]string {
	t.Helper()

	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	entries, err := os.ReadDir("/proc")
	if err != nil {
		t.Fatal(err)
	}

	found := map[int][]string{}

	for _, entry := range entries {
		pid, convErr := strconv.Atoi(entry.Name())

		if convErr != nil {
			continue
		}

		target, linkErr := os.Readlink("/proc/" + entry.Name() + "/exe")

		if linkErr != nil || target != self {
			continue
		}

		raw, readErr := os.ReadFile("/proc/" + entry.Name() + "/cmdline")

		if readErr != nil {
			continue
		}

		arguments := strings.Split(strings.TrimRight(string(raw), "\x00"), "\x00")

		if len(arguments) > 0 {
			found[pid] = arguments[1:]
		}
	}

	return found
}

func TestSharedHostRunsOneProcessForThreeGuests(t *testing.T) {
	fixture := newSharedFixture(t)

	for _, name := range []string{"alpha", "beta", "gamma"} {
		fixture.install(sharedPluginSpec{name: name})
	}

	fixture.start("alpha", "beta", "gamma")

	hostPID := fixture.hostPID()

	fixture.track(hostPID)

	guests := map[int]string{}

	for _, name := range []string{"alpha", "beta", "gamma"} {
		pid := fixture.guestPID(name)

		fixture.track(pid)

		guests[pid] = name

		if parent := processParent(t, pid); parent != hostPID {
			t.Errorf("guest %s (pid %d) has parent %d, want the shared host %d", name, pid, parent, hostPID)
		}

		if got := servicePID(fixture.runtime.supervisor, name); got != pid {
			t.Errorf("the supervisor holds pid %d for %s, the guest wrote %d", got, name, pid)
		}
	}

	if len(guests) != 3 {
		t.Fatalf("the three guests have pids %v, want three different ones", guests)
	}

	processes := testBinaryProcesses(t)

	for pid, arguments := range processes {
		if len(arguments) >= 2 && arguments[0] == "backend" && arguments[1] == "host" {
			t.Errorf("process %d runs `backend host` %q, want no single-plugin host", pid, arguments)
		}
	}

	sharedHosts := 0

	for pid, arguments := range processes {
		if len(arguments) >= 2 && arguments[0] == "backend" && arguments[1] == "shared-host" {
			sharedHosts++

			if pid != hostPID {
				t.Errorf("shared host process %d is not the leased one %d", pid, hostPID)
			}
		}
	}

	if sharedHosts != 1 {
		t.Errorf("%d shared host processes, want one", sharedHosts)
	}

	entries, err := os.ReadDir("/proc")
	if err != nil {
		t.Fatal(err)
	}

	children := 0

	for _, entry := range entries {
		pid, convErr := strconv.Atoi(entry.Name())

		if convErr != nil || pid <= 1 {
			continue
		}

		data, readErr := os.ReadFile("/proc/" + entry.Name() + "/stat")

		if readErr != nil {
			continue
		}

		text := string(data)
		fields := strings.Fields(text[strings.LastIndexByte(text, ')')+1:])

		if len(fields) >= 2 && fields[1] == strconv.Itoa(hostPID) {
			children++

			if _, isGuest := guests[pid]; !isGuest {
				t.Errorf("the shared host has a child %d that is none of the guests", pid)
			}
		}
	}

	if children != 3 {
		t.Errorf("the shared host has %d children, want its three guests", children)
	}
}

// servicePID is the pid of a plugin's service process in the supervisor, 0 when it has none.
func servicePID(supervisor *Supervisor, pluginID string) int {
	supervisor.mu.Lock()

	defer supervisor.unlock()

	record := supervisor.serviceRecordLocked(pluginID)

	if record == nil || record.service.process() == nil || record.service.process().handle == nil {
		return 0
	}

	return record.service.process().handle.Pid()
}

// readSharedEvents reads a test guest's event file, one JSON object per line. A missing file is no events.
func readSharedEvents(t *testing.T, path string) []map[string]any {
	t.Helper()

	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		t.Fatalf("read events %s: %v", path, err)
	}

	var events []map[string]any

	for _, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}

		var event map[string]any

		if err := json.Unmarshal([]byte(line), &event); err != nil {
			continue
		}

		events = append(events, event)
	}

	return events
}

// waitForSharedEvent polls a guest's events until one matches and returns the last matching event.
func waitForSharedEvent(t *testing.T, path string, match func(map[string]any) bool, timeout time.Duration) map[string]any {
	t.Helper()

	deadline := time.Now().Add(timeout)

	for {
		var found map[string]any

		for _, event := range readSharedEvents(t, path) {
			if match(event) {
				found = event
			}
		}

		if found != nil {
			return found
		}

		if time.Now().After(deadline) {
			t.Fatalf("no matching event in %s within %s: %v", path, timeout, readSharedEvents(t, path))
		}

		time.Sleep(10 * time.Millisecond)
	}
}

func eventOfType(kind string) func(map[string]any) bool {
	return func(event map[string]any) bool { return event["type"] == kind }
}

// processStartPID is the pid a guest's process.start event recorded, checked to be above 1.
func processStartPID(t *testing.T, event map[string]any) int {
	t.Helper()

	pid, ok := event["pid"].(float64)

	if !ok || pid <= 1 {
		t.Fatalf("process.start event has pid %v", event["pid"])
	}

	return int(pid)
}

// waitForSharedStatus polls the plugin's runtime status until the condition holds.
func waitForSharedStatus(t *testing.T, runtime *Runtime, pluginID string, condition func(RuntimeStatus) bool, timeout time.Duration) RuntimeStatus {
	t.Helper()

	deadline := time.Now().Add(timeout)

	for {
		status := runtime.Status(pluginID)

		if condition(status) {
			return status
		}

		if time.Now().After(deadline) {
			t.Fatalf("%s status did not match within %s: %+v", pluginID, timeout, status)
		}

		time.Sleep(5 * time.Millisecond)
	}
}

// awaitSharedProcessGone waits until the process is gone or a zombie.
func awaitSharedProcessGone(t *testing.T, pid int, timeout time.Duration) {
	t.Helper()

	if pid <= 1 {
		t.Fatalf("refusing to wait for pid %d", pid)
	}

	deadline := time.Now().Add(timeout)

	for !testPIDExited(pid) {
		if time.Now().After(deadline) {
			t.Fatalf("process %d is still there after %s", pid, timeout)
		}

		time.Sleep(5 * time.Millisecond)
	}
}

// killSharedProcess sends KILL to a pid that was checked to be above 1.
func killSharedProcess(t *testing.T, pid int) {
	t.Helper()

	if pid <= 1 {
		t.Fatalf("refusing to kill pid %d", pid)
	}

	if err := syscall.Kill(pid, syscall.SIGKILL); err != nil {
		t.Fatalf("kill %d: %v", pid, err)
	}
}

// get asks the plugin's state route through the gateway.
func (f *sharedFixture) get(name string) (int, string) {
	f.t.Helper()

	client := &http.Client{Timeout: 10 * time.Second}

	response, err := client.Get(f.front.URL + "/api/plugins/" + name + "/state")
	if err != nil {
		f.t.Fatalf("GET %s state: %v", name, err)
	}

	defer response.Body.Close()

	var body bytes.Buffer

	_, _ = body.ReadFrom(response.Body)

	return response.StatusCode, body.String()
}

// sharedRun is a browser's WebSocket connection to a plugin, with the process its guest started for it.
type sharedRun struct {
	conn    *websocket.Conn
	ended   chan error
	process int
}

// open reports whether the connection is still up.
func (r *sharedRun) open() bool {
	select {
	case <-r.ended:
		return false
	default:
		return true
	}
}

// openRun dials the plugin's WebSocket route through the gateway and waits until its guest has started the
// connection's process (the plugin's script has startProcessOnWs).
func (f *sharedFixture) openRun(name string) *sharedRun {
	f.t.Helper()

	ctx, cancel := context.WithCancel(context.Background())

	f.t.Cleanup(cancel)

	startedBefore := len(f.processStarts(name))

	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(f.front.URL, "http")+"/ws/plugins/"+name+"/ws", nil)
	if err != nil {
		f.t.Fatalf("dial %s: %v", name, err)
	}

	run := &sharedRun{conn: conn, ended: make(chan error, 1)}

	f.t.Cleanup(func() { _ = conn.CloseNow() })

	go func() {
		for {
			if _, _, err := conn.Read(ctx); err != nil {
				run.ended <- err

				return
			}
		}
	}()

	deadline := time.Now().Add(10 * time.Second)

	for len(f.processStarts(name)) <= startedBefore {
		if time.Now().After(deadline) {
			f.t.Fatalf("%s did not start a process for the connection", name)
		}

		time.Sleep(10 * time.Millisecond)
	}

	starts := f.processStarts(name)
	run.process = processStartPID(f.t, starts[len(starts)-1])

	f.track(run.process)

	return run
}

// processStarts lists the guest's process.start events.
func (f *sharedFixture) processStarts(name string) []map[string]any {
	f.t.Helper()

	var starts []map[string]any

	for _, event := range readSharedEvents(f.t, f.plugins[name].eventsPath) {
		if event["type"] == "process.start" {
			starts = append(starts, event)
		}
	}

	return starts
}

// runScript is a plugin script whose guest starts a long process for every WebSocket connection.
func runScript() map[string]any {
	return map[string]any{"startProcessOnWs": true, "processPath": "sh", "processCommand": "exec sleep 60"}
}

func TestSharedHostDeathRestartsEveryPluginOnce(t *testing.T) {
	fixture := newSharedFixture(t)
	trace := map[string]any{"startProcess": true, "processPath": "sh", "processCommand": "exec sleep 60"}

	for _, name := range []string{"alpha", "beta"} {
		fixture.install(sharedPluginSpec{name: name, script: trace, capabilities: []string{"exec:*"}})
	}

	fixture.install(sharedPluginSpec{name: "gamma"})
	fixture.start("alpha", "beta", "gamma")

	oldHost := fixture.hostPID()

	fixture.track(oldHost)

	var processes []int

	for _, name := range []string{"alpha", "beta", "gamma"} {
		pid := fixture.guestPID(name)

		fixture.track(pid)

		processes = append(processes, pid)
	}

	for _, name := range []string{"alpha", "beta"} {
		start := waitForSharedEvent(t, fixture.plugins[name].eventsPath, eventOfType("process.start"), 5*time.Second)
		child := processStartPID(t, start)

		fixture.track(child)

		processes = append(processes, child)
	}

	killSharedProcess(t, oldHost)

	for _, pid := range processes {
		awaitSharedProcessGone(t, pid, 5*time.Second)
	}

	for _, name := range []string{"alpha", "beta", "gamma"} {
		status := waitForSharedStatus(t, fixture.runtime, name, func(status RuntimeStatus) bool {
			return status.ConsecutiveFailures == 1 && status.LastExit == "exited"
		}, 5*time.Second)

		if !strings.Contains(status.LastError, "shared host exited") {
			t.Errorf("%s last error = %q, want the shared host's exit", name, status.LastError)
		}
	}

	for _, name := range []string{"alpha", "beta", "gamma"} {
		waitForServiceState(t, fixture.runtime, name, StateReady, 15*time.Second)
	}

	newHost := fixture.hostPID()

	fixture.track(newHost)

	if newHost == oldHost {
		t.Fatalf("the shared host pid stayed %d after its death", oldHost)
	}

	// A second restart would show as a second failure or another host pid.
	time.Sleep(300 * time.Millisecond)

	if got := fixture.hostPID(); got != newHost {
		t.Errorf("the shared host pid moved from %d to %d: more than one restart", newHost, got)
	}

	for _, name := range []string{"alpha", "beta", "gamma"} {
		if status := fixture.runtime.Status(name); status.State != StateReady || status.ConsecutiveFailures != 1 {
			t.Errorf("%s status = %+v, want ready after exactly one failure", name, status)
		}
	}
}

func TestSharedGuestDeathLeavesOtherTenantsRunning(t *testing.T) {
	fixture := newSharedFixture(t)
	names := []string{"alpha", "beta", "gamma"}

	for _, name := range names {
		fixture.install(sharedPluginSpec{name: name, script: runScript(), capabilities: []string{"exec:*"}})
	}

	fixture.start(names...)

	host := fixture.hostPID()

	fixture.track(host)

	runs := map[string]*sharedRun{}
	guests := map[string]int{}

	for _, name := range names {
		guests[name] = fixture.guestPID(name)

		fixture.track(guests[name])

		runs[name] = fixture.openRun(name)
	}

	killSharedProcess(t, guests["alpha"])

	waitForServiceReplaced(t, fixture.runtime, "alpha", guests["alpha"], 10*time.Second)

	if status := fixture.runtime.Status("alpha"); status.ConsecutiveFailures != 1 {
		t.Errorf("alpha failures = %d, want 1", status.ConsecutiveFailures)
	}

	for _, name := range []string{"beta", "gamma"} {
		if got := servicePID(fixture.runtime.supervisor, name); got != guests[name] {
			t.Errorf("%s guest pid = %d, want unchanged %d", name, got, guests[name])
		}

		if status := fixture.runtime.Status(name); status.State != StateReady || status.ConsecutiveFailures != 0 {
			t.Errorf("%s status = %+v, want ready with no failure", name, status)
		}

		if !runs[name].open() {
			t.Errorf("%s lost its WebSocket connection", name)
		}

		if testPIDExited(runs[name].process) {
			t.Errorf("%s's run (pid %d) is gone", name, runs[name].process)
		}
	}

	if got := fixture.hostPID(); got != host {
		t.Errorf("the shared host pid is %d, want %d", got, host)
	}
}

// waitForServiceReplaced waits until the plugin is ready under a pid other than oldPID.
func waitForServiceReplaced(t *testing.T, runtime *Runtime, pluginID string, oldPID int, timeout time.Duration) {
	t.Helper()

	deadline := time.Now().Add(timeout)

	for {
		pid := servicePID(runtime.supervisor, pluginID)

		if runtime.Status(pluginID).State == StateReady && pid != 0 && pid != oldPID {
			return
		}

		if time.Now().After(deadline) {
			t.Fatalf("%s was not replaced: %+v pid %d, old pid %d", pluginID, runtime.Status(pluginID), pid, oldPID)
		}

		time.Sleep(20 * time.Millisecond)
	}
}

func TestDisableUpdateRemoveBesideARunningTrace(t *testing.T) {
	fixture := newSharedFixture(t)

	fixture.install(sharedPluginSpec{name: "runner", script: runScript(), capabilities: []string{"exec:*"}})

	for _, name := range []string{"one", "two", "three"} {
		fixture.install(sharedPluginSpec{name: name})
	}

	fixture.start("runner", "one", "two", "three")

	host := fixture.hostPID()

	fixture.track(host)

	runnerGuest := fixture.guestPID("runner")

	fixture.track(runnerGuest)

	run := fixture.openRun("runner")

	intact := func(step string) {
		t.Helper()

		if got := fixture.hostPID(); got != host {
			t.Fatalf("after %s the shared host pid is %d, want %d", step, got, host)
		}

		if got := servicePID(fixture.runtime.supervisor, "runner"); got != runnerGuest {
			t.Fatalf("after %s the runner's guest pid is %d, want %d", step, got, runnerGuest)
		}

		if !run.open() {
			t.Fatalf("after %s the runner's connection is closed", step)
		}

		if testPIDExited(run.process) {
			t.Fatalf("after %s the runner's run (pid %d) is gone", step, run.process)
		}

		if status := fixture.runtime.Status("runner"); status.State != StateReady || status.ConsecutiveFailures != 0 {
			t.Fatalf("after %s the runner's status is %+v", step, status)
		}
	}

	waitForPluginStopped := func(name string) {
		t.Helper()

		deadline := time.Now().Add(10 * time.Second)

		for servicePID(fixture.runtime.supervisor, name) != 0 {
			if time.Now().After(deadline) {
				t.Fatalf("%s still has a guest", name)
			}

			time.Sleep(10 * time.Millisecond)
		}
	}

	fixture.setEnabled("one", false)
	fixture.runtime.Reconcile(context.Background(), fixture.desired("runner", "one", "two", "three"))
	waitForPluginStopped("one")
	intact("the disable of one")

	// Removed: the plugin is no longer in the desired set.
	fixture.runtime.Reconcile(context.Background(), fixture.desired("runner", "one", "two"))
	waitForPluginStopped("three")
	intact("the removal of three")

	// two is the only plugin beside the runner now, and its update must not take the host down.
	twoGuest := servicePID(fixture.runtime.supervisor, "two")

	fixture.update("two")
	fixture.runtime.Reconcile(context.Background(), fixture.desired("runner", "one", "two"))
	waitForServiceReplaced(t, fixture.runtime, "two", twoGuest, 10*time.Second)
	intact("the update of two")
}

// fakeRCISocket is a plugin's persistent RCI session socket. It answers every request with a body that names the
// plugin from the hello it received, so a tenant that dialed another plugin's socket shows.
type fakeRCISocket struct {
	mu          sync.Mutex
	hellos      []string
	connections []net.Conn
	wg          sync.WaitGroup
}

// listenFakeRCI binds the socket at the plugin's RCI session path. The daemon never removes that socket (it belongs
// to its own reconciler), so it can be bound before the plugin starts, which keeps the guest's call at start from
// racing the server.
func (f *sharedFixture) listenFakeRCI(name string) *fakeRCISocket {
	f.t.Helper()

	paths, err := NewRuntimePaths(f.runtimeRoot, name)
	if err != nil {
		f.t.Fatal(err)
	}

	if err := paths.Ensure(); err != nil {
		f.t.Fatal(err)
	}

	listener, err := net.Listen("unix", paths.RCISessionSocket)
	if err != nil {
		f.t.Fatalf("listen on %s: %v", paths.RCISessionSocket, err)
	}

	server := &fakeRCISocket{}

	go func() {
		for {
			connection, acceptErr := listener.Accept()

			if acceptErr != nil {
				return
			}

			server.mu.Lock()

			server.connections = append(server.connections, connection)

			server.mu.Unlock()

			server.wg.Add(1)

			go server.serve(connection)
		}
	}()

	f.t.Cleanup(func() {
		_ = listener.Close()

		// The tenant's client keeps its connection open until the plugin stops, which is after this cleanup.
		server.mu.Lock()

		for _, connection := range server.connections {
			_ = connection.Close()
		}

		server.mu.Unlock()

		server.wg.Wait()
	})

	return server
}

func (s *fakeRCISocket) serve(connection net.Conn) {
	defer s.wg.Done()

	defer connection.Close()

	reader := rcisock.NewReader[rcisock.RequestFrame](connection, 64<<10)
	hello, err := reader.Next()

	if err != nil || hello.Hello == nil {
		return
	}

	plugin := hello.Hello.PluginID

	s.mu.Lock()

	s.hellos = append(s.hellos, plugin)

	s.mu.Unlock()

	if rcisock.WriteFrame(connection, rcisock.ResponseFrame{Hello: &rcisock.ServerHello{Proto: rcisock.ProtocolVersion, OK: true}}) != nil {
		return
	}

	for {
		request, readErr := reader.Next()

		if readErr != nil {
			return
		}

		id := request.ID
		response := rcisock.ResponseFrame{ID: &id}

		if request.Op == "targets" {
			response.Targets = []rcisock.Target{{Identity: "router", Name: "router of " + plugin, MAC: "aa:bb:cc:dd:ee:ff"}}
		} else {
			response.Status = 200
			response.Body = []byte(`{"servedFor":"` + plugin + `"}`)
		}

		if rcisock.WriteFrame(connection, response) != nil {
			return
		}
	}
}

func (s *fakeRCISocket) helloPlugins() []string {
	s.mu.Lock()

	defer s.mu.Unlock()

	return append([]string(nil), s.hellos...)
}

func TestTenantsKeepTheirStorageRCIAndExecList(t *testing.T) {
	const rounds = 20

	fixture := newSharedFixture(t)
	names := []string{"alpha", "beta"}
	execLists := map[string]string{"alpha": "exec:sh", "beta": "exec:true"}
	sockets := map[string]*fakeRCISocket{}

	for _, name := range names {
		sockets[name] = fixture.listenFakeRCI(name)

		var calls []map[string]any

		// The same document name in both plugins, with contents that name their writer.
		for round := range rounds {
			content := fmt.Sprintf("%s-%d", name, round)

			calls = append(calls,
				map[string]any{"op": "storage.put", "name": "doc", "payload": content},
				map[string]any{"op": "storage.get", "name": "doc"},
			)
		}

		fixture.install(sharedPluginSpec{
			name: name,
			script: map[string]any{
				"storageCalls": calls, "rciCalls": true,
				"startProcess": true, "processPath": "sh", "processCommand": "exit 0", "expectProcessError": true,
			},
			capabilities: []string{execLists[name], "persistent-rci-session:read"},
			hostServices: map[string]int{"process": 1, "storage": 1, "rci": 1},
		})
	}

	// A third tenant declares the rci service but holds no persistent-rci-session grant, so the daemon gives it no
	// socket path. It asks at start like the others, and must get not_permitted: a tenant built with another
	// plugin's socket path (spec 3.7, "a value built with another plugin's paths") would reach a granted one.
	fixture.install(sharedPluginSpec{
		name:         "gamma",
		script:       map[string]any{"rciCalls": true},
		hostServices: map[string]int{"rci": 1},
	})

	// All three tenants load in one reconcile, so their calls overlap.
	fixture.start("alpha", "beta", "gamma")

	for _, name := range names {
		events := fixture.plugins[name].eventsPath

		waitForSharedEvent(t, events, func(event map[string]any) bool {
			return event["type"] == "storage.result" && event["op"] == "storage.get" && event["payload"] == fmt.Sprintf("%s-%d", name, rounds-1)
		}, 10*time.Second)

		for _, event := range readSharedEvents(t, events) {
			switch event["type"] {
			case "storage.result":
				if event["frameType"] != "ok" {
					t.Errorf("%s storage call failed: %v", name, event)
				}

				if event["op"] == "storage.get" && !strings.HasPrefix(fmt.Sprint(event["payload"]), name+"-") {
					t.Errorf("%s read %q from its storage, want a document of its own", name, event["payload"])
				}
			case "rci.result":
				text := fmt.Sprint(event["payload"])

				if event["frameType"] != "ok" || !strings.Contains(text, name) || strings.Contains(text, other(names, name)) {
					t.Errorf("%s got the RCI answer %v, want one for itself", name, event)
				}
			}
		}

		sawRequest := false

		for _, event := range readSharedEvents(t, events) {
			if event["type"] == "rci.result" && strings.Contains(fmt.Sprint(event["payload"]), `"servedFor":"`+name+`"`) {
				sawRequest = true
			}
		}

		if !sawRequest {
			t.Errorf("%s never got a request answer from its own socket: %v", name, readSharedEvents(t, events))
		}

		if got := sockets[name].helloPlugins(); len(got) == 0 || slices.ContainsFunc(got, func(plugin string) bool { return plugin != name }) {
			t.Errorf("the socket of %s saw hellos from %v", name, got)
		}

		// On disk: the document is under the plugin's own data directory.
		data, err := os.ReadFile(filepath.Join(fixture.root, "data", name, "doc"))
		if err != nil || string(data) != fmt.Sprintf("%s-%d", name, rounds-1) {
			t.Errorf("%s's document on disk is %q (%v)", name, data, err)
		}
	}

	ungranted := fixture.plugins["gamma"].eventsPath

	// Two answers: the targets call and the request.
	for deadline := time.Now().Add(10 * time.Second); countRCIResults(readSharedEvents(t, ungranted)) < 2; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("gamma got fewer than two RCI answers: %v", readSharedEvents(t, ungranted))
		}
	}

	for _, event := range readSharedEvents(t, ungranted) {
		if event["type"] == "rci.result" && (event["frameType"] != "err" || event["code"] != "not_permitted") {
			t.Errorf("gamma has no RCI grant and got %v, want not_permitted", event)
		}
	}

	for _, name := range names {
		if slices.Contains(sockets[name].helloPlugins(), "gamma") {
			t.Errorf("the socket of %s saw a hello from gamma, which has no grant", name)
		}
	}

	// The exec list of each plugin judges its own start: sh is on alpha's list and not on beta's.
	alpha := waitForSharedEvent(t, fixture.plugins["alpha"].eventsPath, func(event map[string]any) bool {
		return event["type"] == "process.start" || event["type"] == "process.start.error"
	}, 5*time.Second)

	if alpha["type"] != "process.start" {
		t.Errorf("alpha's start of sh under exec:sh gave %v, want a start", alpha)
	} else {
		fixture.track(processStartPID(t, alpha))
	}

	beta := waitForSharedEvent(t, fixture.plugins["beta"].eventsPath, func(event map[string]any) bool {
		return event["type"] == "process.start" || event["type"] == "process.start.error"
	}, 5*time.Second)

	if beta["type"] != "process.start.error" || beta["code"] != "not_permitted" {
		t.Errorf("beta's start of sh under exec:true gave %v, want not_permitted", beta)
	}
}

func countRCIResults(events []map[string]any) int {
	count := 0

	for _, event := range events {
		if event["type"] == "rci.result" {
			count++
		}
	}

	return count
}

func other(names []string, name string) string {
	for _, candidate := range names {
		if candidate != name {
			return candidate
		}
	}

	return ""
}

// installLua installs a Lua plugin (an own host, beside the shared one) that answers GET /state.
func (f *sharedFixture) installLua(name string) {
	f.t.Helper()

	backendDir := filepath.Join(f.userDir, name, "backend")

	if err := os.MkdirAll(backendDir, 0o700); err != nil {
		f.t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(backendDir, "main.lua"), []byte(luaStateScript), 0o600); err != nil {
		f.t.Fatal(err)
	}

	manifestBytes := []byte(strings.ReplaceAll(luaStateManifest, "luasvc", name))

	if _, err := manifestpkg.Validate(manifestBytes); err != nil {
		f.t.Fatalf("validate the Lua manifest: %v", err)
	}

	if err := f.store.Mutate(func(current *state.State) error {
		current.Plugins[name] = &state.Plugin{
			Name: name, Source: state.SourceUpload, Version: "1.0.0", Type: "page", Label: "Lua",
			Approval: state.ApprovalApproved, Enabled: true, Manifest: manifestBytes,
		}

		return nil
	}); err != nil {
		f.t.Fatal(err)
	}
}

// seedFailures sets the consecutive failures of ready, settled services, as the fake-host tests do, so that one more
// failure reaches the cutoff.
func (f *sharedFixture) seedFailures(names []string, failures int) {
	f.t.Helper()

	supervisor := f.runtime.supervisor
	deadline := time.Now().Add(5 * time.Second)

	for {
		supervisor.mu.Lock()

		settled := true

		for _, name := range names {
			record := supervisor.serviceRecordLocked(name)
			transition := supervisor.transitionRecordLocked(name)

			if record == nil || transition == nil || record.service.status.State != StateReady ||
				transition.transition.operation != OpNone || record.service.process() == nil {
				settled = false
			}
		}

		if settled {
			for _, name := range names {
				supervisor.serviceRecordLocked(name).service.status.ConsecutiveFailures = failures
			}
		}

		supervisor.unlock()

		if settled {
			return
		}

		if time.Now().After(deadline) {
			f.t.Fatalf("the services %v did not settle before the failure seed", names)
		}

		time.Sleep(5 * time.Millisecond)
	}
}

func TestSharedHostCrashLoopTakesNativePluginsToFailed(t *testing.T) {
	fixture := newSharedFixture(t)
	framed := []string{"alpha", "beta", "gamma"}

	for _, name := range framed {
		fixture.install(sharedPluginSpec{name: name})
	}

	fixture.installLua("lua")
	fixture.start("alpha", "beta", "gamma", "lua")

	host := fixture.hostPID()

	fixture.track(host)

	luaPID := servicePID(fixture.runtime.supervisor, "lua")

	if luaPID <= 1 {
		t.Fatalf("the Lua plugin has pid %d", luaPID)
	}

	fixture.track(luaPID)
	fixture.seedFailures(framed, maxConsecutiveFailures-1)

	killSharedProcess(t, host)

	for _, name := range framed {
		status := waitForSharedStatus(t, fixture.runtime, name, func(status RuntimeStatus) bool { return status.State == StateFailed }, 10*time.Second)

		if status.ConsecutiveFailures != maxConsecutiveFailures {
			t.Errorf("%s failures = %d, want the cutoff %d", name, status.ConsecutiveFailures, maxConsecutiveFailures)
		}
	}

	if status := fixture.runtime.Status("lua"); status.State != StateReady || servicePID(fixture.runtime.supervisor, "lua") != luaPID {
		t.Errorf("the Lua plugin is %+v with pid %d, want ready with pid %d", status, servicePID(fixture.runtime.supervisor, "lua"), luaPID)
	}

	// No plugin is left to need a host: none is started again.
	time.Sleep(500 * time.Millisecond)

	for pid, arguments := range testBinaryProcesses(t) {
		if len(arguments) >= 2 && arguments[0] == "backend" && arguments[1] == "shared-host" && !testPIDExited(pid) {
			t.Errorf("a shared host (pid %d) runs after the plugins failed", pid)
		}
	}
}

func TestStopAllUnloadsEveryGuestBeforeSharedHostExits(t *testing.T) {
	fixture := newSharedFixture(t)
	names := []string{"alpha", "beta", "gamma"}

	for _, name := range names {
		fixture.install(sharedPluginSpec{name: name})
	}

	fixture.start(names...)

	host := fixture.hostPID()

	fixture.track(host)

	var leases []string

	for _, name := range names {
		paths, err := NewRuntimePaths(fixture.runtimeRoot, name)
		if err != nil {
			t.Fatal(err)
		}

		leases = append(leases, paths.ServiceLease)
	}

	leases = append(leases, filepath.Join(fixture.runtimeRoot, sharedHostRuntimeDir, "service.lease"))

	shutdowns := func() int {
		count := 0

		for _, name := range names {
			for _, event := range readSharedEvents(t, fixture.plugins[name].eventsPath) {
				if event["type"] == "shutdown" {
					count++

					break
				}
			}
		}

		return count
	}

	// The watcher reads the guests' shutdown events and then looks at the host, so a host that is seen gone with a
	// shutdown still missing, after one more read, left before that guest was told to stop.
	violated := make(chan string, 1)
	watched := make(chan struct{})

	go func() {
		defer close(watched)

		for deadline := time.Now().Add(20 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
			if !testPIDExited(host) {
				continue
			}

			if got := shutdowns(); got != len(names) {
				violated <- fmt.Sprintf("the shared host was gone with %d of %d shutdown events written", got, len(names))
			}

			return
		}

		violated <- "the shared host did not exit"
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)

	defer cancel()

	if err := fixture.runtime.supervisor.StopAll(ctx); err != nil {
		t.Fatalf("StopAll: %v", err)
	}

	if !testPIDExited(host) {
		t.Errorf("StopAll returned while the shared host (pid %d) was still running", host)
	}

	<-watched

	select {
	case message := <-violated:
		t.Error(message)
	default:
	}

	if got := shutdowns(); got != len(names) {
		t.Errorf("%d of %d guests were told to shut down", got, len(names))
	}

	for _, path := range leases {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("lease %s after StopAll: %v, want removed", path, err)
		}
	}
}

func TestTenantAtItsCapBesideAnotherStartingARun(t *testing.T) {
	const cap = 16

	fixture := newSharedFixture(t)

	fixture.install(sharedPluginSpec{
		name: "capped", capabilities: []string{"exec:*"},
		script: map[string]any{"startProcessCount": cap, "requestExtraProcess": true, "processPath": "sh", "processCommand": "exec sleep 60"},
	})
	fixture.install(sharedPluginSpec{
		name: "other", capabilities: []string{"exec:*"},
		script: map[string]any{"startProcess": true, "processPath": "sh", "processCommand": "exec sleep 60"},
	})

	// Both tenants load in one reconcile: the other's start comes while the capped one is asking for its 17th.
	fixture.start("capped", "other")

	trackStarts := func(name string) {
		for _, event := range fixture.processStarts(name) {
			fixture.track(processStartPID(t, event))
		}
	}

	failure := waitForSharedEvent(t, fixture.plugins["capped"].eventsPath, eventOfType("process.start.error"), 10*time.Second)

	trackStarts("capped")

	if failure["code"] != "limit" {
		t.Errorf("the 17th start gave %v, want the limit", failure)
	}

	if started := len(fixture.processStarts("capped")); started != cap {
		t.Errorf("capped started %d processes, want %d", started, cap)
	}

	waitForSharedEvent(t, fixture.plugins["other"].eventsPath, eventOfType("process.start"), 10*time.Second)
	trackStarts("other")

	for _, event := range readSharedEvents(t, fixture.plugins["other"].eventsPath) {
		if event["type"] == "process.start.error" {
			t.Errorf("the other tenant's start failed: %v", event)
		}
	}
}

// sharedDiagnostics is what a tenant's diagnostics route returns that the rows look at.
type sharedDiagnostics struct {
	Memory     map[string]any         `json:"memory"`
	Goroutines int                    `json:"goroutines"`
	Counters   map[string]json.Number `json:"counters"`
	Plugin     json.RawMessage        `json:"plugin"`
}

func (f *sharedFixture) diagnostics(name string) sharedDiagnostics {
	f.t.Helper()

	body, err := f.runtime.supervisor.LiveDiagnostics(context.Background(), name)
	if err != nil {
		f.t.Fatalf("diagnostics of %s: %v", name, err)
	}

	var parsed sharedDiagnostics

	if err := json.Unmarshal(body, &parsed); err != nil {
		f.t.Fatalf("diagnostics of %s are not JSON: %v: %s", name, err, body)
	}

	return parsed
}

// TestDiagnosticsPerPluginUnderSharedHost: each plugin's diagnostics route answers from its own tenant, and asks its
// own guest: the two guests give different plugin sections, and each plugin gets its own answer while the other runs.
// The memory section is the shared process's (the host's buffers are not attributable to one plugin), so the row
// pins only that it is present. The counters are per tenant by construction (one host value each), but no test
// guest mode moves one reliably, so the row pins that every tenant has them at zero.
func TestDiagnosticsPerPluginUnderSharedHost(t *testing.T) {
	fixture := newSharedFixture(t)

	fixture.install(sharedPluginSpec{name: "alpha"})
	fixture.install(sharedPluginSpec{name: "beta", script: map[string]any{"diagnosticsBodyBytes": 40}})
	fixture.install(sharedPluginSpec{name: "gamma", script: map[string]any{"diagnosticsBodyBytes": 7}})
	fixture.start("alpha", "beta", "gamma")

	want := map[string]string{
		"alpha": `{"guest":"ready"}`,
		"beta":  `"` + strings.Repeat("x", 40) + `"`,
		"gamma": `"` + strings.Repeat("x", 7) + `"`,
	}

	for name, plugin := range want {
		diagnostics := fixture.diagnostics(name)

		if string(diagnostics.Plugin) != plugin {
			t.Errorf("%s plugin section = %s, want its own guest's %s", name, diagnostics.Plugin, plugin)
		}

		if diagnostics.Memory == nil || diagnostics.Memory["heap_alloc_bytes"] == nil || diagnostics.Goroutines <= 0 {
			t.Errorf("%s diagnostics have no memory section: %+v", name, diagnostics)
		}

		for _, counter := range []string{"websocket_1013_queue", "websocket_1013_budget", "budget_refused_answers", "log_lines_dropped"} {
			if value, present := diagnostics.Counters[counter]; !present || value.String() != "0" {
				t.Errorf("%s counter %s = %q (present %v), want 0", name, counter, value, present)
			}
		}
	}
}

// TestHungTenantIsKilledWhileOthersRun: one guest is stopped (SIGSTOP) during its run, with a request waiting on it.
// The shared host's liveness check kills it, its plugin restarts, and meanwhile the other two tenants answer, keep their runs and their log
// lines reach their own stderr rings.
func TestHungTenantIsKilledWhileOthersRun(t *testing.T) {
	fixture := newSharedFixture(t)
	names := []string{"hung", "beta", "gamma"}

	fixture.install(sharedPluginSpec{name: "hung", script: runScript(), capabilities: []string{"exec:*"}})

	for _, name := range names[1:] {
		// The first request is held, with a log line, and the second releases both.
		script := runScript()
		script["holdRepliesUntil"] = 1

		fixture.install(sharedPluginSpec{name: name, script: script, capabilities: []string{"exec:*"}})
	}

	fixture.start(names...)

	runs := map[string]*sharedRun{}
	guests := map[string]int{}

	for _, name := range names {
		guests[name] = fixture.guestPID(name)

		fixture.track(guests[name])

		runs[name] = fixture.openRun(name)
	}

	host := fixture.hostPID()

	fixture.track(host)

	// The kill comes first: a stopped guest must never outlive the test.
	hung := guests["hung"]

	t.Cleanup(func() {
		// The host kills and reaps the hung guest itself, so the pid may be gone by now.
		if hung > 1 && !testPIDExited(hung) {
			_ = syscall.Kill(hung, syscall.SIGKILL)
		}
	})

	stoppedAt := time.Now()

	if err := syscall.Kill(hung, syscall.SIGSTOP); err != nil {
		t.Fatalf("stop the guest %d: %v", hung, err)
	}

	// The host watches a guest only while it is owed something, so a request in flight to the hung plugin starts the
	// ping: unanswered for the default 5 s and 10 s, the guest is failed and killed. The request itself ends with the
	// gateway's own timeout.
	go func() {
		client := &http.Client{Timeout: 10 * time.Second}

		if response, err := client.Get(fixture.front.URL + "/api/plugins/hung/state"); err == nil {
			_ = response.Body.Close()
		}
	}()

	for _, name := range names[1:] {
		held := make(chan int, 1)

		go func() {
			status, _ := fixture.get(name)
			held <- status
		}()

		deadline := time.Now().Add(5 * time.Second)

		for !slices.ContainsFunc(fixture.runtime.Status(name).RecentStderr, func(line string) bool { return strings.Contains(line, "holding replies") }) {
			if time.Now().After(deadline) {
				t.Fatalf("%s's log line did not reach its stderr: %q", name, fixture.runtime.Status(name).RecentStderr)
			}

			time.Sleep(10 * time.Millisecond)
		}

		if status, _ := fixture.get(name); status != http.StatusOK {
			t.Errorf("%s answered %d while another tenant hung, want 200", name, status)
		}

		select {
		case status := <-held:
			if status != http.StatusOK {
				t.Errorf("%s's held request answered %d", name, status)
			}
		case <-time.After(5 * time.Second):
			t.Errorf("%s's held request was never answered", name)
		}
	}

	// The hung guest is killed and its plugin restarts, within the bound.
	awaitSharedProcessGone(t, guests["hung"], 20*time.Second-time.Since(stoppedAt))
	waitForServiceReplaced(t, fixture.runtime, "hung", guests["hung"], 25*time.Second-time.Since(stoppedAt))

	if status := fixture.runtime.Status("hung"); status.ConsecutiveFailures != 1 {
		t.Errorf("the hung plugin has %d failures, want 1", status.ConsecutiveFailures)
	}

	for _, name := range names[1:] {
		if got := servicePID(fixture.runtime.supervisor, name); got != guests[name] {
			t.Errorf("%s guest pid = %d, want unchanged %d", name, got, guests[name])
		}

		if !runs[name].open() || testPIDExited(runs[name].process) {
			t.Errorf("%s lost its run", name)
		}
	}

	if got := fixture.hostPID(); got != host {
		t.Errorf("the shared host pid is %d, want %d", got, host)
	}
}

// panicHostWrapper writes the two-line script that starts the test binary as a shared host that panics before its
// hello: the test-only switch lives in realhost_test.go, not in production code.
func panicHostWrapper(t *testing.T, directory string) string {
	t.Helper()

	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(directory, "panic-host.sh")
	script := "#!/bin/sh\n" + sharedHostPanicEnv + "=1 exec " + shellQuoteForTest(self) + " \"$@\"\n"

	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	return path
}

// TestSharedHostPanicReachesDaemonStderr: a shared host that panics ends every load like any host death, and its
// panic is on the daemon's host stderr, not lost, and the plugin's own ring says the host failed to start.
func TestSharedHostPanicReachesDaemonStderr(t *testing.T) {
	directory := shortUnixSocketDir(t)
	fixture := newSharedFixtureWith(t, panicHostWrapper(t, directory))

	fixture.install(sharedPluginSpec{name: "alpha"})
	fixture.runtime.Reconcile(context.Background(), fixture.desired("alpha"))

	// The host dies before its hello, so the load fails in the manager's start step, which writes the reason to the
	// plugin's ring itself, once: the line does not depend on the handle still being attached when the death is seen,
	// and hostGone adds none for a host that never got ready.
	// Every sample is checked, over three failed attempts: each attempt has a fresh ring, and none may hold anything
	// but the one start line (a ring with a `shared host exited` line beside it fails at once, whichever attempt it
	// is), so an attempt that happens to win the race cannot hide one that does not.
	status := waitForSharedStatus(t, fixture.runtime, "alpha", func(status RuntimeStatus) bool {
		for _, line := range status.RecentStderr {
			if !strings.HasPrefix(line, "shared host failed to start: ") {
				t.Fatalf("alpha's ring holds %q, want only the start line: %+v", line, status.RecentStderr)
			}
		}

		if len(status.RecentStderr) > 1 {
			t.Fatalf("alpha's ring holds %d lines, want one: %q", len(status.RecentStderr), status.RecentStderr)
		}

		return status.ConsecutiveFailures >= 3 && strings.Contains(status.LastError, "shared host") &&
			len(status.RecentStderr) == 1
	}, 20*time.Second)

	if status.State == StateReady {
		t.Errorf("alpha is ready under a host that panics: %+v", status)
	}

	deadline := time.Now().Add(5 * time.Second)

	for !strings.Contains(fixture.stderr.String(), "panic: test shared host: panic before hello") {
		if time.Now().After(deadline) {
			t.Fatalf("the host's stderr does not hold the panic: %q", fixture.stderr.String())
		}

		time.Sleep(10 * time.Millisecond)
	}
}

// sharedDaemonHelperEnv gates the helper daemon: the test binary started with it and an exact -test.run is a daemon.
const sharedDaemonHelperEnv = "MNDW_SHARED_DAEMON_HELPER"

func init() {
	sharedDaemonHelperMain = runSharedDaemonHelper
}

// runSharedDaemonHelper is the helper daemon: a Runtime over the plugins that the parent test installed under the
// directory in the environment, with the real shared host. It prints `ready` when every plugin is ready and then
// waits to be killed. It starts a shared host (a different dispatch), never another helper, and ends by itself.
func runSharedDaemonHelper() int {
	root := os.Getenv(sharedDaemonHelperEnv)

	time.AfterFunc(90*time.Second, func() { os.Exit(3) })

	self, err := os.Executable()
	if err != nil {
		return 2
	}

	store, err := state.Open(filepath.Join(root, "state.json"))
	if err != nil {
		return 2
	}

	reg := registry.NewWithLogger(store, filepath.Join(root, "plugins"), "", backendTestLogger())
	runtime := NewRuntime(sharedRuntimeConfig(root, self, io.Discard))

	var plugins []*registry.Plugin

	for _, name := range strings.Split(os.Getenv(sharedDaemonHelperEnv+"_PLUGINS"), ",") {
		resolved, ok := reg.Resolve(name)

		if !ok {
			return 2
		}

		plugins = append(plugins, resolved)
	}

	runtime.Reconcile(context.Background(), plugins)

	deadline := time.Now().Add(30 * time.Second)

	for _, plugin := range plugins {
		for runtime.Status(plugin.Name).State != StateReady {
			if time.Now().After(deadline) {
				return 3
			}

			time.Sleep(10 * time.Millisecond)
		}
	}

	fmt.Println("ready")

	select {}
}

// processesOfSession lists the live (not zombie) processes in a session, from /proc.
// processParentIfAlive is processParent for a process that may already be gone: found is false then.
func processParentIfAlive(pid int) (parent int, found bool) {
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0, false
	}

	text := string(data)
	fields := strings.Fields(text[strings.LastIndexByte(text, ')')+1:])

	if len(fields) < 2 {
		return 0, false
	}

	parent, err = strconv.Atoi(fields[1])

	return parent, err == nil
}

func processesOfSession(t *testing.T, session int) []int {
	t.Helper()

	entries, err := os.ReadDir("/proc")
	if err != nil {
		t.Fatal(err)
	}

	var found []int

	for _, entry := range entries {
		pid, convErr := strconv.Atoi(entry.Name())

		if convErr != nil || pid <= 1 {
			continue
		}

		data, readErr := os.ReadFile("/proc/" + entry.Name() + "/stat")

		if readErr != nil {
			continue
		}

		text := string(data)
		fields := strings.Fields(text[strings.LastIndexByte(text, ')')+1:])

		// fields: state, ppid, pgrp, session, ...
		if len(fields) >= 4 && fields[0] != "Z" && fields[3] == strconv.Itoa(session) {
			found = append(found, pid)
		}
	}

	return found
}

// TestDaemonDeathWithSharedHostLeavesNoProcessAfterRestart: the daemon (a helper process) dies with the real shared
// host, three guests and their children running, and alpha's shell has a grandchild. Two cases over one setup:
//   - host alive: only the daemon is killed. The host's parent-death SIGTERM ends it gracefully and it kills its
//     children's process groups, so nothing of the old session is left before any restart.
//   - host crashed too: the host is killed first, so nothing cleans up. The grandchild survives it, and alpha's own
//     lease is removed, so that only the shared host's lease can reach the grandchild. A new Runtime over the same
//     directories recovers, and within 5 s no process of the old session is left.
//
// In both, one new shared host runs afterwards and the three plugins are ready again.
func TestDaemonDeathWithSharedHostLeavesNoProcessAfterRestart(t *testing.T) {
	t.Run("host alive", func(t *testing.T) { daemonDeathCase(t, false) })
	t.Run("host crashed too", func(t *testing.T) { daemonDeathCase(t, true) })
}

func daemonDeathCase(t *testing.T, hostCrashed bool) {
	t.Helper()

	fixture := newSharedFixture(t)
	names := []string{"alpha", "beta", "gamma"}
	trace := map[string]any{"startProcess": true, "processPath": "sh", "processCommand": "exec sleep 60"}
	// alpha's process forks a grandchild. The parent-death signal is not inherited across a fork, so when the host
	// cannot clean up (it crashed too) nothing but the restarted daemon's recovery ends it (spec 4.7).
	grandchildTrace := map[string]any{"startProcess": true, "processPath": "sh", "processCommand": "sleep 60 & wait"}

	for _, name := range names {
		script := trace

		if name == "alpha" {
			script = grandchildTrace
		}

		fixture.install(sharedPluginSpec{name: name, script: script, capabilities: []string{"exec:*"}})
	}

	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	helper := exec.Command(self, "-test.run=^TestSharedDaemonHelperProcess$")
	helper.Env = append(os.Environ(), sharedDaemonHelperEnv+"="+fixture.root, sharedDaemonHelperEnv+"_PLUGINS="+strings.Join(names, ","))
	helper.Stderr = io.Discard

	output, err := helper.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}

	if err := helper.Start(); err != nil {
		t.Fatalf("start the helper daemon: %v", err)
	}

	helperPID := helper.Process.Pid

	if helperPID <= 1 {
		t.Fatalf("the helper daemon has pid %d", helperPID)
	}

	// Process.Kill knows whether the helper was waited for, so a reaped pid is never signalled again.
	t.Cleanup(func() {
		_ = helper.Process.Kill()
		_ = helper.Wait()
	})

	ready := make(chan string, 1)

	go func() {
		line := make([]byte, 64)
		count, _ := output.Read(line)
		ready <- string(line[:count])
	}()

	select {
	case line := <-ready:
		if !strings.HasPrefix(line, "ready") {
			t.Fatalf("the helper daemon said %q, want ready", line)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the helper daemon was not ready within 30 s")
	}

	oldHost := fixture.hostPID()

	fixture.track(oldHost)

	session := func() int {
		data, readErr := os.ReadFile("/proc/" + strconv.Itoa(oldHost) + "/stat")

		if readErr != nil {
			t.Fatalf("read the old host's stat: %v", readErr)
		}

		text := string(data)
		fields := strings.Fields(text[strings.LastIndexByte(text, ')')+1:])

		id, convErr := strconv.Atoi(fields[3])

		if convErr != nil || id <= 1 {
			t.Fatalf("the old host's session is %q", fields[3])
		}

		return id
	}()

	var old []int

	for _, name := range names {
		pid := fixture.guestPID(name)

		fixture.track(pid)

		old = append(old, pid)

		start := waitForSharedEvent(t, fixture.plugins[name].eventsPath, eventOfType("process.start"), 5*time.Second)
		child := processStartPID(t, start)

		fixture.track(child)

		old = append(old, child)
	}

	// The grandchild is the child of alpha's shell. Everything in the session is tracked, so nothing outlives the test.
	alphaShell := processStartPID(t, waitForSharedEvent(t, fixture.plugins["alpha"].eventsPath, eventOfType("process.start"), 5*time.Second))
	grandchild := 0

	for deadline := time.Now().Add(5 * time.Second); grandchild == 0; time.Sleep(10 * time.Millisecond) {
		for _, pid := range processesOfSession(t, session) {
			// A process of the session may end between the listing and the read.
			if parent, found := processParentIfAlive(pid); found && parent == alphaShell {
				grandchild = pid
			}
		}

		if grandchild == 0 && time.Now().After(deadline) {
			t.Fatalf("alpha's shell %d has no child in session %d", alphaShell, session)
		}
	}

	for _, pid := range processesOfSession(t, session) {
		fixture.track(pid)

		old = append(old, pid)
	}

	// noneLeft waits until no process of the old session, and none of the tracked old pids, is left.
	noneLeft := func(when string) {
		t.Helper()

		deadline := time.Now().Add(5 * time.Second)

		for {
			left := processesOfSession(t, session)

			for _, pid := range append(old, oldHost) {
				if !testPIDExited(pid) {
					left = append(left, pid)
				}
			}

			if len(left) == 0 {
				return
			}

			if time.Now().After(deadline) {
				t.Fatalf("processes of the old host's session %d are left %s after 5 s: %v", session, when, left)
			}

			time.Sleep(10 * time.Millisecond)
		}
	}

	if hostCrashed {
		// The host dies hard, as in a crash or an out-of-memory kill: it cannot clean up, and the parent-death signal
		// is not inherited across a fork, so the grandchild outlives it.
		if oldHost <= 1 {
			t.Fatalf("the old host has pid %d", oldHost)
		}

		if err := syscall.Kill(oldHost, syscall.SIGKILL); err != nil {
			t.Fatalf("kill the old host: %v", err)
		}
	}

	if err := helper.Process.Kill(); err != nil {
		t.Fatalf("kill the helper daemon: %v", err)
	}

	_ = helper.Wait()

	if hostCrashed {
		// The old host is gone, but the grandchild is not: it must still be alive when the restarted daemon starts, so
		// that only the recovery can end it.
		awaitSharedProcessGone(t, oldHost, 5*time.Second)

		if testPIDExited(grandchild) {
			t.Fatalf("the grandchild %d ended with the old host: the row would not need the recovery", grandchild)
		}

		// alpha's own lease goes too (a guest's lease is written after its process starts, so a crash can leave a
		// process with a mark and no lease). Its marked grandchild is then reachable only through the shared host's
		// lease, whose sweep takes any plugin's mark. Without this, each guest's own lease would cover its process.
		if err := os.Remove(filepath.Join(fixture.runtimeRoot, "alpha", "service.lease")); err != nil {
			t.Fatalf("remove alpha's lease: %v", err)
		}
	} else {
		// The host's own cleanup: before any restart, the host, the guests, their children and the grandchild are gone.
		noneLeft("before the restart")
	}

	// The restarted daemon: its runtime recovers the old host's lease and sweeps the session.
	fixture.restartDaemon()

	noneLeft("after the restart")

	// The plugins start again, now without the forking shell: a grandchild of the new host would outlive the test's own
	// hard kill of that host.
	fixture.writeScript(fixture.plugins["alpha"], trace, "")
	fixture.start(names...)

	newHost := fixture.hostPID()

	fixture.track(newHost)

	if newHost == oldHost {
		t.Errorf("the shared host pid stayed %d", oldHost)
	}

	live := 0

	for pid, arguments := range testBinaryProcesses(t) {
		if len(arguments) >= 2 && arguments[0] == "backend" && arguments[1] == "shared-host" && !testPIDExited(pid) {
			live++
		}
	}

	if live != 1 {
		t.Errorf("%d shared hosts run after the restart, want one", live)
	}
}
