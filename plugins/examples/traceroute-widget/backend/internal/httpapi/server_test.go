package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"traceroute-widget/internal/trace"
)

const (
	eventWait       = 10 * time.Second
	httpTestTimeout = 2 * time.Second
)

func TestReady(t *testing.T) {
	server := newHTTPTestServer(t, newHTTPTestManager(t, 5*time.Second), "")
	response, err := server.client.Get(server.URL + "/_mndw/ready")
	if err != nil {
		t.Fatal(err)
	}

	defer response.Body.Close()

	var body map[string]any

	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}

	want := map[string]any{"pluginId": "traceroute-widget", "protocolVersion": float64(1)}

	if response.StatusCode != http.StatusOK || !reflect.DeepEqual(body, want) {
		t.Fatalf("ready response = %d %#v, want %d %#v", response.StatusCode, body, http.StatusOK, want)
	}
}

func TestStateBeforeAnyRun(t *testing.T) {
	statusPath := filepath.Join(t.TempDir(), "status")
	manager := newHTTPTestManager(t, 5*time.Second)
	server := newHTTPTestServer(t, manager, statusPath)

	state := getState(t, server)

	if state["last"] != nil || state["activeRuns"] != float64(0) || state["totalRuns"] != float64(0) {
		t.Fatalf("state without RSS file = %#v, want null last and zero run counts", state)
	}

	if _, ok := state["uptimeSeconds"].(float64); !ok {
		t.Fatalf("uptimeSeconds = %#v, want a number", state["uptimeSeconds"])
	}

	if state["rssKb"] != nil {
		t.Fatalf("rssKb = %#v, want null for a missing status file", state["rssKb"])
	}

	if err := os.WriteFile(statusPath, []byte("Name:\ttraceroute\nVmRSS:\t    1840 kB\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	state = getState(t, server)

	if state["rssKb"] != float64(1840) {
		t.Fatalf("rssKb = %#v, want 1840", state["rssKb"])
	}
}

func TestTraceStreamsRun(t *testing.T) {
	server := newHTTPTestServer(t, newHTTPTestManager(t, 5*time.Second), "")
	connection := dialTestSocket(t, server)

	defer connection.CloseNow()

	writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "slow.test"})

	started := readNext(t, connection)

	assertType(t, started, "started")

	if started["host"] != "slow.test" || started["maxHops"] != float64(30) {
		t.Fatalf("started = %#v, want host slow.test and maxHops 30", started)
	}

	wantHops := []map[string]any{
		{"type": "hop", "ttl": float64(1), "probes": []any{
			map[string]any{"address": "192.168.1.1", "rttMs": float64(0.412)},
			map[string]any{"address": "192.168.1.1", "rttMs": float64(0.301)},
		}},
		{"type": "hop", "ttl": float64(2), "probes": []any{
			map[string]any{"address": "10.20.0.1", "rttMs": float64(1.2)},
			map[string]any{"timeout": true},
		}},
		{"type": "hop", "ttl": float64(3), "probes": []any{
			map[string]any{"timeout": true}, map[string]any{"timeout": true},
		}},
		{"type": "hop", "ttl": float64(4), "probes": []any{
			map[string]any{"address": "203.0.113.7", "rttMs": float64(8.1)},
			map[string]any{"address": "203.0.113.9", "rttMs": float64(8)},
		}},
	}

	for index, want := range wantHops {
		got := readNext(t, connection)

		assertType(t, got, "hop")

		if !reflect.DeepEqual(got, want) {
			t.Fatalf("hop %d = %#v, want %#v", index+1, got, want)
		}
	}

	done := readNext(t, connection)

	assertType(t, done, "done")

	if done["status"] != "completed" || done["hops"] != float64(4) {
		t.Fatalf("done = %#v, want completed with four hops", done)
	}

	if _, ok := done["durationMs"].(float64); !ok {
		t.Fatalf("durationMs = %#v, want a number", done["durationMs"])
	}

	if _, ok := done["message"]; ok {
		t.Fatalf("done has message key: %#v", done)
	}

	state := getState(t, server)
	last, ok := state["last"].(map[string]any)

	if !ok || len(last["hops"].([]any)) != 4 || last["status"] != "completed" || state["totalRuns"] != float64(1) {
		t.Fatalf("state after run = %#v, want completed last result with four hops and totalRuns 1", state)
	}

	if _, ok := last["message"]; ok {
		t.Fatalf("last result has message key: %#v", last)
	}
}

func TestInvalidInputKeepsConnection(t *testing.T) {
	server := newHTTPTestServer(t, newHTTPTestManager(t, 5*time.Second), "")
	connection := dialTestSocket(t, server)

	defer connection.CloseNow()

	invalidFrames := []string{
		"{\"type\":\"start\"}",
		"{\"type\":\"start\",\"host\":\"\"}",
		"{\"type\":\"start\",\"host\":\"-h\"}",
		"{\"type\":\"start\",\"host\":\"a b\"}",
		"{\"type\":\"start\",\"host\":\"::1\"}",
		"{\"type\":\"start\",\"host\":123}",
		"{\"type\":\"start\",\"host\":\"a.test\",\"maxHops\":0}",
		"{\"type\":\"start\",\"host\":\"a.test\",\"maxHops\":31}",
		"{\"type\":\"start\",\"host\":\"a.test\",\"maxHops\":2.5}",
		"{\"type\":\"start\",\"host\":\"a.test\",\"maxHops\":-1}",
		"{\"type\":\"start\",\"host\":\"a.test\",\"maxHops\":\"30\"}",
		"{\"TYPE\":\"start\",\"host\":\"a.test\"}",
		"{\"type\":\"start\",\"Host\":\"a.test\"}",
		"{\"type\":\"go\"}",
		"{\"type\":5}",
		"[]",
		"\"start\"",
		"{broken",
	}

	for _, frame := range invalidFrames {
		writeFrame(t, connection, websocket.MessageText, []byte(frame))

		message := readNext(t, connection)

		assertType(t, message, "error")
		assertInvalidInput(t, message)
	}

	writeFrame(t, connection, websocket.MessageBinary, []byte("{\"type\":\"stop\"}"))

	message := readNext(t, connection)

	assertType(t, message, "error")
	assertInvalidInput(t, message)

	writeFrame(t, connection, websocket.MessageText, []byte("{\"type\":\"start\",\"host\":\"a.test\",\"maxHops\":null,\"extra\":1}"))

	started := readNext(t, connection)

	assertType(t, started, "started")

	if started["maxHops"] != float64(30) {
		t.Fatalf("started with null maxHops = %#v, want 30", started)
	}

	assertType(t, readNext(t, connection), "hop")

	done := readNext(t, connection)

	assertType(t, done, "done")

	if done["status"] != "completed" {
		t.Fatalf("done after null maxHops = %#v, want completed", done)
	}

	writeFrame(t, connection, websocket.MessageText, []byte("{\"type\":\"start\",\"host\":\"a.test\",\"maxHops\":30.0}"))

	started = readNext(t, connection)

	assertType(t, started, "started")

	if started["maxHops"] != float64(30) {
		t.Fatalf("started with 30.0 maxHops = %#v, want 30", started)
	}

	assertType(t, readNext(t, connection), "hop")

	done = readNext(t, connection)

	assertType(t, done, "done")

	if done["status"] != "completed" {
		t.Fatalf("done after 30.0 maxHops = %#v, want completed", done)
	}
}

func TestSecondStartOnConnectionIsBusy(t *testing.T) {
	server := newHTTPTestServer(t, newHTTPTestManager(t, 5*time.Second), "")
	connection := dialTestSocket(t, server)

	defer connection.CloseNow()

	writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "hang.test"})
	assertType(t, readNext(t, connection), "started")
	writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "a.test"})

	message := readNextSkippingHop(t, connection)

	assertType(t, message, "error")

	if message["code"] != "BUSY" {
		t.Fatalf("second start error = %#v, want BUSY", message)
	}

	if state := getState(t, server); state["activeRuns"] != float64(1) {
		t.Fatalf("state during run = %#v, want activeRuns 1", state)
	}
}

func TestThirdRunInServiceIsBusy(t *testing.T) {
	server := newHTTPTestServer(t, newHTTPTestManager(t, 5*time.Second), "")
	first := dialTestSocket(t, server)

	defer first.CloseNow()

	second := dialTestSocket(t, server)

	defer second.CloseNow()

	third := dialTestSocket(t, server)

	defer third.CloseNow()

	for _, connection := range []*websocket.Conn{first, second} {
		writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "hang.test"})
		assertType(t, readNext(t, connection), "started")
	}

	writeSocketJSON(t, third, map[string]any{"type": "start", "host": "a.test"})

	message := readNext(t, third)

	assertType(t, message, "error")

	if message["code"] != "BUSY" {
		t.Fatalf("third start error = %#v, want BUSY", message)
	}
}

func TestErrorDuringRunChangesNothing(t *testing.T) {
	server := newHTTPTestServer(t, newHTTPTestManager(t, 5*time.Second), "")
	connection := dialTestSocket(t, server)

	defer connection.CloseNow()

	writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "hang.test"})
	assertType(t, readNext(t, connection), "started")
	writeFrame(t, connection, websocket.MessageText, []byte("{broken"))

	message := readNextSkippingHop(t, connection)

	assertType(t, message, "error")

	if message["code"] != "INVALID_INPUT" {
		t.Fatalf("error during run = %#v, want INVALID_INPUT", message)
	}

	if state := getState(t, server); state["activeRuns"] != float64(1) {
		t.Fatalf("state after rejected message = %#v, want activeRuns 1", state)
	}
}

func TestStopEndsRun(t *testing.T) {
	server := newHTTPTestServer(t, newHTTPTestManager(t, 5*time.Second), "")
	connection := dialTestSocket(t, server)

	defer connection.CloseNow()

	writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "hang.test"})
	assertType(t, readNext(t, connection), "started")
	writeSocketJSON(t, connection, map[string]any{"type": "stop"})

	message := readNextSkippingHop(t, connection)

	assertType(t, message, "done")

	if message["status"] != "stopped" {
		t.Fatalf("done after stop = %#v, want stopped", message)
	}

	writeSocketJSON(t, connection, map[string]any{"type": "stop"})
	writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "a.test"})

	started := readNext(t, connection)

	assertType(t, started, "started")

	if started["host"] != "a.test" {
		t.Fatalf("started after stop = %#v, want host a.test", started)
	}

	assertType(t, readNext(t, connection), "hop")

	done := readNext(t, connection)

	assertType(t, done, "done")

	if done["status"] != "completed" {
		t.Fatalf("done after restart = %#v, want completed", done)
	}
}

func TestClosedSocketStoresStoppedRun(t *testing.T) {
	server := newHTTPTestServer(t, newHTTPTestManager(t, 5*time.Second), "")
	connection := dialTestSocket(t, server)

	writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "hang.test"})
	assertType(t, readNext(t, connection), "started")

	_ = connection.CloseNow()

	tick := time.NewTicker(10 * time.Millisecond)

	defer tick.Stop()

	deadline := time.NewTimer(time.Second)

	defer deadline.Stop()

	for {
		state := getState(t, server)
		last, _ := state["last"].(map[string]any)

		if state["activeRuns"] == float64(0) && last != nil {
			if last["host"] != "hang.test" || last["status"] != "stopped" {
				t.Fatalf("last after socket close = %#v, want stopped hang.test", last)
			}

			return
		}

		select {
		case <-tick.C:
		case <-deadline.C:
			t.Fatalf("state after socket close = %#v, want activeRuns 0 and stopped last run", state)
		}
	}
}

func TestFailedRunCarriesMessage(t *testing.T) {
	server := newHTTPTestServer(t, newHTTPTestManager(t, 5*time.Second), "")
	connection := dialTestSocket(t, server)

	defer connection.CloseNow()

	writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "fail.test"})
	assertType(t, readNext(t, connection), "started")
	assertType(t, readNext(t, connection), "hop")

	done := readNext(t, connection)

	assertType(t, done, "done")

	if done["status"] != "failed" ||
		done["message"] != "traceroute: bad address 'fail.test'" {
		t.Fatalf("done for failed run = %#v, want failure message from stderr", done)
	}
}

func TestMissingToolComesInsteadOfStarted(t *testing.T) {
	missingProgram := filepath.Join(t.TempDir(), "missing-traceroute")
	manager := trace.NewManager(trace.Config{Program: missingProgram, RunTimeout: 5 * time.Second})

	t.Cleanup(manager.Shutdown)

	server := newHTTPTestServer(t, manager, "")
	connection := dialTestSocket(t, server)

	defer connection.CloseNow()

	for range 3 {
		writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "a.test"})

		message := readNext(t, connection)

		assertType(t, message, "error")

		if message["code"] != "MISSING_TOOL" {
			t.Fatalf("start without program = %#v, want MISSING_TOOL", message)
		}

		if state := getState(t, server); state["activeRuns"] != float64(0) {
			t.Fatalf("state after missing program = %#v, want no active runs", state)
		}
	}

	response, err := server.client.Get(server.URL + "/_mndw/ready")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("ready status = %d, want 200 when program is missing", response.StatusCode)
	}
}

func TestStartRightAfterDoneIsAccepted(t *testing.T) {
	server := newHTTPTestServer(t, newHTTPTestManager(t, 5*time.Second), "")
	connection := dialTestSocket(t, server)

	defer connection.CloseNow()

	for index := 0; index < 20; index++ {
		writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "a.test"})

		started := readNext(t, connection)

		assertType(t, started, "started")

		if started["host"] != "a.test" {
			t.Fatalf("run %d started = %#v, want host a.test", index+1, started)
		}

		assertType(t, readNext(t, connection), "hop")

		done := readNext(t, connection)

		assertType(t, done, "done")

		if done["status"] != "completed" {
			t.Fatalf("run %d done = %#v, want completed", index+1, done)
		}
	}
}

func TestMessageSizeLimit(t *testing.T) {
	server := newHTTPTestServer(t, newHTTPTestManager(t, 5*time.Second), "")
	allowed := dialTestSocket(t, server)

	defer allowed.CloseNow()

	prefix := "{\"type\":\"stop\",\"extra\":\""
	suffix := "\"}"
	frame := prefix + strings.Repeat("a", 4096-len(prefix)-len(suffix)) + suffix

	if len(frame) != 4096 {
		t.Fatalf("allowed frame length = %d, want 4096", len(frame))
	}

	writeFrame(t, allowed, websocket.MessageText, []byte(frame))
	writeSocketJSON(t, allowed, map[string]any{"type": "start", "host": "a.test"})

	started := readNext(t, allowed)

	assertType(t, started, "started")

	if started["host"] != "a.test" {
		t.Fatalf("connection after 4096-byte frame = %#v, want started", started)
	}

	assertType(t, readNext(t, allowed), "hop")

	done := readNext(t, allowed)

	assertType(t, done, "done")

	if done["status"] != "completed" {
		t.Fatalf("done after 4096-byte frame = %#v, want completed", done)
	}

	tooLarge := dialTestSocket(t, server)

	defer tooLarge.CloseNow()

	frame = prefix + strings.Repeat("a", 4097-len(prefix)-len(suffix)) + suffix

	writeFrame(t, tooLarge, websocket.MessageText, []byte(frame))

	ctx, cancel := context.WithTimeout(context.Background(), httpTestTimeout)

	defer cancel()

	_, _, err := tooLarge.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusMessageTooBig {
		t.Fatalf("read after 4097-byte frame error = %v (status %d), want close 1009", err, websocket.CloseStatus(err))
	}
}

func TestStateAnswersDuringRun(t *testing.T) {
	server := newHTTPTestServer(t, newHTTPTestManager(t, 5*time.Second), "")
	connection := dialTestSocket(t, server)

	defer connection.CloseNow()

	writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "hang.test"})
	assertType(t, readNext(t, connection), "started")

	ctx, cancel := context.WithTimeout(context.Background(), 450*time.Millisecond)

	defer cancel()

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/state", nil)
	if err != nil {
		t.Fatal(err)
	}

	startedAt := time.Now()
	response, err := server.client.Do(request)
	if err != nil {
		t.Fatalf("GET /state during run failed: %v", err)
	}

	defer response.Body.Close()

	state := decodeBody(t, response)

	if time.Since(startedAt) > 500*time.Millisecond || state["activeRuns"] != float64(1) {
		t.Fatalf("state during run = %#v after %s, want activeRuns 1 within 500ms", state, time.Since(startedAt))
	}
}

func TestRunTimeoutReportsTimeout(t *testing.T) {
	manager := newHTTPTestManager(t, 100*time.Millisecond)
	server := newHTTPTestServer(t, manager, "")
	connection := dialTestSocket(t, server)

	defer connection.CloseNow()

	writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "hang.test"})

	assertType(t, readNext(t, connection), "started")
	assertType(t, readNext(t, connection), "hop")

	done := readNext(t, connection)

	assertType(t, done, "done")

	if done["status"] != "timeout" {
		t.Fatalf("done after run timeout = %#v, want timeout", done)
	}
}

func TestRunStopsOnContextCancel(t *testing.T) {
	manager := newHTTPTestManager(t, 5*time.Second)
	server := newHTTPTestServer(t, manager, "")
	connection := dialTestSocket(t, server)

	defer connection.CloseNow()

	writeSocketJSON(t, connection, map[string]any{"type": "start", "host": "hang.test"})
	assertType(t, readNext(t, connection), "started")
	assertType(t, readNext(t, connection), "hop")

	pidPath := os.Getenv("FAKE_TRACEROUTE_PID_FILE")
	pidBytes, err := os.ReadFile(pidPath)
	if err != nil {
		t.Fatal(err)
	}

	pid, err := strconv.Atoi(strings.TrimSpace(string(pidBytes)))
	if err != nil {
		t.Fatal(err)
	}

	server.stop(t, 2*time.Second)

	readCtx, cancelRead := context.WithTimeout(context.Background(), time.Second)

	defer cancelRead()

	_, _, readErr := connection.Read(readCtx)

	if readErr == nil || readCtx.Err() != nil {
		t.Fatalf("Read after Run returned = %v with context error %v, want socket close before timeout", readErr, readCtx.Err())
	}

	if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("traceroute pid %d still exists after Run returned: %v", pid, err)
	}
}

func newHTTPTestManager(t *testing.T, runTimeout time.Duration) *trace.Manager {
	t.Helper()

	program := filepath.Join("..", "..", "..", "check", "fake-traceroute.sh")

	t.Setenv("FAKE_TRACEROUTE_SLEEP", "0.05")
	t.Setenv("FAKE_TRACEROUTE_PID_FILE", filepath.Join(t.TempDir(), "traceroute.pid"))

	manager := trace.NewManager(trace.Config{
		Program:      program,
		RunTimeout:   runTimeout,
		TickInterval: 20 * time.Millisecond,
	})

	t.Cleanup(manager.Shutdown)

	return manager
}

type httpTestServer struct {
	URL    string
	client *http.Client
	cancel context.CancelFunc
	done   chan struct{}
	err    error
}

func newHTTPTestServer(t *testing.T, manager *trace.Manager, statusPath string) *httpTestServer {
	t.Helper()

	socketPath := serverSocketPath(t)
	server, err := New(manager, Options{SocketPath: socketPath, PluginID: "traceroute-widget", StatusPath: statusPath})
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	web := &httpTestServer{URL: "http://localhost", cancel: cancel, done: make(chan struct{})}
	web.client = &http.Client{
		Timeout: httpTestTimeout,
		Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
		}},
	}

	go func() {
		web.err = server.Run(ctx)

		close(web.done)
	}()

	waitForUnixSocket(t, web, socketPath)
	t.Cleanup(func() {
		web.stop(t, httpTestTimeout)
		web.client.CloseIdleConnections()
	})

	return web
}

func (server *httpTestServer) stop(t *testing.T, timeout time.Duration) {
	t.Helper()
	server.cancel()

	timer := time.NewTimer(timeout)

	defer timer.Stop()

	select {
	case <-server.done:
		if server.err != nil {
			t.Errorf("Server.Run() = %v, want nil after cancellation", server.err)
		}
	case <-timer.C:
		t.Errorf("Server.Run() did not return within %s", timeout)
	}
}

func serverSocketPath(t *testing.T) string {
	t.Helper()

	directory, err := os.MkdirTemp("", "trc")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		_ = os.RemoveAll(directory)
	})

	return filepath.Join(directory, "backend.sock")
}

func getState(t *testing.T, server *httpTestServer) map[string]any {
	t.Helper()

	response, err := server.client.Get(server.URL + "/state")
	if err != nil {
		t.Fatalf("GET /state: %v", err)
	}

	defer response.Body.Close()

	return decodeBody(t, response)
}

func decodeBody(t *testing.T, response *http.Response) map[string]any {
	t.Helper()

	var body map[string]any

	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}

	return body
}

func dialTestSocket(t *testing.T, server *httpTestServer) *websocket.Conn {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), httpTestTimeout)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://localhost/trace", &websocket.DialOptions{HTTPClient: server.client})
	if err != nil {
		t.Fatal(err)
	}

	return connection
}

func waitForUnixSocket(t *testing.T, server *httpTestServer, socketPath string) {
	t.Helper()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	timer := time.NewTimer(httpTestTimeout)

	defer timer.Stop()

	// The socket file appears at bind, before listen; only a connection proves the server accepts.
	for {
		if connection, err := net.Dial("unix", socketPath); err == nil {
			_ = connection.Close()

			return
		}

		select {
		case <-ticker.C:
		case <-server.done:
			t.Fatalf("Server.Run() returned before Unix socket accepted a connection: %v", server.err)
		case <-timer.C:
			t.Fatal("backend Unix socket did not accept a connection")
		}
	}
}

func writeSocketJSON(t *testing.T, connection *websocket.Conn, value any) {
	t.Helper()

	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}

	writeFrame(t, connection, websocket.MessageText, data)
}

func writeFrame(t *testing.T, connection *websocket.Conn, kind websocket.MessageType, data []byte) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), httpTestTimeout)

	defer cancel()

	if err := connection.Write(ctx, kind, data); err != nil {
		t.Fatal(err)
	}
}

func readNext(t *testing.T, connection *websocket.Conn) map[string]any {
	t.Helper()

	deadline := time.Now().Add(eventWait)

	for {
		ctx, cancel := context.WithDeadline(context.Background(), deadline)
		kind, data, err := connection.Read(ctx)

		cancel()

		if err != nil {
			t.Fatalf("read next message: %v", err)
		}

		if kind != websocket.MessageText {
			t.Fatalf("message kind = %v, want text", kind)
		}

		var message map[string]any

		if err := json.Unmarshal(data, &message); err != nil {
			t.Fatalf("decode message %q: %v", data, err)
		}

		if message["type"] != "tick" {
			return message
		}
	}
}

// readNextSkippingHop reads the next message after an optional hop. hang.test prints
// its one hop right away, so the hop can arrive before or after the reply to the
// next message the test sends.
func readNextSkippingHop(t *testing.T, connection *websocket.Conn) map[string]any {
	t.Helper()

	message := readNext(t, connection)

	if message["type"] == "hop" {
		message = readNext(t, connection)
	}

	return message
}

func assertType(t *testing.T, message map[string]any, want string) {
	t.Helper()

	if message["type"] != want {
		t.Fatalf("message type = %#v, want %q", message["type"], want)
	}
}

func assertInvalidInput(t *testing.T, message map[string]any) {
	t.Helper()

	if message["code"] != "INVALID_INPUT" || message["message"] != "Invalid message" {
		t.Fatalf("invalid input response = %#v, want INVALID_INPUT and Invalid message", message)
	}
}
