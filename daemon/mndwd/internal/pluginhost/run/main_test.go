package run

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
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
				"MNDW_BACKEND_SOCKET": filepath.Join(dir, "socket"),
				"MNDW_PLUGIN_DIR":     dir,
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

func TestMainWithLoadErrorsReturnOneWithoutSocket(t *testing.T) {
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
			environment := map[string]string{
				"MNDW_BACKEND_SOCKET":   socket,
				"MNDW_PLUGIN_ID":        "test.plugin",
				"MNDW_PLUGIN_DIR":       dir,
				"MNDW_BACKEND_PROTOCOL": "1",
			}
			status := mainWith([]string{"--lua", script}, func(name string) (string, bool) {
				value, ok := environment[name]

				return value, ok
			}, context.Background(), &stderr)

			if status != 1 || !strings.Contains(stderr.String(), test.want) {
				t.Fatalf("mainWith status=%d stderr=%q, want %q and status 1", status, stderr.String(), test.want)
			}

			if _, err := os.Stat(socket); !os.IsNotExist(err) {
				t.Fatalf("socket exists after load failure: stat error %v", err)
			}
		})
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

func TestMainShutdownHelperProcess(t *testing.T) {
	if os.Getenv("MNDW_LUA_SHUTDOWN_HELPER") != "1" {
		return
	}

	os.Exit(Main([]string{"--lua", os.Getenv("MNDW_LUA_SHUTDOWN_SCRIPT")}))
}

func TestMainExitsWhenShutdownInterruptsGoLibraryCall(t *testing.T) {
	dir, err := os.MkdirTemp("", "lua3stop")
	if err != nil {
		t.Fatal(err)
	}

	defer os.RemoveAll(dir)

	script := filepath.Join(dir, "main.lua")
	socket := filepath.Join(dir, "s")
	source := `
local mndw = require("mndw")
mndw.http("GET", "/block", function()
  mndw.log("library-call-entered")
  local result = string.find(string.rep("a", 3000), ".-.-.-.-b")
  return {body = tostring(result)}
end)
`

	if err := os.WriteFile(script, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	command := exec.Command(os.Args[0], "-test.run=^TestMainShutdownHelperProcess$")
	command.Env = append(os.Environ(),
		"MNDW_LUA_SHUTDOWN_HELPER=1",
		"MNDW_LUA_SHUTDOWN_SCRIPT="+script,
		"MNDW_BACKEND_SOCKET="+socket,
		"MNDW_BACKEND_PROTOCOL=1",
		"MNDW_PLUGIN_ID=test.plugin",
		"MNDW_PLUGIN_DIR="+dir,
	)
	command.Stdout = io.Discard
	stderr, err := command.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}

	if err := command.Start(); err != nil {
		t.Fatal(err)
	}

	waitDone := make(chan struct{})
	var waitErr error

	go func() {
		waitErr = command.Wait()

		close(waitDone)
	}()

	defer func() {
		select {
		case <-waitDone:
		default:
			_ = command.Process.Kill()

			<-waitDone
		}
	}()

	enteredLibraryCall := make(chan struct{}, 1)

	go func() {
		scanner := bufio.NewScanner(stderr)

		for scanner.Scan() {
			if strings.Contains(scanner.Text(), "library-call-entered") {
				enteredLibraryCall <- struct{}{}

				return
			}
		}
	}()

	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 100 * time.Millisecond}).DialContext(ctx, "unix", socket)
		},
	}

	defer transport.CloseIdleConnections()

	client := &http.Client{Transport: transport, Timeout: 250 * time.Millisecond}
	requestDone := make(chan error, 1)

	go func() {
		deadline := time.NewTimer(3 * time.Second)
		ticker := time.NewTicker(10 * time.Millisecond)

		defer deadline.Stop()

		defer ticker.Stop()

		for {
			response, requestErr := client.Get("http://unix/block")

			if requestErr == nil {
				if response.StatusCode != http.StatusServiceUnavailable {
					_, requestErr = io.Copy(io.Discard, response.Body)
					_ = response.Body.Close()
					requestDone <- requestErr

					return
				}

				_ = response.Body.Close()
			}

			if errors.Is(requestErr, context.DeadlineExceeded) {
				requestDone <- requestErr

				return
			}

			select {
			case <-deadline.C:
				requestDone <- requestErr

				return
			case <-ticker.C:
			}
		}
	}()

	select {
	case <-enteredLibraryCall:
	case <-waitDone:
		t.Fatalf("Main helper exited before entering the library call: %v", waitErr)
	case <-time.After(3 * time.Second):
		t.Fatal("handler did not enter the library call")
	}

	select {
	case requestErr := <-requestDone:
		if !errors.Is(requestErr, context.DeadlineExceeded) {
			t.Fatalf("blocked request error = %v, want the client deadline while Lua is in string.find", requestErr)
		}
	case <-time.After(time.Second):
		t.Fatal("library call returned before the client deadline")
	}

	if err := command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal Main helper: %v", err)
	}

	select {
	case <-waitDone:
		if waitErr != nil {
			t.Fatalf("Main helper exit = %v, want exit status 0", waitErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Main did not exit after shutdown interrupted a Go library call")
	}
}
