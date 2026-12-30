//go:build unix

package luabind

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"github.com/yuin/gopher-lua/parse"
	"mndw.local/rcisock"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginhost/testhost"
)

// hostAPIPage is the author reference whose Lua examples this file runs. Every ```lua block on the page carries a
// `<!-- lua-example: name -->` line, and every name has a case below.
const hostAPIPage = "../../../../../docs/plugin-author/reference/host-api.md"

// luaGuidePage is the Lua guide. Its blocks are snippets, so they are only parsed.
const luaGuidePage = "../../../../../docs/plugin-author/guides/lua-backend.md"

var (
	exampleMarker  = regexp.MustCompile(`^<!--\s*lua-example:\s*([a-z0-9-]+)\s*-->$`)
	docsFileMarker = regexp.MustCompile(`^<!--\s*docs-check:\s*file\s+([^\s]+)\s*-->$`)
	luaTaskError   = regexp.MustCompile(`lua \w+ route=\d+:`)
)

type docExample struct {
	name string
	line int
	code string
}

type luaBlock struct {
	line     int
	code     string
	previous string // the last non-blank line before the block
}

// readLuaBlocks returns every ```lua block of a page. A block whose info string looks like Lua but is not exactly
// `lua` (```Lua, ```lua title) fails the test, so that no example escapes the checks.
func readLuaBlocks(t *testing.T, page string) []luaBlock {
	t.Helper()

	data, err := os.ReadFile(page)
	if err != nil {
		t.Fatalf("read %s: %v", page, err)
	}

	lines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	blocks := []luaBlock{}
	previous := ""

	for index := 0; index < len(lines); index++ {
		trimmed := strings.TrimSpace(lines[index])

		if !strings.HasPrefix(trimmed, "```") {
			if trimmed != "" {
				previous = trimmed
			}

			continue
		}

		info := strings.TrimSpace(strings.TrimPrefix(trimmed, "```"))
		start := index + 1
		end := start

		for end < len(lines) && strings.TrimSpace(lines[end]) != "```" {
			end++
		}

		if end == len(lines) {
			t.Fatalf("%s:%d: code block is not closed", page, index+1)
		}

		if info != "lua" && strings.HasPrefix(strings.ToLower(info), "lua") {
			t.Fatalf("%s:%d: write the info string of a Lua block as exactly lua, not %q", page, index+1, info)
		}

		if info == "lua" {
			blocks = append(blocks, luaBlock{line: index + 1, code: strings.Join(lines[start:end], "\n") + "\n", previous: previous})
		}

		previous = ""
		index = end
	}

	return blocks
}

func readDocExamples(t *testing.T) []docExample {
	t.Helper()

	examples := []docExample{}

	for _, block := range readLuaBlocks(t, hostAPIPage) {
		match := exampleMarker.FindStringSubmatch(block.previous)

		if match == nil {
			t.Fatalf("%s:%d: a Lua block needs a <!-- lua-example: name --> line before it", hostAPIPage, block.line)
		}

		examples = append(examples, docExample{name: match[1], line: block.line, code: block.code})
	}

	return examples
}

func TestLuaGuideBlocksParse(t *testing.T) {
	blocks := readLuaBlocks(t, luaGuidePage)

	if len(blocks) == 0 {
		t.Fatalf("%s has no Lua blocks", luaGuidePage)
	}

	parsedFiles := make(map[string]bool)

	for _, block := range blocks {
		fileMatch := docsFileMarker.FindStringSubmatch(block.previous)

		if fileMatch != nil {
			path := fileMatch[1]

			if parsedFiles[path] {
				continue
			}

			parsedFiles[path] = true
			fullPath := filepath.Join("..", "..", "..", "..", "..", filepath.FromSlash(path))
			code, err := os.ReadFile(fullPath)
			if err != nil {
				t.Errorf("%s:%d: read docs-check file %s: %v", luaGuidePage, block.line, path, err)

				continue
			}

			if _, err := parse.Parse(strings.NewReader(string(code)), path); err != nil {
				t.Errorf("%s:%d: docs-check file %s does not parse: %v", luaGuidePage, block.line, path, err)
			}

			continue
		}

		if _, err := parse.Parse(strings.NewReader(block.code), "block"); err != nil {
			t.Errorf("%s:%d: Lua block does not parse: %v", luaGuidePage, block.line, err)
		}
	}
}

func TestHostAPIPageExamplesRun(t *testing.T) {
	cases := map[string]func(*testing.T, docExample){
		"fragment":        checkFragmentExample,
		"hello":           checkHelloExample,
		"settings":        checkSettingsExample,
		"echo":            checkEchoExample,
		"accept":          checkAcceptExample,
		"ping":            checkPingExample,
		"capture":         checkCaptureExample,
		"background":      checkBackgroundExample,
		"timers":          checkTimersExample,
		"rci":             checkRCIExample,
		"history-monitor": checkHistoryMonitorExample,
		"history-query":   checkHistoryQueryExample,
		"events":          checkEventsExample,
		"notice":          checkNoticeExample,
		"json":            checkJSONExample,
		"info":            checkInfoExample,
		"counters":        checkCountersExample,
		"net":             checkNetExample,
	}
	seen := make(map[string]bool)

	for _, example := range readDocExamples(t) {
		check, ok := cases[example.name]

		if !ok {
			t.Errorf("%s:%d: example %q has no test case", hostAPIPage, example.line, example.name)

			continue
		}

		if seen[example.name] {
			t.Errorf("%s:%d: example name %q is used twice", hostAPIPage, example.line, example.name)

			continue
		}

		seen[example.name] = true

		t.Run(example.name, func(t *testing.T) {
			check(t, example)
		})
	}

	for name := range cases {
		if !seen[name] {
			t.Errorf("test case %q has no example on %s", name, hostAPIPage)
		}
	}
}

// startExample runs one example script with the manifest routes it stands for.
func startExample(t *testing.T, example docExample, routes []manifest.BackendRoute, args []string, configure func(*Binding), configureHost ...func(*core.Config)) *runtimeHarness {
	t.Helper()

	harness := startRuntimeWith(t, example.code, nil, args, func(binding *Binding) {
		binding.config.Routes = routes

		if configure != nil {
			configure(binding)
		}
	}, configureHost...)

	t.Cleanup(func() {
		if logs := harness.logText(); luaTaskError.MatchString(logs) {
			t.Errorf("%s:%d: a task of the example failed: %s", hostAPIPage, example.line, logs)
		}
	})

	return harness
}

func httpRoute(method, path string) manifest.BackendRoute {
	return manifest.BackendRoute{ID: strings.ToLower(method) + "-" + path, Transport: "http", Method: method, Path: path}
}

func socketRoute(path string) manifest.BackendRoute {
	return manifest.BackendRoute{ID: path, Transport: "websocket", Path: path}
}

func withStorage(t *testing.T, seed map[string]string) func(*Binding) {
	return func(binding *Binding) {
		storage, err := services.NewStorage(filepath.Join(binding.config.DataDir, "storage"))
		if err != nil {
			t.Fatalf("create storage: %v", err)
		}

		for name, text := range seed {
			if err := storage.Put(name, []byte(text)); err != nil {
				t.Fatalf("seed storage %s: %v", name, err)
			}
		}

		binding.config.Storage = storage
	}
}

// withPrograms lets the example start the named programs, each a shell script in a temporary folder.
func withPrograms(t *testing.T, scripts map[string]string) func(*core.Config) {
	dir := t.TempDir()
	paths := make(map[string]string, len(scripts))

	for name, script := range scripts {
		path := filepath.Join(dir, name)

		if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script), 0o700); err != nil {
			t.Fatalf("write program %s: %v", name, err)
		}

		paths[name] = path
	}

	return func(config *core.Config) {
		config.ProcessResolve = func(program string) (string, error) {
			path, ok := paths[program]

			if !ok {
				return "", errors.New("not granted by exec:")
			}

			return path, nil
		}
	}
}

func withClock(clock *testhost.Clock) func(*core.Config) {
	return func(config *core.Config) {
		config.Clock = clock
	}
}

func send(t *testing.T, harness *runtimeHarness, method, target, body string) (int, http.Header, string) {
	t.Helper()

	request, err := http.NewRequest(method, "http://unix"+target, strings.NewReader(body))
	if err != nil {
		t.Fatalf("build %s %s: %v", method, target, err)
	}

	response, err := harness.client.Do(request)
	if err != nil {
		t.Fatalf("%s %s: %v", method, target, err)
	}

	defer response.Body.Close()

	data, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("read %s %s: %v", method, target, err)
	}

	return response.StatusCode, response.Header, string(data)
}

func expectAnswer(t *testing.T, harness *runtimeHarness, method, target, body string, wantStatus int, wantBody string) {
	t.Helper()

	status, _, got := send(t, harness, method, target, body)

	if status != wantStatus || got != wantBody {
		t.Fatalf("%s %s = %d %q, want %d %q; logs: %s", method, target, status, got, wantStatus, wantBody, harness.logText())
	}
}

// waitForAnswer polls a GET route until it answers 200 with want, for the effects of timers and spawned tasks.
func waitForAnswer(t *testing.T, harness *runtimeHarness, target, want string) {
	t.Helper()

	deadline := time.Now().Add(2 * time.Second)
	last := ""

	for time.Now().Before(deadline) {
		status, _, body := send(t, harness, http.MethodGet, target, "")

		if status == http.StatusOK && body == want {
			return
		}

		last = fmt.Sprintf("%d %q", status, body)

		time.Sleep(5 * time.Millisecond)
	}

	t.Fatalf("GET %s never answered %q; last answer %s; logs: %s", target, want, last, harness.logText())
}

func dialExample(t *testing.T, harness *runtimeHarness, path string, protocols ...string) (*websocket.Conn, *http.Response, error) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	return websocket.Dial(ctx, "ws://unix"+path, &websocket.DialOptions{HTTPClient: harness.client, Subprotocols: protocols})
}

func readMessage(t *testing.T, connection *websocket.Conn) (websocket.MessageType, string) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	kind, data, err := connection.Read(ctx)
	if err != nil {
		t.Fatalf("read WebSocket message: %v", err)
	}

	return kind, string(data)
}

func writeMessage(t *testing.T, connection *websocket.Conn, kind websocket.MessageType, data string) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	if err := connection.Write(ctx, kind, []byte(data)); err != nil {
		t.Fatalf("write WebSocket message: %v", err)
	}
}

func expectClose(t *testing.T, connection *websocket.Conn, want websocket.StatusCode) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	_, data, err := connection.Read(ctx)

	if code := websocket.CloseStatus(err); code != want {
		t.Fatalf("socket close = %d (message %q, err %v), want %d", code, data, err, want)
	}
}

func checkFragmentExample(t *testing.T, example docExample) {
	if _, err := parse.Parse(strings.NewReader(example.code), example.name); err != nil {
		t.Fatalf("%s:%d: fragment does not parse: %v", hostAPIPage, example.line, err)
	}
}

func checkHelloExample(t *testing.T, example docExample) {
	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("GET", "hello")}, nil, nil)

	expectAnswer(t, harness, http.MethodGet, "/hello?name=router", "", http.StatusOK, `{"message":"Hello, router"}`)
	expectAnswer(t, harness, http.MethodGet, "/hello", "", http.StatusOK, `{"message":"Hello, world"}`)
}

func checkSettingsExample(t *testing.T, example docExample) {
	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("GET", "settings"), httpRoute("POST", "settings")}, nil, withStorage(t, nil))

	expectAnswer(t, harness, http.MethodGet, "/settings", "", http.StatusOK, `{"interval":60}`)
	expectAnswer(t, harness, http.MethodPost, "/settings", `{"interval":30}`, http.StatusNoContent, "")

	status, headers, body := send(t, harness, http.MethodGet, "/settings", "")

	if status != http.StatusOK || body != `{"interval":30}` || headers.Get("Content-Type") != "application/json" {
		t.Fatalf("GET /settings after a save = %d %q %q", status, body, headers.Get("Content-Type"))
	}

	if status, _, body := send(t, harness, http.MethodPost, "/settings", "not json"); status != http.StatusBadRequest || !strings.Contains(body, `"error"`) {
		t.Fatalf("POST /settings with a bad body = %d %q, want 400 with an error", status, body)
	}

	expectAnswer(t, harness, http.MethodPost, "/settings", "5", http.StatusBadRequest, `{"error":"expected a JSON object"}`)
}

func checkEchoExample(t *testing.T, example docExample) {
	harness := startExample(t, example, []manifest.BackendRoute{socketRoute("echo")}, nil, nil)
	connection, _, err := dialExample(t, harness, "/echo")
	if err != nil {
		t.Fatalf("dial /echo: %v", err)
	}

	defer connection.CloseNow()

	writeMessage(t, connection, websocket.MessageText, "hello")

	if kind, data := readMessage(t, connection); kind != websocket.MessageText || data != "hello" {
		t.Fatalf("echo of a text message = %v %q", kind, data)
	}

	writeMessage(t, connection, websocket.MessageBinary, "\x00\x01")

	if kind, data := readMessage(t, connection); kind != websocket.MessageBinary || data != "\x00\x01" {
		t.Fatalf("echo of a binary message = %v %q", kind, data)
	}

	if err := connection.Close(websocket.StatusNormalClosure, "done"); err != nil {
		t.Fatalf("close /echo: %v", err)
	}
}

func checkAcceptExample(t *testing.T, example docExample) {
	route := socketRoute("status")
	route.Protocols = []string{"status.v1"}
	harness := startExample(t, example, []manifest.BackendRoute{route}, nil, nil)

	_, response, err := dialExample(t, harness, "/status")
	if err == nil || response == nil || response.StatusCode != http.StatusBadRequest {
		t.Fatalf("socket without the protocol = response %v, err %v; want 400", response, err)
	}

	body, _ := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if string(body) != `{"error":"use the status.v1 protocol"}` && strings.TrimSpace(string(body)) != `{"error":"use the status.v1 protocol"}` {
		t.Fatalf("refusal body = %q", body)
	}

	for count := 1; count <= 4; count++ {
		connection, _, err := dialExample(t, harness, "/status", "status.v1")
		if err != nil {
			t.Fatalf("socket %d with the protocol: %v", count, err)
		}

		defer connection.CloseNow()

		if connection.Subprotocol() != "status.v1" {
			t.Fatalf("socket %d protocol = %q, want status.v1", count, connection.Subprotocol())
		}

		if _, data := readMessage(t, connection); data != fmt.Sprintf(`{"open":%d,"type":"hello"}`, count) {
			t.Fatalf("socket %d first message = %q", count, data)
		}
	}

	_, response, err = dialExample(t, harness, "/status", "status.v1")
	if err == nil || response == nil || response.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("fifth socket = response %v, err %v; want 429", response, err)
	}

	_ = response.Body.Close()
}

func checkPingExample(t *testing.T, example docExample) {
	ping := `[ "$1" = -c ] && [ "$2" = 3 ] || exit 2
for sequence in 0 1 2; do echo "64 bytes from $3: seq=$sequence"; done
`
	harness := startExample(t, example, []manifest.BackendRoute{socketRoute("ping")}, nil, nil, withPrograms(t, map[string]string{"ping": ping}))
	connection, _, err := dialExample(t, harness, "/ping")
	if err != nil {
		t.Fatalf("dial /ping: %v", err)
	}

	defer connection.CloseNow()

	writeMessage(t, connection, websocket.MessageText, "router.lan")

	for sequence := range 3 {
		if _, data := readMessage(t, connection); data != fmt.Sprintf(`{"line":"64 bytes from router.lan: seq=%d"}`, sequence) {
			t.Fatalf("line %d = %q", sequence, data)
		}
	}

	if _, data := readMessage(t, connection); data != `{"code":0,"reason":"exit"}` {
		t.Fatalf("exit message = %q", data)
	}

	expectClose(t, connection, websocket.StatusNormalClosure)

	refused, _, err := dialExample(t, harness, "/ping")
	if err != nil {
		t.Fatalf("dial /ping again: %v", err)
	}

	defer refused.CloseNow()

	writeMessage(t, refused, websocket.MessageText, "not a host!")
	expectClose(t, refused, 4400)
}

func checkCaptureExample(t *testing.T, example docExample) {
	uname := `[ "$1" = -r ] || exit 2
echo 4.9-ndm-5
`
	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("GET", "kernel")}, nil, nil, withPrograms(t, map[string]string{"uname": uname}))

	expectAnswer(t, harness, http.MethodGet, "/kernel", "", http.StatusOK, `{"kernel":"4.9-ndm-5"}`)
}

func checkBackgroundExample(t *testing.T, example docExample) {
	clock := testhost.NewClock()
	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("POST", "refresh"), httpRoute("GET", "state")}, nil, nil, withClock(clock))

	waitForAnswer(t, harness, "/state", `{"refreshes":1,"updated":"1970-01-01T00:00:00Z"}`)
	expectAnswer(t, harness, http.MethodPost, "/refresh", "", http.StatusAccepted, "")
	waitForAnswer(t, harness, "/state", `{"refreshes":2,"updated":"1970-01-01T00:00:00Z"}`)

	if err := clock.Step(60 * time.Second); err != nil {
		t.Fatal(err)
	}

	waitForAnswer(t, harness, "/state", `{"refreshes":3,"updated":"1970-01-01T00:01:00Z"}`)
}

func checkTimersExample(t *testing.T, example docExample) {
	clock := testhost.NewClock()
	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("POST", "ticker"), httpRoute("DELETE", "ticker"), httpRoute("GET", "ticker")}, nil, nil, withClock(clock))
	step := func() {
		t.Helper()

		if err := clock.Step(time.Second); err != nil {
			t.Fatal(err)
		}
	}

	step()

	if !harness.waitForLog("half a second after the start") {
		t.Fatalf("the after timer did not fire; logs: %s", harness.logText())
	}

	expectAnswer(t, harness, http.MethodGet, "/ticker", "", http.StatusOK, `{"running":false,"ticks":0}`)
	expectAnswer(t, harness, http.MethodPost, "/ticker", "", http.StatusAccepted, "")
	waitForAnswer(t, harness, "/ticker", `{"running":true,"ticks":0}`)
	step()
	waitForAnswer(t, harness, "/ticker", `{"running":true,"ticks":1}`)
	step()
	waitForAnswer(t, harness, "/ticker", `{"running":true,"ticks":2}`)
	expectAnswer(t, harness, http.MethodDelete, "/ticker", "", http.StatusNoContent, "")
	step()
	time.Sleep(50 * time.Millisecond)
	expectAnswer(t, harness, http.MethodGet, "/ticker", "", http.StatusOK, `{"running":false,"ticks":2}`)
}

func checkRCIExample(t *testing.T, example docExample) {
	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("GET", "versions")}, nil, func(binding *Binding) {
		binding.config.RCI = services.NewRCI(services.RCIConfig{
			PluginID: "test.plugin",
			Dial: func(context.Context) (net.Conn, error) {
				client, server := net.Pipe()

				go serveExampleRCI(server)

				return client, nil
			},
		})
	})

	expectAnswer(t, harness, http.MethodGet, "/versions", "", http.StatusOK,
		`{"Extender":"offline, try again later","Lab":"HTTP 404","Old":"internal","Router":"4.3.1"}`)

	if !harness.waitForLog("rci Old: internal: RCI session answered: rate-limited") {
		t.Fatalf("the internal error was not logged with the session's word; logs: %s", harness.logText())
	}
}

// serveExampleRCI answers as a persistent RCI session with four routers: one answers, one is offline, one answers
// with an error word that has no code of its own, and one answers 404.
func serveExampleRCI(connection net.Conn) {
	defer connection.Close()

	decoder := json.NewDecoder(bufio.NewReader(connection))
	var request rcisock.RequestFrame

	if decoder.Decode(&request) != nil || request.Hello == nil {
		return
	}

	if rcisock.WriteFrame(connection, rcisock.ResponseFrame{Hello: &rcisock.ServerHello{Proto: rcisock.ProtocolVersion, OK: true}}) != nil {
		return
	}

	for {
		request = rcisock.RequestFrame{}

		if decoder.Decode(&request) != nil {
			return
		}

		id := request.ID
		response := rcisock.ResponseFrame{ID: &id}

		switch {
		case request.Op == "targets":
			response.Targets = []rcisock.Target{
				{Identity: "node-1", Name: "Router", MAC: "00:11:22:33:44:55"},
				{Identity: "node-2", Name: "Extender", MAC: "00:11:22:33:44:56"},
				{Identity: "node-3", Name: "Old", MAC: "00:11:22:33:44:57"},
				{Identity: "node-4", Name: "Lab", MAC: "00:11:22:33:44:58"},
			}
		case request.Path != "rci/show/version":
			response.Error = &rcisock.Error{Code: "bad-request", Message: "unexpected path"}
		case request.Target == "node-1":
			response.Status = http.StatusOK
			response.Body = json.RawMessage(`{"release":"4.3.1"}`)
		case request.Target == "node-2":
			response.Error = &rcisock.Error{Code: "target-unreachable", Message: "no answer"}
		case request.Target == "node-3":
			response.Error = &rcisock.Error{Code: "rate-limited", Message: "slow down"}
		default:
			response.Status = http.StatusNotFound
			response.Body = json.RawMessage(`{}`)
		}

		if rcisock.WriteFrame(connection, response) != nil {
			return
		}
	}
}

func checkJSONExample(t *testing.T, example docExample) {
	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("GET", "json")}, nil, nil)

	expectAnswer(t, harness, http.MethodGet, "/json", "", http.StatusOK, `{"checked":true,"hops":[],"host":null}`)
}

func checkHistoryMonitorExample(t *testing.T, example docExample) {
	history, err := testhost.NewHistory("test.plugin", []manifest.HistorySeries{
		{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}}},
		{ID: "outages", Kind: manifest.HistoryKindEvent, Types: []string{"down"}},
	}, time.Now)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = history.Close() })

	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("GET", "history")}, nil, func(binding *Binding) {
		binding.config.History = history
	})
	status, _, body := send(t, harness, http.MethodGet, "/history", "")
	var got struct {
		Query struct {
			Keys map[string]map[string]struct {
				Last []json.RawMessage `json:"last"`
			} `json:"keys"`
		} `json:"query"`
		Events []struct {
			Type string `json:"type"`
		} `json:"events"`
		Status struct {
			Enabled bool `json:"enabled"`
		} `json:"status"`
	}

	if status != http.StatusOK || json.Unmarshal([]byte(body), &got) != nil || len(got.Query.Keys[""]["up"].Last) != 1 ||
		string(got.Query.Keys[""]["up"].Last[0]) != "1" || len(got.Events) != 1 || got.Events[0].Type != "down" || !got.Status.Enabled {
		t.Fatalf("GET /history = %d %q; logs: %s", status, body, harness.logText())
	}
}

func checkHistoryQueryExample(t *testing.T, example docExample) {
	const key = "00:11:22:33:44:55"
	history, err := testhost.NewHistory("test.plugin", []manifest.HistorySeries{
		{
			ID: "traffic", Kind: manifest.HistoryKindCounter, Step: "5m", Keyed: true, MaxKeys: 64,
			Fields: []manifest.HistoryField{{Name: "rx", Unit: "bytes"}, {Name: "tx", Unit: "bytes"}},
		},
	}, time.Now)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = history.Close() })

	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("GET", "traffic")}, nil, func(binding *Binding) {
		binding.config.History = history
	})
	status, _, body := send(t, harness, http.MethodGet, "/traffic", "")
	var got struct {
		Series string                                 `json:"series"`
		Keys   map[string]map[string]map[string][]any `json:"keys"`
	}

	if status != http.StatusOK || json.Unmarshal([]byte(body), &got) != nil || got.Series != "traffic" || got.Keys[key] == nil ||
		got.Keys[key]["rx"] == nil || got.Keys[key]["tx"] == nil {
		t.Fatalf("GET /traffic = %d %q; logs: %s", status, body, harness.logText())
	}
}

func checkInfoExample(t *testing.T, example docExample) {
	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("GET", "info")}, []string{"--verbose"}, nil)

	if !harness.waitForLog("starting test.plugin with 1 arguments") {
		t.Fatalf("the start line is missing; logs: %s", harness.logText())
	}

	status, _, body := send(t, harness, http.MethodGet, "/info", "")

	var info struct {
		ID            string   `json:"id"`
		Args          []string `json:"args"`
		UptimeSeconds *float64 `json:"uptimeSeconds"`
		MemoryKB      any      `json:"memoryKb"`
	}

	if status != http.StatusOK || json.Unmarshal([]byte(body), &info) != nil {
		t.Fatalf("GET /info = %d %q", status, body)
	}

	if info.ID != "test.plugin" || len(info.Args) != 1 || info.Args[0] != "--verbose" || info.UptimeSeconds == nil || *info.UptimeSeconds < 0 {
		t.Fatalf("GET /info = %q", body)
	}

	if _, isNumber := info.MemoryKB.(float64); !isNumber && info.MemoryKB != nil {
		t.Fatalf("memoryKb = %#v, want a number or null", info.MemoryKB)
	}
}

func checkCountersExample(t *testing.T, example docExample) {
	var storage *services.Storage

	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("GET", "count")}, nil, func(binding *Binding) {
		withStorage(t, map[string]string{"counters.json": `{"requests":5}`})(binding)

		storage = binding.config.Storage
	})

	deadline := time.Now().Add(2 * time.Second)

	for {
		_, _, body := send(t, harness, http.MethodGet, "/_mndw/diagnostics", "")

		var diagnostics struct {
			Plugin struct {
				Requests int `json:"requests"`
			} `json:"plugin"`
		}

		if json.Unmarshal([]byte(body), &diagnostics) == nil && diagnostics.Plugin.Requests == 5 {
			break
		}

		if time.Now().After(deadline) {
			t.Fatalf("diagnostics never showed the saved count; last %q; logs: %s", body, harness.logText())
		}

		time.Sleep(5 * time.Millisecond)
	}

	expectAnswer(t, harness, http.MethodGet, "/count", "", http.StatusOK, `{"requests":6}`)

	harness.cancel()

	runErr := <-harness.done
	harness.done <- runErr

	saved, err := storage.Get("counters.json")
	if err != nil || string(saved) != `{"requests":6}` {
		t.Fatalf("counters.json after shutdown = %q, %v; logs: %s", saved, err, harness.logText())
	}
}

func checkNetExample(t *testing.T, example docExample) {
	harness := startExample(t, example, []manifest.BackendRoute{httpRoute("GET", "check")}, nil, nil)

	expectAnswer(t, harness, http.MethodGet, "/check?host=192.168.1.1", "", http.StatusOK, `{"address":true,"name":true}`)
	expectAnswer(t, harness, http.MethodGet, "/check?host=router.lan", "", http.StatusOK, `{"address":false,"name":true}`)
	expectAnswer(t, harness, http.MethodGet, "/check?host=-bad", "", http.StatusOK, `{"address":false,"name":false}`)
	expectAnswer(t, harness, http.MethodGet, "/check", "", http.StatusOK, `{"address":false,"name":false}`)
}
