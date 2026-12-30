//go:build unix

package guest

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndw.local/rcisock"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginhost/testhost"
	"mndwd/internal/rcisession/proxy"
	"mndwd/internal/rcisession/socket"
)

var updateHostProto = flag.Bool("update", false, "rewrite contracts/hostproto/fixtures from what the Go host sends")

const replayStep = 3 * time.Second

// TestHostProtocolFixtures plays the guest's side of every transcript in contracts/hostproto/fixtures against
// the real adapter and the real core host. The guest frames are written as the file has them; every frame the
// host sends must equal the file's frame byte for byte. With -update the host's frames (and the hex of the
// guest's) are written back, so a change in the host shows up as a diff of the fixtures.
func TestHostProtocolFixtures(t *testing.T) {
	directory := hostprotoFixtureDirectory(t)
	paths, err := filepath.Glob(filepath.Join(directory, "*.json"))
	if err != nil || len(paths) == 0 {
		t.Fatalf("no hostproto fixtures in %s: %v", directory, err)
	}

	for _, path := range paths {
		name := strings.TrimSuffix(filepath.Base(path), ".json")

		if name == "host-services" {
			continue
		}

		t.Run(name, func(t *testing.T) {
			fixture := readProtoFixture(t, path)

			if fixture.HandMade != "" {
				t.Skipf("hand-made transcript: %s", fixture.HandMade)
			}

			scenario, ok := replayScenarios[name]

			if !ok {
				t.Fatalf("transcript %s has no entry in replayScenarios and is not marked handMade", name)
			}

			replay := startReplay(t, fixture, scenario)

			replay.play()
			replay.stop()

			if *updateHostProto && !t.Failed() {
				writeProtoFixture(t, path, replay.result)
			}
		})
	}
}

// replayScenario is what the browser, the services and the clock do around one transcript. The transcript
// itself says what the guest sends and what the host must answer.
type replayScenario struct {
	routes            []manifest.BackendRoute
	fakeClock         bool
	events            bool
	eventCapabilities []string
	// eventScenario replaces the default event scenario: the two retained events of events-stream.
	eventScenario string
	// pingAfter shortens the liveness quiet time of the transcript that needs the host's ping.
	pingAfter time.Duration
	storage   bool
	rci       bool
	// program is the scripted process the transcript starts or captures, as a runner scenario.
	program *runner.Scenario
	// begin runs once the guest has sent ready; after[i] runs when frame i has been read or sent.
	begin func(*replay)
	after map[int]func(*replay)
	// failure is a part of the error the host must end the guest with, for a transcript that ends in one.
	failure string
	// prepare, when set, changes the adapter and the host's config before the host starts.
	prepare func(*Guest, *core.Config)
}

type replay struct {
	t        *testing.T
	fixture  *protoFixture
	result   *protoFixture
	scenario replayScenario
	guest    *Guest
	client   *http.Client
	clock    *testhost.Clock

	guestConn net.Conn
	standIn   *exec.Cmd
	launched  chan struct{}
	failed    chan struct{}
	failOnce  sync.Once
	cancelRun context.CancelFunc
	runDone   chan error
	tasks     sync.WaitGroup
	taskCtx   context.Context
	stopTasks context.CancelFunc
	errs      chan error
	stopOnce  sync.Once
	mu        sync.Mutex
	closers   []func()

	cancelRequest context.CancelFunc
	sawShutdown   bool
	hostIDs       map[int64]int64
	hostSIDs      map[int64]int64
	release       func()
}

func startReplay(t *testing.T, fixture *protoFixture, scenario replayScenario) *replay {
	t.Helper()

	directory, err := os.MkdirTemp("", "mndw-hp")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(directory) })

	result := &protoFixture{Name: fixture.Name, Note: fixture.Note, HandMade: fixture.HandMade, Frames: slices.Clone(fixture.Frames)}
	r := &replay{
		t: t, fixture: fixture, result: result, scenario: scenario,
		launched: make(chan struct{}), failed: make(chan struct{}), errs: make(chan error, 8), hostIDs: map[int64]int64{}, hostSIDs: map[int64]int64{},
	}

	r.taskCtx, r.stopTasks = context.WithCancel(context.Background())

	config := Config{
		PluginID: "traceroute-nim", PluginDir: "/plugins/traceroute", DataDir: "/data",
		Capabilities: []string{"exec:traceroute"}, Routes: scenario.routes,
		GateService: func(string) error { return nil }, LivenessPingAfter: scenario.pingAfter,
		launch: r.launch,
	}

	if scenario.storage {
		storage, err := services.NewStorage(filepath.Join(directory, "data"))
		if err != nil {
			t.Fatal(err)
		}

		config.Storage = storage
	}

	if scenario.rci {
		rci := services.NewRCI(services.RCIConfig{PluginID: "traceroute-nim", Dial: replayRCIDial(), Timeout: replayStep})

		t.Cleanup(func() { _ = rci.Close() })

		config.RCI = rci
	}

	socketPath := filepath.Join(directory, "host.sock")
	hostConfig := core.Config{
		SocketPath: socketPath, PluginID: "traceroute-nim", ProtocolVersion: 1, PluginScope: core.NewScope(),
		AcceptTimeout: replayStep, ProcessStopGrace: 20 * time.Millisecond, PipeIdleLimit: 80 * time.Millisecond,
	}

	if scenario.fakeClock {
		r.clock = testhost.NewClock()
		hostConfig.Clock = r.clock
	}

	if scenario.events {
		if r.clock == nil {
			t.Fatal("events replay needs a fake clock")
		}

		eventScenarioPath := filepath.Join(directory, "events.json")
		eventScenario := `{"ring":[{"id":"01J5KZ00000000000000000000","ts":1725552000123,"topic":"wan.connected","source":"hook","payload":{"interface":"ppp0","address":"192.0.2.1"}},{"id":"01J5KZ00000000000000000001","ts":1725552001123,"topic":"wan.internet_lost","source":"log","payload":{}}]}`

		if scenario.eventScenario != "" {
			eventScenario = scenario.eventScenario
		}

		if err := os.WriteFile(eventScenarioPath, []byte(eventScenario), 0o644); err != nil {
			t.Fatal(err)
		}

		events, err := testhost.NewEvents("traceroute-nim", scenario.eventCapabilities, eventScenarioPath, r.clock)
		if err != nil {
			t.Fatal(err)
		}

		config.Events = events

		r.keepOpen(func() { _ = events.Close() })
	}

	if scenario.program != nil {
		scenarioFile := filepath.Join(directory, "programs", scenario.program.Program+".json")

		if err := os.MkdirAll(filepath.Dir(scenarioFile), 0o755); err != nil {
			t.Fatal(err)
		}

		encoded, err := json.Marshal(scenario.program)
		if err != nil {
			t.Fatal(err)
		}

		if err := os.WriteFile(scenarioFile, encoded, 0o644); err != nil {
			t.Fatal(err)
		}

		hostConfig.ProcessRunner, err = runner.NewScripted(filepath.Dir(scenarioFile), nil)
		if err != nil {
			t.Fatal(err)
		}
	}

	r.guest = New(config)

	if scenario.prepare != nil {
		scenario.prepare(r.guest, &hostConfig)
	}

	runContext, cancel := context.WithCancel(context.Background())

	r.cancelRun = cancel
	r.runDone = make(chan error, 1)

	r.guest.SetFailureHandler(func(error) {
		r.failOnce.Do(func() { close(r.failed) })
		cancel()
	})

	go func() { r.runDone <- core.Run(runContext, hostConfig, r.guest) }()

	r.client = &http.Client{Transport: &http.Transport{
		DisableCompression: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
		},
	}}

	t.Cleanup(r.stop)

	return r
}

// launch hands the host one end of a socket pair and keeps the other for the test, with a sleeping process
// standing for the guest so the adapter's shutdown and kill paths run as they do for a real one.
func (r *replay) launch(string, []string, io.Writer, []string, string) (net.Conn, *exec.Cmd, error) {
	descriptors, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		return nil, nil, err
	}

	connections := make([]net.Conn, 2)

	for index, descriptor := range descriptors {
		file := os.NewFile(uintptr(descriptor), "replay-socket")
		connections[index], err = net.FileConn(file)

		_ = file.Close()

		if err != nil {
			return nil, nil, err
		}
	}

	standIn := exec.Command("sleep", "60")

	if err := standIn.Start(); err != nil {
		return nil, nil, err
	}

	r.guestConn, r.standIn = connections[1], standIn

	close(r.launched)

	return connections[0], standIn, nil
}

func (r *replay) play() {
	t := r.t

	t.Helper()

	select {
	case <-r.launched:
	case err := <-r.runDone:
		t.Fatalf("the host stopped before it started the guest: %v", err)
	case <-time.After(replayStep):
		t.Fatal("the host did not start the guest")
	}

	frames := r.fixture.Frames
	handshake := len(frames) > 0 && frames[0].From == "host" && strings.Contains(frames[0].Header, `"t":"hello"`)

	if !handshake {
		// A fragment starts after the handshake: the host's hello and a bare ready are not part of it.
		if _, _, err := r.readRaw(); err != nil {
			t.Fatalf("read hello: %v", err)
		}

		r.writeRaw(protoWire(`{"proto":1,"t":"ready"}`, nil))
		r.began()
	}

	for index, expected := range frames {
		switch expected.From {
		case "host":
			r.readHostFrame(index, expected)
		case "guest":
			r.sendGuestFrame(index, expected)

			if strings.Contains(expected.Header, `"t":"ready"`) {
				r.began()
			}
		default:
			t.Fatalf("frame %d has from %q", index, expected.From)
		}

		if hook := r.scenario.after[index]; hook != nil {
			hook(r)
		}
	}

	if r.scenario.failure != "" {
		select {
		case <-r.failed:
		case <-time.After(replayStep):
			t.Fatalf("the host did not fail the guest, want an error naming %q", r.scenario.failure)
		}
	}

	// The transcript is over when the browser side has finished and its checks have passed.
	finished := make(chan struct{})

	go func() {
		r.tasks.Wait()
		close(finished)
	}()

	select {
	case <-finished:
	case <-time.After(replayStep):
		t.Error("the browser side did not finish")
	}

	for {
		select {
		case err := <-r.errs:
			t.Errorf("the browser side failed: %v", err)

			continue
		default:
		}

		break
	}
}

func (r *replay) began() {
	if r.scenario.begin != nil {
		r.scenario.begin(r)
	}
}

func (r *replay) readRaw() (string, []byte, error) {
	_ = r.guestConn.SetReadDeadline(time.Now().Add(replayStep))

	var prefix [4]byte

	if _, err := io.ReadFull(r.guestConn, prefix[:]); err != nil {
		return "", nil, err
	}

	body := make([]byte, binary.BigEndian.Uint32(prefix[:]))

	if _, err := io.ReadFull(r.guestConn, body); err != nil {
		return "", nil, err
	}

	separator := bytes.IndexByte(body, '\n')

	if separator < 0 {
		return "", nil, errors.New("host frame has no header separator")
	}

	return string(body[:separator]), body[separator+1:], nil
}

func (r *replay) writeRaw(wire []byte) {
	r.t.Helper()

	_ = r.guestConn.SetWriteDeadline(time.Now().Add(replayStep))

	if _, err := r.guestConn.Write(wire); err != nil {
		r.t.Fatalf("write guest frame: %v", err)
	}
}

func (r *replay) readHostFrame(index int, expected protoFrame) {
	t := r.t

	t.Helper()

	header, payload, err := r.readRaw()
	if err != nil {
		t.Fatalf("frame %d: read host frame (want %s): %v%s", index, expected.Header, err, r.taskErrors())
	}

	if strings.Contains(header, `"t":"shutdown"`) {
		r.sawShutdown = true

		var shutdown struct {
			Reason string `json:"reason"`
		}

		if err := json.Unmarshal([]byte(header), &shutdown); err != nil {
			t.Fatalf("frame %d: decode shutdown reason: %v", index, err)
		}

		if shutdown.Reason != "stop" {
			t.Fatalf("frame %d: shutdown reason = %q, want stop", index, shutdown.Reason)
		}
	}

	r.learnHostIDs(expected.Header, header)

	actual := protoFrameOf("host", header, payload, expected)

	if *updateHostProto {
		r.result.Frames[index] = actual

		return
	}

	want, err := expected.wire()
	if err != nil {
		t.Fatalf("frame %d: %v", index, err)
	}

	if got := protoWire(header, payload); !bytes.Equal(got, want) {
		t.Fatalf("frame %d: host frame differs from the fixture (run with -update to rewrite it)\n got: %s (%d payload bytes)\nwant: %s (%d payload bytes)",
			index, header, len(payload), expected.Header, len(want)-4-len(expected.Header)-1)
	}
}

// learnHostIDs pairs the call ids and stream ids the fixture shows with the ones this host run issued, so a
// guest answer or credit names the real one. The fixture is rewritten with the real ones, not the reverse.
func (r *replay) learnHostIDs(fixtureHeader, header string) {
	var want, got struct {
		Type string `json:"t"`
		ID   int64  `json:"id"`
		SID  int64  `json:"sid"`
	}

	if json.Unmarshal([]byte(fixtureHeader), &want) != nil || json.Unmarshal([]byte(header), &got) != nil {
		return
	}

	if got.Type == "call" && got.ID != 0 {
		r.hostIDs[want.ID] = got.ID
	}

	if got.SID != 0 && (got.Type == "call" || got.Type == "ok") {
		r.hostSIDs[want.SID] = got.SID
	}
}

func (r *replay) sendGuestFrame(index int, expected protoFrame) {
	t := r.t

	t.Helper()

	payload, err := expected.payloadBytes()
	if err != nil {
		t.Fatalf("frame %d: %v", index, err)
	}

	header := r.remapGuestHeader(expected.Header)
	actual := protoFrameOf("guest", header, payload, expected)

	r.writeRaw(protoWire(header, payload))

	if *updateHostProto {
		r.result.Frames[index] = actual

		return
	}

	want, err := expected.wire()
	if err != nil {
		t.Fatalf("frame %d: %v", index, err)
	}

	if !bytes.Equal(protoWire(header, payload), want) {
		t.Fatalf("frame %d: the guest frame names ids the host did not issue, or its hex is stale (run with -update)\n sent: %s\n file: %s", index, header, expected.Header)
	}
}

// remapGuestHeader replaces the call and stream ids of an answer or a stream frame with the ones the host used.
func (r *replay) remapGuestHeader(header string) string {
	var fields map[string]json.RawMessage

	if json.Unmarshal([]byte(header), &fields) != nil {
		return header
	}

	changed := false
	remap := func(key string, known map[int64]int64) {
		var value int64

		if json.Unmarshal(fields[key], &value) != nil {
			return
		}

		if mapped, ok := known[value]; ok && mapped != value {
			fields[key] = json.RawMessage(fmt.Sprint(mapped))
			changed = true
		}
	}

	var typeName string

	_ = json.Unmarshal(fields["t"], &typeName)

	if typeName == "ok" || typeName == "err" {
		remap("id", r.hostIDs)
	}

	remap("sid", r.hostSIDs)

	if !changed {
		return header
	}

	var buffer bytes.Buffer

	encoder := json.NewEncoder(&buffer)

	encoder.SetEscapeHTML(false)

	_ = encoder.Encode(fields)

	return strings.TrimSuffix(buffer.String(), "\n")
}

func (r *replay) taskErrors() string {
	select {
	case err := <-r.errs:
		return "\nthe browser side failed: " + err.Error()
	default:
		return ""
	}
}

// stop ends the host the way the daemon does and checks what it sends after the transcript: shutdown and nothing
// else, since shutdown ends every WebSocket stream and the guest gets no close for them. Then it lets the adapter
// finish and checks the guest was not failed by the host unless the transcript is about that. It runs once, from
// the test body or, when the test stops early, from Cleanup.
func (r *replay) stop() {
	r.stopOnce.Do(r.finish)
}

func (r *replay) finish() {
	t := r.t

	if r.release != nil {
		r.release()
	}

	r.cancelRun()

	if r.guestConn != nil {
		r.drainTail()

		_ = r.standIn.Process.Kill()

		defer r.guestConn.Close()
	}

	r.mu.Lock()

	closers := r.closers

	r.mu.Unlock()

	for _, closer := range closers {
		closer()
	}

	r.stopTasks()

	select {
	case err := <-r.runDone:
		if err != nil && !errors.Is(err, context.Canceled) {
			t.Errorf("core.Run: %v", err)
		}
	case <-time.After(replayStep):
		t.Error("core.Run did not stop")
	}

	r.tasks.Wait()

	if r.guest.config.History != nil {
		if err := r.guest.config.History.Close(); err != nil {
			t.Errorf("close replay history: %v", err)
		}
	}

	failure := r.guest.Err()

	switch {
	case r.scenario.failure == "" && failure != nil:
		t.Errorf("the host failed the guest: %v", failure)
	case r.scenario.failure != "" && (failure == nil || !strings.Contains(failure.Error(), r.scenario.failure)):
		t.Errorf("host failure = %v, want one naming %q", failure, r.scenario.failure)
	}
}

func (r *replay) drainTail() {
	t := r.t

	for !r.sawShutdown {
		header, _, err := r.readRaw()

		if err != nil {
			// A guest the host failed gets no shutdown, only the end of the connection.
			if r.scenario.failure == "" {
				t.Errorf("the host sent no shutdown after the transcript: %v", err)
			}

			return
		}

		var fields struct {
			Type string `json:"t"`
		}

		_ = json.Unmarshal([]byte(header), &fields)

		if fields.Type != "shutdown" {
			t.Errorf("host frame after the transcript: %s", header)

			continue
		}

		r.sawShutdown = true
	}
}

// async runs the browser's or a client's part once the host serves. The transcript is not over before it has
// finished, and a failure of its checks fails the replay.
func (r *replay) async(run func(context.Context) error) {
	r.tasks.Add(1)

	go func() {
		defer r.tasks.Done()

		err := r.waitServing()

		if err == nil {
			err = run(r.taskCtx)
		}

		if err != nil {
			select {
			case r.errs <- err:
			default:
			}
		}
	}()
}

// keepOpen holds a browser connection until the host shuts down: a connection the browser drops earlier would
// make the host send a close the transcript does not show.
func (r *replay) keepOpen(closer func()) {
	r.mu.Lock()

	defer r.mu.Unlock()

	r.closers = append(r.closers, closer)
}

func (r *replay) waitServing() error {
	deadline := time.Now().Add(replayStep)

	for time.Now().Before(deadline) {
		response, err := r.client.Get("http://unix/_mndw/ready")

		if err == nil {
			_ = response.Body.Close()

			if response.StatusCode == http.StatusOK {
				return nil
			}
		}

		select {
		case <-r.taskCtx.Done():
			return r.taskCtx.Err()
		case <-time.After(5 * time.Millisecond):
		}
	}

	return errors.New("the host did not start serving")
}

// do sends one browser request and returns what the browser got.
func (r *replay) do(ctx context.Context, method, target string, header http.Header, body string) (*http.Response, []byte, error) {
	request, err := http.NewRequestWithContext(ctx, method, "http://unix"+target, strings.NewReader(body))
	if err != nil {
		return nil, nil, err
	}

	request.Header = header

	response, err := r.client.Do(request)
	if err != nil {
		return nil, nil, err
	}

	defer response.Body.Close()

	data, err := io.ReadAll(response.Body)

	return response, data, err
}

// expect sends a request and checks the browser's status, body and the header values it asks for.
func (r *replay) expect(ctx context.Context, method, target string, header http.Header, body string, status int, wantBody string, wantHeaders map[string][]string) error {
	response, data, err := r.do(ctx, method, target, header, body)
	if err != nil {
		return err
	}

	if response.StatusCode != status || (wantBody != "" && string(data) != wantBody) {
		return fmt.Errorf("%s %s answered %d %q, want %d %q", method, target, response.StatusCode, data, status, wantBody)
	}

	for name, want := range wantHeaders {
		if got := response.Header.Values(name); !slices.Equal(got, want) {
			return fmt.Errorf("%s %s header %s = %q, want %q", method, target, name, got, want)
		}
	}

	return nil
}

func (r *replay) dialSocket(ctx context.Context, path string) (*websocket.Conn, error) {
	// An empty User-Agent keeps the library's own out of ws.open's headers.
	connection, _, err := websocket.Dial(ctx, "ws://unix"+path, &websocket.DialOptions{
		HTTPClient: r.client, HTTPHeader: http.Header{"User-Agent": {""}},
	})
	if err != nil {
		return nil, err
	}

	connection.SetReadLimit(4 << 20)

	return connection, nil
}

type replayRCIHandler struct{}

func (replayRCIHandler) Do(_ context.Context, request proxy.Request) (proxy.Response, error) {
	switch request.Target {
	case "offline":
		return proxy.Response{}, proxy.ErrTargetUnreachable
	case "router":
		// A run of digits is one JSON number, so the session socket passes the body as it is; any other byte
		// would make it a quoted string and push the answer over the 1 MiB payload limit.
		return proxy.Response{Status: 200, Body: bytes.Repeat([]byte("1"), 1<<20)}, nil
	}

	return proxy.Response{Status: 200, Body: []byte(`{"ok":true}`)}, nil
}

func (replayRCIHandler) Targets(context.Context) ([]rcisock.Target, error) {
	return []rcisock.Target{{Identity: "node-1", Name: "Node 1", MAC: "aa:bb:cc:dd:ee:ff"}}, nil
}

// replayRCIDial serves the real session socket protocol over a pipe, so no Unix socket is bound.
func replayRCIDial() func(context.Context) (net.Conn, error) {
	return func(context.Context) (net.Conn, error) {
		client, server := net.Pipe()

		go func() {
			_ = socket.ServeConnection(context.Background(), server, socket.Config{PluginID: "traceroute-nim", Grants: socket.Grants{CanRead: true, CanWrite: true}}, replayRCIHandler{})
		}()

		return client, nil
	}
}
