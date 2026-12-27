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
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
)

var nativeGuestScriptID atomic.Uint64

func writeGuestScript(t *testing.T, dir string, behavior map[string]any) string {
	t.Helper()

	data, err := json.Marshal(behavior)
	if err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(dir, fmt.Sprintf("guest-%d.json", nativeGuestScriptID.Add(1)))

	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}

	return path
}

func TestNativeHostGuestUsesPluginEnvironment(t *testing.T) {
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
	environment := map[string]string{
		"PATH":                    os.Getenv("PATH"),
		"MNDW_BACKEND_SOCKET":     filepath.Join(root, "own.sock"),
		"MNDW_BACKEND_PROTOCOL":   "1",
		"MNDW_PLUGIN_ID":          "test.plugin",
		"MNDW_PLUGIN_DIR":         pluginDir,
		"MNDW_PLUGIN_DATA_DIR":    dataDir,
		"MNDW_PLUGIN_RUNTIME_DIR": runtimeDir,
		services.DeclarationsEnv:  declarations,
	}
	args := []string{"--guest", testGuestPath(t), "--", scriptPath}
	ownHost := startMainForTest(t, args, environment)
	ownEnvironment := readGuestEnvironment(t, eventPath, environmentPath)

	stopMainHarness(t, ownHost)

	wantEnvironment := []string{
		"MNDW_PLUGIN_ID=" + environment["MNDW_PLUGIN_ID"],
		"MNDW_PLUGIN_DIR=" + environment["MNDW_PLUGIN_DIR"],
		"MNDW_PLUGIN_DATA_DIR=" + environment["MNDW_PLUGIN_DATA_DIR"],
		"MNDW_PLUGIN_RUNTIME_DIR=" + environment["MNDW_PLUGIN_RUNTIME_DIR"],
	}

	for _, want := range wantEnvironment {
		found := false

		for _, got := range ownEnvironment {
			if got == want {
				found = true

				break
			}
		}

		if !found {
			t.Errorf("own-host child environment %v does not include %q", ownEnvironment, want)
		}
	}
}

func TestNativeHostReportsRemovalGuestTimeout(t *testing.T) {
	root := shortRunDir(t)
	socketPath := filepath.Join(root, "native-guest.sock")
	reasonPath := filepath.Join(root, "shutdown-reason")
	pluginDir := filepath.Join(root, "timeout.plugin")

	if err := os.MkdirAll(pluginDir, 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(reasonPath, []byte("remove"), 0o600); err != nil {
		t.Fatal(err)
	}

	scriptPath := writeGuestScript(t, root, map[string]any{"ignoreShutdown": true})
	environment := map[string]string{
		"PATH":                         os.Getenv("PATH"),
		"MNDW_BACKEND_SOCKET":          socketPath,
		"MNDW_BACKEND_PROTOCOL":        "1",
		"MNDW_PLUGIN_ID":               "timeout.plugin",
		"MNDW_PLUGIN_DIR":              pluginDir,
		"MNDW_PLUGIN_DATA_DIR":         filepath.Join(pluginDir, "data"),
		services.ShutdownReasonFileEnv: reasonPath,
		services.DeclarationsEnv:       `{"routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}`,
	}
	options, err := parseHostArguments([]string{"--guest", testGuestPath(t), "--", scriptPath}, io.Discard)
	if err != nil {
		t.Fatal(err)
	}

	host, err := newNativeGuestHost(options, lookupMap(environment), io.Discard, hostSettings{removalShutdownTimeout: 25 * time.Millisecond})
	if err != nil {
		t.Fatalf("build native-guest host: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)

	go func() { runDone <- host.run(ctx, nil) }()

	waitForNativeGuestSocket(t, socketPath, runDone)
	cancel()

	select {
	case runErr := <-runDone:
		if !errors.Is(runErr, core.ErrShutdownTimeout) {
			t.Fatalf("native host shutdown error = %v, want removal timeout", runErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("native host did not report guest shutdown timeout")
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

func readGuestEnvironment(t *testing.T, eventPath, environmentPath string) []string {
	t.Helper()

	waitForTestEventCount(t, eventPath, `"type":"hello"`, 1)

	data, err := os.ReadFile(environmentPath)
	if err != nil {
		t.Fatalf("read guest child environment: %v", err)
	}

	environment := strings.Split(strings.TrimSpace(string(data)), "\n")

	if len(environment) == 1 && environment[0] == "" {
		environment = nil
	}

	sort.Strings(environment)

	return environment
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

func TestNativeGuestHostCountsItsOwnDescriptors(t *testing.T) {
	root := shortRunDir(t)
	socketPath := filepath.Join(root, "native-guest.sock")
	declarations := `{"routes":[{"id":"socket","transport":"websocket","path":"/socket","maxMessageBytes":1024}]}`
	scriptPath := writeGuestScript(t, root, map[string]any{})
	pluginDir := filepath.Join(root, "descriptor.plugin")

	if err := os.MkdirAll(pluginDir, 0o700); err != nil {
		t.Fatal(err)
	}

	environment := map[string]string{
		"PATH":                    os.Getenv("PATH"),
		"MNDW_BACKEND_SOCKET":     socketPath,
		"MNDW_BACKEND_PROTOCOL":   "1",
		"MNDW_PLUGIN_ID":          "descriptor.plugin",
		"MNDW_PLUGIN_DIR":         pluginDir,
		"MNDW_PLUGIN_DATA_DIR":    filepath.Join(pluginDir, "data"),
		"MNDW_PLUGIN_RUNTIME_DIR": filepath.Join(pluginDir, "runtime"),
		services.DeclarationsEnv:  declarations,
	}
	options, err := parseHostArguments([]string{"--guest", testGuestPath(t), "--", scriptPath}, io.Discard)
	if err != nil {
		t.Fatal(err)
	}

	host, err := newNativeGuestHost(options, lookupMap(environment), io.Discard, hostSettings{descriptorLimit: 6})
	if err != nil {
		t.Fatalf("build native-guest host: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)

	go func() { runDone <- host.run(ctx, nil) }()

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

// A native guest on the production host (no test host, the real clock) sets a timer and receives its firing.
func TestNativeHostDeliversAGuestTimerOnTheRealClock(t *testing.T) {
	root := shortRunDir(t)
	eventPath := filepath.Join(root, "events.jsonl")
	scriptPath := writeGuestScript(t, root, map[string]any{
		"eventFile": eventPath, "startHostTimer": true, "hostTimerAfterMs": 50,
	})
	pluginDir := filepath.Join(root, "test.plugin")

	if err := os.MkdirAll(pluginDir, 0o700); err != nil {
		t.Fatal(err)
	}

	environment := map[string]string{
		"PATH":                   os.Getenv("PATH"),
		"MNDW_BACKEND_SOCKET":    filepath.Join(root, "own.sock"),
		"MNDW_BACKEND_PROTOCOL":  "1",
		"MNDW_PLUGIN_ID":         "test.plugin",
		"MNDW_PLUGIN_DIR":        pluginDir,
		"MNDW_PLUGIN_DATA_DIR":   filepath.Join(pluginDir, "data"),
		services.DeclarationsEnv: `{"routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}`,
	}
	before := time.Now().UnixMilli()
	harness := startMainForTest(t, []string{"--guest", testGuestPath(t), "--", scriptPath}, environment)

	defer stopMainHarness(t, harness)

	waitForTestEvent(t, eventPath, `"type":"timer.set"`)

	events := readTestEvents(t, eventPath)

	if !strings.Contains(events, `"type":"timer.set"`) || !strings.Contains(events, `"frameType":"ok"`) {
		t.Fatalf("timer.set on the production host = %s, want ok", events)
	}

	waitForTestEvent(t, eventPath, `"type":"timer.fired"`)

	for _, line := range strings.Split(strings.TrimSpace(readTestEvents(t, eventPath)), "\n") {
		var event struct {
			Type string `json:"type"`
			AtMs int64  `json:"atMs"`
		}

		if err := json.Unmarshal([]byte(line), &event); err != nil {
			t.Fatalf("decode event %q: %v", line, err)
		}

		if event.Type == "timer.fired" && (event.AtMs < before+50 || event.AtMs > time.Now().UnixMilli()) {
			t.Fatalf("firing atMs = %d, want real wall-clock time at least 50 ms after %d", event.AtMs, before)
		}
	}
}
