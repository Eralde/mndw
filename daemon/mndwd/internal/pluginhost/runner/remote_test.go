//go:build linux

package runner

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/pluginhost/services"
)

const fakeToken = "0123456789abcdef0123456789abcdef"

// fakeRouter is a per-test directory with a fake `ssh` on the test's PATH and the programs of a pretend router.
type fakeRouter struct {
	t       *testing.T
	root    string
	router  string
	state   string
	remotes []*Remote
}

func newFakeRouter(t *testing.T) *fakeRouter {
	t.Helper()

	root := t.TempDir()
	router := &fakeRouter{
		t:      t,
		root:   root,
		router: filepath.Join(root, "router"),
		state:  filepath.Join(root, "state"),
	}
	hostBin := filepath.Join(root, "hostbin")

	for _, dir := range []string{router.router, router.state, hostBin} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	script, err := os.ReadFile(filepath.Join("testdata", "fake-ssh.sh"))
	if err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(hostBin, "ssh"), script, 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv("PATH", hostBin+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("FAKE_SSH_DIR", router.state)
	t.Setenv("FAKE_ROUTER_PATH", router.router+":/usr/bin:/bin")

	for _, name := range []string{
		"FAKE_SSH_FAIL", "FAKE_SSH_RAW", "FAKE_SSH_NO_LEADER", "FAKE_SSH_SHELL", "FAKE_SSH_SILENT",
		"FAKE_SSH_KILL_DELAY", "FAKE_SSH_KILL_FAILS", "FAKE_SSH_KILL_IGNORED", "FAKE_SSH_CHECK_HANG",
	} {
		t.Setenv(name, "")
	}

	t.Cleanup(router.waitForIdle)

	return router
}

func (router *fakeRouter) program(name string, body string) {
	router.t.Helper()

	path := filepath.Join(router.router, name)

	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		router.t.Fatal(err)
	}
}

func (router *fakeRouter) remote(mutate func(*RemoteConfig)) (*Remote, *syncBuffer) {
	router.t.Helper()

	log := &syncBuffer{}
	config := RemoteConfig{
		Target:          "root@router.test",
		Control:         filepath.Join(router.root, "m.sock"),
		Log:             log,
		StartTimeout:    10 * time.Second,
		KillCoalesce:    5 * time.Millisecond,
		KillCallTimeout: 10 * time.Second,
		Token:           func() string { return fakeToken },
	}

	if mutate != nil {
		mutate(&config)
	}

	remote, err := NewRemote(config)
	if err != nil {
		router.t.Fatalf("NewRemote: %v", err)
	}

	router.remotes = append(router.remotes, remote)

	return remote, log
}

// waitForIdle waits for run and kill ssh helpers to finish before TempDir removes their state directory.
func (router *fakeRouter) waitForIdle() {
	router.t.Helper()

	timer := time.NewTimer(25 * time.Second)
	ticker := time.NewTicker(time.Millisecond)

	defer timer.Stop()

	defer ticker.Stop()

	for {
		idle := true

		for _, remote := range router.remotes {
			remote.mu.Lock()

			busy := remote.running != 0 || remote.loop

			remote.mu.Unlock()

			if busy {
				idle = false

				break
			}
		}

		if idle {
			for _, call := range router.readCalls("kill") {
				if call.end == 0 {
					router.t.Errorf("kill call %d has no end record after the remote became idle", call.pid)
				}
			}

			return
		}

		select {
		case <-ticker.C:
		case <-timer.C:
			router.t.Error("fake router ssh helpers did not finish within 25 s")

			return
		}
	}
}

type fakeCall struct {
	kind, command, target, port, batch, control string
	begin, end, pid                             int64
}

// calls returns the recorded calls of one kind in the order they began. It waits for kill calls to finish writing.
func (router *fakeRouter) calls(kind string, want int) []fakeCall {
	router.t.Helper()

	deadline := time.Now().Add(10 * time.Second)

	for {
		found := router.readCalls(kind)
		complete := len(found) >= want

		for _, call := range found {
			if call.end == 0 && kind == "kill" {
				complete = false
			}
		}

		if complete || time.Now().After(deadline) {
			return found
		}

		time.Sleep(20 * time.Millisecond)
	}
}

func (router *fakeRouter) startedCalls(kind string, want int) []fakeCall {
	router.t.Helper()

	timer := time.NewTimer(10 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer timer.Stop()

	defer ticker.Stop()

	for {
		found := router.readCalls(kind)

		if len(found) >= want {
			return found
		}

		select {
		case <-ticker.C:
		case <-timer.C:
			router.t.Fatalf("only %d %s calls started, want %d", len(found), kind, want)
		}
	}
}

func (router *fakeRouter) readCalls(kind string) []fakeCall {
	router.t.Helper()

	metas, err := filepath.Glob(filepath.Join(router.state, "call-*.meta"))
	if err != nil {
		router.t.Fatal(err)
	}

	var found []fakeCall

	for _, meta := range metas {
		data, readErr := os.ReadFile(meta)

		if readErr != nil {
			router.t.Fatal(readErr)
		}

		call := fakeCall{}

		for _, line := range strings.Split(string(data), "\n") {
			key, value, _ := strings.Cut(line, "=")

			switch key {
			case "kind":
				call.kind = value
			case "target":
				call.target = value
			case "port":
				call.port = value
			case "batch":
				call.batch = value
			case "control":
				call.control = value
			case "begin":
				call.begin, _ = strconv.ParseInt(value, 10, 64)
			case "end":
				call.end, _ = strconv.ParseInt(value, 10, 64)
			case "pid":
				call.pid, _ = strconv.ParseInt(value, 10, 64)
			}
		}

		if call.kind != kind {
			continue
		}

		command, _ := os.ReadFile(strings.TrimSuffix(meta, ".meta") + ".cmd")
		call.command = string(command)

		found = append(found, call)
	}

	sort.Slice(found, func(i, j int) bool { return found[i].begin < found[j].begin })

	return found
}

type syncBuffer struct {
	mu   sync.Mutex
	data bytes.Buffer
}

func (buffer *syncBuffer) Write(data []byte) (int, error) {
	buffer.mu.Lock()

	defer buffer.mu.Unlock()

	return buffer.data.Write(data)
}

func (buffer *syncBuffer) String() string {
	buffer.mu.Lock()

	defer buffer.mu.Unlock()

	return buffer.data.String()
}

type finished struct {
	stdout, stderr string
	exit           Exit
}

// finish reads both streams to their end and waits for the exit, failing the test after 25 s.
func finish(t *testing.T, process Process) finished {
	t.Helper()

	result := make(chan finished, 1)

	go func() {
		var stdout, stderr []byte
		var group sync.WaitGroup

		group.Add(2)

		go func() {
			defer group.Done()

			stdout, _ = io.ReadAll(process.Stdout())
		}()

		go func() {
			defer group.Done()

			stderr, _ = io.ReadAll(process.Stderr())
		}()

		exit := process.Wait()

		group.Wait()

		result <- finished{stdout: string(stdout), stderr: string(stderr), exit: exit}
	}()

	select {
	case done := <-result:
		if err := process.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}

		return done
	case <-time.After(25 * time.Second):
		t.Fatal("the run did not end within 25 s")

		return finished{}
	}
}

func startOK(t *testing.T, remote *Remote, program Program) Process {
	t.Helper()

	process, err := remote.Start(program)
	if err != nil {
		t.Fatalf("Start(%q): %v", program.Path, err)
	}

	return process
}

// firstLine reads one line of a run's stdout byte by byte, so nothing after it is consumed.
func firstLine(t *testing.T, process Process) string {
	t.Helper()

	line := make(chan string, 1)

	go func() {
		var text []byte
		one := make([]byte, 1)

		for {
			if _, err := process.Stdout().Read(one); err != nil || one[0] == '\n' {
				line <- string(text)

				return
			}

			text = append(text, one[0])
		}
	}()

	select {
	case text := <-line:
		return text
	case <-time.After(15 * time.Second):
		t.Fatal("no output line within 15 s")

		return ""
	}
}

// hangingRun starts a program that prints "<pid> <group>" and then sleeps for 20 s; it returns the run and the group.
func hangingRun(t *testing.T, remote *Remote) (Process, int) {
	t.Helper()

	process := startOK(t, remote, Program{Path: "hang"})
	fields := strings.Fields(firstLine(t, process))

	if len(fields) != 2 {
		t.Fatalf("hang printed %q, want pid and group", fields)
	}

	pid, _ := strconv.Atoi(fields[0])
	group, _ := strconv.Atoi(fields[1])

	if pid <= 1 || group <= 1 {
		t.Fatalf("hang reported pid %d and group %d", pid, group)
	}

	if process.PID() != pid {
		t.Fatalf("PID() = %d, want the program's pid on the router, %d", process.PID(), pid)
	}

	return process, group
}

func (router *fakeRouter) addHang() {
	router.program("hang", `echo "$$ $PPID"; exec sleep 20`)
}

func TestQuoteWordSurvivesAShell(t *testing.T) {
	for _, word := range []string{"", "a b", "it's", "$HOME", "x\ny", `a"b`, "`id`", `back\slash`, "-n", "*", "'", "''"} {
		out, err := exec.Command("sh", "-c", "printf '[%s]' "+quoteWord(word)).Output()
		if err != nil {
			t.Fatalf("word %q: %v", word, err)
		}

		if string(out) != "["+word+"]" {
			t.Errorf("word %q came back as %q", word, out)
		}
	}
}

func TestScriptShape(t *testing.T) {
	script, err := remoteScript(fakeToken, Program{Path: "traceroute", Args: []string{"-n", "a b"}, PluginID: "p.one"}, "")
	if err != nil {
		t.Fatal(err)
	}

	for _, banned := range []string{"sh -c", "$0", "$1", "$@", "$*", "setsid", "sleep 0.", " -- "} {
		if strings.Contains(script, banned) {
			t.Errorf("script contains %q:\n%s", banned, script)
		}
	}

	for _, wanted := range []string{"/proc/$$/stat", "not-leader", "not-found", "'a b'", "'traceroute'", "exit \"$code\""} {
		if !strings.Contains(script, wanted) {
			t.Errorf("script lacks %q:\n%s", wanted, script)
		}
	}

	if strings.Contains(script, "\n") {
		t.Errorf("script has a newline; the NDM shell has only been measured on one-line commands:\n%s", script)
	}

	if strings.Contains(script, "PATH=") {
		t.Errorf("script sets PATH although none was configured:\n%s", script)
	}

	withPath, err := remoteScript(fakeToken, Program{Path: "x"}, "/opt/bin:/bin")

	if err != nil || !strings.Contains(withPath, "PATH='/opt/bin:/bin'") {
		t.Errorf("configured PATH missing: %v\n%s", err, withPath)
	}
}

func TestNewRemoteRefusesBadTargets(t *testing.T) {
	for _, config := range []RemoteConfig{
		{Control: "/tmp/x"},
		{Target: "root@r"},
		{Target: "-oProxyCommand=x", Control: "/tmp/x"},
	} {
		if _, err := NewRemote(config); err == nil {
			t.Errorf("NewRemote(%+v) accepted it", config)
		}
	}
}

func TestSSHGetsTargetPortControlAndBatchMode(t *testing.T) {
	router := newFakeRouter(t)

	router.program("quick", `exit 0`)

	remote, _ := router.remote(func(config *RemoteConfig) { config.Target = "root@router.test:2222" })
	process := startOK(t, remote, Program{Path: "quick"})
	done := finish(t, process)

	if done.exit.Code != 0 {
		t.Fatalf("exit = %+v", done.exit)
	}

	runs := router.calls("run", 1)
	checks := router.calls("check", 1)

	if len(runs) != 1 || len(checks) != 1 {
		t.Fatalf("calls: %d runs, %d checks, want 1 and 1", len(runs), len(checks))
	}

	for _, call := range append(runs, checks...) {
		if call.target != "root@router.test" || call.control != filepath.Join(router.root, "m.sock") {
			t.Errorf("%s call went to %q through %q", call.kind, call.target, call.control)
		}
	}

	if runs[0].port != "2222" || runs[0].batch != "yes" {
		t.Errorf("run call port %q, BatchMode %q, want 2222 and yes", runs[0].port, runs[0].batch)
	}

	if checks[0].begin > runs[0].begin {
		t.Errorf("the master was checked after the run began")
	}
}

func TestArgumentWithQuotesArrivesAsOneWord(t *testing.T) {
	router := newFakeRouter(t)

	router.program("echo-args", `for word in "$@"; do printf '[%s]\n' "$word"; done`)

	remote, _ := router.remote(nil)
	args := []string{"a b", "it's", "$HOME", "x\ny", "", `"q"`, "`id`", "-n"}
	done := finish(t, startOK(t, remote, Program{Path: "echo-args", Args: args}))
	want := "[a b]\n[it's]\n[$HOME]\n[x\ny]\n[]\n[\"q\"]\n[`id`]\n[-n]\n"

	if done.stdout != want || done.exit.Code != 0 {
		t.Fatalf("stdout %q, exit %+v, want %q", done.stdout, done.exit, want)
	}
}

func TestWrapperRunsUnderAShellThatDropsArguments(t *testing.T) {
	router := newFakeRouter(t)

	router.program("echo-args", `for word in "$@"; do printf '[%s]\n' "$word"; done`)

	shim := filepath.Join(router.root, "ndm-shell")
	body := "#!/bin/sh\n# Like the NDM wrapper: keep the script, drop $0 and everything after it.\n" +
		"[ \"$1\" = -c ] || exit 99\nscript=$2\nshift\nshift\nexec /bin/sh -c \"$script\"\n"

	if err := os.WriteFile(shim, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}

	t.Setenv("FAKE_SSH_SHELL", shim)

	remote, _ := router.remote(nil)
	done := finish(t, startOK(t, remote, Program{Path: "echo-args", Args: []string{"one", "two words"}}))

	if done.stdout != "[one]\n[two words]\n" || done.exit.Code != 0 {
		t.Fatalf("stdout %q, exit %+v", done.stdout, done.exit)
	}
}

func TestStdoutAndStderrStayApartAndMarkersAreStripped(t *testing.T) {
	router := newFakeRouter(t)

	router.program("both", `printf 'out\n'; printf 'err1\nerr2 without newline' >&2`)

	remote, _ := router.remote(nil)
	done := finish(t, startOK(t, remote, Program{Path: "both"}))

	if done.stdout != "out\n" || done.stderr != "err1\nerr2 without newline" {
		t.Fatalf("stdout %q, stderr %q", done.stdout, done.stderr)
	}

	if strings.Contains(done.stderr, "mndw-dev") || strings.Contains(done.stdout, "mndw-dev") {
		t.Fatalf("a marker line reached the program's output")
	}
}

func TestEnvironmentIsExplicit(t *testing.T) {
	router := newFakeRouter(t)

	router.program("env-dump", `env`)
	t.Setenv("LEAK_FROM_HOST", "yes")

	remote, _ := router.remote(nil)
	done := finish(t, startOK(t, remote, Program{
		Path:     "env-dump",
		Env:      []string{"KEY=va lue", "OTHER=it's"},
		PluginID: "p.one",
	}))
	lines := strings.Split(done.stdout, "\n")

	for _, want := range []string{"KEY=va lue", "OTHER=it's", "MNDW_PLUGIN_ID=p.one"} {
		found := false

		for _, line := range lines {
			found = found || line == want
		}

		if !found {
			t.Errorf("environment lacks %q:\n%s", want, done.stdout)
		}
	}

	if strings.Contains(done.stdout, "LEAK_FROM_HOST") || strings.Contains(done.stdout, "FAKE_SSH") {
		t.Errorf("the host's own environment reached the router:\n%s", done.stdout)
	}

	remote, _ = router.remote(nil)

	if _, err := remote.Start(Program{Path: "env-dump", Env: []string{"BAD KEY=1"}}); err == nil {
		t.Error("a variable name that is not a shell name was accepted")
	}
}

// Rows of the result table.

func TestNotLeaderIsInternal(t *testing.T) {
	router := newFakeRouter(t)

	router.program("quick", `exit 0`)
	t.Setenv("FAKE_SSH_NO_LEADER", "1")

	remote, _ := router.remote(nil)
	_, err := remote.Start(Program{Path: "quick"})

	if err == nil || !strings.Contains(err.Error(), "process group leader") ||
		errors.Is(err, os.ErrNotExist) || errors.Is(err, ErrLimit) {
		t.Fatalf("Start error = %v, want the not-leader message", err)
	}
}

func TestNotFoundIsNotExist(t *testing.T) {
	router := newFakeRouter(t)
	remote, _ := router.remote(nil)
	_, err := remote.Start(Program{Path: "no-such-program"})

	if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Start error = %v, want not exist", err)
	}
}

func TestNotExecutableIsPermission(t *testing.T) {
	router := newFakeRouter(t)

	if err := os.WriteFile(filepath.Join(router.router, "plain-file"), []byte("#!/bin/sh\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	remote, _ := router.remote(nil)
	_, err := remote.Start(Program{Path: filepath.Join(router.router, "plain-file")})

	if !errors.Is(err, os.ErrPermission) {
		t.Fatalf("Start error = %v, want permission", err)
	}
}

func TestSSHFailureWithoutMarkerIsInternalWithSSHMessage(t *testing.T) {
	router := newFakeRouter(t)

	t.Setenv("FAKE_SSH_FAIL", "255")

	remote, _ := router.remote(nil)
	_, err := remote.Start(Program{Path: "anything"})

	if err == nil || !strings.Contains(err.Error(), "Connection refused") ||
		errors.Is(err, os.ErrNotExist) || errors.Is(err, os.ErrPermission) {
		t.Fatalf("Start error = %v, want ssh's own message", err)
	}
}

func TestOtherExitWithoutMarkerIsInternalWithStderr(t *testing.T) {
	router := newFakeRouter(t)

	t.Setenv("FAKE_SSH_RAW", "1")

	remote, _ := router.remote(nil)
	_, err := remote.Start(Program{Path: "anything"})

	if err == nil || !strings.Contains(err.Error(), "csh: Unmatched") || !strings.Contains(err.Error(), "POSIX") {
		t.Fatalf("Start error = %v, want the login shell's complaint and the POSIX hint", err)
	}
}

func TestExitCodesAfterStart(t *testing.T) {
	router := newFakeRouter(t)

	router.program("exit-with", `exit "$1"`)

	for _, test := range []struct {
		code       int
		wantCode   int
		wantSignal int
	}{
		{code: 0, wantCode: 0},
		{code: 3, wantCode: 3},
		{code: 128, wantCode: 128},
		{code: 129, wantCode: -1, wantSignal: 1},
		{code: 130, wantCode: -1, wantSignal: 2},
		{code: 192, wantCode: -1, wantSignal: 64},
		{code: 193, wantCode: 193},
		{code: 255, wantCode: 255},
	} {
		t.Run(strconv.Itoa(test.code), func(t *testing.T) {
			remote, _ := router.remote(nil)
			done := finish(t, startOK(t, remote, Program{Path: "exit-with", Args: []string{strconv.Itoa(test.code)}}))

			if done.exit.Code != test.wantCode || done.exit.Signal != test.wantSignal {
				t.Fatalf("exit = %+v, want code %d signal %d", done.exit, test.wantCode, test.wantSignal)
			}
		})
	}
}

func TestKilledGroupEndsWithTheSignalTheHostSent(t *testing.T) {
	router := newFakeRouter(t)

	router.addHang()

	remote, _ := router.remote(nil)
	process, _ := hangingRun(t, remote)

	if err := process.Signal(SignalTerm); err != nil {
		t.Fatalf("Signal: %v", err)
	}

	done := finish(t, process)

	if done.exit.Code != -1 || done.exit.Signal != 15 {
		t.Fatalf("exit = %+v, want code -1 and signal 15 after a TERM call", done.exit)
	}
}

func TestLostConnectionWithoutKillEndsWithAnError(t *testing.T) {
	router := newFakeRouter(t)

	router.program("drop", `[ "$PPID" -gt 1 ] && kill -KILL "$PPID"`)

	remote, log := router.remote(nil)
	done := finish(t, startOK(t, remote, Program{Path: "drop"}))

	if done.exit.Code != -1 || done.exit.Signal != 0 || done.exit.Err == nil ||
		!strings.Contains(done.exit.Err.Error(), "connection") {
		t.Fatalf("exit = %+v, want code -1 and an error about the connection", done.exit)
	}

	if len(router.calls("kill", 0)) != 0 {
		t.Fatal("the host sent a kill call although it was not asked to")
	}

	if text := log.String(); !strings.Contains(text, fakeToken) || !strings.Contains(text, "lost") || !strings.Contains(text, "drop") {
		t.Fatalf("console log %q does not say which run lost its connection", text)
	}
}

// Kills.

var killTermPattern = regexp.MustCompile(`^kill -TERM -([0-9]+)$`)

func TestKillGoesToTheGroup(t *testing.T) {
	router := newFakeRouter(t)

	router.addHang()

	remote, _ := router.remote(nil)
	process, group := hangingRun(t, remote)

	if err := process.Signal(SignalTerm); err != nil {
		t.Fatalf("Signal: %v", err)
	}

	finish(t, process)

	kills := router.calls("kill", 1)

	if len(kills) != 1 {
		t.Fatalf("%d kill calls, want 1", len(kills))
	}

	match := killTermPattern.FindStringSubmatch(kills[0].command)

	if match == nil || match[1] != strconv.Itoa(group) {
		t.Fatalf("kill text %q, want `kill -TERM -%d`", kills[0].command, group)
	}

	if strings.Contains(kills[0].command, "--") {
		t.Fatalf("kill text %q has `--`", kills[0].command)
	}

	// The same for KILL.
	process, group = hangingRun(t, remote)

	if err := process.Signal(SignalKill); err != nil {
		t.Fatalf("Signal: %v", err)
	}

	finish(t, process)

	kills = router.calls("kill", 2)

	if len(kills) != 2 || kills[1].command != fmt.Sprintf("kill -KILL -%d", group) {
		t.Fatalf("kill calls %+v, want a second `kill -KILL -%d`", kills, group)
	}
}

func TestEightRunsEndWithOneKillCall(t *testing.T) {
	router := newFakeRouter(t)

	router.addHang()

	remote, _ := router.remote(func(config *RemoteConfig) { config.KillCoalesce = 300 * time.Millisecond })
	processes := make([]Process, 0, MaxRemoteRuns)
	groups := make([]int, 0, MaxRemoteRuns)

	for range MaxRemoteRuns {
		process, group := hangingRun(t, remote)

		processes = append(processes, process)
		groups = append(groups, group)
	}

	for _, process := range processes {
		if err := process.Signal(SignalTerm); err != nil {
			t.Fatalf("Signal: %v", err)
		}
	}

	for _, process := range processes {
		finish(t, process)
	}

	kills := router.calls("kill", 1)

	if len(kills) != 1 {
		t.Fatalf("%d kill calls, want one for eight runs", len(kills))
	}

	parts := strings.Split(kills[0].command, "; ")

	if len(parts) != MaxRemoteRuns {
		t.Fatalf("kill call %q has %d kills, want %d", kills[0].command, len(parts), MaxRemoteRuns)
	}

	seen := map[string]bool{}

	for _, part := range parts {
		match := killTermPattern.FindStringSubmatch(part)

		if match == nil {
			t.Fatalf("kill part %q is not `kill -TERM -<group>`", part)
		}

		seen[match[1]] = true
	}

	for _, group := range groups {
		if !seen[strconv.Itoa(group)] {
			t.Errorf("group %d is missing from %q", group, kills[0].command)
		}
	}
}

func TestKillCallsRunOneAtATime(t *testing.T) {
	router := newFakeRouter(t)

	router.addHang()
	t.Setenv("FAKE_SSH_KILL_DELAY", "0.5")

	remote, _ := router.remote(func(config *RemoteConfig) { config.KillCoalesce = 20 * time.Millisecond })
	first, _ := hangingRun(t, remote)
	second, _ := hangingRun(t, remote)

	if err := first.Signal(SignalTerm); err != nil {
		t.Fatal(err)
	}

	// The first call is now in progress (it takes 0.5 s); the second request must wait for it.
	time.Sleep(200 * time.Millisecond)

	if err := second.Signal(SignalTerm); err != nil {
		t.Fatal(err)
	}

	finish(t, first)
	finish(t, second)

	kills := router.calls("kill", 2)

	if len(kills) != 2 {
		t.Fatalf("%d kill calls, want 2", len(kills))
	}

	if kills[1].begin < kills[0].end {
		t.Fatalf("the second kill call began at %d, before the first ended at %d", kills[1].begin, kills[0].end)
	}
}

func TestKillExitStatusIsNotTrusted(t *testing.T) {
	router := newFakeRouter(t)

	router.addHang()
	t.Setenv("FAKE_SSH_KILL_FAILS", "1")

	remote, _ := router.remote(nil)
	process, _ := hangingRun(t, remote)

	if err := process.Signal(SignalKill); err != nil {
		t.Fatalf("Signal: %v", err)
	}

	done := finish(t, process)

	if done.exit.Signal != 9 || done.exit.Code != -1 {
		t.Fatalf("exit = %+v, want the run to end as killed although the kill call exited 1", done.exit)
	}
}

func TestGoneMasterIsInternalError(t *testing.T) {
	router := newFakeRouter(t)

	router.addHang()

	remote, log := router.remote(nil)
	process, group := hangingRun(t, remote)

	if err := os.WriteFile(filepath.Join(router.state, "master-gone"), nil, 0o644); err != nil {
		t.Fatal(err)
	}

	// A start asks the master first.
	runsBefore := len(router.calls("run", 0))
	_, err := remote.Start(Program{Path: "hang"})

	if err == nil || !strings.Contains(err.Error(), "the SSH connection is gone; restart `mndw dev`") {
		t.Fatalf("Start error = %v, want the gone-connection message", err)
	}

	if len(router.calls("run", 0)) != runsBefore {
		t.Fatal("a run call was made through a dead master")
	}

	// A kill asks it too: no call, and the console is told which group it could not kill.
	if err := process.Signal(SignalTerm); err != nil {
		t.Fatalf("Signal: %v", err)
	}

	deadline := time.Now().Add(10 * time.Second)

	for !strings.Contains(log.String(), strconv.Itoa(group)) && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}

	if !strings.Contains(log.String(), strconv.Itoa(group)) || !strings.Contains(log.String(), fakeToken) {
		t.Fatalf("console log %q names neither group %d nor the token", log.String(), group)
	}

	if len(router.calls("kill", 0)) != 0 {
		t.Fatal("a kill call was made through a dead master")
	}

	// The master is back: the run can still be stopped.
	if err := os.Remove(filepath.Join(router.state, "master-gone")); err != nil {
		t.Fatal(err)
	}

	if err := process.Signal(SignalKill); err != nil {
		t.Fatal(err)
	}

	finish(t, process)
}

func TestFakeRouterWaitsForKillSSH(t *testing.T) {
	router := newFakeRouter(t)

	router.program("self-exit", `sleep 0.1; exit 0`)
	t.Setenv("FAKE_SSH_KILL_DELAY", "0.5")

	remote, _ := router.remote(nil)
	process := startOK(t, remote, Program{Path: "self-exit"})

	if err := process.Signal(SignalTerm); err != nil {
		t.Fatalf("Signal: %v", err)
	}

	router.startedCalls("kill", 1)

	done := finish(t, process)

	if done.exit.Code != 0 {
		t.Fatalf("exit = %+v, want the program to end before the delayed kill call", done.exit)
	}

	kills := router.readCalls("kill")

	if len(kills) != 1 || kills[0].end != 0 {
		t.Fatalf("kill calls after finish = %+v, want one call still writing its end record", kills)
	}

	router.waitForIdle()

	kills = router.readCalls("kill")

	if len(kills) != 1 || kills[0].end == 0 {
		t.Fatalf("kill calls after idle wait = %+v, want one completed call", kills)
	}
}

func TestNinthRunGetsLimit(t *testing.T) {
	router := newFakeRouter(t)

	router.addHang()

	remote, _ := router.remote(nil)
	processes := make([]Process, 0, MaxRemoteRuns)

	for range MaxRemoteRuns {
		process, _ := hangingRun(t, remote)

		processes = append(processes, process)
	}

	_, err := remote.Start(Program{Path: "hang"})

	if !errors.Is(err, ErrLimit) || !strings.Contains(err.Error(), "10") {
		t.Fatalf("ninth Start error = %v, want ErrLimit naming the session limit", err)
	}

	if len(router.calls("run", 0)) != MaxRemoteRuns {
		t.Fatal("the refused start still made an ssh call")
	}

	// One run ends: its permit comes back.
	if err := processes[0].Signal(SignalKill); err != nil {
		t.Fatal(err)
	}

	finish(t, processes[0])

	waitForFreePlace(t, remote)

	again, _ := hangingRun(t, remote)

	processes = append(processes[1:], again)

	for _, process := range processes {
		if err := process.Signal(SignalKill); err != nil {
			t.Fatal(err)
		}
	}

	for _, process := range processes {
		finish(t, process)
	}
}

func TestStartWithoutAnyLineEndsSSHAndPrintsTheToken(t *testing.T) {
	router := newFakeRouter(t)

	t.Setenv("FAKE_SSH_SILENT", "1")

	remote, log := router.remote(func(config *RemoteConfig) { config.StartTimeout = 300 * time.Millisecond })
	began := time.Now()
	_, err := remote.Start(Program{Path: "anything"})

	if err == nil || time.Since(began) > 5*time.Second {
		t.Fatalf("Start error = %v after %v, want a timely error", err, time.Since(began))
	}

	if !strings.Contains(log.String(), fakeToken) {
		t.Fatalf("console log %q lacks the run's token", log.String())
	}

	if len(router.calls("kill", 0)) != 0 {
		t.Fatal("the host sent a kill without a group id")
	}
}

// waitForFreePlace waits for a run's place to come back: it returns when its local ssh has ended, a moment after the
// run's pipes close.
func waitForFreePlace(t *testing.T, remote *Remote) {
	t.Helper()

	deadline := time.Now().Add(10 * time.Second)

	for {
		remote.mu.Lock()

		running := remote.running

		remote.mu.Unlock()

		if running < MaxRemoteRuns {
			return
		}

		if time.Now().After(deadline) {
			t.Fatal("no place came back within 10 s")
		}

		time.Sleep(10 * time.Millisecond)
	}
}

// loginShell writes an executable shell script that stands in for the router's login shell. It runs the command's
// text with eval, so the command is still the leader of its group.
func (router *fakeRouter) loginShell(body string) string {
	router.t.Helper()

	path := filepath.Join(router.root, "login-shell")

	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\neval \"$2\"\n"), 0o755); err != nil {
		router.t.Fatal(err)
	}

	return path
}

func TestRunKeepsItsPlaceUntilItsSSHEnds(t *testing.T) {
	router := newFakeRouter(t)

	router.program("quick", `exit 0`)
	// The session stays open for 3 s after the wrapper's exit line, as one does while a child holds the channel.
	t.Setenv("FAKE_SSH_SHELL", router.loginShell(`trap 'sleep 3' EXIT`))

	remote, _ := router.remote(nil)
	processes := make([]Process, 0, MaxRemoteRuns+1)

	defer func() {
		for _, process := range processes {
			if err := process.Close(); err != nil {
				t.Errorf("Close: %v", err)
			}
		}
	}()

	for range MaxRemoteRuns {
		process := startOK(t, remote, Program{Path: "quick"})

		processes = append(processes, process)

		if exit := process.Wait(); exit.Code != 0 || exit.Err != nil {
			t.Fatalf("exit = %+v", exit)
		}
	}

	if _, err := remote.Start(Program{Path: "quick"}); !errors.Is(err, ErrLimit) {
		t.Fatalf("start with eight sessions still open: error %v, want ErrLimit", err)
	}

	waitForFreePlace(t, remote)

	processes = append(processes, startOK(t, remote, Program{Path: "quick"}))
}

func TestRepeatedMarkersAreIgnored(t *testing.T) {
	t.Run("a second exit line", func(t *testing.T) {
		router := newFakeRouter(t)

		// The grandchild holds the channel open and prints a forged exit line after the real one.
		router.program("late-exit", fmt.Sprintf("( sleep 1; printf 'mndw-dev %s exit 9\\n' >&2 ) &\nexit 0", fakeToken))

		remote, _ := router.remote(nil)
		done := finish(t, startOK(t, remote, Program{Path: "late-exit"}))

		if done.exit.Code != 0 || done.stderr != "" {
			t.Fatalf("exit %+v, stderr %q, want the first exit line to stand and the forged line to vanish", done.exit, done.stderr)
		}
	})

	t.Run("a second start line", func(t *testing.T) {
		router := newFakeRouter(t)

		// A group that cannot exist on any machine: no kill may ever name it.
		router.program("hang-forged", fmt.Sprintf("echo \"$$ $PPID\"; sleep 1; printf 'mndw-dev %s start 2000000000 2000000001\\n' >&2; exec sleep 20", fakeToken))

		remote, _ := router.remote(nil)
		process := startOK(t, remote, Program{Path: "hang-forged"})
		fields := strings.Fields(firstLine(t, process))
		pid, _ := strconv.Atoi(fields[0])
		group, _ := strconv.Atoi(fields[1])

		time.Sleep(1500 * time.Millisecond)

		if process.PID() != pid {
			t.Fatalf("PID() = %d after a forged start line, want %d", process.PID(), pid)
		}

		if err := process.Signal(SignalTerm); err != nil {
			t.Fatal(err)
		}

		kills := router.calls("kill", 1)

		if len(kills) != 1 || kills[0].command != fmt.Sprintf("kill -TERM -%d", group) {
			t.Fatalf("kill calls %+v, want `kill -TERM -%d`", kills, group)
		}

		finish(t, process)
	})
}

func TestStartTimeoutDoesNotHangOnNoisyStderr(t *testing.T) {
	router := newFakeRouter(t)

	router.program("quick", `exit 0`)
	// 200 KB of stderr before any marker line: more than the pipe to the program's own stderr holds.
	t.Setenv("FAKE_SSH_SHELL", router.loginShell(`head -c 200000 /dev/zero | tr '\0' x >&2; echo >&2`))

	remote, _ := router.remote(func(config *RemoteConfig) { config.StartTimeout = 500 * time.Millisecond })
	result := make(chan error, 1)

	go func() {
		process, err := remote.Start(Program{Path: "quick"})

		if err == nil {
			if closeErr := process.Close(); closeErr != nil {
				t.Errorf("Close: %v", closeErr)
			}
		}

		result <- err
	}()

	select {
	case err := <-result:
		if err == nil {
			t.Log("the start answered before the timeout; the noise did not fill the pipe")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("Start did not return within 10 s with a StartTimeout of 500 ms")
	}
}

func TestIgnoredKillStillEndsTheLocalSSH(t *testing.T) {
	router := newFakeRouter(t)

	router.addHang()
	t.Setenv("FAKE_SSH_KILL_IGNORED", "1")

	remote, _ := router.remote(nil)
	process, _ := hangingRun(t, remote)

	defer func() {
		if err := process.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	}()

	runs := router.calls("run", 1)

	if len(runs) != 1 || runs[0].pid <= 1 {
		t.Fatalf("run calls %+v, want one with its pid", runs)
	}

	if err := process.Signal(SignalKill); err != nil {
		t.Fatal(err)
	}

	if kills := router.calls("kill", 1); len(kills) != 1 {
		t.Fatalf("%d kill calls, want 1", len(kills))
	}

	// The router did nothing, so only the host can end its own ssh. A signal of 0 only asks whether the pid exists.
	deadline := time.Now().Add(5 * time.Second)

	for syscall.Kill(int(runs[0].pid), 0) == nil {
		if time.Now().After(deadline) {
			t.Fatalf("the local ssh (pid %d) was still alive 5 s after a KILL call", runs[0].pid)
		}

		time.Sleep(20 * time.Millisecond)
	}
}

func TestAbsoluteProgramIsSentAsThePluginSpelledIt(t *testing.T) {
	router := newFakeRouter(t)

	router.program("greet", `echo hi`)

	// Path is where the program resolved to on the development machine; only the router can resolve the plugin's spelling.
	remote, _ := router.remote(nil)
	done := finish(t, startOK(t, remote, Program{
		Path:  "/no/such/place/greet",
		Argv0: filepath.Join(router.router, "greet"),
	}))

	if done.stdout != "hi\n" || done.exit.Code != 0 {
		t.Fatalf("stdout %q, exit %+v", done.stdout, done.exit)
	}
}

func TestEnvironmentCannotBreakTheLeaderCheck(t *testing.T) {
	router := newFakeRouter(t)

	router.program("quick", `exit 0`)

	remote, _ := router.remote(nil)
	done := finish(t, startOK(t, remote, Program{Path: "quick", Env: []string{"IFS=0123456789"}}))

	if done.exit.Code != 0 {
		t.Fatalf("exit = %+v", done.exit)
	}
}

func TestHungMasterCheckIsBounded(t *testing.T) {
	router := newFakeRouter(t)

	t.Setenv("FAKE_SSH_CHECK_HANG", "1")

	remote, _ := router.remote(func(config *RemoteConfig) { config.MasterCheckTimeout = 300 * time.Millisecond })
	began := time.Now()
	_, err := remote.Start(Program{Path: "quick"})

	if err == nil || !strings.Contains(err.Error(), "the SSH connection is gone") || time.Since(began) > 5*time.Second {
		t.Fatalf("Start error %v after %v, want the gone-connection error within 5 s", err, time.Since(began))
	}
}

// A native guest is failed by the host's liveness check about 15 s into a stalled start, because the start runs in the
// guest's read loop. The default wait must end first, so the developer sees this error and not the liveness one.
func TestDefaultStartTimeoutEndsBeforeTheGuestLivenessWindow(t *testing.T) {
	remote, err := NewRemote(RemoteConfig{Target: "root@router.test", Control: "/tmp/m"})
	if err != nil {
		t.Fatal(err)
	}

	if got := remote.config.StartTimeout; got != 10*time.Second {
		t.Fatalf("default StartTimeout = %v, want 10 s", got)
	}

	if got := remote.config.StartTimeout + remote.config.MasterCheckTimeout; got >= 15*time.Second {
		t.Fatalf("master check and start wait add up to %v, which is not under the guest's 15 s liveness window", got)
	}
}

func TestRouterPathIsTheOneADeviceDaemonGives(t *testing.T) {
	if RouterPath != services.EntwarePath {
		t.Fatalf("RouterPath = %q, want the PATH a device's daemon gives every plugin child, %q", RouterPath, services.EntwarePath)
	}
}

func TestConfiguredPathReachesTheProgram(t *testing.T) {
	router := newFakeRouter(t)

	router.program("show-path", `echo "$PATH"`)

	// The program is found only through the configured PATH: the fake's own PATH is empty of it after env -i.
	t.Setenv("FAKE_ROUTER_PATH", "/usr/bin:/bin")

	path := router.router + ":/usr/bin:/bin"
	remote, _ := router.remote(func(config *RemoteConfig) { config.Path = path })
	done := finish(t, startOK(t, remote, Program{Path: "show-path"}))

	if done.stdout != path+"\n" || done.exit.Code != 0 {
		t.Fatalf("stdout %q, exit %+v, want the configured PATH", done.stdout, done.exit)
	}
}

func TestMissingProgramNamesItAndThePathThatWasSearched(t *testing.T) {
	router := newFakeRouter(t)
	path := router.router + ":/usr/bin:/bin"
	remote, log := router.remote(func(config *RemoteConfig) { config.Path = path })
	_, err := remote.Start(Program{Path: "no-such-program"})

	if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Start error = %v, want not exist", err)
	}

	for name, text := range map[string]string{"error": err.Error(), "console log": log.String()} {
		if !strings.Contains(text, `"no-such-program"`) || !strings.Contains(text, "PATH="+path) {
			t.Errorf("%s %q names neither the program nor the PATH that was searched", name, text)
		}
	}

	// Without a configured PATH the login shell's own was used, and the message says so.
	bare, bareLog := router.remote(nil)
	_, err = bare.Start(Program{Path: "no-such-program"})

	if !errors.Is(err, os.ErrNotExist) || !strings.Contains(err.Error(), `"no-such-program"`) || !strings.Contains(err.Error(), "login shell") ||
		!strings.Contains(bareLog.String(), `"no-such-program"`) {
		t.Fatalf("without a PATH: error %v, log %q", err, bareLog.String())
	}

	// A PATH in the program's env does not widen the lookup, as on a device: the name is still not found.
	elsewhere := t.TempDir()

	if err := os.WriteFile(filepath.Join(elsewhere, "hidden"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := remote.Start(Program{Path: "hidden", Env: []string{"PATH=" + elsewhere}}); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a name found only through the program's own PATH: error %v, want not found", err)
	}

	// On the device's PATH the message names Entware and how to install the program.
	entware, _ := router.remote(func(config *RemoteConfig) { config.Path = services.EntwarePath })
	_, err = entware.Start(Program{Path: "no-such-program"})

	if want := `"no-such-program" was not found in Entware on the router (/opt/sbin, /opt/bin, /opt/usr/sbin, /opt/usr/bin); install it with opkg`; !errors.Is(err, os.ErrNotExist) || !strings.Contains(fmt.Sprint(err), want) {
		t.Fatalf("on Entware's PATH: error %v, want %q", err, want)
	}

	// A path is not searched for: the message does not talk about PATH.
	_, err = remote.Start(Program{Path: "/no/such/dir/program"})

	if !errors.Is(err, os.ErrNotExist) || strings.Contains(err.Error(), "PATH") {
		t.Fatalf("missing absolute path: error %v", err)
	}
}
