package eventsocket

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndwd/internal/events"
	"mndwd/internal/pluginhost/services"
)

func TestServerSocketModeIs0600(t *testing.T) {
	path := eventSocketTestPath(t)
	server := NewServer(path, "demo", []string{"wan"}, events.NewBus(), nil)

	if err := server.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("event socket mode = %o, want 600", got)
	}
}

func TestServerRemovesStaleSocketFileBeforeListen(t *testing.T) {
	path := eventSocketTestPath(t)
	stale, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}

	unixListener, ok := stale.(*net.UnixListener)

	if !ok {
		t.Fatal("Unix listener has unexpected type")
	}

	unixListener.SetUnlinkOnClose(false)

	err = stale.Close()
	if err != nil {
		t.Fatal(err)
	}

	_, err = os.Lstat(path)
	if err != nil {
		t.Fatalf("stale socket path is missing: %v", err)
	}

	server := NewServer(path, "demo", []string{"wan"}, events.NewBus(), nil)

	err = server.Start()
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}

	if info.Mode()&os.ModeSocket == 0 {
		t.Fatalf("event socket path mode = %v, want Unix socket", info.Mode())
	}
}

func TestServerPublishRejectsInvalidAndLimitedNoticesWithoutClosingSocket(t *testing.T) {
	path := eventSocketTestPath(t)
	bus := events.NewBus()
	server := NewServer(path, "demo", nil, bus, nil)
	server.label = "Demo"
	currentTime := time.Unix(100, 0)
	server.limiter.now = func() time.Time { return currentTime }

	if err := server.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	connection, transport := dialEventSocket(t, path)

	defer transport.CloseIdleConnections()

	host := services.NewEvents(services.EventsConfig{SocketPath: path})

	badNotice := []byte(`{"plugin":"other","key":"test","level":"info","text":"Rejected"}`)

	writeEventSocketFrame(t, connection, []byte(`{"type":"publish","notice":`+string(badNotice)+`}`))

	badRequestCode := readPublishErrorCode(t, connection, "error-publish-invalid-message.golden.json")

	if got := string(services.CodeOf(host.Publish(context.Background(), badNotice))); got != badRequestCode {
		t.Fatalf("bad notice socket code = %q, hosted backend code = %q", badRequestCode, got)
	}

	writeEventSocketFrame(t, connection, []byte(`{"type":"publish","notice":`))
	assertPublishErrorMessage(t, connection, "message must be valid JSON")

	writeEventSocketFrame(t, connection, []byte(`{"type":"future"}`))
	assertPublishErrorMessage(t, connection, `unsupported message type "future"`)

	for index := 0; index < noticeLimitPerMinute; index++ {
		writeEventSocketFrame(t, connection, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"Accepted"}}`))
		assertPublished(t, connection)
	}

	writeEventSocketFrame(t, connection, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"Limited"}}`))

	limitCode := readPublishErrorCode(t, connection, "error-publish-limit.golden.json")

	if got := string(services.CodeOf(host.Publish(context.Background(), []byte(`{"key":"test","level":"info","text":"Limited"}`)))); got != limitCode {
		t.Fatalf("limit socket code = %q, hosted backend code = %q", limitCode, got)
	}

	currentTime = currentTime.Add(noticeLimitWindow)

	writeEventSocketFrame(t, connection, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"Accepted again"}}`))
	assertPublished(t, connection)

	filter, err := events.ParseTopicFilter([]string{"plugin.notice"})
	if err != nil {
		t.Fatal(err)
	}

	retained, err := bus.Snapshot("", filter)
	if err != nil || len(retained) != noticeLimitPerMinute+1 {
		t.Fatalf("ring contains %d notices, error %v; want %d", len(retained), err, noticeLimitPerMinute+1)
	}

	var payload struct {
		Plugin string `json:"plugin"`
		Label  string `json:"label"`
	}

	if err := json.Unmarshal(retained[0].Payload, &payload); err != nil {
		t.Fatal(err)
	}

	if payload.Plugin != "demo" || payload.Label != "Demo" {
		t.Fatalf("daemon-owned identity = %#v, want demo / Demo", payload)
	}
}

func TestServerCapsOpenConnectionsPerPluginAndFreesClosedSlot(t *testing.T) {
	path := eventSocketTestPath(t)
	server := NewServer(path, "demo", nil, events.NewBus(), nil)

	if err := server.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	connections := make([]*websocket.Conn, 0, maxConnectionsPerPlugin)
	transports := make([]*http.Transport, 0, maxConnectionsPerPlugin)

	for range maxConnectionsPerPlugin {
		connection, transport := dialEventSocket(t, path)
		connections = append(connections, connection)
		transports = append(transports, transport)

		writeEventSocketFrame(t, connection, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"Open"}}`))
		assertPublished(t, connection)
	}

	connection, transport := dialEventSocket(t, path)

	defer transport.CloseIdleConnections()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	_, _, err := connection.Read(ctx)
	var closeErr websocket.CloseError

	if !errors.As(err, &closeErr) || closeErr.Code != events.CloseSubscriberLimit || closeErr.Reason != events.CloseReasonSubscriberLimit {
		t.Fatalf("ninth connection close = %#v, error %v; want 4100 SUBSCRIBER_LIMIT", closeErr, err)
	}

	if err := connections[0].CloseNow(); err != nil {
		t.Fatalf("close first event socket connection: %v", err)
	}

	waitForEventSocketConnectionCount(t, server, maxConnectionsPerPlugin-1)

	reopened, reopenedTransport := dialEventSocket(t, path)

	defer reopenedTransport.CloseIdleConnections()

	writeEventSocketFrame(t, reopened, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"Slot freed"}}`))
	assertPublished(t, reopened)

	for _, connection := range connections[1:] {
		_ = connection.CloseNow()
	}

	for _, transport := range transports {
		transport.CloseIdleConnections()
	}
}

func TestServerCloseWaitsForPublishAlreadyInProgress(t *testing.T) {
	path := eventSocketTestPath(t)
	bus := events.NewBus()
	server := NewServer(path, "demo", nil, bus, nil)
	entered := make(chan struct{})
	release := make(chan struct{})
	var enteredOnce sync.Once
	server.limiter.now = func() time.Time {
		enteredOnce.Do(func() { close(entered) })
		<-release

		return time.Unix(100, 0)
	}

	if err := server.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	publishResult := make(chan [2]string, 1)

	go func() {
		code, message := server.publishNotice([]byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"In flight"}}`))
		publishResult <- [2]string{code, message}
	}()

	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("publish did not enter its acceptance section")
	}

	closed := make(chan struct{})

	go func() {
		_ = server.Close()

		close(closed)
	}()

	close(release)

	result := <-publishResult

	if result[0] != "" {
		t.Fatalf("publish already in progress returned %q: %s", result[0], result[1])
	}

	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("Close did not finish after the publish completed")
	}

	filter, err := events.ParseTopicFilter([]string{"plugin.notice"})
	if err != nil {
		t.Fatal(err)
	}

	retained, err := bus.Snapshot("", filter)
	if err != nil || len(retained) != 1 || !strings.Contains(string(retained[0].Payload), "In flight") {
		t.Fatalf("notice crossing close boundary = %#v, error %v; want one accepted notice", retained, err)
	}

	code, message := server.publishNotice([]byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"After close"}}`))

	if code != events.SocketCodeClosed || message != "plugin event socket is closed" {
		t.Fatalf("publish after close answer = %q %q, want closed and daemon message", code, message)
	}

}

func TestServerReplayWithEmptyCursorReturnsTheCompleteRetainedRingOldestFirst(t *testing.T) {
	path := eventSocketTestPath(t)
	bus := events.NewBus()
	server := NewServer(path, "demo", []string{"*"}, bus, nil)

	if err := server.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	for index := 0; index <= events.EventRingCapacity; index++ {
		bus.Publish(events.Event{
			ID:      fmt.Sprintf("event-%04d", index),
			Topic:   "wan.connected",
			Source:  "hook",
			Payload: []byte(`{}`),
		})
	}

	connection, transport := dialEventSocket(t, path)

	defer transport.CloseIdleConnections()

	connection.SetReadLimit(1024 * 1024)

	writeEventSocketFrame(t, connection, []byte(`{"type":"subscribe","topics":["*"]}`))

	if frame := readEventSocketFrame(t, connection); !strings.Contains(string(frame), `"type":"hello"`) {
		t.Fatalf("subscribe response = %s, want hello", frame)
	}

	lastID := ""
	seen := 0

	for seen < events.EventRingCapacity {
		request, err := json.Marshal(map[string]any{
			"type": "replay", "after": lastID, "limit": events.ReplayMaxLimit,
		})
		if err != nil {
			t.Fatal(err)
		}

		writeEventSocketFrame(t, connection, request)

		var response struct {
			Type    string         `json:"type"`
			Events  []events.Event `json:"events"`
			HasMore bool           `json:"hasMore"`
		}

		if err := json.Unmarshal(readEventSocketFrame(t, connection), &response); err != nil {
			t.Fatal(err)
		}

		if response.Type != "replay" || len(response.Events) == 0 {
			t.Fatalf("replay response = %#v, want a nonempty replay page", response)
		}

		for _, event := range response.Events {
			wantID := fmt.Sprintf("event-%04d", seen+1)

			if event.ID != wantID {
				t.Fatalf("replay event %d id = %q, want %q", seen, event.ID, wantID)
			}

			lastID = event.ID
			seen++
		}

		if response.HasMore != (seen < events.EventRingCapacity) {
			t.Fatalf("replay after %q hasMore = %t at %d events", lastID, response.HasMore, seen)
		}
	}
}

func TestServerCloseDropsAClientThatDoesNotReadWithinTheDrainTime(t *testing.T) {
	path := eventSocketTestPath(t)
	server := NewServer(path, "demo", []string{"wan"}, events.NewBus(), nil)
	server.drainTimeout = 20 * time.Millisecond

	if err := server.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	_, transport, _ := subscribeToEventSocket(t, path, []string{"wan"})

	defer transport.CloseIdleConnections()

	closed := make(chan struct{})

	go func() {
		_ = server.Close()

		close(closed)
	}()

	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("Close did not return while a client held its connection without reading")
	}

	handlersDone := make(chan struct{})

	go func() {
		server.handlers.Wait()
		close(handlersDone)
	}()

	select {
	case <-handlersDone:
	case <-time.After(time.Second):
		t.Fatal("a WebSocket handler is still running after Close returned")
	}
}

func eventSocketTestPath(t *testing.T) string {
	t.Helper()

	directory, err := os.MkdirTemp("", "evs")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(directory) })

	return filepath.Join(directory, "events.sock")
}

func assertPublished(t *testing.T, connection *websocket.Conn) {
	t.Helper()

	var response struct {
		Type string `json:"type"`
	}

	if err := json.Unmarshal(readEventSocketFrame(t, connection), &response); err != nil {
		t.Fatal(err)
	}

	if response.Type != "published" {
		t.Fatalf("publish response type = %q, want published", response.Type)
	}
}

func assertPublishError(t *testing.T, connection *websocket.Conn, fixture string) {
	t.Helper()

	path := filepath.Join("..", "..", "..", "..", "contracts", "events", "fixtures", fixture)
	wantFrame, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	var response struct {
		Type    string `json:"type"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}

	if err := json.Unmarshal(readEventSocketFrame(t, connection), &response); err != nil {
		t.Fatal(err)
	}

	var want struct {
		Type    string `json:"type"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}

	if err := json.Unmarshal(wantFrame, &want); err != nil {
		t.Fatal(err)
	}

	if response != want {
		t.Fatalf("publish error response = %#v, want complete fixture %#v", response, want)
	}
}

func assertPublishErrorMessage(t *testing.T, connection *websocket.Conn, wantMessage string) {
	t.Helper()

	var response struct {
		Type    string `json:"type"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}

	if err := json.Unmarshal(readEventSocketFrame(t, connection), &response); err != nil {
		t.Fatal(err)
	}

	if response.Type != "error" || response.Code != events.SocketCodeBadRequest || response.Message != wantMessage {
		t.Fatalf("publish error response = %#v, want bad_request with %q", response, wantMessage)
	}
}

func waitForEventSocketConnectionCount(t *testing.T, server *Server, want int) {
	t.Helper()

	timeout := time.NewTimer(time.Second)

	defer timeout.Stop()

	for {
		server.mu.Lock()

		count := server.connections
		changed := server.connectionChanged

		server.mu.Unlock()

		if count == want {
			return
		}

		select {
		case <-changed:
		case <-timeout.C:
			t.Fatalf("open connection count = %d, want %d", count, want)
		}
	}
}
