//go:build unix

package run

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndwd/internal/pluginhost/control"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginhost/shared"
)

var tenantScriptID atomic.Uint64

type tenantRun struct {
	tenant shared.Tenant
	cancel context.CancelFunc
	loaded chan int
	done   chan struct{}
	logs   *tenantLogCapture
	err    error
}

type tenantLogCapture struct {
	mu   sync.Mutex
	data strings.Builder
}

func (capture *tenantLogCapture) Write(value []byte) (int, error) {
	capture.mu.Lock()

	defer capture.mu.Unlock()

	return capture.data.Write(value)
}

func (capture *tenantLogCapture) String() string {
	capture.mu.Lock()

	defer capture.mu.Unlock()

	return capture.data.String()
}

func launchTenant(t *testing.T, load control.Load) *tenantRun {
	t.Helper()

	logs := &tenantLogCapture{}
	tenant, err := NewTenant(load, shared.TenantLogs{Host: logs, Guest: logs})
	if err != nil {
		t.Fatalf("NewTenant(%s): %v", load.Plugin, err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	harness := &tenantRun{tenant: tenant, cancel: cancel, loaded: make(chan int, 1), done: make(chan struct{}), logs: logs}

	go func() {
		harness.err = tenant.Run(ctx, func(pid int) { harness.loaded <- pid })

		close(harness.done)
	}()

	t.Cleanup(func() {
		tenant.Kill()
		cancel()

		select {
		case <-harness.done:
		case <-time.After(3 * time.Second):
			t.Errorf("tenant %s did not stop during cleanup", load.Plugin)
		}
	})

	return harness
}

func (harness *tenantRun) waitLoaded(t *testing.T) int {
	t.Helper()

	select {
	case pid := <-harness.loaded:
		return pid
	case <-harness.done:
		t.Fatalf("tenant ended before loaded: %v logs=%s", harness.err, harness.logs.String())
	case <-time.After(5 * time.Second):
		t.Fatal("tenant did not become ready")
	}

	return 0
}

func (harness *tenantRun) waitDone(t *testing.T, timeout time.Duration) {
	t.Helper()

	select {
	case <-harness.done:
	case <-time.After(timeout):
		t.Fatal("tenant Run did not return in time")
	}
}

func newTenantLoad(t *testing.T, plugin, root, scriptPath, declarations string, extra map[string]string) control.Load {
	t.Helper()

	pluginDir := filepath.Join(root, plugin)
	dataDir := filepath.Join(pluginDir, "data")
	runtimeDir := filepath.Join(pluginDir, "runtime")

	if err := os.MkdirAll(pluginDir, 0o700); err != nil {
		t.Fatal(err)
	}

	environment := map[string]string{
		"PATH":                    os.Getenv("PATH"),
		"MNDW_BACKEND_SOCKET":     filepath.Join(root, plugin+".sock"),
		"MNDW_BACKEND_PROTOCOL":   "1",
		"MNDW_PLUGIN_ID":          plugin,
		"MNDW_PLUGIN_DIR":         pluginDir,
		"MNDW_PLUGIN_DATA_DIR":    dataDir,
		"MNDW_PLUGIN_RUNTIME_DIR": runtimeDir,
		services.DeclarationsEnv:  declarations,
	}

	for name, value := range extra {
		environment[name] = value
	}

	return control.Load{
		Plugin: plugin,
		Args:   []string{"--guest", testGuestPath(t), "--", scriptPath},
		Env:    environment,
	}
}

func writeGuestScript(t *testing.T, dir string, behavior map[string]any) string {
	t.Helper()

	data, err := json.Marshal(behavior)
	if err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(dir, fmt.Sprintf("guest-%d.json", tenantScriptID.Add(1)))

	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}

	return path
}

func TestTenantBuiltFromLoadMatchesOwnHost(t *testing.T) {
	root := shortRunDir(t)
	eventPath := filepath.Join(root, "events.jsonl")
	environmentPath := filepath.Join(root, "environment.txt")
	scriptPath := writeGuestScript(t, root, map[string]any{
		"eventFile": eventPath, "environmentFile": environmentPath,
	})
	pluginDir := filepath.Join(root, "test.plugin")
	dataDir := filepath.Join(pluginDir, "data")
	runtimeDir := filepath.Join(pluginDir, "runtime")

	if err := os.MkdirAll(pluginDir, 0o700); err != nil {
		t.Fatal(err)
	}

	declarations := `{"capabilities":["exec:sh"],"routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}`
	load := newTenantLoad(t, "test.plugin", root, scriptPath, declarations, nil)
	args := append([]string(nil), load.Args...)
	environment := make(map[string]string, len(load.Env))

	for name, value := range load.Env {
		environment[name] = value
	}

	environment["MNDW_BACKEND_SOCKET"] = filepath.Join(root, "own.sock")
	environment["MNDW_PLUGIN_DATA_DIR"] = dataDir
	environment["MNDW_PLUGIN_RUNTIME_DIR"] = runtimeDir

	ownHost := startMainForTest(t, args, environment)
	ownHello, ownEnvironment := readTenantSnapshot(t, eventPath, environmentPath, 1)

	stopMainHarness(t, ownHost)

	load.Env["MNDW_BACKEND_SOCKET"] = filepath.Join(root, "tenant.sock")
	tenant := launchTenant(t, load)

	if tenant.waitLoaded(t) <= 0 {
		t.Fatal("tenant loaded with no guest pid")
	}

	tenantHello, tenantEnvironment := readTenantSnapshot(t, eventPath, environmentPath, 2)

	if string(tenantHello) != string(ownHello) {
		t.Fatalf("tenant hello = %s, own-host hello = %s", tenantHello, ownHello)
	}

	if strings.Join(tenantEnvironment, "\n") != strings.Join(ownEnvironment, "\n") {
		t.Fatalf("tenant child environment = %v, own-host child environment = %v", tenantEnvironment, ownEnvironment)
	}
}

func stopMainHarness(t *testing.T, harness *mainTestHarness) {
	t.Helper()

	harness.cancel()

	select {
	case status := <-harness.done:
		if status != 0 {
			t.Fatalf("own host exited with %d", status)
		}

		harness.done <- status
	case <-time.After(3 * time.Second):
		t.Fatal("own host did not stop")
	}
}

func readTenantSnapshot(t *testing.T, eventPath, environmentPath string, helloCount int) ([]byte, []string) {
	t.Helper()

	waitForTestEventCount(t, eventPath, `"type":"hello"`, helloCount)

	var hello []byte

	for _, line := range strings.Split(strings.TrimSpace(readTestEvents(t, eventPath)), "\n") {
		var event struct {
			Type   string                     `json:"type"`
			Header map[string]json.RawMessage `json:"header"`
		}

		if err := json.Unmarshal([]byte(line), &event); err != nil {
			t.Fatalf("decode guest event %q: %v", line, err)
		}

		if event.Type == "hello" {
			hello, _ = json.Marshal(event.Header)
		}
	}

	if hello == nil {
		t.Fatal("guest event file has no hello header")
	}

	data, err := os.ReadFile(environmentPath)
	if err != nil {
		t.Fatalf("read guest child environment: %v", err)
	}

	environment := strings.Split(strings.TrimSpace(string(data)), "\n")

	if len(environment) == 1 && environment[0] == "" {
		environment = nil
	}

	sort.Strings(environment)

	return hello, environment
}

func TestTwoTenantsInOneProcess(t *testing.T) {
	root := shortRunDir(t)
	firstRCI := startFramedRCISocket(t, filepath.Join(root, "a-rci.sock"), false)
	secondRCI := startFramedRCISocket(t, filepath.Join(root, "b-rci.sock"), false)
	firstEvents := filepath.Join(root, "a-events.jsonl")
	secondEvents := filepath.Join(root, "b-events.jsonl")
	firstScript := writeGuestScript(t, root, map[string]any{
		"eventFile": firstEvents, "storageCalls": []map[string]any{{"op": "storage.put", "name": "state", "payload": "first"}},
		"rciCalls": true, "startProcess": true, "processPath": "sh", "processCommand": "true",
	})
	secondScript := writeGuestScript(t, root, map[string]any{
		"eventFile": secondEvents, "storageCalls": []map[string]any{{"op": "storage.put", "name": "state", "payload": "second"}},
		"rciCalls": true, "startProcess": true, "processPath": "sh", "processCommand": "true", "expectProcessError": true,
	})
	firstDeclarations := `{"capabilities":["exec:sh"],"hostServices":{"storage":1,"rci":1,"process":1}}`
	secondDeclarations := `{"hostServices":{"storage":1,"rci":1,"process":1}}`
	first := launchTenant(t, newTenantLoad(t, "first.plugin", root, firstScript, firstDeclarations, map[string]string{
		"MNDW_RCI_SESSION_SOCKET": firstRCI.path,
	}))
	second := launchTenant(t, newTenantLoad(t, "second.plugin", root, secondScript, secondDeclarations, map[string]string{
		"MNDW_RCI_SESSION_SOCKET": secondRCI.path,
	}))

	first.waitLoaded(t)
	second.waitLoaded(t)

	waitForTenantEventCount(t, first, firstEvents, `"type":"storage.result"`, 1)
	waitForTestEventCount(t, secondEvents, `"type":"storage.result"`, 1)
	waitForTestEventCount(t, firstEvents, `"type":"rci.result"`, 2)
	waitForTestEventCount(t, secondEvents, `"type":"rci.result"`, 2)
	waitForTestEventCount(t, firstEvents, `"type":"process.start"`, 1)
	waitForTestEventCount(t, secondEvents, `"type":"process.start.error"`, 1)

	for _, expected := range []struct {
		server *framedRCISocket
		plugin string
	}{
		{server: firstRCI, plugin: "first.plugin"},
		{server: secondRCI, plugin: "second.plugin"},
	} {
		select {
		case hello := <-expected.server.hellos:
			if hello.PluginID != expected.plugin {
				t.Errorf("RCI hello plugin id = %q, want %q", hello.PluginID, expected.plugin)
			}
		case <-time.After(2 * time.Second):
			t.Errorf("RCI socket for %s did not receive a hello", expected.plugin)
		}
	}

	firstStorage, err := services.NewStorage(filepath.Join(root, "first.plugin", "data"))
	if err != nil {
		t.Fatal(err)
	}

	firstDocument, err := firstStorage.Get("state")
	if err != nil || string(firstDocument) != "first" {
		t.Fatalf("first tenant storage document = %q, err %v", firstDocument, err)
	}

	secondStorage, err := services.NewStorage(filepath.Join(root, "second.plugin", "data"))
	if err != nil {
		t.Fatal(err)
	}

	secondDocument, err := secondStorage.Get("state")
	if err != nil || string(secondDocument) != "second" {
		t.Fatalf("second tenant storage document = %q, err %v", secondDocument, err)
	}

	first.tenant.Kill()
	second.tenant.Kill()
	first.waitDone(t, time.Second)
	second.waitDone(t, time.Second)
}

func TestTenantKillEndsGuestAndChildrenWithinOneSecond(t *testing.T) {
	root := shortRunDir(t)
	eventPath := filepath.Join(root, "events.jsonl")
	guestPIDPath := filepath.Join(root, "guest.pid")
	childPIDPath := filepath.Join(root, "child.pid")
	command := fmt.Sprintf("trap '' TERM; sleep 30 & echo $! > %q; wait", childPIDPath)
	scriptPath := writeGuestScript(t, root, map[string]any{
		"eventFile": eventPath, "pidFile": guestPIDPath, "startProcess": true,
		"processPath": "/bin/sh", "processCommand": command,
	})
	tenant := launchTenant(t, newTenantLoad(t, "kill.plugin", root, scriptPath, `{"capabilities":["exec:*"],"hostServices":{"process":1}}`, nil))
	guestPID := tenant.waitLoaded(t)

	waitForTestEventCount(t, eventPath, `"type":"process.start"`, 1)

	processPID := processPIDFromEvents(t, eventPath)
	childPID := waitPIDFile(t, childPIDPath)

	t.Cleanup(func() { _ = syscall.Kill(-processPID, syscall.SIGKILL) })

	if err := syscall.Kill(-processPID, syscall.SIGSTOP); err != nil {
		t.Fatalf("stop child process group %d: %v", processPID, err)
	}

	started := time.Now()

	tenant.tenant.Kill()
	tenant.waitDone(t, time.Second)

	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("tenant Kill took %s, want at most one second", elapsed)
	}

	waitForPIDGone(t, processPID)
	waitForPIDGone(t, childPID)
	waitForPIDGone(t, guestPID)
}

func TestTrackedRunnerDropsExitedGroupWithoutKillLive(t *testing.T) {
	tracked := newTrackedRunner(runner.NewLocal(nil))
	process, err := tracked.Start(runner.Program{
		Path: "/bin/sh",
		Args: []string{"-c", "sleep 1 & exit 0"},
	})
	if err != nil {
		t.Fatalf("start process with a short-lived group member: %v", err)
	}

	defer process.Close()

	pid := process.PID()

	if pid <= 1 {
		t.Fatalf("process group id = %d, want greater than 1", pid)
	}

	if exit := process.Wait(); exit.Code != 0 {
		t.Fatalf("leader exit = %+v, want status 0", exit)
	}

	tracked.mu.Lock()

	_, retained := tracked.active[pid]

	tracked.mu.Unlock()

	if !retained {
		t.Fatalf("group %d was not retained while its child was alive", pid)
	}

	deadline := time.Now().Add(2 * time.Second)

	for time.Now().Before(deadline) {
		tracked.mu.Lock()

		_, retained = tracked.active[pid]
		count := len(tracked.active)

		tracked.mu.Unlock()

		if !retained {
			if count != 0 {
				t.Fatalf("tracker retained %d groups after the only group emptied", count)
			}

			return
		}

		time.Sleep(10 * time.Millisecond)
	}

	t.Fatalf("group %d remained tracked more than 2 seconds after its child exited", pid)
}

func TestTenantKillEndsDetachedProcessGroupMemberWithinOneSecond(t *testing.T) {
	root := shortRunDir(t)
	eventPath := filepath.Join(root, "events.jsonl")
	childPIDPath := filepath.Join(root, "child.pid")
	scriptPath := writeGuestScript(t, root, map[string]any{
		"eventFile": eventPath, "startProcess": true, "processPath": "/bin/sh",
		"processCommand": fmt.Sprintf("sleep 30 & echo $! > %q", childPIDPath),
	})
	tenant := launchTenant(t, newTenantLoad(t, "detached.plugin", root, scriptPath, `{"capabilities":["exec:*"],"hostServices":{"process":1}}`, nil))

	tenant.waitLoaded(t)
	waitForTestEventCount(t, eventPath, `"type":"process.start"`, 1)

	processPID := processPIDFromEvents(t, eventPath)
	childPID := waitPIDFile(t, childPIDPath)

	t.Cleanup(func() { _ = syscall.Kill(childPID, syscall.SIGKILL) })
	waitForPIDGone(t, processPID)
	waitForTestEventCount(t, eventPath, `"type":"close"`, 1)

	if err := syscall.Kill(childPID, 0); err != nil {
		t.Fatalf("background sleep %d exited before tenant shutdown: %v", childPID, err)
	}

	started := time.Now()

	tenant.tenant.Kill()
	tenant.waitDone(t, time.Second)

	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("tenant Kill took %s, want at most one second", elapsed)
	}

	waitForPIDGone(t, childPID)
}

func TestTenantExitCarriesGuestStatus(t *testing.T) {
	root := shortRunDir(t)
	exitScript := writeGuestScript(t, root, map[string]any{"exitAfterMs": 50})
	exited := launchTenant(t, newTenantLoad(t, "exit.plugin", root, exitScript, `{}`, nil))

	exited.waitLoaded(t)
	exited.waitDone(t, 3*time.Second)

	if code, signal := exited.tenant.Exit(); code != 2 || signal != "" {
		t.Fatalf("tenant exit = (%d, %q), want (2, empty)", code, signal)
	}

	killScript := writeGuestScript(t, root, map[string]any{})
	killed := launchTenant(t, newTenantLoad(t, "killed.plugin", root, killScript, `{}`, nil))

	killed.waitLoaded(t)
	killed.tenant.Kill()
	killed.waitDone(t, time.Second)

	if code, signal := killed.tenant.Exit(); code != -1 || signal != "killed" {
		t.Fatalf("killed tenant exit = (%d, %q), want (-1, killed)", code, signal)
	}
}

func TestTenantReportsGuestPidAfterReady(t *testing.T) {
	root := shortRunDir(t)
	pidPath := filepath.Join(root, "guest.pid")
	scriptPath := writeGuestScript(t, root, map[string]any{"pidFile": pidPath})
	tenant := launchTenant(t, newTenantLoad(t, "pid.plugin", root, scriptPath, `{}`, nil))
	loadedPID := tenant.waitLoaded(t)
	filePID := waitPIDFile(t, pidPath)

	if loadedPID != filePID {
		t.Fatalf("loaded pid = %d, guest pid file = %d", loadedPID, filePID)
	}
}

func TestLoadIgnoresMemoryLimitInItsMap(t *testing.T) {
	t.Setenv("MNDW_PLUGIN_ID", "ambient.plugin")

	root := shortRunDir(t)
	eventPath := filepath.Join(root, "events.jsonl")
	guestEnvironmentPath := filepath.Join(root, "guest-environment.txt")
	scriptPath := writeGuestScript(t, root, map[string]any{
		"eventFile": eventPath, "environmentFile": guestEnvironmentPath, "startProcess": true,
		"processPath": "/usr/bin/env",
	})
	load := newTenantLoad(t, "memory.plugin", root, scriptPath, `{"capabilities":["exec:*"],"hostServices":{"process":1}}`, nil)
	load.Env["GOMEMLIMIT"] = "512MiB"

	delete(load.Env, "MNDW_PLUGIN_ID")

	tenant := launchTenant(t, load)

	tenant.waitLoaded(t)
	waitForTestEventCount(t, eventPath, `"type":"process.start"`, 1)
	waitForTestEventCount(t, eventPath, `"type":"close"`, 1)

	guestEnvironment, err := os.ReadFile(guestEnvironmentPath)
	if err != nil {
		t.Fatalf("read guest environment: %v", err)
	}

	if strings.Contains(string(guestEnvironment), "GOMEMLIMIT=") || strings.Contains(readTestEvents(t, eventPath), "GOMEMLIMIT=") {
		t.Fatal("GOMEMLIMIT from Load.Env reached the guest or its child")
	}

	hello, _ := readTenantSnapshot(t, eventPath, guestEnvironmentPath, 1)
	var helloHeader struct {
		Plugin struct {
			ID string `json:"id"`
		} `json:"plugin"`
	}

	if err := json.Unmarshal(hello, &helloHeader); err != nil {
		t.Fatalf("decode guest hello header: %v", err)
	}

	if helloHeader.Plugin.ID != "" {
		t.Fatalf("tenant read ambient plugin id %q without it in Load.Env", helloHeader.Plugin.ID)
	}
}

func TestNativeGuestHostCountsItsOwnDescriptors(t *testing.T) {
	root := shortRunDir(t)
	socketPath := filepath.Join(root, "native-guest.sock")
	declarations := `{"routes":[{"id":"socket","transport":"websocket","path":"/socket"}]}`
	scriptPath := writeGuestScript(t, root, map[string]any{
		"readyRoutes": map[string]map[string]any{"socket": {"maxMessageBytes": 1024}},
	})
	load := newTenantLoad(t, "descriptor.plugin", root, scriptPath, declarations, nil)
	load.Env["MNDW_BACKEND_SOCKET"] = socketPath
	options, err := parseHostArguments(load.Args, io.Discard)
	if err != nil {
		t.Fatal(err)
	}

	host, err := newNativeGuestHost(options, lookupMap(load.Env), shared.TenantLogs{Host: io.Discard, Guest: io.Discard}, hostSettings{descriptorLimit: 6})
	if err != nil {
		t.Fatalf("build native-guest host: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)

	go func() { runDone <- host.run(ctx, nil, nil) }()

	t.Cleanup(func() {
		cancel()

		select {
		case runErr := <-runDone:
			if runErr != nil {
				t.Errorf("native-guest host stopped with error: %v", runErr)
			}
		case <-time.After(3 * time.Second):
			t.Error("native-guest host did not stop")
		}
	})
	waitForNativeGuestSocket(t, socketPath, runDone)

	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{Timeout: 100 * time.Millisecond}).DialContext(ctx, "unix", socketPath)
	}}
	client := &http.Client{Transport: transport}

	defer transport.CloseIdleConnections()

	url := "ws://unix/socket"
	first, _, err := websocket.Dial(context.Background(), url, &websocket.DialOptions{HTTPClient: client})
	if err != nil {
		t.Fatalf("open first WebSocket: %v", err)
	}

	defer first.Close(websocket.StatusNormalClosure, "")

	second, _, err := websocket.Dial(context.Background(), url, &websocket.DialOptions{HTTPClient: client})
	if err != nil {
		t.Fatalf("open second WebSocket: %v", err)
	}

	defer second.Close(websocket.StatusNormalClosure, "")

	_, response, err := websocket.Dial(context.Background(), url, &websocket.DialOptions{HTTPClient: client})
	if err == nil || response == nil || response.StatusCode != http.StatusServiceUnavailable {
		if response != nil {
			_ = response.Body.Close()
		}

		t.Fatalf("third WebSocket response = %#v, error %v, want 503", response, err)
	}

	_ = response.Body.Close()
}

func waitForNativeGuestSocket(t *testing.T, path string, runDone chan error) {
	t.Helper()

	deadline := time.Now().Add(3 * time.Second)

	for time.Now().Before(deadline) {
		connection, err := net.DialTimeout("unix", path, 25*time.Millisecond)
		if err == nil {
			_ = connection.Close()

			return
		}

		select {
		case runErr := <-runDone:
			runDone <- runErr

			t.Fatalf("native-guest host stopped before listening: %v", runErr)
		default:
		}

		time.Sleep(5 * time.Millisecond)
	}

	t.Fatalf("native-guest host did not listen on %s", path)
}

func TestTenantAtItsCapDoesNotStopAnother(t *testing.T) {
	root := shortRunDir(t)
	firstEvents := filepath.Join(root, "full-events.jsonl")
	secondEvents := filepath.Join(root, "other-events.jsonl")
	firstScript := writeGuestScript(t, root, map[string]any{
		"eventFile": firstEvents, "startProcessCount": 16, "requestExtraProcess": true,
		"processPath": "sh", "processCommand": "sleep 30",
	})
	secondScript := writeGuestScript(t, root, map[string]any{
		"eventFile": secondEvents, "startProcess": true, "processPath": "sh", "processCommand": "sleep 30",
	})
	declarations := `{"capabilities":["exec:*"],"hostServices":{"process":1}}`
	first := launchTenant(t, newTenantLoad(t, "full.plugin", root, firstScript, declarations, nil))
	second := launchTenant(t, newTenantLoad(t, "other.plugin", root, secondScript, declarations, nil))

	first.waitLoaded(t)
	second.waitLoaded(t)

	waitForTestEventCount(t, firstEvents, `"type":"process.start"`, 16)
	waitForTestEventCount(t, firstEvents, `"type":"process.start.error"`, 1)

	if !strings.Contains(readTestEvents(t, firstEvents), `"code":"limit"`) {
		t.Fatalf("seventeenth process result = %s, want limit", readTestEvents(t, firstEvents))
	}

	waitForTestEventCount(t, secondEvents, `"type":"process.start"`, 1)
}

func processPIDFromEvents(t *testing.T, path string) int {
	t.Helper()

	for _, line := range strings.Split(strings.TrimSpace(readTestEvents(t, path)), "\n") {
		var event struct {
			Type string `json:"type"`
			PID  int    `json:"pid"`
		}

		if err := json.Unmarshal([]byte(line), &event); err != nil {
			t.Fatalf("decode testguest event %q: %v", line, err)
		}

		if event.Type == "process.start" {
			if event.PID <= 1 {
				t.Fatalf("process.start pid = %d, want greater than 1", event.PID)
			}

			return event.PID
		}
	}

	t.Fatalf("no process.start event in %s", path)

	return 0
}

func waitPIDFile(t *testing.T, path string) int {
	t.Helper()

	deadline := time.Now().Add(2 * time.Second)

	for time.Now().Before(deadline) {
		data, err := os.ReadFile(path)
		if err == nil {
			pid, parseErr := strconv.Atoi(strings.TrimSpace(string(data)))

			if parseErr != nil {
				t.Fatalf("parse pid file %q: %v", data, parseErr)
			}

			if pid <= 1 {
				t.Fatalf("pid file value = %d, want greater than 1", pid)
			}

			return pid
		}

		time.Sleep(5 * time.Millisecond)
	}

	t.Fatalf("pid file %s was not written", path)

	return 0
}

func waitForTenantEventCount(t *testing.T, tenant *tenantRun, path, needle string, count int) {
	t.Helper()

	deadline := time.Now().Add(2 * time.Second)

	for time.Now().Before(deadline) {
		var events string

		if data, err := os.ReadFile(path); err == nil {
			events = string(data)
		}

		if strings.Count(events, needle) >= count {
			return
		}

		select {
		case <-tenant.done:
			t.Fatalf("tenant stopped before %q: err=%v logs=%s events=%s", needle, tenant.err, tenant.logs.String(), events)
		default:
		}

		time.Sleep(5 * time.Millisecond)
	}

	events, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("tenant event %q missing; read events: %v", needle, err)
	}

	t.Fatalf("tenant event %q missing; events=%s", needle, events)
}

func waitForPIDGone(t *testing.T, pid int) {
	t.Helper()

	deadline := time.Now().Add(time.Second)

	for time.Now().Before(deadline) {
		err := syscall.Kill(pid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return
		}

		time.Sleep(5 * time.Millisecond)
	}

	t.Fatalf("pid %d is still present", pid)
}
