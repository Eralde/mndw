package events

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestWebSocketSubscribeReceivesMatchingEvent(t *testing.T) {
	bus := NewBus()
	server := newWebSocketTestServer(t, NewWebSocketHandler(bus, func(*http.Request) bool { return true }))

	defer server.Close()

	connection, _, err := websocket.Dial(context.Background(), "ws"+server.URL[4:], nil)
	if err != nil {
		t.Fatal(err)
	}

	defer connection.Close(websocket.StatusNormalClosure, "")

	if err := connection.Write(context.Background(), websocket.MessageText, []byte(`{"type":"subscribe","topics":["net"]}`)); err != nil {
		t.Fatal(err)
	}

	readHello(t, connection)
	waitForSubscriber(t, bus)
	bus.Publish(testEvent("01J5KZ00000000000000000001", "net.dns_changed"))

	_, message, err := connection.Read(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	var response struct {
		Type  string `json:"type"`
		Event Event  `json:"event"`
	}

	if err := json.Unmarshal(message, &response); err != nil {
		t.Fatal(err)
	}

	if response.Type != "event" || response.Event.Topic != "net.dns_changed" {
		t.Fatalf("response = %#v", response)
	}
}

func TestWebSocketReplayPaginatesRetainedSnapshot(t *testing.T) {
	bus := NewBus()

	for index, topic := range []string{"net.dns_changed", "net.dhcp_lease", "net.dns_changed"} {
		bus.Publish(testEvent("01J5KZ0000000000000000000"+string(rune('1'+index)), topic))
	}

	server := newWebSocketTestServer(t, NewWebSocketHandler(bus, func(*http.Request) bool { return true }))

	defer server.Close()

	connection, _, err := websocket.Dial(context.Background(), "ws"+server.URL[4:], nil)
	if err != nil {
		t.Fatal(err)
	}

	defer connection.Close(websocket.StatusNormalClosure, "")

	writeJSON := func(value any) {
		t.Helper()

		encoded, encodeErr := json.Marshal(value)

		if encodeErr != nil {
			t.Fatal(encodeErr)
		}

		if writeErr := connection.Write(context.Background(), websocket.MessageText, encoded); writeErr != nil {
			t.Fatal(writeErr)
		}
	}
	readReplay := func() (events []Event, hasMore bool) {
		t.Helper()

		_, message, readErr := connection.Read(context.Background())

		if readErr != nil {
			t.Fatal(readErr)
		}

		var response struct {
			Type    string  `json:"type"`
			Events  []Event `json:"events"`
			HasMore bool    `json:"hasMore"`
		}

		if unmarshalErr := json.Unmarshal(message, &response); unmarshalErr != nil {
			t.Fatal(unmarshalErr)
		}

		if response.Type != "replay" {
			t.Fatalf("response type = %q", response.Type)
		}

		return response.Events, response.HasMore
	}

	writeJSON(map[string]any{"type": "subscribe", "topics": []string{"net"}})
	readHello(t, connection)
	waitForSubscriber(t, bus)
	writeJSON(map[string]any{"type": "replay", "after": "", "limit": 1})

	first, hasMore := readReplay()

	if len(first) != 1 || !hasMore {
		t.Fatalf("first replay = %#v, hasMore=%v", first, hasMore)
	}

	writeJSON(map[string]any{"type": "replay", "after": first[0].ID, "limit": 1})

	second, hasMore := readReplay()

	if len(second) != 1 || !hasMore {
		t.Fatalf("second replay = %#v, hasMore=%v", second, hasMore)
	}

	writeJSON(map[string]any{"type": "replay", "after": second[0].ID, "limit": 1})

	third, hasMore := readReplay()

	if len(third) != 1 || hasMore {
		t.Fatalf("third replay = %#v, hasMore=%v", third, hasMore)
	}
}

func TestWebSocketSubscribeDuringReplayResetsSnapshotAndUpdatesLiveFilter(t *testing.T) {
	bus := NewBus()
	netEvent := testEvent("01J5KZ00000000000000000000", "net.dns_changed")
	pluginReplayEvent := testEvent("01J5KZ00000000000000000001", "plugin.started")
	nextNetEvent := testEvent("01J5KZ00000000000000000002", "net.dhcp_lease")

	for _, event := range []Event{netEvent, pluginReplayEvent, nextNetEvent} {
		bus.Publish(event)
	}

	server := newWebSocketTestServer(t, NewWebSocketHandler(bus, func(*http.Request) bool { return true }))

	defer server.Close()

	connection, _, err := websocket.Dial(context.Background(), "ws"+server.URL[4:], nil)
	if err != nil {
		t.Fatal(err)
	}

	defer connection.Close(websocket.StatusNormalClosure, "")

	writeJSON := func(value any) {
		t.Helper()

		encoded, encodeErr := json.Marshal(value)

		if encodeErr != nil {
			t.Fatal(encodeErr)
		}

		if writeErr := connection.Write(context.Background(), websocket.MessageText, encoded); writeErr != nil {
			t.Fatal(writeErr)
		}
	}
	readMessage := func() []byte {
		t.Helper()

		readContext, cancel := context.WithTimeout(context.Background(), time.Second)

		defer cancel()

		_, message, readErr := connection.Read(readContext)

		if readErr != nil {
			t.Fatal(readErr)
		}

		return message
	}
	readReplay := func() (events []Event, hasMore bool) {
		t.Helper()

		var response struct {
			Type    string  `json:"type"`
			Events  []Event `json:"events"`
			HasMore bool    `json:"hasMore"`
		}

		if unmarshalErr := json.Unmarshal(readMessage(), &response); unmarshalErr != nil {
			t.Fatal(unmarshalErr)
		}

		if response.Type != "replay" {
			t.Fatalf("response type = %q", response.Type)
		}

		return response.Events, response.HasMore
	}

	writeJSON(map[string]any{"type": "subscribe", "topics": []string{"net"}})
	readHello(t, connection)
	waitForSubscriber(t, bus)
	writeJSON(map[string]any{"type": "replay", "after": "", "limit": 1})

	first, hasMore := readReplay()

	if len(first) != 1 || first[0].ID != netEvent.ID || !hasMore {
		t.Fatalf("first replay = %#v, hasMore=%v", first, hasMore)
	}

	writeJSON(map[string]any{"type": "subscribe", "topics": []string{"net", "plugin"}})
	writeJSON(map[string]any{"type": "replay", "after": first[0].ID, "limit": 1})

	second, hasMore := readReplay()

	if len(second) != 1 || second[0].ID != pluginReplayEvent.ID || !hasMore {
		t.Fatalf("replay after updated subscribe = %#v, hasMore=%v", second, hasMore)
	}

	writeJSON(map[string]any{"type": "replay", "after": second[0].ID, "limit": 1})

	third, hasMore := readReplay()

	if len(third) != 1 || third[0].ID != nextNetEvent.ID || hasMore {
		t.Fatalf("next replay = %#v, hasMore=%v", third, hasMore)
	}

	livePluginEvent := testEvent("01J5KZ00000000000000000003", "plugin.started")

	bus.Publish(livePluginEvent)

	var liveResponse struct {
		Type  string `json:"type"`
		Event Event  `json:"event"`
	}

	if unmarshalErr := json.Unmarshal(readMessage(), &liveResponse); unmarshalErr != nil {
		t.Fatal(unmarshalErr)
	}

	if liveResponse.Type != "event" || liveResponse.Event.ID != livePluginEvent.ID {
		t.Fatalf("live response = %#v", liveResponse)
	}
}

func TestWebSocketInvalidSubscriptionPreservesPreviousFilter(t *testing.T) {
	bus := NewBus()
	server := newWebSocketTestServer(t, NewWebSocketHandler(bus, func(*http.Request) bool { return true }))

	defer server.Close()

	connection, _, err := websocket.Dial(context.Background(), "ws"+server.URL[4:], nil)
	if err != nil {
		t.Fatal(err)
	}

	defer connection.Close(websocket.StatusNormalClosure, "")

	write := func(message string) {
		t.Helper()

		if writeErr := connection.Write(context.Background(), websocket.MessageText, []byte(message)); writeErr != nil {
			t.Fatal(writeErr)
		}
	}

	write(`{"type":"subscribe","topics":["net"]}`)
	readHello(t, connection)
	waitForSubscriber(t, bus)
	write(`{"type":"subscribe","topics":[""]}`)

	_, errorMessage, err := connection.Read(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	if string(errorMessage) == "" {
		t.Fatal("empty error message")
	}

	bus.Publish(testEvent("01J5KZ00000000000000000002", "net.dns_changed"))

	readContext, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	_, eventMessage, err := connection.Read(readContext)
	if err != nil {
		t.Fatal(err)
	}

	if string(eventMessage) == "" {
		t.Fatal("empty event message")
	}
}

func TestWebSocketResubscribeKeepsQueuedEvent(t *testing.T) {
	bus := NewBus()
	state := &socketState{ctx: context.Background(), bus: bus}

	defer func() {
		if state.subscription != nil {
			state.subscription.Cancel()
		}
	}()

	allTopics := []string{"*"}

	if !state.handle(clientMessage{Type: "subscribe", Topics: &allTopics}) {
		t.Fatal("initial subscribe failed")
	}

	initialEvents := state.liveEvents
	want := testEvent("01J5KZ00000000000000000021", "wan.connected")

	bus.Publish(want)

	wanTopics := []string{"wan"}

	if !state.handle(clientMessage{Type: "subscribe", Topics: &wanTopics}) {
		t.Fatal("resubscribe failed")
	}

	if state.liveEvents != initialEvents {
		t.Fatal("resubscribe replaced the channel containing the queued event")
	}

	got := <-state.liveEvents

	if got.ID != want.ID {
		t.Fatalf("event ID = %q, want %q", got.ID, want.ID)
	}

	select {
	case got := <-state.liveEvents:
		t.Fatalf("duplicate event: %#v", got)
	default:
	}
}

func TestWebSocketResubscribeDropsEventsOutsideNewFilter(t *testing.T) {
	bus := NewBus()
	state := &socketState{ctx: context.Background(), bus: bus}

	defer func() {
		if state.subscription != nil {
			state.subscription.Cancel()
		}
	}()

	allTopics := []string{"*"}

	if !state.handle(clientMessage{Type: "subscribe", Topics: &allTopics}) {
		t.Fatal("initial subscribe failed")
	}

	initialEvents := state.liveEvents

	bus.Publish(testEvent("01J5KZ00000000000000000022", "system.x"))

	want := testEvent("01J5KZ00000000000000000023", "wan.connected")

	bus.Publish(want)

	wanTopics := []string{"wan"}

	if !state.handle(clientMessage{Type: "subscribe", Topics: &wanTopics}) {
		t.Fatal("resubscribe failed")
	}

	if state.liveEvents != initialEvents {
		t.Fatal("resubscribe replaced the channel containing queued events")
	}

	var forwarded []Event

	for range 2 {
		event := <-state.liveEvents

		if !writeLiveEvent(state.filter, event, func(event Event) bool {
			forwarded = append(forwarded, event)

			return true
		}) {
			t.Fatal("writing a live event failed")
		}
	}

	if len(forwarded) != 1 || forwarded[0].ID != want.ID {
		t.Fatalf("forwarded events = %#v, want only event %q", forwarded, want.ID)
	}
}

// socketFrame is any frame the history tests read; each test looks at the fields it needs.
type socketFrame struct {
	Type   string  `json:"type"`
	ID     *int64  `json:"id"`
	Code   string  `json:"code"`
	Event  Event   `json:"event"`
	Events []Event `json:"events"`
}

// dialSubscribedTo opens a socket subscribed to topics (a JSON array) and returns it after its hello frame.
func dialSubscribedTo(t *testing.T, bus *Bus, topics string) *websocket.Conn {
	t.Helper()

	server := newWebSocketTestServer(t, NewWebSocketHandler(bus, func(*http.Request) bool { return true }))

	t.Cleanup(server.Close)

	connection, _, err := websocket.Dial(context.Background(), "ws"+server.URL[4:], nil)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = connection.CloseNow() })

	writeFrame(t, connection, `{"type":"subscribe","topics":`+topics+`}`)
	readHello(t, connection)

	return connection
}

func writeFrame(t *testing.T, connection *websocket.Conn, frame string) {
	t.Helper()

	if err := connection.Write(context.Background(), websocket.MessageText, []byte(frame)); err != nil {
		t.Fatal(err)
	}
}

func readFrame(t *testing.T, connection *websocket.Conn) socketFrame {
	t.Helper()

	_, message, err := readWithin(connection)
	if err != nil {
		t.Fatal(err)
	}

	var frame socketFrame

	if err := json.Unmarshal(message, &frame); err != nil {
		t.Fatal(err)
	}

	return frame
}

func eventIDs(events []Event) []string {
	ids := []string{}

	for _, event := range events {
		ids = append(ids, event.ID)
	}

	return ids
}

// TestWebSocketHistoryAnswersTheNewestEventsOldestFirst owns what one history request returns: the newest
// `last` retained events of the asked topics, oldest first, never more than the ring holds and never a topic
// the socket itself is not subscribed to.
func TestWebSocketHistoryAnswersTheNewestEventsOldestFirst(t *testing.T) {
	cases := []struct {
		name       string
		subscribed string
		topics     string
		last       int
		want       []string
	}{
		{"the newest two, oldest first", `["net"]`, `["net"]`, 2, []string{"e3", "e5"}},
		{"capped at the ring", `["net"]`, `["net"]`, 100, []string{"e2", "e3", "e5"}},
		{"only the asked topics", `["*"]`, `["wan"]`, 100, []string{"e4"}},
		{"never beyond the subscription", `["net"]`, `["*"]`, 100, []string{"e2", "e3", "e5"}},
		{"nothing outside the subscription", `["net"]`, `["wan"]`, 100, []string{}},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			bus := NewBus()
			bus.ringCapacity = 4

			for _, event := range [][2]string{{"e1", "net.a"}, {"e2", "net.b"}, {"e3", "net.c"}, {"e4", "wan.d"}, {"e5", "net.e"}} {
				bus.Publish(testEvent(event[0], event[1]))
			}

			connection := dialSubscribedTo(t, bus, testCase.subscribed)

			writeFrame(t, connection, fmt.Sprintf(`{"type":"history","id":7,"topics":%s,"last":%d}`, testCase.topics, testCase.last))

			frame := readFrame(t, connection)

			if frame.Type != "history" || frame.ID == nil || *frame.ID != 7 {
				t.Fatalf("frame = %#v, want the history answer to request 7", frame)
			}

			if got := eventIDs(frame.Events); !slices.Equal(got, testCase.want) {
				t.Fatalf("history events = %v, want %v", got, testCase.want)
			}
		})
	}
}

// TestWebSocketHistoryWritesQueuedLiveEventsFirst owns the order the client relies on to dedup: a live
// event queued before the snapshot is written before the answer that contains it. The handler drives the
// socket state itself, so nothing else reads the live channel and the event is certainly still queued when the
// history request is handled.
func TestWebSocketHistoryWritesQueuedLiveEventsFirst(t *testing.T) {
	bus := NewBus()
	server := newWebSocketTestServer(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		connection, err := websocket.Accept(writer, request, nil)
		if err != nil {
			return
		}

		state := &socketState{ctx: request.Context(), connection: connection, bus: bus}
		topics := []string{"net"}
		id := int64(1)

		state.handle(clientMessage{Type: "subscribe", Topics: &topics})
		bus.Publish(testEvent("e1", "net.a"))
		state.handle(clientMessage{Type: "history", ID: &id, Topics: &topics, Last: 10})
		<-request.Context().Done()
		state.subscription.Cancel()
	}))

	t.Cleanup(server.Close)

	connection, _, err := websocket.Dial(context.Background(), "ws"+server.URL[4:], nil)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = connection.CloseNow() })

	if frame := readFrame(t, connection); frame.Type != "event" || frame.Event.ID != "e1" {
		t.Fatalf("first frame = %#v, want the live event e1", frame)
	}

	if frame := readFrame(t, connection); frame.Type != "history" || !slices.Equal(eventIDs(frame.Events), []string{"e1"}) {
		t.Fatalf("second frame = %#v, want the history answer holding e1", frame)
	}
}

// TestWebSocketHistoryRejectsBadRequestsWithTheirID owns the failure shape: an error frame that names the
// request, so the client knows which one failed, and leaves the socket usable.
func TestWebSocketHistoryRejectsBadRequestsWithTheirID(t *testing.T) {
	cases := []struct {
		name    string
		request string
		wantID  bool
	}{
		{"no id", `{"type":"history","topics":["net"],"last":1}`, false},
		{"no topics", `{"type":"history","id":3,"last":1}`, true},
		{"invalid topic", `{"type":"history","id":3,"topics":[""],"last":1}`, true},
		{"no count", `{"type":"history","id":3,"topics":["net"]}`, true},
		{"negative count", `{"type":"history","id":3,"topics":["net"],"last":-1}`, true},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			connection := dialSubscribedTo(t, NewBus(), `["net"]`)

			writeFrame(t, connection, testCase.request)

			frame := readFrame(t, connection)

			if frame.Type != "error" || frame.Code != webSocketErrorCode || (frame.ID != nil) != testCase.wantID {
				t.Fatalf("frame = %#v, want an INVALID_MESSAGE error (with id: %v)", frame, testCase.wantID)
			}

			writeFrame(t, connection, `{"type":"history","id":4,"topics":["net"],"last":1}`)

			if frame := readFrame(t, connection); frame.Type != "history" {
				t.Fatalf("frame after the error = %#v, want the socket still answering", frame)
			}
		})
	}
}

func TestWebSocketClosesWithOwnCodeAtSubscriberLimit(t *testing.T) {
	bus := NewBus()
	filter, err := ParseTopicFilter([]string{"*"})
	if err != nil {
		t.Fatal(err)
	}

	for range MaxEventSubscribers {
		subscription, subscribeErr := bus.SubscribeHandle(filter)

		if subscribeErr != nil {
			t.Fatal(subscribeErr)
		}

		defer subscription.Cancel()
	}

	server := newWebSocketTestServer(t, NewWebSocketHandler(bus, func(*http.Request) bool { return true }))

	defer server.Close()

	connection, _, err := websocket.Dial(context.Background(), "ws"+server.URL[4:], nil)
	if err != nil {
		t.Fatal(err)
	}

	defer connection.CloseNow()

	if err := connection.Write(context.Background(), websocket.MessageText, []byte(`{"type":"subscribe","topics":["net"]}`)); err != nil {
		t.Fatal(err)
	}

	// The close is the first frame: a refused socket never gets a hello.
	_, _, err = readWithin(connection)

	assertClose(t, err, 4100, "SUBSCRIBER_LIMIT")
}

func TestWebSocketClosesOnlyTheEndedSession(t *testing.T) {
	bus := NewBus()
	sessions := NewSessions()
	sessionKey := func(request *http.Request) string { return request.Header.Get("X-Test-Session") }
	server := newWebSocketTestServer(t, NewWebSocketHandler(bus, func(*http.Request) bool { return true }, WithSessions(sessions, sessionKey)))

	defer server.Close()

	ended := dialSubscribed(t, server, http.Header{"X-Test-Session": {"ended"}})
	kept := dialSubscribed(t, server, http.Header{"X-Test-Session": {"kept"}})

	defer ended.CloseNow()

	defer kept.CloseNow()

	sessions.End("ended")

	_, _, err := readWithin(ended)

	assertClose(t, err, 4101, "SESSION_ENDED")

	bus.Publish(testEvent("01J5KZ00000000000000000001", "net.dns_changed"))

	_, message, err := readWithin(kept)
	if err != nil {
		t.Fatalf("other session's socket: %v", err)
	}

	if !strings.Contains(string(message), "net.dns_changed") {
		t.Fatalf("other session's socket got %s, want the event", message)
	}
}

func TestWebSocketSessionCheckClosesOnlyAfterTheDeviceRefuses(t *testing.T) {
	bus := NewBus()
	checks := make(chan struct{}, 64)

	var refuse atomic.Bool

	revoked := func(*http.Request) bool {
		select {
		case checks <- struct{}{}:
		default:
		}

		return refuse.Load()
	}

	server := newWebSocketTestServer(t, NewWebSocketHandler(bus, func(*http.Request) bool { return true }, WithSessionCheck(time.Millisecond, revoked)))

	defer server.Close()

	connection := dialSubscribed(t, server, nil)

	defer connection.CloseNow()

	for range 3 {
		select {
		case <-checks:
		case <-time.After(readDeadline):
			t.Fatal("session check did not run")
		}
	}

	bus.Publish(testEvent("01J5KZ00000000000000000001", "net.dns_changed"))

	if _, message, err := readWithin(connection); err != nil || !strings.Contains(string(message), "net.dns_changed") {
		t.Fatalf("socket after unrefused checks: message %s, error %v; want the event", message, err)
	}

	refuse.Store(true)

	_, _, err := readWithin(connection)

	assertClose(t, err, 4101, "SESSION_ENDED")
}

func TestWatchSessionStopsCheckingWhenStopped(t *testing.T) {
	var stopped atomic.Bool

	checked := make(chan struct{}, 1)
	options := webSocketOptions{
		checkInterval: time.Millisecond,
		sessionRevoked: func(*http.Request) bool {
			if stopped.Load() {
				t.Error("session check ran after the watcher was stopped")
			}

			select {
			case checked <- struct{}{}:
			default:
			}

			return false
		},
	}

	_, stop := watchSession(httptest.NewRequest(http.MethodGet, "/ws/events", nil), options, nil)

	select {
	case <-checked:
	case <-time.After(readDeadline):
		t.Fatal("session check did not run")
	}

	stop()
	stopped.Store(true)

	// Several intervals pass with the watcher gone; a leaked ticker would call the check again.
	time.Sleep(20 * time.Millisecond)
}

// readDeadline bounds every wait that should end at once, so a regression fails the test instead of hanging it.
const readDeadline = 3 * time.Second

func readWithin(connection *websocket.Conn) (websocket.MessageType, []byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), readDeadline)

	defer cancel()

	return connection.Read(ctx)
}

// readHello consumes the hello frame the daemon sends first on every connection and asserts it matches the
// contract fixture.
func readHello(t *testing.T, connection *websocket.Conn) {
	t.Helper()

	_, message, err := readWithin(connection)
	if err != nil {
		t.Fatalf("read hello: %v", err)
	}

	golden, err := os.ReadFile("fixtures/hello.golden.json")
	if err != nil {
		t.Fatal(err)
	}

	var want, got helloMessage

	if err := json.Unmarshal(golden, &want); err != nil {
		t.Fatal(err)
	}

	if err := json.Unmarshal(message, &got); err != nil {
		t.Fatalf("hello is not JSON: %v", err)
	}

	if got != want {
		t.Fatalf("hello = %#v, want the contract fixture %#v", got, want)
	}
}

// dialSubscribed opens a socket and returns it once the server has installed its subscription: the replay
// answer follows the subscribe on the same connection.
func dialSubscribed(t *testing.T, server *httptest.Server, header http.Header) *websocket.Conn {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), readDeadline)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws"+server.URL[4:], &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		t.Fatal(err)
	}

	for _, message := range []string{`{"type":"subscribe","topics":["net"]}`, `{"type":"replay","after":"","limit":1}`} {
		if err := connection.Write(ctx, websocket.MessageText, []byte(message)); err != nil {
			t.Fatal(err)
		}
	}

	readHello(t, connection)

	if _, reply, err := connection.Read(ctx); err != nil || !strings.Contains(string(reply), `"replay"`) {
		t.Fatalf("replay answer = %s, error %v", reply, err)
	}

	return connection
}

func assertClose(t *testing.T, err error, code websocket.StatusCode, reason string) {
	t.Helper()

	var closeErr websocket.CloseError

	if !errors.As(err, &closeErr) || closeErr.Code != code || closeErr.Reason != reason {
		t.Fatalf("read error = %v, want close %d %s", err, code, reason)
	}
}

func waitForSubscriber(t *testing.T, bus *Bus) {
	t.Helper()

	select {
	case <-bus.subscriberReadyForTest():
	case <-time.After(time.Second):
		t.Fatal("WebSocket subscriber was not installed")
	}
}

func newWebSocketTestServer(t *testing.T, handler http.Handler) *httptest.Server {
	t.Helper()

	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}

	server := httptest.NewUnstartedServer(handler)
	server.Listener = listener

	server.Start()

	return server
}
