package run

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mndwd/internal/pluginhost/services"
)

func TestMainWithRejectsMissingScript(t *testing.T) {
	var stderr bytes.Buffer
	status := mainWith(nil, func(string) (string, bool) { return "", false }, context.Background(), &stderr)

	if status != 2 || !strings.Contains(stderr.String(), "usage:") {
		t.Fatalf("mainWith status=%d stderr=%q, want usage and status 2", status, stderr.String())
	}
}

func TestMainWithParsesLuaFlag(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "main.lua")
	source := `local mndw = require("mndw")
assert(#mndw.args == 2, "wrong argument count")
assert(mndw.args[1] == "a" and mndw.args[2] == "b", "wrong arguments")
error("arguments verified")
`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatalf("write script: %v", err)
	}

	tests := []struct {
		name           string
		args           []string
		wantStatus     int
		wantOutput     string
		wantUsageCount int
	}{
		{name: "loads script and passes arguments", args: []string{"--lua", script, "a", "b"}, wantStatus: 1, wantOutput: "arguments verified"},
		{name: "requires lua flag", args: []string{script}, wantStatus: 2, wantOutput: "usage: mndwd backend host --lua", wantUsageCount: 1},
		{name: "requires lua value", args: []string{"--lua"}, wantStatus: 2, wantOutput: "usage: mndwd backend host --lua", wantUsageCount: 1},
		{name: "rejects unknown host flags", args: []string{"--guest", "guest"}, wantStatus: 2, wantOutput: "usage: mndwd backend host --lua", wantUsageCount: 1},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var stderr bytes.Buffer
			environment := map[string]string{
				"MNDW_BACKEND_SOCKET":    filepath.Join(dir, "socket"),
				"MNDW_PLUGIN_DIR":        dir,
				services.DeclarationsEnv: `{"hostApi":1}`,
			}
			status := mainWith(test.args, func(name string) (string, bool) {
				value, ok := environment[name]

				return value, ok
			}, context.Background(), &stderr)

			if status != test.wantStatus || !strings.Contains(stderr.String(), test.wantOutput) || strings.Count(stderr.String(), "usage:") != test.wantUsageCount {
				t.Fatalf("mainWith status=%d stderr=%q, want status %d and %q", status, stderr.String(), test.wantStatus, test.wantOutput)
			}
		})
	}
}

func TestMainWithRequiresBackendSocket(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "main.lua")

	if err := os.WriteFile(script, []byte("return true"), 0o600); err != nil {
		t.Fatalf("write script: %v", err)
	}

	var stderr bytes.Buffer
	status := mainWith([]string{"--lua", script}, func(name string) (string, bool) {
		if name == "MNDW_BACKEND_SOCKET" {
			return "", false
		}

		return "", false
	}, context.Background(), &stderr)

	if status != 1 || !strings.Contains(stderr.String(), "MNDW_BACKEND_SOCKET") {
		t.Fatalf("mainWith status=%d stderr=%q, want required socket error and status 1", status, stderr.String())
	}
}

func TestLoadErrorPrintsOneLineAndNoSocket(t *testing.T) {
	for _, test := range []struct {
		name   string
		source string
		want   string
	}{
		{name: "syntax", source: "local =", want: "main.lua:"},
		{name: "top level", source: `error("load boom")`, want: "load boom"},
		{name: "blocking call at top level", source: `local mndw = require("mndw"); local proc = mndw.process.start({path = "/bin/echo", args = {"load"}}); proc:read_line()`, want: "requires a host task"},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			script := filepath.Join(dir, "main.lua")
			socket := filepath.Join(dir, "s")

			if err := os.WriteFile(script, []byte(test.source), 0o600); err != nil {
				t.Fatalf("write script: %v", err)
			}

			var stderr bytes.Buffer
			declarations := `{"hostApi":1}`

			if test.name == "blocking call at top level" {
				declarations = `{"hostApi":1,"capabilities":["exec:*"],"hostServices":{"process":1}}`
			}

			environment := map[string]string{
				"MNDW_BACKEND_SOCKET":    socket,
				"MNDW_PLUGIN_ID":         "test.plugin",
				"MNDW_PLUGIN_DIR":        dir,
				"MNDW_BACKEND_PROTOCOL":  "1",
				services.DeclarationsEnv: declarations,
			}
			status := mainWith([]string{"--lua", script}, func(name string) (string, bool) {
				value, ok := environment[name]

				return value, ok
			}, context.Background(), &stderr)

			if status != 1 || !strings.Contains(stderr.String(), test.want) {
				t.Fatalf("mainWith status=%d stderr=%q, want %q and status 1", status, stderr.String(), test.want)
			}

			if strings.Count(stderr.String(), "\n") != 1 {
				t.Fatalf("load error output = %q, want exactly one line", stderr.String())
			}

			if _, err := os.Stat(socket); !os.IsNotExist(err) {
				t.Fatalf("socket exists after load failure: stat error %v", err)
			}
		})
	}
}

func TestMissingRouteHandlerFailsStart(t *testing.T) {
	for _, test := range []struct {
		name      string
		route     string
		source    string
		wantError string
	}{
		{
			name:      "HTTP",
			route:     `{"id":"missing","transport":"http","method":"GET","path":"/missing"}`,
			source:    `local mndw = require("mndw")`,
			wantError: "declared route GET /missing has no Lua handler",
		},
		{
			name:      "WebSocket",
			route:     `{"id":"missing","transport":"websocket","path":"/missing"}`,
			source:    `local mndw = require("mndw")`,
			wantError: "declared WebSocket route /missing has no Lua handler",
		},
		{
			name:      "Lua HTTP method case",
			route:     `{"id":"route","transport":"http","method":"GET","path":"/route"}`,
			source:    `local mndw = require("mndw"); mndw.http("get", "/route", function() end)`,
			wantError: "declared route GET /route has no Lua handler",
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			script := filepath.Join(dir, "main.lua")
			socket := filepath.Join(dir, "s")

			if err := os.WriteFile(script, []byte(test.source), 0o600); err != nil {
				t.Fatal(err)
			}

			var stderr bytes.Buffer
			environment := map[string]string{
				"MNDW_BACKEND_SOCKET":    socket,
				"MNDW_PLUGIN_DIR":        dir,
				services.DeclarationsEnv: `{"hostApi":1,"routes":[` + test.route + `]}`,
			}
			ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)

			defer cancel()

			status := mainWith([]string{"--lua", script}, func(name string) (string, bool) {
				value, ok := environment[name]

				return value, ok
			}, ctx, &stderr)

			if status != 1 || !strings.Contains(stderr.String(), test.wantError) {
				t.Fatalf("mainWith status=%d stderr=%q, want %q and status 1", status, stderr.String(), test.wantError)
			}

			if strings.Count(stderr.String(), "\n") != 1 {
				t.Fatalf("route error output = %q, want one line", stderr.String())
			}

			if _, err := os.Stat(socket); !os.IsNotExist(err) {
				t.Fatalf("socket exists after route validation failure: stat error %v", err)
			}
		})
	}
}

func TestDeclaredRouteKeysNormalizeManifestMethodsAndPaths(t *testing.T) {
	for _, test := range []struct {
		name   string
		route  string
		source string
	}{
		{
			name:   "HTTP method case",
			route:  `{"id":"route","transport":"http","method":"get","path":"/route"}`,
			source: `local mndw = require("mndw"); mndw.http("GET", "/route", function() end)`,
		},
		{
			name:   "HTTP manifest path without leading slash",
			route:  `{"id":"route","transport":"http","method":"GET","path":"route"}`,
			source: `local mndw = require("mndw"); mndw.http("GET", "/route", function() end)`,
		},
		{
			name:   "WebSocket method ignored",
			route:  `{"id":"route","transport":"websocket","method":"GET","path":"/route"}`,
			source: `local mndw = require("mndw"); mndw.websocket("/route", {}, function() end)`,
		},
		{
			name:   "WebSocket manifest path without leading slash",
			route:  `{"id":"route","transport":"websocket","path":"route"}`,
			source: `local mndw = require("mndw"); mndw.websocket("/route", {}, function() end)`,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			script := filepath.Join(dir, "main.lua")

			if err := os.WriteFile(script, []byte(test.source), 0o600); err != nil {
				t.Fatal(err)
			}

			environment := map[string]string{
				"MNDW_BACKEND_SOCKET":    filepath.Join(dir, "s"),
				"MNDW_PLUGIN_DIR":        dir,
				services.DeclarationsEnv: `{"hostApi":1,"routes":[` + test.route + `]}`,
			}
			ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)

			defer cancel()

			var stderr bytes.Buffer
			status := mainWith([]string{"--lua", script}, func(name string) (string, bool) {
				value, ok := environment[name]

				return value, ok
			}, ctx, &stderr)

			if status != 0 || stderr.Len() != 0 {
				t.Fatalf("mainWith status=%d stderr=%q, want registered route to start", status, stderr.String())
			}
		})
	}
}

func TestUndeclaredProgramIsNotPermitted(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	source := `local mndw = require("mndw")
mndw.http("GET", "/undeclared", function()
  local proc, code = mndw.process.start({path = "sh", args = {"-c", "printf started"}})
  return {json = {started = proc ~= nil, code = code}}
end)
mndw.http("GET", "/bad-path", function()
  local proc, code = mndw.process.start({path = "bin/tool"})
  return {json = {started = proc ~= nil, code = code}}
end)`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	declarations := `{"hostApi":1,"hostServices":{"process":1},"routes":[{"id":"undeclared","transport":"http","method":"GET","path":"/undeclared"},{"id":"bad-path","transport":"http","method":"GET","path":"/bad-path"}]}`
	harness := startMainForTest(t, []string{"--lua", script}, map[string]string{
		"MNDW_BACKEND_SOCKET":    socket,
		"MNDW_PLUGIN_ID":         "test.plugin",
		"MNDW_PLUGIN_DIR":        dir,
		services.DeclarationsEnv: declarations,
	})

	for _, test := range []struct {
		path     string
		wantCode string
	}{
		{path: "/undeclared", wantCode: "not_permitted"},
		{path: "/bad-path", wantCode: "bad_request"},
	} {
		response, err := harness.client.Get("http://unix" + test.path)
		if err != nil {
			t.Fatalf("GET %s: %v", test.path, err)
		}

		body, readErr := io.ReadAll(response.Body)
		_ = response.Body.Close()

		if readErr != nil || response.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status=%d body=%q readErr=%v", test.path, response.StatusCode, body, readErr)
		}

		var result struct {
			Started bool   `json:"started"`
			Code    string `json:"code"`
		}

		if err := json.Unmarshal(body, &result); err != nil {
			t.Fatalf("decode %s response %q: %v", test.path, body, err)
		}

		if result.Started || result.Code != test.wantCode {
			t.Errorf("GET %s result = %+v, want started=false and code %q", test.path, result, test.wantCode)
		}
	}
}

func TestTwoHostsInOneProcess(t *testing.T) {
	startHost := func(id string) (*mainTestHarness, string) {
		t.Helper()

		dir := t.TempDir()
		script := filepath.Join(dir, "main.lua")
		dataDir := filepath.Join(dir, "data")
		path := "/" + id
		source := `local mndw = require("mndw")
mndw.on_diagnostics(function() return {owner = "` + id + `"} end)
mndw.http("GET", "` + path + `", function()
  assert(mndw.storage.write("owner.json", "` + id + `"))
  mndw.log("host-log-` + id + `")
  return {json = {owner = "` + id + `"}}
end)
`

		if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
			t.Fatal(err)
		}

		harness := startMainForTest(t, []string{"--lua", script}, map[string]string{
			"MNDW_BACKEND_SOCKET":    filepath.Join(dir, "s"),
			"MNDW_PLUGIN_ID":         "test." + id,
			"MNDW_PLUGIN_DIR":        dir,
			"MNDW_PLUGIN_DATA_DIR":   dataDir,
			services.DeclarationsEnv: `{"hostApi":1,"hostServices":{"storage":1},"routes":[{"id":"route","transport":"http","method":"GET","path":"` + path + `"}]}`,
		})

		return harness, dataDir
	}

	first, firstData := startHost("first")
	second, secondData := startHost("second")

	for _, test := range []struct {
		harness *mainTestHarness
		path    string
		owner   string
	}{
		{harness: first, path: "/first", owner: "first"},
		{harness: second, path: "/second", owner: "second"},
	} {
		response, err := test.harness.client.Get("http://unix" + test.path)
		if err != nil {
			t.Fatalf("GET %s: %v", test.path, err)
		}

		var result map[string]string

		if err := json.NewDecoder(response.Body).Decode(&result); err != nil {
			response.Body.Close()
			t.Fatalf("decode %s: %v", test.path, err)
		}

		response.Body.Close()

		if response.StatusCode != http.StatusOK || result["owner"] != test.owner {
			t.Fatalf("GET %s status=%d body=%#v, want owner %q", test.path, response.StatusCode, result, test.owner)
		}
	}

	if response, err := first.client.Get("http://unix/second"); err != nil {
		t.Fatalf("GET first host's undeclared route: %v", err)
	} else {
		response.Body.Close()

		if response.StatusCode != http.StatusNotFound {
			t.Fatalf("first host /second status = %d, want 404", response.StatusCode)
		}
	}

	for _, test := range []struct {
		path string
		want string
	}{
		{path: filepath.Join(firstData, "owner.json"), want: "first"},
		{path: filepath.Join(secondData, "owner.json"), want: "second"},
	} {
		if contents, err := os.ReadFile(test.path); err != nil || string(contents) != test.want {
			t.Fatalf("storage %s = %q err=%v, want %q", test.path, contents, err, test.want)
		}
	}

	first.cancel()
	second.cancel()

	for _, harness := range []*mainTestHarness{first, second} {
		select {
		case status := <-harness.done:
			harness.done <- status

			if status != 0 {
				t.Fatalf("host exited with status %d", status)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("host did not stop")
		}
	}

	if !strings.Contains(first.stderr.String(), "host-log-first") || strings.Contains(first.stderr.String(), "host-log-second") {
		t.Fatalf("first host log = %q, want only its own entry", first.stderr.String())
	}

	if !strings.Contains(second.stderr.String(), "host-log-second") || strings.Contains(second.stderr.String(), "host-log-first") {
		t.Fatalf("second host log = %q, want only its own entry", second.stderr.String())
	}
}

func TestRelativeProgramRunsFromBackendWhenHostWorkingDirectoryDiffers(t *testing.T) {
	dir := t.TempDir()
	backendDir := filepath.Join(dir, "backend")

	if err := os.Mkdir(backendDir, 0o700); err != nil {
		t.Fatal(err)
	}

	program := filepath.Join(backendDir, "run.sh")

	if err := os.WriteFile(program, []byte("#!/bin/sh\nprintf 'backend-program\\n'\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	source := `local mndw = require("mndw")
mndw.http("GET", "/run", function()
  local proc, code, message = mndw.process.start({path = "./run.sh"})
  assert(proc ~= nil, tostring(code) .. ":" .. tostring(message))
  local line = proc:read_line()
  local exit = proc:wait()
  return {json = {line = line, code = exit.code}}
end)`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	declarations := `{"hostApi":1,"capabilities":["exec:./run.sh"],"hostServices":{"process":1},"routes":[{"id":"run","transport":"http","method":"GET","path":"/run"}]}`
	harness := startMainForTest(t, []string{"--lua", script}, map[string]string{
		"MNDW_BACKEND_SOCKET":    socket,
		"MNDW_PLUGIN_ID":         "test.plugin",
		"MNDW_PLUGIN_DIR":        dir,
		services.DeclarationsEnv: declarations,
	})
	response, err := harness.client.Get("http://unix/run")
	if err != nil {
		t.Fatalf("GET /run: %v", err)
	}

	body, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if readErr != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("GET /run status=%d body=%q readErr=%v", response.StatusCode, body, readErr)
	}

	var result struct {
		Line string `json:"line"`
		Code int    `json:"code"`
	}

	if err := json.Unmarshal(body, &result); err != nil {
		t.Fatalf("decode /run response %q: %v", body, err)
	}

	if result.Line != "backend-program" || result.Code != 0 {
		t.Fatalf("/run result = %+v, want backend program output and exit 0", result)
	}
}

func TestRunUsesPluginSpellingAsArgv0ForSymlinkedProgram(t *testing.T) {
	dir := t.TempDir()
	backendDir := filepath.Join(dir, "backend")

	if err := os.Mkdir(backendDir, 0o700); err != nil {
		t.Fatal(err)
	}

	testBinary, err := os.Executable()
	if err != nil {
		t.Fatalf("test executable: %v", err)
	}

	if err := os.Symlink(testBinary, filepath.Join(backendDir, "probe")); err != nil {
		t.Fatalf("symlink helper binary: %v", err)
	}

	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	source := `local mndw = require("mndw")
mndw.http("GET", "/argv0", function()
  local proc, code, message = mndw.process.start({
    path = "./probe",
    args = {"-test.run=^TestRunArgv0HelperProcess$"},
    env = {RUN_ARGV0_HELPER = "1"}
  })
  assert(proc ~= nil, tostring(code) .. ":" .. tostring(message))
  local line = proc:read_line()
  local exit = proc:wait()
  return {json = {line = line, code = exit.code}}
end)`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	harness := startMainForTest(t, []string{"--lua", script}, map[string]string{
		"MNDW_BACKEND_SOCKET":    socket,
		"MNDW_PLUGIN_ID":         "test.plugin",
		"MNDW_PLUGIN_DIR":        dir,
		services.DeclarationsEnv: `{"hostApi":1,"capabilities":["exec:*"],"hostServices":{"process":1},"routes":[{"id":"argv0","transport":"http","method":"GET","path":"/argv0"}]}`,
	})
	// The race-instrumented test binary needs more startup time when launched as the child.
	harness.client.Timeout = 5 * time.Second

	response, err := harness.client.Get("http://unix/argv0")
	if err != nil {
		t.Fatalf("GET /argv0: %v", err)
	}

	body, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if readErr != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("GET /argv0 status=%d body=%q readErr=%v", response.StatusCode, body, readErr)
	}

	var result struct {
		Line string `json:"line"`
		Code int    `json:"code"`
	}

	if err := json.Unmarshal(body, &result); err != nil {
		t.Fatalf("decode /argv0 response %q: %v", body, err)
	}

	if result.Line != "./probe" || result.Code != 0 {
		t.Fatalf("/argv0 result = %+v, want argv[0] ./probe and exit 0", result)
	}
}

func TestRunArgv0HelperProcess(t *testing.T) {
	if os.Getenv("RUN_ARGV0_HELPER") != "1" {
		return
	}

	_, _ = io.WriteString(os.Stdout, os.Args[0]+"\n")

	os.Exit(0)
}

type mainTestHarness struct {
	client    *http.Client
	transport *http.Transport
	cancel    context.CancelFunc
	done      chan int
	stderr    *bytes.Buffer
}

func startMainForTest(t *testing.T, args []string, environment map[string]string) *mainTestHarness {
	t.Helper()

	ctx, cancel := context.WithCancel(context.Background())
	var stderr bytes.Buffer
	done := make(chan int, 1)

	go func() {
		done <- mainWith(args, func(name string) (string, bool) {
			value, ok := environment[name]

			return value, ok
		}, ctx, &stderr)
	}()

	socket := environment["MNDW_BACKEND_SOCKET"]
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{Timeout: 100 * time.Millisecond}).DialContext(ctx, "unix", socket)
	}}
	client := &http.Client{Transport: transport, Timeout: time.Second}
	harness := &mainTestHarness{client: client, transport: transport, cancel: cancel, done: done, stderr: &stderr}

	t.Cleanup(func() {
		cancel()
		transport.CloseIdleConnections()

		select {
		case status := <-done:
			if status != 0 {
				t.Errorf("mainWith status=%d", status)
			}
		case <-time.After(2 * time.Second):
			t.Error("mainWith did not stop")
		}
	})

	deadline := time.NewTimer(2 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://unix/_mndw/ready", nil)
		if err == nil {
			response, requestErr := client.Do(request)

			if requestErr == nil {
				_ = response.Body.Close()

				if response.StatusCode == http.StatusOK {
					return harness
				}
			}
		}

		select {
		case <-deadline.C:
			t.Fatal("host did not start listening before deadline")
		case <-ticker.C:
		}
	}
}

func TestMainPassesArgumentsAndPluginEnvironmentToLua(t *testing.T) {
	dir, err := os.MkdirTemp("", "lua3run")
	if err != nil {
		t.Fatalf("make runtime directory: %v", err)
	}

	defer os.RemoveAll(dir)

	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	dataDir := filepath.Join(dir, "data")
	runtimeDir := filepath.Join(dir, "runtime")
	source := `
local mndw = require("mndw")
mndw.http("GET", "/config", function()
  return {json = {
    args = mndw.args,
    id = mndw.plugin.id,
    dir = mndw.plugin.dir,
    dataDir = mndw.plugin.data_dir,
    runtimeDir = mndw.plugin.runtime_dir
  }}
end)
`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatalf("write script: %v", err)
	}

	environment := map[string]string{
		"MNDW_BACKEND_SOCKET":     socket,
		"MNDW_BACKEND_PROTOCOL":   "1",
		"MNDW_PLUGIN_ID":          "test.plugin",
		"MNDW_PLUGIN_DIR":         dir,
		"MNDW_PLUGIN_DATA_DIR":    dataDir,
		"MNDW_PLUGIN_RUNTIME_DIR": runtimeDir,
		services.DeclarationsEnv:  `{"hostApi":1,"routes":[{"id":"config","transport":"http","method":"GET","path":"/config"}]}`,
	}
	lookup := func(name string) (string, bool) {
		value, ok := environment[name]

		return value, ok
	}
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan int, 1)
	var stderr bytes.Buffer

	go func() {
		finished <- mainWith([]string{"--lua", script, "one", "two"}, lookup, ctx, &stderr)
	}()

	defer func() {
		cancel()

		select {
		case status := <-finished:
			if status != 0 {
				t.Errorf("runner exit status = %d, stderr %q", status, stderr.String())
			}
		case <-time.After(2 * time.Second):
			t.Error("runner did not stop after context cancellation")
		}
	}()

	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 100 * time.Millisecond}).DialContext(ctx, "unix", socket)
		},
	}

	defer transport.CloseIdleConnections()

	client := &http.Client{Transport: transport, Timeout: time.Second}
	deadline := time.NewTimer(2 * time.Second)
	ticker := time.NewTicker(10 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	var response *http.Response

	for response == nil {
		select {
		case <-deadline.C:
			t.Fatal("runner did not serve config route before deadline")
		case <-ticker.C:
			candidate, requestErr := client.Get("http://unix/config")

			if requestErr == nil {
				response = candidate
			}
		}
	}

	body, err := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("config response status=%d err=%v body=%s", response.StatusCode, err, body)
	}

	var got struct {
		Args       []string `json:"args"`
		ID         string   `json:"id"`
		Dir        string   `json:"dir"`
		DataDir    string   `json:"dataDir"`
		RuntimeDir string   `json:"runtimeDir"`
	}

	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("decode config response %q: %v", body, err)
	}

	if len(got.Args) != 2 || got.Args[0] != "one" || got.Args[1] != "two" {
		t.Errorf("script arguments = %q", got.Args)
	}

	if got.ID != "test.plugin" || got.Dir != dir || got.DataDir != dataDir || got.RuntimeDir != runtimeDir {
		t.Errorf("plugin metadata = %+v", got)
	}
}
