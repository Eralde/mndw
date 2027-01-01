package eventsock

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// guard only bounds a test that would otherwise hang; it never stands in for synchronization.
const guard = 5 * time.Second

type script func(*fakeConn)

type fakeServer struct {
	t        *testing.T
	socket   string
	scripts  []script
	connects atomic.Int32
	handlers sync.WaitGroup
	mu       sync.Mutex
	closed   bool
}

// newFakeServer serves one script per connection, in connection order; connections past the last script are
// held open until the client leaves.
func newFakeServer(t *testing.T, scripts ...script) *fakeServer {
	t.Helper()

	dir, err := os.MkdirTemp("", "evs")
	if err != nil {
		t.Fatal(err)
	}

	server := &fakeServer{t: t, socket: filepath.Join(dir, "e.sock"), scripts: scripts}

	listener, err := net.Listen("unix", server.socket)
	if err != nil {
		t.Fatal(err)
	}

	httpServer := &http.Server{Handler: http.HandlerFunc(server.serve), ReadHeaderTimeout: guard}

	go func() { _ = httpServer.Serve(listener) }()

	t.Cleanup(func() {
		server.mu.Lock()

		server.closed = true

		server.mu.Unlock()

		_ = httpServer.Close()

		server.handlers.Wait()

		_ = os.RemoveAll(dir)
	})

	return server
}

func (s *fakeServer) serve(writer http.ResponseWriter, request *http.Request) {
	// A request the client abandoned can reach the handler after the test is over; it must not touch the test.
	s.mu.Lock()

	if s.closed {
		s.mu.Unlock()

		return
	}

	s.handlers.Add(1)

	s.mu.Unlock()

	defer s.handlers.Done()

	index := int(s.connects.Add(1)) - 1

	conn, err := websocket.Accept(writer, request, nil)
	if err != nil {
		return
	}

	defer func() { _ = conn.CloseNow() }()

	fake := &fakeConn{t: s.t, conn: conn}

	if index < len(s.scripts) {
		s.scripts[index](fake)

		return
	}

	fake.hold()
}

type fakeConn struct {
	t       *testing.T
	conn    *websocket.Conn
	pending map[string]any
}

func (f *fakeConn) read() (map[string]any, bool) {
	message, err := f.readMessage()

	return message, err == nil
}

func (f *fakeConn) readMessage() (map[string]any, error) {
	if f.pending != nil {
		message := f.pending
		f.pending = nil

		return message, nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), guard)

	defer cancel()

	_, data, err := f.conn.Read(ctx)
	if err != nil {
		return nil, err
	}

	var message map[string]any

	if err := json.Unmarshal(data, &message); err != nil {
		f.t.Errorf("client sent invalid JSON: %v", err)
	}

	return message, nil
}

// expect reads one client message of the given type and returns it.
func (f *fakeConn) expect(kind string) map[string]any {
	message, ok := f.read()

	if !ok || message["type"] != kind {
		f.t.Errorf("client message = %v (read %v), want type %q", message, ok, kind)
	}

	return message
}

func (f *fakeConn) send(message any) {
	payload, _ := json.Marshal(message)

	ctx, cancel := context.WithTimeout(context.Background(), guard)

	defer cancel()

	_ = f.conn.Write(ctx, websocket.MessageText, payload)
}

func (f *fakeConn) hello() {
	f.send(map[string]any{"type": "hello", "ringSize": 1024})
}

func (f *fakeConn) event(id string) {
	f.eventValue(wireEvent(id))
}

func (f *fakeConn) eventValue(event map[string]any) {
	f.send(map[string]any{"type": "event", "event": event})
}

func (f *fakeConn) replay(hasMore bool, ids ...string) {
	events := []map[string]any{}

	for _, id := range ids {
		events = append(events, wireEvent(id))
	}

	f.send(map[string]any{"type": "replay", "events": events, "hasMore": hasMore})
}

func (f *fakeConn) fail(code string) {
	f.send(map[string]any{"type": "error", "code": code, "message": code + " message"})
}

// hold reads until the connection ends and reports whether the client ended it, not the guard timeout.
func (f *fakeConn) hold() bool {
	for {
		if _, err := f.readMessage(); err != nil {
			return !errors.Is(err, context.DeadlineExceeded)
		}
	}
}

func wireEvent(id string) map[string]any {
	return map[string]any{"id": id, "ts": 1, "topic": "mws.session_up", "source": "internal", "payload": map[string]any{}}
}

// subscribeAndGreet is the start of every accepted connection.
func subscribeAndGreet(f *fakeConn) {
	f.expect("subscribe")
	f.hello()

	message := f.expectAny()

	if message["type"] == "history" {
		f.send(map[string]any{"type": "history", "id": message["id"], "events": []map[string]any{}})
	} else {
		f.pending = message
	}
}

func (f *fakeConn) expectAny() map[string]any {
	message, ok := f.read()

	if !ok {
		f.t.Fatal("client closed before its next request")
	}

	return message
}

func subscribeAndGreetWithHistory(f *fakeConn, events ...map[string]any) {
	f.expect("subscribe")
	f.hello()

	history := f.expect("history")

	f.send(map[string]any{"type": "history", "id": history["id"], "events": events})
}

type harness struct {
	trace    chan string
	finished chan struct{}
	err      error
	cancel   context.CancelFunc
}

// start runs the helper against server. Every callback writes one line to trace: "event:<id>", "resync:<reason>"
// and "state:<bool>".
func start(t *testing.T, server *fakeServer, tm timing) *harness {
	return startWithLogger(t, server, tm, nil)
}

func startWithLogger(t *testing.T, server *fakeServer, tm timing, logger *slog.Logger) *harness {
	return startWithConfig(t, server, tm, logger, "")
}

func startWithAfter(t *testing.T, server *fakeServer, tm timing, after string) *harness {
	return startWithConfig(t, server, tm, nil, after)
}

func startWithConfig(t *testing.T, server *fakeServer, tm timing, logger *slog.Logger, after string) *harness {
	t.Helper()

	ctx, cancel := context.WithCancel(context.Background())
	h := &harness{trace: make(chan string, 256), finished: make(chan struct{}), cancel: cancel}

	cfg := Config{
		Socket:   server.socket,
		Topics:   []string{"mws"},
		After:    after,
		OnEvent:  func(_ context.Context, event Event) { h.trace <- "event:" + event.ID },
		OnResync: func(_ context.Context, reason ResyncReason) { h.trace <- "resync:" + string(reason) },
		OnState:  func(connected bool) { h.trace <- fmt.Sprintf("state:%t", connected) },
		Logger:   logger,
	}

	go func() {
		h.err = run(ctx, cfg, tm)

		close(h.finished)
	}()

	t.Cleanup(func() {
		cancel()

		_ = h.result(t)
	})

	return h
}

func TestHelloDroppedTopicsAreLoggedOnce(t *testing.T) {
	var output bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&output, nil))
	helloWithDropped := func(f *fakeConn) {
		f.expect("subscribe")
		f.send(map[string]any{"type": "hello", "ringSize": 1024, "dropped": []string{"auth", "private"}})
	}
	replayRequested := make(chan struct{})
	server := newFakeServer(t,
		func(f *fakeConn) {
			helloWithDropped(f)

			history := f.expect("history")

			f.send(map[string]any{"type": "history", "id": history["id"], "events": []map[string]any{}})
		},
		func(f *fakeConn) {
			helloWithDropped(f)

			replay := f.expect("replay")

			close(replayRequested)

			if after := replay["after"]; after != "" {
				f.t.Errorf("replay after = %v, want empty cursor", after)
			}

			f.replay(false)
			f.hold()
		},
	)

	h := startWithLogger(t, server, testTiming(), logger)

	h.want(t, "state:true", "resync:first_connect", "state:false", "state:true")

	select {
	case <-replayRequested:
	case <-time.After(guard):
		t.Fatal("client did not request replay after hello")
	}

	h.cancel()

	if err := h.result(t); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run error = %v, want context.Canceled", err)
	}

	logOutput := output.String()

	if got := strings.Count(logOutput, "event socket subscription topics were dropped by grant"); got != 1 {
		t.Fatalf("dropped-topic warnings = %d, want 1: %s", got, logOutput)
	}

	for _, topic := range []string{"auth", "private"} {
		if !strings.Contains(logOutput, topic) {
			t.Errorf("warning does not name dropped topic %q: %s", topic, logOutput)
		}
	}
}

// result waits for Run to return and gives its error.
func (h *harness) result(t *testing.T) error {
	t.Helper()

	select {
	case <-h.finished:
	case <-time.After(guard):
		t.Fatal("Run did not return")
	}

	return h.err
}

// want asserts the next trace lines, in order.
func (h *harness) want(t *testing.T, lines ...string) {
	t.Helper()

	for _, line := range lines {
		select {
		case got := <-h.trace:
			if got != line {
				t.Fatalf("trace line = %q, want %q", got, line)
			}
		case <-time.After(guard):
			t.Fatalf("timed out waiting for %q", line)
		}
	}
}

// testTiming never waits: a reconnect follows its failure at once.
func testTiming() timing {
	tm := defaultTiming()
	tm.random = func() float64 { return 0.5 }
	tm.wait = func(ctx context.Context, _ time.Duration) error { return ctx.Err() }

	return tm
}

func TestDeliversEventsInOrder(t *testing.T) {
	server := newFakeServer(t, func(f *fakeConn) {
		subscribe := f.expect("subscribe")

		if topics := fmt.Sprint(subscribe["topics"]); topics != "[mws]" {
			t.Errorf("subscribed topics = %s, want [mws]", topics)
		}

		f.hello()

		history := f.expect("history")

		f.send(map[string]any{"type": "history", "id": history["id"], "events": []map[string]any{}})
		f.event("e1")
		f.event("e2")
		f.event("e3")
		f.hold()
	})

	h := start(t, server, testTiming())

	h.want(t, "state:true", "resync:first_connect", "event:e1", "event:e2", "event:e3")
	h.cancel()

	if err := h.result(t); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run error = %v, want context.Canceled", err)
	}

	h.want(t, "state:false")
}

func TestReconnectReplaysFromCursorPageByPage(t *testing.T) {
	server := newFakeServer(t,
		func(f *fakeConn) {
			subscribeAndGreet(f)
			f.event("e1")
			f.event("e2")
		},
		func(f *fakeConn) {
			subscribeAndGreet(f)

			if after := f.expect("replay")["after"]; after != "e2" {
				t.Errorf("first replay after = %v, want e2", after)
			}

			f.replay(true, "e3", "e4")

			if after := f.expect("replay")["after"]; after != "e4" {
				t.Errorf("second replay after = %v, want e4", after)
			}

			f.replay(false, "e5")
			f.event("e6")
			f.hold()
		},
	)

	h := start(t, server, testTiming())

	h.want(t, "state:true", "resync:first_connect", "event:e1", "event:e2", "state:false", "state:true")
	h.want(t, "event:e3", "event:e4", "event:e5", "event:e6")
}

func TestCatchUpDeliversReplayBeforeHeldLiveEventsWithoutRepeats(t *testing.T) {
	tests := []struct {
		name string
		held []string
		late []string
		want []string
	}{
		{"replay before held live events", []string{"e5"}, nil, []string{"event:e3", "event:e4", "event:e5"}},
		{"event in replay and held is delivered once", []string{"e4", "e5"}, nil, []string{"event:e3", "event:e4", "event:e5"}},
		{"live copy after the last replay page is delivered once", nil, []string{"e3", "e4", "e5"}, []string{"event:e3", "event:e4", "event:e5"}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			server := newFakeServer(t,
				func(f *fakeConn) {
					subscribeAndGreet(f)
					f.event("e2")
				},
				func(f *fakeConn) {
					subscribeAndGreet(f)
					f.expect("replay")

					for _, id := range test.held {
						f.event(id)
					}

					f.replay(false, "e3", "e4")

					for _, id := range test.late {
						f.event(id)
					}

					f.event("e6")
					f.hold()
				},
			)

			h := start(t, server, testTiming())

			h.want(t, "state:true", "resync:first_connect", "event:e2", "state:false", "state:true")
			h.want(t, test.want...)
			h.want(t, "event:e6")
		})
	}
}

func TestSkippedLiveCopyDoesNotMoveTheCursor(t *testing.T) {
	asked := make(chan struct{})
	server := newFakeServer(t,
		func(f *fakeConn) {
			subscribeAndGreet(f)
			f.event("e2")
		},
		func(f *fakeConn) {
			subscribeAndGreet(f)
			f.expect("replay")
			f.replay(false, "e3", "e4")
			f.event("e3")
		},
		func(f *fakeConn) {
			subscribeAndGreet(f)

			if after := f.expect("replay")["after"]; after != "e4" {
				t.Errorf("replay after = %v, want e4", after)
			}

			close(asked)
			f.hold()
		},
	)

	h := start(t, server, testTiming())

	h.want(t, "state:true", "resync:first_connect", "event:e2", "state:false", "state:true")
	h.want(t, "event:e3", "event:e4", "state:false", "state:true")

	select {
	case <-asked:
	case <-time.After(guard):
		t.Fatal("the client never asked for a replay")
	}
}

func TestExpiredCursorResyncsThenReplaysTheRetainedRing(t *testing.T) {
	server := newFakeServer(t,
		func(f *fakeConn) {
			subscribeAndGreet(f)
			f.event("e1")
		},
		func(f *fakeConn) {
			subscribeAndGreet(f)
			f.expect("replay")
			f.fail("cursor_expired")

			if after := f.expect("replay")["after"]; after != "" {
				t.Errorf("expired cursor replay after = %v, want empty cursor", after)
			}

			f.replay(false, "e2", "e3")
			f.event("e3")
			f.event("e4")
			f.hold()
		},
	)

	h := start(t, server, testTiming())

	h.want(t, "state:true", "resync:first_connect", "event:e1", "state:false", "state:true")
	h.want(t, "resync:cursor_expired", "event:e2", "event:e3", "event:e4")
}

func TestConfiguredCursorStartsWithRetainedEvents(t *testing.T) {
	server := newFakeServer(t, func(f *fakeConn) {
		subscribeAndGreet(f)

		if after := f.expect("replay")["after"]; after != "e1" {
			t.Errorf("first replay after = %v, want e1", after)
		}

		f.replay(false, "e2", "e3")
		f.event("e4")
		f.hold()
	})

	h := startWithAfter(t, server, testTiming(), "e1")

	h.want(t, "state:true", "event:e2", "event:e3", "event:e4")
}

func TestEventKeepsUnknownJSONFields(t *testing.T) {
	raw := `{"id":"e1","ts":1,"topic":"mws.session_up","source":"internal","payload":{"new":true},"future":{"v":2}}`
	var event Event

	if err := json.Unmarshal([]byte(raw), &event); err != nil {
		t.Fatal(err)
	}

	if string(event.Raw) != raw {
		t.Fatalf("raw event = %s, want unchanged JSON %s", event.Raw, raw)
	}
}

func TestReconnectBeforeAnyEventCatchesUpAndDoesNotRepeatStarted(t *testing.T) {
	server := newFakeServer(t,
		subscribeAndGreet,
		func(f *fakeConn) {
			subscribeAndGreet(f)

			if after := f.expect("replay")["after"]; after != "" {
				t.Errorf("replay after = %v, want empty cursor", after)
			}

			f.replay(false, "e1")
			f.event("e1")
			f.event("e2")
			f.hold()
		},
	)

	h := start(t, server, testTiming())

	h.want(t, "state:true", "resync:first_connect", "state:false", "state:true", "event:e1", "event:e2")
}

func TestReconnectBeforeFirstEventUsesStartCursorWhenAvailable(t *testing.T) {
	server := newFakeServer(t,
		func(f *fakeConn) {
			subscribeAndGreetWithHistory(f, wireEvent("baseline"))
		},
		func(f *fakeConn) {
			subscribeAndGreet(f)

			if after := f.expect("replay")["after"]; after != "baseline" {
				f.t.Errorf("replay after = %v, want baseline", after)
			}

			f.replay(false, "e1")
			f.hold()
		},
	)

	h := start(t, server, testTiming())

	h.want(t, "state:true", "resync:first_connect", "state:false", "state:true", "event:e1")
}

func TestExpiredEmptyRingKeepsReplayFromStartAcrossReconnect(t *testing.T) {
	server := newFakeServer(t,
		func(f *fakeConn) {
			f.expect("subscribe")
			f.hello()

			if after := f.expect("replay")["after"]; after != "gone" {
				f.t.Errorf("first replay after = %v, want gone", after)
			}

			f.fail("cursor_expired")

			if after := f.expect("replay")["after"]; after != "" {
				f.t.Errorf("expired replay after = %v, want empty cursor", after)
			}

			f.replay(false)
		},
		func(f *fakeConn) {
			subscribeAndGreet(f)

			if after := f.expect("replay")["after"]; after != "" {
				f.t.Errorf("reconnect replay after = %v, want empty cursor", after)
			}

			f.replay(false, "e1")
			f.hold()
		},
	)

	h := startWithAfter(t, server, testTiming(), "gone")

	h.want(t, "state:true", "resync:cursor_expired", "state:false", "state:true", "event:e1")
}

func TestCursorExpiredClearsHeldReplayBytes(t *testing.T) {
	oldEvent := wireEvent("e1")
	newEvent := wireEvent("e2")
	oldBytes, _ := json.Marshal(oldEvent)
	newBytes, _ := json.Marshal(newEvent)
	server := newFakeServer(t, func(f *fakeConn) {
		f.expect("subscribe")
		f.hello()
		f.expect("replay")
		f.eventValue(oldEvent)
		f.fail("cursor_expired")

		if after := f.expect("replay")["after"]; after != "" {
			f.t.Errorf("expired replay after = %v, want empty cursor", after)
		}

		f.eventValue(newEvent)
		f.replay(false)
		f.hold()
	})

	tm := testTiming()
	tm.holdBytesLimit = max(len(oldBytes), len(newBytes)) + 1

	h := startWithAfter(t, server, tm, "gone")

	h.want(t, "state:true", "resync:cursor_expired", "event:e2")

	if got := server.connects.Load(); got != 1 {
		t.Fatalf("connections = %d, want no unnecessary reconnect", got)
	}
}

func TestLiveEventsOutrunningReplayCloseTheConnectionAndReplay(t *testing.T) {
	dropped := make(chan bool, 1)
	server := newFakeServer(t,
		func(f *fakeConn) {
			subscribeAndGreet(f)
			f.event("e1")
		},
		func(f *fakeConn) {
			subscribeAndGreet(f)
			f.expect("replay")
			f.event("e2")
			f.event("e3")
			f.event("e4")

			dropped <- f.hold()
		},
		func(f *fakeConn) {
			subscribeAndGreet(f)

			if after := f.expect("replay")["after"]; after != "e1" {
				t.Errorf("replay after = %v, want e1", after)
			}

			f.replay(false, "e2", "e3", "e4")
			f.hold()
		},
	)

	tm := testTiming()
	tm.holdLimit = 2

	h := start(t, server, tm)

	h.want(t, "state:true", "resync:first_connect", "event:e1", "state:false", "state:true")
	h.want(t, "state:false", "state:true", "event:e2", "event:e3", "event:e4")

	if !<-dropped {
		t.Error("the client left the overflowed connection open")
	}
}

func TestLiveEventBytesExceedingReplayBoundReconnectAndReplay(t *testing.T) {
	dropped := make(chan bool, 1)
	server := newFakeServer(t,
		func(f *fakeConn) {
			subscribeAndGreet(f)
			f.event("e1")
		},
		func(f *fakeConn) {
			subscribeAndGreet(f)
			f.expect("replay")
			f.event("e2")

			dropped <- f.hold()
		},
		func(f *fakeConn) {
			subscribeAndGreet(f)

			if after := f.expect("replay")["after"]; after != "e1" {
				t.Errorf("replay after = %v, want e1", after)
			}

			f.replay(false, "e2")
			f.hold()
		},
	)

	tm := testTiming()
	tm.holdBytesLimit = 1

	h := start(t, server, tm)

	h.want(t, "state:true", "resync:first_connect", "event:e1", "state:false", "state:true")
	h.want(t, "state:false", "state:true", "event:e2")

	if !<-dropped {
		t.Error("the client left the connection open after the replay byte bound")
	}
}

func TestReconnectDelayDoublesAndStartsOverAfterStableConnection(t *testing.T) {
	var clock atomic.Int64

	release := make(chan struct{})

	// A failed run must not leave the fifth script waiting; this cleanup runs before the server's.
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
	})

	refuse := func(*fakeConn) {}
	server := newFakeServer(t,
		refuse,
		refuse,
		refuse,
		subscribeAndGreet,
		func(f *fakeConn) {
			subscribeAndGreet(f)

			if after := f.expect("replay")["after"]; after != "" {
				f.t.Errorf("replay after = %v, want empty cursor", after)
			}

			f.replay(false, "e1")

			<-release
		},
		refuse,
	)

	tm := testTiming()
	tm.now = func() time.Time { return time.Unix(0, clock.Load()) }

	delays := make(chan time.Duration, 16)

	tm.wait = func(ctx context.Context, delay time.Duration) error {
		delays <- delay

		return ctx.Err()
	}

	h := start(t, server, tm)

	wantDelays := func(want ...time.Duration) {
		t.Helper()

		for _, expected := range want {
			select {
			case got := <-delays:
				if got != expected {
					t.Fatalf("delay = %s, want %s", got, expected)
				}
			case <-time.After(guard):
				t.Fatalf("timed out waiting for delay %s", expected)
			}
		}
	}

	// The fourth connection is up only briefly, so the delay keeps doubling.
	wantDelays(500*time.Millisecond, time.Second, 2*time.Second, 4*time.Second)

	// The client has seen the fifth connection's event, so its hello time is taken before the clock moves.
	h.want(t, "state:true", "resync:first_connect", "state:false", "state:true", "event:e1")
	clock.Add(int64(61 * time.Second))
	close(release)

	wantDelays(500*time.Millisecond, time.Second)
}

func TestBackoffCapsAndJitters(t *testing.T) {
	tests := []struct {
		attempt int
		random  float64
		want    time.Duration
	}{
		{0, 0.5, 500 * time.Millisecond},
		{5, 0.5, 16 * time.Second},
		{6, 0.5, 30 * time.Second},
		{40, 0.5, 30 * time.Second},
		{0, 0, 400 * time.Millisecond},
		{1, 1, 1200 * time.Millisecond},
		{6, 1, 30 * time.Second},
	}

	for _, test := range tests {
		tm := defaultTiming()
		tm.random = func() float64 { return test.random }

		if got := tm.backoff(test.attempt); got != test.want {
			t.Errorf("backoff(%d) with random %v = %s, want %s", test.attempt, test.random, got, test.want)
		}
	}
}

func TestTopicNotGrantedStopsRun(t *testing.T) {
	server := newFakeServer(t, func(f *fakeConn) {
		f.expect("subscribe")
		f.fail("not_permitted")
		f.hold()
	})

	h := start(t, server, testTiming())

	if err := h.result(t); !errors.Is(err, ErrTopicNotGranted) || !strings.Contains(err.Error(), "not_permitted message") {
		t.Fatalf("Run error = %v, want ErrTopicNotGranted with the daemon's message", err)
	}

	if got := server.connects.Load(); got != 1 {
		t.Fatalf("connections = %d, want 1", got)
	}
}

func TestEmptySocketReturnsErrNoSocket(t *testing.T) {
	err := Run(context.Background(), Config{Topics: []string{"mws"}, OnEvent: func(context.Context, Event) {}})
	if !errors.Is(err, ErrNoSocket) {
		t.Fatalf("Run error = %v, want ErrNoSocket", err)
	}
}

func TestCancelLeavesNoGoroutines(t *testing.T) {
	server := newFakeServer(t, func(f *fakeConn) {
		subscribeAndGreet(f)
		f.event("e1")
		f.hold()
	})

	h := start(t, server, testTiming())

	h.want(t, "state:true", "resync:first_connect", "event:e1")
	h.cancel()

	if err := h.result(t); !errors.Is(err, context.Canceled) {
		t.Fatalf("Run error = %v, want context.Canceled", err)
	}

	server.handlers.Wait()

	deadline := time.Now().Add(guard)

	for {
		leaked := leakedGoroutines()

		if len(leaked) == 0 {
			return
		}

		if time.Now().After(deadline) {
			t.Fatalf("goroutines left after cancel:\n%s", strings.Join(leaked, "\n\n"))
		}

		runtime.Gosched()
	}
}

// leakedGoroutines lists the goroutines that belong to the helper, its WebSocket connection or its HTTP
// transport. The test's own goroutine and the server's HTTP listener are not among them.
func leakedGoroutines() []string {
	buffer := make([]byte, 1<<20)
	buffer = buffer[:runtime.Stack(buffer, true)]

	var leaked []string

	for _, stack := range strings.Split(string(buffer), "\n\n") {
		if strings.Contains(stack, "testing.tRunner") || strings.Contains(stack, "net/http.(*Server)") {
			continue
		}

		if slices.ContainsFunc(
			[]string{"coder/websocket", "mndw.local/eventsock", "net/http.(*persistConn)"},
			func(marker string) bool { return strings.Contains(stack, marker) },
		) {
			leaked = append(leaked, stack)
		}
	}

	return leaked
}
