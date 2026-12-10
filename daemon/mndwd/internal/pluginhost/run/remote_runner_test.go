//go:build linux

package run

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
)

// routerDir is a per-test directory with a fake `ssh` on the test's PATH. Programs put in router/ are the pretend
// router's. The fake itself is the runner package's test helper.
type routerDir struct {
	root   string
	router string
	state  string
	path   string
}

func newRouterDir(t *testing.T) routerDir {
	t.Helper()

	root, err := os.MkdirTemp("", "mwr")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(root) })

	dir := routerDir{root: root, router: filepath.Join(root, "router"), state: filepath.Join(root, "state")}
	hostBin := filepath.Join(root, "hostbin")

	for _, path := range []string{dir.router, dir.state, hostBin} {
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	script, err := os.ReadFile(filepath.Join("..", "runner", "testdata", "fake-ssh.sh"))
	if err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(hostBin, "ssh"), script, 0o755); err != nil {
		t.Fatal(err)
	}

	dir.path = hostBin + string(os.PathListSeparator) + os.Getenv("PATH")

	// The pretend router keeps its programs in router/, which the real router PATH does not list.
	previous := routerPath
	routerPath = dir.router + ":/usr/bin:/bin"

	t.Cleanup(func() { routerPath = previous })

	t.Setenv("PATH", dir.path)
	t.Setenv("FAKE_SSH_DIR", dir.state)
	t.Setenv("FAKE_ROUTER_PATH", dir.router+":/usr/bin:/bin")

	for _, name := range []string{
		"FAKE_SSH_FAIL", "FAKE_SSH_RAW", "FAKE_SSH_NO_LEADER", "FAKE_SSH_SHELL", "FAKE_SSH_SILENT",
		"FAKE_SSH_KILL_DELAY", "FAKE_SSH_KILL_FAILS",
	} {
		t.Setenv(name, "")
	}

	return dir
}

func (dir routerDir) program(t *testing.T, name, body string) {
	t.Helper()

	if err := os.WriteFile(filepath.Join(dir.router, name), []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

// setting is the value of DevExecSSHEnv that points at this directory's fake master.
func (dir routerDir) setting() string {
	value, _ := json.Marshal(services.DevExecSSH{Target: "root@router.test", Control: filepath.Join(dir.root, "m.sock")})

	return string(value)
}

func (dir routerDir) runCalls(t *testing.T) int {
	t.Helper()

	metas, err := filepath.Glob(filepath.Join(dir.state, "call-*.meta"))
	if err != nil {
		t.Fatal(err)
	}

	count := 0

	for _, meta := range metas {
		data, readErr := os.ReadFile(meta)

		if readErr != nil {
			t.Fatal(readErr)
		}

		if strings.Contains(string(data), "kind=run") {
			count++
		}
	}

	return count
}

type recordingRunner struct {
	started []runner.Program
	err     error
}

func (recording *recordingRunner) Start(program runner.Program) (runner.Process, error) {
	recording.started = append(recording.started, program)

	return nil, recording.err
}

func TestOwnFileRunsLocally(t *testing.T) {
	for _, mode := range []string{"lua", "native guest"} {
		t.Run(mode, func(t *testing.T) {
			dir := shortRunDir(t)

			if err := os.MkdirAll(filepath.Join(dir, "backend"), 0o755); err != nil {
				t.Fatal(err)
			}

			if err := os.WriteFile(filepath.Join(dir, "backend", "own.sh"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
				t.Fatal(err)
			}

			environment := map[string]string{
				"MNDW_BACKEND_SOCKET":    filepath.Join(dir, "s"),
				"MNDW_PLUGIN_ID":         "test.remote",
				"MNDW_PLUGIN_DIR":        dir,
				services.DeclarationsEnv: `{"capabilities":["exec:*,./own.sh"]}`,
			}
			args := []string{"--lua", "main.lua"}

			if mode == "native guest" {
				args = []string{"--guest", "guest"}
			}

			options, err := parseHostArguments(args, io.Discard)
			if err != nil {
				t.Fatal(err)
			}

			remote := &recordingRunner{err: os.ErrNotExist}
			built, err := buildHost(options, lookupMap(environment), io.Discard, hostSettings{remote: remote})
			if err != nil {
				t.Fatal(err)
			}

			defer built.release()

			if (built.processes != nil) != (mode == "native guest") {
				t.Fatalf("tracked runner = %v in %s mode", built.processes != nil, mode)
			}

			start := func(path string) error {
				resolved, resolveErr := built.config.ProcessResolve(path)

				if resolveErr != nil {
					t.Fatalf("resolve %q: %v", path, resolveErr)
				}

				process, startErr := built.config.ProcessRunner.Start(runner.Program{Path: resolved, Argv0: path})

				if startErr == nil {
					_ = process.Wait()
					_ = process.Close()
				}

				return startErr
			}

			if err := start("./own.sh"); err != nil {
				t.Fatalf("own file: %v", err)
			}

			if len(remote.started) != 0 {
				t.Fatalf("the plugin's own file went to the remote runner: %+v", remote.started)
			}

			for _, path := range []string{"traceroute", "/bin/true"} {
				if err := start(path); err != os.ErrNotExist {
					t.Fatalf("%q: error %v, want the remote runner's answer", path, err)
				}
			}

			if len(remote.started) != 2 || remote.started[0].Path != "traceroute" || remote.started[1].Argv0 != "/bin/true" {
				t.Fatalf("remote runner got %+v, want traceroute and /bin/true", remote.started)
			}
		})
	}
}

func TestRemoteRunnerSettingIsReadWhereTheHostReadsItsEnvironment(t *testing.T) {
	dir := newRouterDir(t)
	asked := map[string]bool{}
	lookupWith := func(environment map[string]string) func(string) (string, bool) {
		return func(name string) (string, bool) {
			asked[name] = true
			value, ok := environment[name]

			return value, ok
		}
	}
	options := hostOptions{luaScript: "main.lua"}

	chosen, err := remoteRunnerFromEnvironment(options, lookupWith(nil), io.Discard)

	if err != nil || chosen != nil {
		t.Fatalf("without the setting: %v, %v, want no runner", chosen, err)
	}

	chosen, err = remoteRunnerFromEnvironment(options, lookupWith(map[string]string{services.DevExecSSHEnv: ""}), io.Discard)

	if err != nil || chosen != nil {
		t.Fatalf("with an empty setting: %v, %v, want no runner", chosen, err)
	}

	chosen, err = remoteRunnerFromEnvironment(options, lookupWith(map[string]string{services.DevExecSSHEnv: dir.setting()}), io.Discard)

	if err != nil || chosen == nil {
		t.Fatalf("with the setting: %v, %v, want a runner", chosen, err)
	}

	if _, isRemote := chosen.(*runner.Remote); !isRemote {
		t.Fatalf("runner = %T, want *runner.Remote", chosen)
	}

	testOptions := hostOptions{luaScript: "main.lua", testMode: true}
	chosen, err = remoteRunnerFromEnvironment(testOptions, lookupWith(map[string]string{services.DevExecSSHEnv: dir.setting()}), io.Discard)

	if err != nil || chosen != nil {
		t.Fatalf("under the test host: %v, %v, want no runner: its programs are scripted", chosen, err)
	}

	if _, err := remoteRunnerFromEnvironment(options, lookupWith(map[string]string{services.DevExecSSHEnv: "root@router"}), io.Discard); err == nil {
		t.Fatal("a setting that is not JSON was accepted")
	}
}

func TestInvalidRemoteSettingStopsTheHost(t *testing.T) {
	dir := shortRunDir(t)
	stderr := &notifyingBuffer{changed: make(chan struct{}, 1)}
	environment := map[string]string{
		"MNDW_BACKEND_SOCKET":    filepath.Join(dir, "s"),
		"MNDW_PLUGIN_ID":         "test.remote",
		"MNDW_PLUGIN_DIR":        dir,
		services.DeclarationsEnv: `{}`,
		services.DevExecSSHEnv:   "root@router",
	}

	scriptPath := filepath.Join(dir, "main.lua")

	if err := os.WriteFile(scriptPath, []byte(remoteLua), 0o600); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancel()

	status := mainWith(ctx, []string{"--lua", scriptPath}, mainConfig{lookup: lookupMap(environment), stderr: stderr})

	if status != 1 || !strings.Contains(stderr.String(), services.DevExecSSHEnv) {
		t.Fatalf("status %d, stderr %q, want 1 and a message naming %s", status, stderr.String(), services.DevExecSSHEnv)
	}
}

const remoteLua = `local mndw = require("mndw")
local function run(path)
  local proc, code, message = mndw.process.start({path = path})
  if proc == nil then
    return {json = {started = false, code = code, message = message}}
  end
  local lines = {}
  while true do
    local line = proc:read_line()
    if line == nil then break end
    table.insert(lines, line)
  end
  local exit = proc:wait()
  return {json = {started = true, lines = lines, code = exit.code}}
end
mndw.http("GET", "/system", function() return run("traceroute") end)
mndw.http("GET", "/own", function() return run("./own.sh") end)
mndw.http("GET", "/missing", function() return run("no-such-program") end)
`

type luaAnswer struct {
	Message string   `json:"message"`
	Started bool     `json:"started"`
	Code    any      `json:"code"`
	Lines   []string `json:"lines"`
}

func getLua(t *testing.T, harness *mainTestHarness, path string) luaAnswer {
	t.Helper()

	response, err := harness.client.Get("http://unix" + path)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}

	body, _ := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("GET %s status %d body %q", path, response.StatusCode, body)
	}

	var answer luaAnswer

	if err := json.Unmarshal(body, &answer); err != nil {
		t.Fatalf("decode %q: %v", body, err)
	}

	return answer
}

func remoteLuaHost(t *testing.T, setting func(routerDir) string) (routerDir, *mainTestHarness) {
	t.Helper()

	router := newRouterDir(t)

	router.program(t, "traceroute", `echo "from the router"`)

	dir := shortRunDir(t)

	if err := os.MkdirAll(filepath.Join(dir, "backend"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(dir, "backend", "own.sh"), []byte("#!/bin/sh\necho from the plugin\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	scriptPath := filepath.Join(dir, "main.lua")

	if err := os.WriteFile(scriptPath, []byte(remoteLua), 0o600); err != nil {
		t.Fatal(err)
	}

	declarations := `{"capabilities":["exec:traceroute,no-such-program,./own.sh"],"hostServices":{"process":1},"routes":[` +
		`{"id":"system","transport":"http","method":"GET","path":"system"},` +
		`{"id":"missing","transport":"http","method":"GET","path":"missing"},` +
		`{"id":"own","transport":"http","method":"GET","path":"own"}]}`
	environment := childTestHostEnvironment(t, dir, filepath.Join(dir, "data"), filepath.Join(dir, "runtime"), declarations)
	environment["PATH"] = router.path

	if value := setting(router); value != "" {
		environment[services.DevExecSSHEnv] = value
	}

	return router, startMainForTest(t, []string{"--lua", scriptPath}, environment)
}

func TestLuaHostRunsSystemProgramsOnTheRouterAndOwnFilesHere(t *testing.T) {
	router, harness := remoteLuaHost(t, routerDir.setting)

	system := getLua(t, harness, "/system")

	if !system.Started || len(system.Lines) != 1 || system.Lines[0] != "from the router" || system.Code != float64(0) {
		t.Fatalf("/system = %+v", system)
	}

	if calls := router.runCalls(t); calls != 1 {
		t.Fatalf("%d ssh run calls after a system program, want 1", calls)
	}

	own := getLua(t, harness, "/own")

	if !own.Started || len(own.Lines) != 1 || own.Lines[0] != "from the plugin" {
		t.Fatalf("/own = %+v", own)
	}

	if calls := router.runCalls(t); calls != 1 {
		t.Fatalf("%d ssh run calls after the plugin's own file, want still 1", calls)
	}
}

func TestHostWithoutTheSettingNeverCallsSSH(t *testing.T) {
	router, harness := remoteLuaHost(t, func(routerDir) string { return "" })

	system := getLua(t, harness, "/system")

	if system.Started || fmt.Sprint(system.Code) != "not_found" {
		t.Fatalf("/system = %+v, want a local start that is not_found", system)
	}

	if calls := router.runCalls(t); calls != 0 {
		t.Fatalf("%d ssh calls without the setting", calls)
	}
}

func TestNativeGuestHostRunsSystemProgramsOnTheRouter(t *testing.T) {
	router := newRouterDir(t)

	router.program(t, "traceroute", `echo "from the router"`)

	dir := shortRunDir(t)
	eventsPath := filepath.Join(dir, "events.jsonl")
	script := fmt.Sprintf(`{"startProcess":true,"processPath":"traceroute","eventFile":%q}`, eventsPath)
	declarations := `{"capabilities":["exec:traceroute"],"hostServices":{"process":1}}`
	_ = startNativeGuestService(t, dir, script, declarations, map[string]string{
		"PATH":                 router.path,
		services.DevExecSSHEnv: router.setting(),
	})

	if got := readNativeGuestChildLines(t, eventsPath, 1); len(got) != 1 || got[0] != "from the router" {
		t.Fatalf("native guest's program printed %v, want the router's line", got)
	}

	if calls := router.runCalls(t); calls != 1 {
		t.Fatalf("%d ssh run calls, want 1", calls)
	}
}

func TestHostSendsTheRouterPathOfADeviceDaemon(t *testing.T) {
	if routerPath != runner.RouterPath {
		t.Fatalf("the host's router PATH is %q, want runner.RouterPath", routerPath)
	}

	router := newRouterDir(t)

	router.program(t, "show-path", `echo "$PATH"`)

	// This row is about the real constant; the pretend router's programs are found by their absolute path.
	routerPath = runner.RouterPath

	dir := shortRunDir(t)
	eventsPath := filepath.Join(dir, "events.jsonl")
	program := filepath.Join(router.router, "show-path")
	script := fmt.Sprintf(`{"startProcess":true,"processPath":%q,"eventFile":%q}`, program, eventsPath)
	_ = startNativeGuestService(t, dir, script, `{"capabilities":["exec:*"],"hostServices":{"process":1}}`, map[string]string{
		"PATH":                 router.path,
		services.DevExecSSHEnv: router.setting(),
	})

	if got := readNativeGuestChildLines(t, eventsPath, 1); len(got) != 1 || got[0] != runner.RouterPath {
		t.Fatalf("the program saw PATH %v, want %q", got, runner.RouterPath)
	}
}

func TestMissingSystemProgramGivesAClearErrorAndLogLine(t *testing.T) {
	_, harness := remoteLuaHost(t, routerDir.setting)

	missing := getLua(t, harness, "/missing")

	if missing.Started || fmt.Sprint(missing.Code) != "not_found" ||
		!strings.Contains(missing.Message, `"no-such-program"`) || !strings.Contains(missing.Message, "PATH="+routerPath) {
		t.Fatalf("/missing = %+v, want not_found naming the program and the PATH searched", missing)
	}

	if log := harness.stderr.String(); !strings.Contains(log, `"no-such-program"`) || !strings.Contains(log, "PATH="+routerPath) {
		t.Fatalf("host log %q does not name the program and the PATH", log)
	}
}

func TestRecordSettingSavesTheRouterRunsOfOneProgram(t *testing.T) {
	scenarios := filepath.Join(t.TempDir(), "test", "scenarios")
	_, harness := remoteLuaHost(t, func(router routerDir) string {
		value, _ := json.Marshal(services.DevExecSSH{
			Target:  "root@router.test",
			Control: filepath.Join(router.root, "m.sock"),
			Record:  &services.DevExecRecord{Program: "traceroute", Dir: scenarios},
		})

		return string(value)
	})

	if system := getLua(t, harness, "/system"); !system.Started {
		t.Fatalf("/system = %+v", system)
	}

	_ = getLua(t, harness, "/own")
	_ = getLua(t, harness, "/missing")

	saved, err := runner.NewScriptedFile(filepath.Join(scenarios, "traceroute-1.json"), nil)
	if err != nil {
		t.Fatalf("the router run was not saved as a scenario: %v", err)
	}

	if _, err := saved.Start(runner.Program{Path: "traceroute"}); err != nil {
		t.Fatalf("the saved scenario does not replay: %v", err)
	}

	if entries, _ := os.ReadDir(scenarios); len(entries) != 1 {
		t.Fatalf("saved %v, want only the one run of the recorded program", entries)
	}
}
