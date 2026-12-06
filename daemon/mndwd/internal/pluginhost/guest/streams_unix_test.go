//go:build unix

package guest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndw.local/contracts/manifest"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
	"mndwd/internal/pluginhost/testhost"
)

func TestWsOpenAcceptAndRefuse(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{"refuseRoutes": []string{"refuse"}}, []manifest.BackendRoute{
		{ID: "accept", Transport: "websocket", Path: "/accept"},
		{ID: "refuse", Transport: "websocket", Path: "/refuse"},
	})

	accepted, _, err := websocket.Dial(context.Background(), "ws://unix/accept", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		t.Fatalf("accepted route handshake: %v", err)
	}

	_ = accepted.Close(websocket.StatusNormalClosure, "done")

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if _, response, err := websocket.Dial(ctx, "ws://unix/refuse", &websocket.DialOptions{HTTPClient: harness.client}); err == nil {
		t.Fatal("refused route completed a WebSocket handshake")
	} else if response == nil || response.StatusCode != http.StatusForbidden {
		t.Fatalf("refusal response = %#v, error %v; want 403", response, err)
	}
}

func TestPlainGETOnSocketRouteClosesAcceptedGuestStream(t *testing.T) {
	harness := startStreamHarness(t, nil, []manifest.BackendRoute{
		{ID: "socket", Transport: "websocket", Path: "/ws"},
	})

	defer harness.stop()

	response, err := harness.client.Get("http://unix/ws")
	if err != nil {
		t.Fatalf("plain GET: %v", err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("plain GET status = %d, want 426", response.StatusCode)
	}

	pending := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "ws.open.pending"
	}, time.Second)
	callID, sid := eventInt(pending, "id"), eventInt(pending, "sid")

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "sid") == sid && eventInt(event, "code") == 1006
	}, time.Second)

	if count := countGuestEvents(readGuestEvents(t, harness.events), func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "sid") == sid
	}); count != 1 {
		t.Fatalf("close count for accepted plain GET = %d, want 1; events: %#v", count, readGuestEvents(t, harness.events))
	}

	assertNoAdditionalGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "sid") == sid
	}, 50*time.Millisecond, "accepted plain GET stream received a duplicate close")
	assertNoGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "cancel" && eventInt(event, "id") == callID
	}, 50*time.Millisecond, "answered ws.open received a cancel")
}

func TestAcceptTimeoutCancelsWSOpenAndReleasesCallSlot(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{"acceptTimeoutMs": 100, "neverAnswerWsOpen": true}, []manifest.BackendRoute{
		{ID: "socket", Transport: "websocket", Path: "/ws"},
	})

	defer harness.stop()

	type dialResult struct {
		status int
		err    error
	}

	results := make(chan dialResult, maxCalls)

	for range maxCalls {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

			defer cancel()

			_, response, err := websocket.Dial(ctx, "ws://unix/ws", &websocket.DialOptions{HTTPClient: harness.client})

			if response == nil {
				results <- dialResult{err: err}

				return
			}

			defer response.Body.Close()

			results <- dialResult{status: response.StatusCode, err: err}
		}()
	}

	for range maxCalls {
		select {
		case result := <-results:
			if result.err == nil || result.status != http.StatusServiceUnavailable {
				t.Fatalf("timed-out WebSocket result = status %d, error %v; want 503", result.status, result.err)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed-out WebSocket requests did not finish")
		}
	}

	waitForGuestEvents(t, harness.events, func(events []map[string]any) bool {
		return countGuestEvents(events, func(event map[string]any) bool { return eventString(event, "type") == "ws.open.pending" }) == maxCalls
	}, 2*time.Second, "guest did not receive all timed-out ws.open calls")

	openingIDs := make(map[int64]struct{}, maxCalls+1)

	for _, event := range readGuestEvents(t, harness.events) {
		if eventString(event, "type") == "ws.open.pending" {
			openingIDs[eventInt(event, "id")] = struct{}{}
		}
	}

	if len(openingIDs) != maxCalls {
		t.Fatalf("timed-out ws.open IDs = %v, want %d distinct calls", openingIDs, maxCalls)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	_, response, err := websocket.Dial(ctx, "ws://unix/ws", &websocket.DialOptions{HTTPClient: harness.client})

	cancel()

	if response == nil {
		t.Fatalf("seventeenth WebSocket response is nil: %v", err)
	}

	response.Body.Close()

	if err == nil || response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("seventeenth WebSocket result = status %d, error %v; want 503", response.StatusCode, err)
	}

	waitForGuestEvents(t, harness.events, func(events []map[string]any) bool {
		return countGuestEvents(events, func(event map[string]any) bool { return eventString(event, "type") == "ws.open.pending" }) == maxCalls+1
	}, 2*time.Second, "seventeenth ws.open did not reach the guest after earlier cancellations")

	for _, event := range readGuestEvents(t, harness.events) {
		if eventString(event, "type") == "ws.open.pending" {
			openingIDs[eventInt(event, "id")] = struct{}{}
		}
	}

	waitForGuestEvents(t, harness.events, func(events []map[string]any) bool {
		for id := range openingIDs {
			if countGuestEvents(events, func(event map[string]any) bool {
				return eventString(event, "type") == "cancel" && eventInt(event, "id") == id
			}) != 1 {
				return false
			}
		}

		return len(openingIDs) == maxCalls+1
	}, 2*time.Second, "each timed-out ws.open should receive one cancel")
	assertNoAdditionalGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "cancel" && hasCallID(openingIDs, eventInt(event, "id"))
	}, 50*time.Millisecond, "timed-out ws.open received a duplicate cancel")
}

func TestBrowserLeaveCancelsPendingWSOpenOnce(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{"acceptTimeoutMs": 1000, "neverAnswerWsOpen": true}, []manifest.BackendRoute{
		{ID: "socket", Transport: "websocket", Path: "/ws"},
	})

	defer harness.stop()

	ctx, cancel := context.WithCancel(context.Background())
	result := make(chan error, 1)

	go func() {
		_, _, err := websocket.Dial(ctx, "ws://unix/ws", &websocket.DialOptions{HTTPClient: harness.client})
		result <- err
	}()

	pending := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "ws.open.pending"
	}, time.Second)

	cancel()

	select {
	case err := <-result:
		if err == nil {
			t.Fatal("browser disconnect unexpectedly completed the WebSocket handshake")
		}
	case <-time.After(time.Second):
		t.Fatal("WebSocket dial did not return after the browser left")
	}

	id := eventInt(pending, "id")

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "cancel" && eventInt(event, "id") == id
	}, time.Second)

	assertNoAdditionalGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "cancel" && eventInt(event, "id") == id
	}, 50*time.Millisecond, "browser disconnect sent cancel more than once")
}

func TestLateWSOpenAnswerAfterCancelClosesWith1006(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{"acceptTimeoutMs": 100, "delayWsOpenMs": 300}, []manifest.BackendRoute{
		{ID: "socket", Transport: "websocket", Path: "/ws"},
	})

	defer harness.stop()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	_, response, err := websocket.Dial(ctx, "ws://unix/ws", &websocket.DialOptions{HTTPClient: harness.client})

	cancel()

	if response == nil {
		t.Fatalf("timed-out WebSocket response is nil: %v", err)
	}

	response.Body.Close()

	if err == nil || response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("timed-out WebSocket result = status %d, error %v; want 503", response.StatusCode, err)
	}

	pending := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "ws.open.pending"
	}, time.Second)
	id, sid := eventInt(pending, "id"), eventInt(pending, "sid")

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "sid") == sid && eventInt(event, "code") == 1006
	}, time.Second)

	if count := countGuestEvents(readGuestEvents(t, harness.events), func(event map[string]any) bool {
		return eventString(event, "type") == "cancel" && eventInt(event, "id") == id
	}); count != 1 {
		t.Fatalf("cancel count for late ws.open answer = %d, want 1; events: %#v", count, readGuestEvents(t, harness.events))
	}

	assertNoAdditionalGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "cancel" && eventInt(event, "id") == id
	}, 50*time.Millisecond, "late ws.open answer caused a second cancel")
}

func hasCallID(ids map[int64]struct{}, id int64) bool {
	_, ok := ids[id]

	return ok
}

func TestNoCreditStopsReadingTheBrowser(t *testing.T) {
	releaseFile := filepath.Join(t.TempDir(), "credit")
	harness := startStreamHarness(t, map[string]any{"window": 5, "noCredit": true, "creditOnRelease": true, "releaseFile": releaseFile}, []manifest.BackendRoute{
		{ID: "socket", Transport: "websocket", Path: "/ws"},
	})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageText, []byte("first")); err != nil {
		t.Fatal(err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "first"
	}, time.Second)

	if err := connection.Write(ctx, websocket.MessageText, []byte("again")); err != nil {
		t.Fatal(err)
	}

	assertNoGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "again"
	}, 80*time.Millisecond, "browser message was delivered without stream credit")

	if err := os.WriteFile(releaseFile, []byte("credit"), 0o600); err != nil {
		t.Fatal(err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "again"
	}, time.Second)
}

func TestProcessMessageWithinWindowWaitsForWholeCredit(t *testing.T) {
	releaseFile := filepath.Join(t.TempDir(), "credit")
	harness := startStreamHarness(t, map[string]any{
		"startProcess": true, "processCommand": "printf 'aaaaaa\\nbbbbbbbb\\n'", "processWindow": 10,
		"pauseAfterFirstData": true, "creditOnRelease": true, "releaseFile": releaseFile,
	}, nil)

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame" && eventString(event, "data") == "aaaaaa"
	}, time.Second)
	assertNoGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame" && eventString(event, "data") != "aaaaaa"
	}, 100*time.Millisecond, "second process message was split with only leftover credit")

	if err := os.WriteFile(releaseFile, []byte("credit"), 0o600); err != nil {
		t.Fatal(err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "aaaaaa"
	}, time.Second)
	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "bbbbbbbb"
	}, time.Second)

	var completed []string

	for _, event := range readGuestEvents(t, harness.events) {
		if eventString(event, "type") == "data.complete" {
			completed = append(completed, eventString(event, "data"))
		}
	}

	if fmt.Sprint(completed) != "[aaaaaa bbbbbbbb]" {
		t.Fatalf("completed process messages = %v, want [aaaaaa bbbbbbbb]", completed)
	}
}

func TestSlowGuestBlocksTheChildNotTheHost(t *testing.T) {
	dir := t.TempDir()
	releaseFile := filepath.Join(dir, "release")
	completeFile := filepath.Join(dir, "complete")
	progressFile := filepath.Join(dir, "progress")
	progressTemp := progressFile + ".tmp"
	command := "i=0; while [ $i -lt 40 ]; do head -c 60000 /dev/zero | tr '\\000' x; printf '\\n'; i=$((i+1)); printf '%s' \"$i\" > " + progressTemp + "; mv " + progressTemp + " " + progressFile + "; done; echo done > " + completeFile
	harness := startStreamHarness(t, map[string]any{
		"startProcess": true, "processCommand": command,
		"processWindow": 64 << 10, "processMaxLineBytes": 60000, "pauseAfterFirstData": true, "releaseFile": releaseFile,
	}, []manifest.BackendRoute{{ID: "health", Transport: "http", Method: http.MethodGet, Path: "/health"}})

	waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "data.frame" }, 2*time.Second)

	responses := make(chan error, 2)

	for range 2 {
		go func() {
			response, err := harness.client.Get("http://unix/health")
			if err != nil {
				responses <- err

				return
			}

			response.Body.Close()

			if response.StatusCode != http.StatusOK {
				responses <- fmt.Errorf("status = %d, want 200", response.StatusCode)

				return
			}

			responses <- nil
		}()
	}

	waitForGuestEvents(t, harness.events, func([]map[string]any) bool {
		harness.guest.mu.Lock()

		defer harness.guest.mu.Unlock()

		return countPendingHTTP(harness.guest.pending) == 2
	}, 200*time.Millisecond, "host event loop did not dispatch both HTTP requests while the guest stream was blocked")

	settled := waitForCounterStable(t, progressFile, 100*time.Millisecond, 2*time.Second)

	if settled > 4 {
		t.Fatalf("child output counter settled at %d, want at most 4 while credit is withheld", settled)
	}

	assertCounterStableDuring(t, progressFile, 150*time.Millisecond, 5, "child output counter advanced while the guest withheld credit")

	if err := os.WriteFile(releaseFile, []byte("continue"), 0o600); err != nil {
		t.Fatal(err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventString(event, "reason") == "exit"
	}, 3*time.Second)

	for range 2 {
		select {
		case err := <-responses:
			if err != nil {
				t.Fatalf("HTTP request after guest resumed: %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("HTTP request did not complete after guest resumed")
		}
	}

	if !containsFile(completeFile) {
		t.Fatal("child did not finish after the guest resumed reading")
	}
}

func countPendingHTTP(pending map[uint64]pendingCall) int {
	count := 0

	for _, call := range pending {
		if call.op == "http.request" {
			count++
		}
	}

	return count
}

func TestProcessExitsBeforeRegistrationStillCloses(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startProcess": true, "processCommand": "exit 0", "processStdout": "discard",
	}, nil)
	closed := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventString(event, "reason") == "exit"
	}, 2*time.Second)

	if eventInt(closed, "sid") == 0 {
		t.Fatalf("discard process close has no stream id: %#v", closed)
	}
}

func TestLateWSOpenAnswerWithoutCloseEventClosesStream(t *testing.T) {
	harness := startStreamHarness(t, nil, nil)

	defer harness.stop()

	const callID = 7001
	const streamID = 8001
	handle := core.Handle(0)
	scope := core.NewScope()
	stream := newGuestStream(streamID, streamWebSocket, handle, scope, "lines", nil)

	harness.guest.addStream(stream)

	if !harness.guest.addPending(callID, pendingCall{handle: handle, op: "ws.open", scope: scope, streamID: streamID}) {
		t.Fatal("could not register pending ws.open")
	}

	if err := harness.guest.finishAnswer(callID, map[string]json.RawMessage{}, nil, nil); err != nil {
		t.Fatalf("finish late ws.open answer: %v", err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "sid") == streamID && eventInt(event, "code") == 1006
	}, time.Second)

	assertNoGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "cancel" && eventInt(event, "id") == callID
	}, 50*time.Millisecond, "answered ws.open received a cancel")
}

func TestAcceptedLateWSOpenClosesAfterBrowserTimeout(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"acceptTimeoutMs": 100, "delayWsOpenMs": 300,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	_, _, dialErr := websocket.Dial(ctx, "ws://unix/ws", &websocket.DialOptions{HTTPClient: harness.client})

	if dialErr == nil {
		t.Fatal("WebSocket handshake succeeded after the accept timeout")
	}

	closeEvent := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "code") == 1006
	}, 2*time.Second)

	if eventInt(closeEvent, "sid") == 0 {
		t.Fatalf("late open close has no stream id: %#v", closeEvent)
	}
}

func TestDataOnPendingWebSocketIsProtocolError(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{"dataBeforeWsOpen": true}, []manifest.BackendRoute{
		{ID: "socket", Transport: "websocket", Path: "/ws"},
	})
	harness.allowGuestError = true
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if connection, _, err := websocket.Dial(ctx, "ws://unix/ws", &websocket.DialOptions{HTTPClient: harness.client}); err == nil {
		connection.CloseNow()
		t.Fatal("pending ws.open data was accepted")
	}

	if err := waitForGuestFailure(t, harness.guest, time.Second); err == nil || !strings.Contains(err.Error(), "pending WebSocket") {
		t.Fatalf("guest error = %v, want pending WebSocket protocol error", err)
	}
}

func TestProcessStartRejectsLineAboveOneMiB(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startProcess": true, "processCommand": "exit 0", "processMaxLineBytes": (1 << 20) + 1,
		"expectProcessError": true,
	}, nil)
	event := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "process.start.error"
	}, time.Second)

	if eventString(event, "code") != "limit" {
		t.Fatalf("process.start error code = %q, want limit", eventString(event, "code"))
	}
}

func TestFramedWebSocketReadLimitIs64KiB(t *testing.T) {
	harness := startStreamHarness(t, nil, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageBinary, make([]byte, (64<<10)+1)); err != nil {
		t.Fatal(err)
	}

	_, _, err := connection.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusMessageTooBig {
		t.Fatalf("oversized browser message close = %d, err=%v; want 1009", websocket.CloseStatus(err), err)
	}
}

func TestReadyRouteLimitAllowsLargeMessage(t *testing.T) {
	const messageSize = 1 << 20
	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageBytes": 2 << 20}},
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)

	defer cancel()

	want := strings.Repeat("x", messageSize)

	if err := connection.Write(ctx, websocket.MessageBinary, []byte(want)); err != nil {
		t.Fatal(err)
	}

	event := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" || eventString(event, "type") == "close"
	}, 3*time.Second)

	if eventString(event, "type") != "data.complete" {
		t.Fatalf("1 MiB message was rejected before reaching the guest: %#v", event)
	}

	if got := eventString(event, "data"); got != want {
		t.Fatalf("guest received %d bytes, want the complete %d-byte message", len(got), messageSize)
	}
}

func readWebSocketRouteDirectionPayload(t *testing.T) []byte {
	t.Helper()

	_, source, _, ok := runtime.Caller(0)

	if !ok {
		t.Fatal("resolve WebSocket direction fixture path")
	}

	fixturePath := filepath.Join(filepath.Dir(source), "../../../../../contracts/hostproto/fixtures/websocket-route-direction.json")
	data, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read WebSocket direction fixture: %v", err)
	}

	var fixture struct {
		Frames []struct {
			From          string `json:"from"`
			Header        string `json:"header"`
			PayloadRepeat *struct {
				Byte  string `json:"byte"`
				Count int    `json:"count"`
			} `json:"payloadRepeat"`
		} `json:"frames"`
	}

	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatalf("decode WebSocket direction fixture: %v", err)
	}

	for _, frame := range fixture.Frames {
		if frame.From != "guest" || !strings.Contains(frame.Header, `"t":"data"`) || frame.PayloadRepeat == nil {
			continue
		}

		if len(frame.PayloadRepeat.Byte) != 1 || frame.PayloadRepeat.Count < 0 {
			t.Fatalf("invalid repeated WebSocket fixture payload: %#v", frame.PayloadRepeat)
		}

		return []byte(strings.Repeat(frame.PayloadRepeat.Byte, frame.PayloadRepeat.Count))
	}

	t.Fatal("WebSocket direction fixture has no repeated guest data payload")

	return nil
}

func TestGuestDataMayExceedInboundRouteLimit(t *testing.T) {
	payload := readWebSocketRouteDirectionPayload(t)
	messageSize := len(payload)

	if messageSize != 200<<10 {
		t.Fatalf("fixture message size = %d, want 200 KiB", messageSize)
	}

	harness := startStreamHarness(t, map[string]any{
		"readyRoutes":   map[string]any{"socket": map[string]any{"maxMessageBytes": 64 << 10}},
		"sendLargeOnWs": true, "largeMessageBytes": messageSize,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	connection.SetReadLimit(4 << 20)

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancel()

	kind, data, err := connection.Read(ctx)
	if err != nil {
		t.Fatalf("read guest message above route limit: %v", err)
	}

	if kind != websocket.MessageText || len(data) != messageSize || string(data) != string(payload) {
		t.Fatalf("guest message = kind %d and %d bytes, want text with %d bytes", kind, len(data), messageSize)
	}
}

func TestReadyRouteLimitClose1009(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageBytes": 4096}},
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageBinary, make([]byte, 4097)); err != nil {
		t.Fatal(err)
	}

	_, _, err := connection.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusMessageTooBig {
		t.Fatalf("oversized route message close = %d, err=%v; want 1009", websocket.CloseStatus(err), err)
	}

	event := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "code") == 1009
	}, time.Second)

	if eventInt(event, "sid") == 0 {
		t.Fatalf("guest did not receive the 1009 close: %#v", event)
	}
}

func TestOversizedCallGetsLimit(t *testing.T) {
	releaseFile := filepath.Join(t.TempDir(), "send-call")
	harness := startStreamHarness(t, map[string]any{
		"callPayload": true, "callPayloadBytes": (1 << 20) + 1, "callPayloadReleaseFile": releaseFile,
	}, nil)

	if err := os.WriteFile(releaseFile, []byte("send"), 0o600); err != nil {
		t.Fatal(err)
	}

	result := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "call.result"
	}, 3*time.Second)

	if eventString(result, "frameType") != "err" || eventString(result, "code") != "limit" {
		t.Fatalf("oversized call result = %#v, want err/limit", result)
	}
}

func TestOversizeFrameIsSkippedUnstored(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"readyRoutes":       map[string]any{"socket": map[string]any{"maxMessageBytes": 4096}},
		"oversizedDataOnWs": true, "oversizedDataBytes": (4 << 20) + 1,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	first := dialStream(t, harness, "/ws")

	defer first.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancel()

	if _, _, err := first.Read(ctx); websocket.CloseStatus(err) != websocket.StatusTryAgainLater {
		t.Fatalf("oversized guest frame close = %d, err=%v; want 1013", websocket.CloseStatus(err), err)
	}

	second := dialStream(t, harness, "/ws")

	defer second.CloseNow()

	if err := second.Write(ctx, websocket.MessageText, []byte("still alive")); err != nil {
		t.Fatalf("second stream write after oversized frame: %v", err)
	}

	message := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "still alive"
	}, 3*time.Second)

	if eventString(message, "data") != "still alive" || harness.guest.Err() != nil {
		t.Fatalf("other stream after oversized frame: event=%#v guest error=%v", message, harness.guest.Err())
	}

	diagnostics := readNativeGuestDiagnostics(t, harness)

	if got := diagnostics.Counters["websocket_1013_budget"]; got != 1 {
		t.Fatalf("websocket_1013_budget = %d, want 1", got)
	}
}

func TestReadyBadRouteLimitFailsStart(t *testing.T) {
	httpRoutes := []manifest.BackendRoute{
		{ID: "state", Transport: "http", Method: http.MethodPost, Path: "/state"},
		{ID: "socket", Transport: "websocket", Path: "/ws"},
	}
	cases := []struct {
		name        string
		routes      map[string]any
		wantRoute   string
		wantCeiling string
	}{
		{name: "unknown route", routes: map[string]any{"missing": map[string]any{"maxMessageBytes": 1}}, wantRoute: "missing", wantCeiling: "4194304"},
		{name: "body limit on WebSocket", routes: map[string]any{"socket": map[string]any{"maxBodyBytes": 1}}, wantRoute: "socket", wantCeiling: "1048576"},
		{name: "message limit on HTTP", routes: map[string]any{"state": map[string]any{"maxMessageBytes": 1}}, wantRoute: "state", wantCeiling: "4194304"},
		{name: "zero", routes: map[string]any{"socket": map[string]any{"maxMessageBytes": 0}}, wantRoute: "socket", wantCeiling: "4194304"},
		{name: "negative", routes: map[string]any{"socket": map[string]any{"maxMessageBytes": -1}}, wantRoute: "socket", wantCeiling: "4194304"},
		{name: "fractional", routes: map[string]any{"socket": map[string]any{"maxMessageBytes": 1.5}}, wantRoute: "socket", wantCeiling: "4194304"},
		{name: "string", routes: map[string]any{"socket": map[string]any{"maxMessageBytes": "4096"}}, wantRoute: "socket", wantCeiling: "4194304"},
		{name: "null", routes: map[string]any{"socket": map[string]any{"maxMessageBytes": nil}}, wantRoute: "socket", wantCeiling: "4194304"},
		{name: "message above ceiling", routes: map[string]any{"socket": map[string]any{"maxMessageBytes": (4 << 20) + 1}}, wantRoute: "socket", wantCeiling: "4194304"},
		{name: "body above ceiling", routes: map[string]any{"state": map[string]any{"maxBodyBytes": (1 << 20) + 1}}, wantRoute: "state", wantCeiling: "1048576"},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			err := runGuestReadyTest(t, map[string]any{"readyRoutes": test.routes}, httpRoutes)
			if err == nil {
				t.Fatal("guest start succeeded with invalid ready.routes")
			}

			if strings.ContainsAny(err.Error(), "\r\n") {
				t.Fatalf("ready error is not one stderr line: %q", err)
			}

			if !strings.Contains(err.Error(), test.wantRoute) || !strings.Contains(err.Error(), test.wantCeiling) {
				t.Fatalf("ready error = %q, want route %q and ceiling %q", err, test.wantRoute, test.wantCeiling)
			}
		})
	}
}

func TestReadyUnknownRouteKeyAcceptedKeepsDefaults(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageByte": 2 << 20}},
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageBinary, make([]byte, (64<<10)+1)); err != nil {
		t.Fatal(err)
	}

	_, _, err := connection.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusMessageTooBig {
		t.Fatalf("unknown route key changed the default message limit: close = %d, err=%v; want 1009", websocket.CloseStatus(err), err)
	}

	event := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "code") == 1009
	}, time.Second)

	if eventInt(event, "sid") == 0 {
		t.Fatalf("guest did not receive the 1009 close: %#v", event)
	}
}

func TestReadyBodyLimitGives413(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"state": map[string]any{"maxBodyBytes": 3}},
	}, []manifest.BackendRoute{{ID: "state", Transport: "http", Method: http.MethodPost, Path: "/state"}})

	response, err := harness.client.Post("http://unix/state", "application/octet-stream", strings.NewReader("four"))
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("request above route body limit status = %d, want 413", response.StatusCode)
	}
}

func TestTwoLargeBrowserMessagesAreForwardedWhole(t *testing.T) {
	const messageSize = 2 << 20
	releaseFile := filepath.Join(t.TempDir(), "continue-guest")
	harness := startStreamHarness(t, map[string]any{
		"readyRoutes":                  map[string]any{"socket": map[string]any{"maxMessageBytes": 4 << 20}},
		"window":                       uint64(messageSize),
		"noCredit":                     true,
		"pauseAfterFirstData":          true,
		"pauseAfterFirstDataTimeoutMs": 20000,
		"releaseFile":                  releaseFile,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	first := dialStream(t, harness, "/ws")
	second := dialStream(t, harness, "/ws")

	defer first.CloseNow()

	defer second.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	want := strings.Repeat("x", messageSize)

	if err := first.Write(ctx, websocket.MessageBinary, []byte(want)); err != nil {
		t.Fatalf("first browser message write: %v", err)
	}

	firstFrame := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame"
	}, 3*time.Second)
	firstSID := eventInt(firstFrame, "sid")

	if firstSID == 0 || eventInt(firstFrame, "size") != messageSize {
		t.Fatalf("first browser message frame = %#v, want one whole %d-byte frame", firstFrame, messageSize)
	}

	if err := second.Write(ctx, websocket.MessageBinary, []byte(want)); err != nil {
		t.Fatalf("second browser message write: %v", err)
	}

	if err := os.WriteFile(releaseFile, []byte("continue"), 0o600); err != nil {
		t.Fatal(err)
	}

	secondFrame := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame" && eventInt(event, "sid") != firstSID
	}, 5*time.Second)

	if eventInt(secondFrame, "sid") == 0 || eventInt(secondFrame, "size") != messageSize {
		t.Fatalf("second browser message frame = %#v, want one whole %d-byte frame", secondFrame, messageSize)
	}

	for _, sid := range []int64{firstSID, eventInt(secondFrame, "sid")} {
		event := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
			return eventString(event, "type") == "data.complete" && eventInt(event, "sid") == sid
		}, 5*time.Second)

		if got := len(eventString(event, "data")); got != messageSize {
			t.Fatalf("complete browser message has %d bytes, want %d", got, messageSize)
		}
	}
}
func TestCaptureReturnsExitCodeAndSplitOutput(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"processCapture": true, "captureCommand": "printf out; printf err >&2; exit 7",
	}, nil)
	result := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "process.result"
	}, 2*time.Second)

	if eventString(result, "frameType") != "ok" || eventInt(result, "exitCode") != 7 || eventInt(result, "stdoutBytes") != 3 || eventString(result, "payload") != "outerr" {
		t.Fatalf("process.capture result = %#v", result)
	}
}

func TestCallPayloadUsesTheSharedPluginBudget(t *testing.T) {
	releaseFile := filepath.Join(t.TempDir(), "send-call")
	harness := startStreamHarness(t, map[string]any{
		"callPayload": true, "callPayloadReleaseFile": releaseFile,
	}, nil)
	releaseBudget, accepted := harness.guest.host.Budget().Hold(4 << 20)

	if !accepted {
		t.Fatal("could not reserve the plugin message budget for the test")
	}

	defer releaseBudget()

	if err := os.WriteFile(releaseFile, []byte("send"), 0o600); err != nil {
		t.Fatal(err)
	}

	result := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "call.result"
	}, 2*time.Second)

	if eventString(result, "code") != "busy" {
		t.Fatalf("call result = %#v, want busy while the shared budget is full", result)
	}
}

func TestCaptureReservesOutputBudgetBeforeRunning(t *testing.T) {
	releaseFile := filepath.Join(t.TempDir(), "run-capture")
	harness := startStreamHarness(t, map[string]any{
		"processCapture": true, "captureCommand": "printf output", "captureReleaseFile": releaseFile,
	}, nil)
	releaseBudget, accepted := harness.guest.host.Budget().Hold(4 << 20)

	if !accepted {
		t.Fatal("could not reserve the plugin message budget for the test")
	}

	defer releaseBudget()

	if err := os.WriteFile(releaseFile, []byte("run"), 0o600); err != nil {
		t.Fatal(err)
	}

	result := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "process.result"
	}, 2*time.Second)

	if eventString(result, "frameType") != "err" || eventString(result, "code") != "busy" {
		t.Fatalf("capture under a full plugin budget = %#v, want busy", result)
	}
}

func TestCaptureReleasesItsBudgetAfterAnswer(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"processCapture": true, "captureCommand": "printf out",
	}, nil)
	result := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "process.result"
	}, 2*time.Second)

	if eventString(result, "frameType") != "ok" || eventString(result, "payload") != "out" {
		t.Fatalf("process.capture result = %#v, want successful output", result)
	}

	waitForFullPluginBudget(t, harness.guest.host)
}

func TestProcessCaptureLeavesCallTableBeforeAnswerWrite(t *testing.T) {
	releaseFile := filepath.Join(t.TempDir(), "capture")
	harness := startStreamHarness(t, map[string]any{
		"processCapture": true, "captureCommand": "printf out", "captureReleaseFile": releaseFile,
	}, nil)

	t.Cleanup(harness.stop)

	enteredWrite := make(chan struct{})
	releaseWrite := make(chan struct{})
	var enteredOnce sync.Once
	var releaseOnce sync.Once
	allowWrite := func() {
		releaseOnce.Do(func() { close(releaseWrite) })
	}

	t.Cleanup(allowWrite)

	harness.guest.writer.options.beforeWrite = func(value frame.Frame) {
		if messageType(value) != "ok" {
			return
		}

		enteredOnce.Do(func() {
			close(enteredWrite)
			<-releaseWrite
		})
	}

	if err := os.WriteFile(releaseFile, []byte("run"), 0o600); err != nil {
		t.Fatal(err)
	}

	select {
	case <-enteredWrite:
	case <-time.After(2 * time.Second):
		t.Fatal("process.capture answer did not reach the writer")
	}

	harness.guest.hostCallMu.Lock()

	callCount := len(harness.guest.hostCalls)

	harness.guest.hostCallMu.Unlock()

	if callCount != 0 {
		t.Fatalf("host calls while process.capture answer write is blocked = %d, want 0", callCount)
	}

	allowWrite()
	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "process.result"
	}, 2*time.Second)
}

func TestCallReleasesItsBudgetAfterHandling(t *testing.T) {
	releaseFile := filepath.Join(t.TempDir(), "send-call")
	harness := startStreamHarness(t, map[string]any{
		"callPayload": true, "callPayloadReleaseFile": releaseFile,
	}, nil)

	if err := os.WriteFile(releaseFile, []byte("send"), 0o600); err != nil {
		t.Fatal(err)
	}

	result := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "call.result"
	}, 2*time.Second)

	if eventString(result, "frameType") != "err" || eventString(result, "code") != "unsupported" {
		t.Fatalf("unknown call result = %#v, want unsupported", result)
	}

	waitForFullPluginBudget(t, harness.guest.host)
}

func TestCaptureTimeoutCarriesStderrTail(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"processCapture": true, "captureCommand": "printf 'diagnostic tail\\n' >&2; exec sleep 30", "captureTimeoutMs": 80,
	}, nil)
	result := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "process.result"
	}, 2*time.Second)

	if eventString(result, "frameType") != "err" || eventString(result, "code") != "timeout" || !strings.Contains(eventString(result, "payload"), "diagnostic tail") {
		t.Fatalf("process.capture timeout result = %#v", result)
	}
}

func TestCaptureEndsWithConnectionScope(t *testing.T) {
	captureStarted := filepath.Join(t.TempDir(), "capture-started")
	harness := startStreamHarness(t, map[string]any{
		"captureOnWs": true, "captureCommand": fmt.Sprintf("printf started > %q; exec sleep 30", captureStarted),
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connection := dialStream(t, harness, "/ws")

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "ws.open"
	}, time.Second)

	if !waitForFile(captureStarted, time.Second) {
		t.Fatal("capture child did not start before the browser closed")
	}

	if err := connection.Close(websocket.StatusNormalClosure, "done"); err != nil {
		t.Fatal(err)
	}

	result := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "process.result"
	}, 2*time.Second)

	if eventString(result, "frameType") != "err" || eventString(result, "code") != "canceled" {
		t.Fatalf("scoped process.capture result = %#v, want canceled", result)
	}
}

func TestSignalTermEndsProcessStream(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startProcess": true, "processCommand": "exec sleep 30", "signalProcess": true, "signalName": "TERM",
	}, nil)
	closed := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close"
	}, 2*time.Second)

	if eventInt(closed, "signal") != 15 {
		t.Fatalf("process.signal close = %#v, want signal 15", closed)
	}
}

func TestStopDefaultGraceIsTwoSeconds(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startProcess": true, "processCommand": "trap '' TERM; printf 'ready\\n'; i=0; while [ $i -lt 30 ]; do sleep 1; i=$((i+1)); done", "stopProcessNoGrace": true,
		"stopAfterProcessData": true,
	}, nil)

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "ready"
	}, 2*time.Second)

	startedAt := time.Now()

	closed := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close"
	}, 4*time.Second)
	elapsed := time.Since(startedAt)

	if eventInt(closed, "signal") != 9 || elapsed < 1800*time.Millisecond || elapsed > 3500*time.Millisecond {
		t.Fatalf("default process.stop grace: elapsed=%s close=%#v, want about 2s and SIGKILL", elapsed, closed)
	}
}

func TestTracerouteBrowserDropEndsSocketThenProcess(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startProcessOnWs": true, "processCommand": "exec sleep 30", "traceroute": true,
	}, []manifest.BackendRoute{{ID: "trace", Transport: "websocket", Path: "/trace"}})
	connection := dialStream(t, harness, "/trace")

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "process.start"
	}, time.Second)
	connection.CloseNow()

	var closeEvents []map[string]any

	waitForGuestEvents(t, harness.events, func(events []map[string]any) bool {
		closeEvents = nil

		for _, event := range events {
			if eventString(event, "type") == "close" {
				closeEvents = append(closeEvents, event)
			}
		}

		return len(closeEvents) >= 2
	}, 2*time.Second, "browser drop did not close the socket and scoped process")

	if eventInt(closeEvents[0], "code") != 1006 || eventString(closeEvents[1], "reason") != "canceled" || eventInt(closeEvents[1], "signal") != 15 {
		t.Fatalf("browser-drop close sequence = %#v", closeEvents)
	}
}

func TestCloseFollowsLastData(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startProcess": true, "processCommand": "printf 'first\\nlast\\n'",
	}, nil)

	waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "close" }, 2*time.Second)

	events := readGuestEvents(t, harness.events)
	var firstData, lastData, closed int

	for index, event := range events {
		if eventString(event, "type") == "data.complete" && eventString(event, "data") == "first" {
			firstData = index
		}

		if eventString(event, "type") == "data.complete" && eventString(event, "data") == "last" {
			lastData = index
		}

		if eventString(event, "type") == "close" && eventString(event, "reason") == "exit" {
			closed = index
		}
	}

	if firstData == 0 || lastData == 0 {
		t.Fatalf("process stream did not deliver both lines before close: %#v", events)
	}

	if closed <= lastData {
		t.Fatalf("guest event order has close before last data: %#v", events)
	}
}

func TestMessageLargerThanWindowIsSentInOneFrame(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{"window": 3}, []manifest.BackendRoute{
		{ID: "socket", Transport: "websocket", Path: "/ws"},
	})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageText, []byte("hello")); err != nil {
		t.Fatal(err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "hello"
	}, time.Second)

	var frames []map[string]any

	for _, event := range readGuestEvents(t, harness.events) {
		if eventString(event, "type") == "data.frame" {
			frames = append(frames, event)
		}
	}

	if len(frames) != 1 || eventInt(frames[0], "size") != int64(len("hello")) || eventString(frames[0], "data") != "hello" {
		t.Fatalf("small-window data frames = %#v, want one whole 5-byte frame", frames)
	}
}

func TestFiveLargeMessagesOverBudgetClose1013(t *testing.T) {
	dir := t.TempDir()
	startFile := filepath.Join(dir, "start-large-send")
	harness := startStreamHarness(t, map[string]any{
		"readyRoutes":   map[string]any{"socket": map[string]any{"maxMessageBytes": 1 << 20}},
		"sendLargeOnWs": true, "largeMessageBytes": 1 << 20, "largeSendCount": 5, "releaseLargeFile": startFile,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connections := make([]*websocket.Conn, 0, 5)

	defer func() {
		for _, connection := range connections {
			connection.CloseNow()
		}
	}()

	for range 5 {
		connections = append(connections, dialStream(t, harness, "/ws"))
	}

	if err := os.WriteFile(startFile, []byte("send"), 0o600); err != nil {
		t.Fatal(err)
	}

	readCtx, cancelRead := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancelRead()

	_, _, readErr := connections[4].Read(readCtx)

	if websocket.CloseStatus(readErr) != websocket.StatusTryAgainLater {
		t.Fatalf("fifth browser connection close = %d, error %v; want 1013", websocket.CloseStatus(readErr), readErr)
	}

	closed := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "code") == 1013
	}, 5*time.Second)

	if eventInt(closed, "sid") != 5 {
		t.Fatalf("1013 close stream = %v, want the fifth stream at the 4 MiB budget: %#v", closed["sid"], closed)
	}

	events := readGuestEvents(t, harness.events)

	if countGuestEvents(events, func(event map[string]any) bool { return eventString(event, "type") == "send.large" }) != 5 {
		t.Fatalf("test guest large sends = %#v, want five", events)
	}

	if countGuestEvents(events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "code") == 1013
	}) != 1 {
		t.Fatalf("1013 closes = %#v, want one connection closed at the plugin budget", events)
	}
}

func TestLostLineIsCounted(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startProcess": true, "processCommand": "printf 'toolong\\nok\\n'", "processMaxLineBytes": 3,
	}, nil)
	closed := waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "close" }, 2*time.Second)

	if eventString(closed, "reason") != "exit" || eventInt(closed, "dropped") != 1 {
		t.Fatalf("process close = %#v, want exit with one dropped line", closed)
	}

	if !hasGuestEvent(readGuestEvents(t, harness.events), func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "ok"
	}) {
		t.Fatal("valid line did not reach the guest")
	}
}

func TestProcessBytesStreamPreservesBinary(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startProcess": true, "processCommand": "printf '\\000\\377A'", "processStdout": "bytes",
	}, nil)
	value := waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "data.complete" }, 2*time.Second)

	if eventString(value, "dataHex") != "00ff41" {
		t.Fatalf("byte stream payload hex = %q, want 00ff41", value["dataHex"])
	}
}

func TestScopeEndStopsProcessOfFramedGuest(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startProcessOnWs": true, "processCommand": "printf 'running\\n'; exec sleep 30",
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connection := dialStream(t, harness, "/ws")

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "running"
	}, 5*time.Second)

	started := waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "process.start" }, time.Second)
	pid := int(eventInt(started, "pid"))

	if err := connection.Close(websocket.StatusNormalClosure, "done"); err != nil {
		t.Fatal(err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "code") == 1000
	}, time.Second)

	processClose := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventString(event, "reason") == "canceled"
	}, 2*time.Second)

	if pid <= 0 || !processGone(pid, 2*time.Second) {
		t.Fatalf("scoped process %d remains after scope end: close=%#v", pid, processClose)
	}
}

func TestGuestSees1006OnBrowserDrop(t *testing.T) {
	harness := startStreamHarness(t, nil, []manifest.BackendRoute{
		{ID: "socket", Transport: "websocket", Path: "/ws"},
	})
	connection := dialStream(t, harness, "/ws")

	connection.CloseNow()

	closed := waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "close" }, time.Second)

	if eventInt(closed, "code") != 1006 {
		t.Fatalf("browser drop close event = %#v, want code 1006; all events: %#v", closed, readGuestEvents(t, harness.events))
	}
}

func TestCancelPassesWhileStreamIsBlocked(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{"window": 5, "noCredit": true, "holdHttpReply": true}, []manifest.BackendRoute{
		{ID: "socket", Transport: "websocket", Path: "/ws"},
		{ID: "health", Transport: "http", Method: http.MethodGet, Path: "/health"},
	})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	writeCtx, cancelWrite := context.WithTimeout(context.Background(), time.Second)

	defer cancelWrite()

	if err := connection.Write(writeCtx, websocket.MessageText, []byte("first")); err != nil {
		t.Fatal(err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "first"
	}, time.Second)

	if err := connection.Write(writeCtx, websocket.MessageText, []byte("again")); err != nil {
		t.Fatal(err)
	}

	assertNoGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "again"
	}, 80*time.Millisecond, "second browser message arrived before credit")

	requestCtx, cancelRequest := context.WithCancel(context.Background())
	requestDone := make(chan error, 1)

	go func() {
		request, err := http.NewRequestWithContext(requestCtx, http.MethodGet, "http://unix/health", nil)
		if err != nil {
			requestDone <- err

			return
		}

		response, err := harness.client.Do(request)

		if response != nil {
			response.Body.Close()
		}

		requestDone <- err
	}()

	httpCall := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "http.request"
	}, time.Second)

	cancelRequest()

	select {
	case err := <-requestDone:
		if err == nil {
			t.Fatal("canceled HTTP request unexpectedly succeeded")
		}
	case <-time.After(time.Second):
		t.Fatal("HTTP request did not observe cancellation")
	}

	cancel := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "cancel" && eventInt(event, "id") == eventInt(httpCall, "id")
	}, time.Second)

	if eventInt(cancel, "id") != eventInt(httpCall, "id") {
		t.Fatalf("cancel = %#v, want HTTP call id %v", cancel, httpCall["id"])
	}

	assertNoGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventString(event, "data") == "again"
	}, 80*time.Millisecond, "cancellation test stream resumed without credit")
}

func TestTracerouteTranscript(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startProcessOnWs": true,
		"processCommand":   "printf '  1  192.168.1.1  0.412 ms\\n'; exec sleep 30",
		"traceroute":       true,
	}, []manifest.BackendRoute{
		{ID: "state", Transport: "http", Method: http.MethodGet, Path: "/state"},
		{ID: "trace", Transport: "websocket", Path: "/trace"},
	})
	response, err := harness.client.Get("http://unix/state")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("state status = %d", response.StatusCode)
	}

	connection := dialStream(t, harness, "/trace")

	defer connection.CloseNow()

	processStart := waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "process.start" }, 2*time.Second)

	if eventInt(processStart, "sid") == 0 || eventInt(processStart, "pid") <= 0 || eventString(processStart, "scope") != "connection" {
		t.Fatalf("traceroute process.start = %#v", processStart)
	}

	if eventInt(processStart, "scopeSID") == 0 {
		t.Fatalf("traceroute process.start has no connection scope: %#v", processStart)
	}

	opened := waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "ws.open" }, time.Second)

	if eventInt(opened, "sid") == 0 || eventString(opened, "route") != "trace" || eventString(opened, "query") != "" || opened["headers"] == nil || eventString(opened, "protocol") != "" {
		t.Fatalf("traceroute ws.open fields = %#v", opened)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	kind, data, err := connection.Read(ctx)
	if err != nil {
		t.Fatalf("read traceroute hop: %v", err)
	}

	var hop struct {
		Type string `json:"type"`
		Line string `json:"line"`
	}

	if kind != websocket.MessageText || json.Unmarshal(data, &hop) != nil || hop.Type != "hop" || hop.Line != "  1  192.168.1.1  0.412 ms" {
		t.Fatalf("traceroute message = %s %q", kind, data)
	}

	if err := connection.Write(ctx, websocket.MessageText, []byte(`{"type":"stop"}`)); err != nil {
		t.Fatal(err)
	}

	processClose := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventString(event, "reason") == "canceled"
	}, 2*time.Second)

	if eventInt(processClose, "sid") != eventInt(processStart, "sid") || eventInt(processClose, "signal") != 9 || eventInt(processClose, "dropped") != 0 {
		t.Fatalf("traceroute process close = %#v", processClose)
	}

	if hasGuestEvent(readGuestEvents(t, harness.events), func(event map[string]any) bool { return eventString(event, "type") == "credit.received" }) {
		t.Fatalf("traceroute guest received a host credit: %#v", readGuestEvents(t, harness.events))
	}
}

func TestTracerouteCreditsKeepLongProcessMoving(t *testing.T) {
	const traceLineCount = 3000
	harness := startStreamHarness(t, map[string]any{
		"startProcess":   true,
		"processCommand": fmt.Sprintf("i=0; while [ $i -lt %d ]; do printf '  1  192.168.1.1  0.412 ms\\n'; i=$((i+1)); done; exit 0", traceLineCount),
		"traceroute":     true,
	}, nil)

	processClose := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventString(event, "reason") == "exit"
	}, 5*time.Second)

	if eventInt(processClose, "exitCode") != 0 || eventInt(processClose, "dropped") != 0 {
		t.Fatalf("traceroute process close = %#v, want clean exit after %d lines", processClose, traceLineCount)
	}

	events := readGuestEvents(t, harness.events)

	if count := countGuestEvents(events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.complete" && eventInt(event, "sid") == eventInt(processClose, "sid")
	}); count != traceLineCount {
		t.Fatalf("traceroute lines received = %d, want %d", count, traceLineCount)
	}

	if hasGuestEvent(events, func(event map[string]any) bool { return eventString(event, "type") == "credit.received" }) {
		t.Fatalf("traceroute guest received a host credit: %#v", events)
	}
}

func startStreamHarness(t *testing.T, behavior map[string]any, routes []manifest.BackendRoute) *streamHarness {
	return startStreamHarnessWithConfig(t, behavior, routes, Config{})
}

func runGuestReadyTest(t *testing.T, behavior map[string]any, routes []manifest.BackendRoute) error {
	t.Helper()

	dir := t.TempDir()
	behavior["eventFile"] = filepath.Join(dir, "events.jsonl")
	script, err := json.Marshal(behavior)
	if err != nil {
		t.Fatal(err)
	}

	scriptPath := filepath.Join(dir, "guest.json")

	if err := os.WriteFile(scriptPath, script, 0o600); err != nil {
		t.Fatal(err)
	}

	guest := New(Config{Path: testGuestBinary, Args: []string{scriptPath}, PluginID: "test.plugin", Routes: routes})
	ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)

	defer cancel()

	return core.Run(ctx, core.Config{
		SocketPath: filepath.Join(dir, "host.sock"), PluginID: "test.plugin", ProtocolVersion: 1,
	}, guest)
}

func startStreamHarnessWithConfig(t *testing.T, behavior map[string]any, routes []manifest.BackendRoute, guestConfig Config) *streamHarness {
	return startStreamHarnessWithClock(t, behavior, routes, guestConfig, nil, nil)
}

func startStreamHarnessWithClock(t *testing.T, behavior map[string]any, routes []manifest.BackendRoute, guestConfig Config, clock *testhost.Clock, timerEvents chan core.Event) *streamHarness {
	t.Helper()

	if behavior == nil {
		behavior = make(map[string]any)
	}

	dir, err := os.MkdirTemp("", "mndw-gs")
	if err != nil {
		t.Fatal(err)
	}

	eventPath := filepath.Join(dir, "events.jsonl")
	behavior["eventFile"] = eventPath
	scriptBytes, err := json.Marshal(behavior)
	if err != nil {
		t.Fatal(err)
	}

	scriptPath := filepath.Join(dir, "guest.json")

	if err := os.WriteFile(scriptPath, scriptBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	socketPath := filepath.Join(dir, "host.sock")
	guestConfig.Path = testGuestBinary
	guestConfig.Args = []string{scriptPath}
	guestConfig.PluginID = "test.plugin"
	guestConfig.Routes = routes
	guest := New(guestConfig)
	runContext, cancel := context.WithCancel(context.Background())

	guest.SetFailureHandler(func(error) { cancel() })

	var hostGuest core.Guest = guest

	if timerEvents != nil {
		hostGuest = &clockedTestGuest{Guest: guest, timerEvents: timerEvents}
	}

	runDone := make(chan error, 1)
	acceptTimeout := time.Duration(numberOption(behavior["acceptTimeoutMs"])) * time.Millisecond
	hostConfig := core.Config{
		SocketPath: socketPath, PluginID: "test.plugin", ProtocolVersion: 1, PluginScope: core.NewScope(),
		AcceptTimeout: acceptTimeout, ProcessPermit: func(string) error { return nil }, ProcessStopGrace: 20 * time.Millisecond, PipeIdleLimit: 80 * time.Millisecond,
	}

	if clock != nil {
		hostConfig.Clock = clock
	}

	go func() {
		runDone <- core.Run(runContext, hostConfig, hostGuest)
	}()

	client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		connection, err := (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
		if err != nil {
			return nil, err
		}

		return connection, nil
	}}}
	harness := &streamHarness{t: t, guest: guest, client: client, events: eventPath, cancel: cancel, runDone: runDone, dir: dir}

	t.Cleanup(harness.stop)
	waitForReady(t, client)

	return harness
}

type clockedTestGuest struct {
	*Guest
	timerEvents chan core.Event
}

func (guest *clockedTestGuest) Load(host *core.Host) error {
	if host.StartTimer(90*time.Second, 0) == 0 {
		return errors.New("test host refused its fake-clock timer")
	}

	return guest.Guest.Load(host)
}

func (guest *clockedTestGuest) Event(event core.Event) {
	if event.Kind == core.EventTimer {
		select {
		case guest.timerEvents <- event:
		default:
		}
	}

	guest.Guest.Event(event)
}

func shortLivenessConfig() Config {
	return Config{
		DiagnosticsTimeout:      75 * time.Millisecond,
		LivenessPingAfter:       25 * time.Millisecond,
		LivenessResponseTimeout: 75 * time.Millisecond,
		WriteTimeout:            75 * time.Millisecond,
		ShutdownTimeout:         75 * time.Millisecond,
	}
}

func TestPingOnlyWhenOwed(t *testing.T) {
	routes := []manifest.BackendRoute{{ID: "wait", Transport: "http", Method: http.MethodGet, Path: "/wait"}}
	harness := startStreamHarnessWithConfig(t, map[string]any{"holdHttpReply": true}, routes, shortLivenessConfig())
	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	requestDone := make(chan struct{})

	if got := countGuestEventsFor(t, harness.events, "ping", 60*time.Millisecond); got != 0 {
		t.Fatalf("idle guest received %d pings before the host owed work", got)
	}

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix/wait", nil)
	if err != nil {
		t.Fatal(err)
	}

	go func() {
		response, requestErr := harness.client.Do(request)

		if response != nil {
			response.Body.Close()
		}

		if requestErr != nil && ctx.Err() == nil {
			t.Errorf("HTTP request: %v", requestErr)
		}

		close(requestDone)
	}()

	waitForGuestEventCount(t, harness.events, "ping", 1, 200*time.Millisecond)
	cancel()

	select {
	case <-requestDone:
	case <-time.After(time.Second):
		t.Fatal("canceled HTTP request did not return")
	}
}

func TestPingWaitsForSilenceAfterDebtBegins(t *testing.T) {
	routes := []manifest.BackendRoute{{ID: "wait", Transport: "http", Method: http.MethodGet, Path: "/wait"}}
	config := shortLivenessConfig()
	config.LivenessPingAfter = 80 * time.Millisecond
	harness := startStreamHarnessWithConfig(t, map[string]any{"holdHttpReply": true}, routes, config)
	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	if got := countGuestEventsFor(t, harness.events, "ping", 100*time.Millisecond); got != 0 {
		t.Fatalf("idle guest received %d pings before the host owed work", got)
	}

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix/wait", nil)
	if err != nil {
		t.Fatal(err)
	}

	requestDone := make(chan struct{})

	go func() {
		response, requestErr := harness.client.Do(request)

		if response != nil {
			response.Body.Close()
		}

		if requestErr != nil && ctx.Err() == nil {
			t.Errorf("HTTP request: %v", requestErr)
		}

		close(requestDone)
	}()

	waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "http.request" }, 200*time.Millisecond)

	for _, event := range readGuestEvents(t, harness.events) {
		if eventString(event, "type") == "ping" {
			t.Fatal("guest was pinged before it had been silent for the configured interval after work became owed")
		}
	}

	if got := countGuestEventsFor(t, harness.events, "ping", 25*time.Millisecond); got != 0 {
		t.Fatalf("guest received %d pings before the owed-work silence interval elapsed", got)
	}

	waitForGuestEventCount(t, harness.events, "ping", 1, 200*time.Millisecond)
	cancel()

	select {
	case <-requestDone:
	case <-time.After(time.Second):
		t.Fatal("canceled HTTP request did not return")
	}
}

func TestLivenessIgnoresFakeClock(t *testing.T) {
	routes := []manifest.BackendRoute{{ID: "wait", Transport: "http", Method: http.MethodGet, Path: "/wait"}}
	config := Config{
		LivenessPingAfter:       100 * time.Millisecond,
		LivenessResponseTimeout: 100 * time.Millisecond,
		WriteTimeout:            250 * time.Millisecond,
		ShutdownTimeout:         100 * time.Millisecond,
	}
	clock := testhost.NewClock()
	timerEvents := make(chan core.Event, 1)
	harness := startStreamHarnessWithClock(t, map[string]any{"holdHttpReply": true, "ignorePing": true}, routes, config, clock, timerEvents)
	harness.allowGuestError = true
	requestCtx, cancelRequest := context.WithCancel(context.Background())

	defer cancelRequest()

	request, err := http.NewRequestWithContext(requestCtx, http.MethodGet, "http://unix/wait", nil)
	if err != nil {
		t.Fatal(err)
	}

	requestDone := make(chan struct{})

	go func() {
		response, requestErr := harness.client.Do(request)

		if response != nil {
			response.Body.Close()
		}

		if requestErr != nil && requestCtx.Err() == nil {
			t.Errorf("HTTP request: %v", requestErr)
		}

		close(requestDone)
	}()

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "http.request"
	}, time.Second)

	stepAt := time.Now()

	if err := clock.Step(90 * time.Second); err != nil {
		t.Fatalf("Step: %v", err)
	}

	select {
	case event := <-timerEvents:
		if event.Kind != core.EventTimer || !event.At.Equal(time.Unix(90, 0).UTC()) {
			t.Fatalf("host timer event = %#v, want timer at 90 s fake time", event)
		}
	case <-time.After(time.Second):
		t.Fatal("host timer did not fire after fake time stepped forward")
	}

	assertNoGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "ping"
	}, 25*time.Millisecond, "fake time step triggered an immediate liveness ping")

	if err := harness.guest.Err(); err != nil {
		t.Fatalf("guest failed at fake time 90 s: %v", err)
	}

	waitForGuestEventCount(t, harness.events, "ping", 1, time.Second)

	if elapsed := time.Since(stepAt); elapsed < 75*time.Millisecond {
		t.Fatalf("liveness ping followed fake step after %s, want real-clock delay", elapsed)
	}

	if err := harness.guest.Err(); err != nil {
		t.Fatalf("guest was killed immediately after its real-clock ping: %v", err)
	}

	failureStarted := time.Now()
	err = waitForGuestFailure(t, harness.guest, time.Second)
	if err == nil || !strings.Contains(err.Error(), "guest liveness: no frame after ping") {
		t.Fatalf("guest error = %v, want liveness timeout", err)
	}

	if elapsed := time.Since(failureStarted); elapsed < 50*time.Millisecond {
		t.Fatalf("guest was killed after %s of real time, want the configured response timeout", elapsed)
	}

	select {
	case <-requestDone:
	case <-time.After(time.Second):
		t.Fatal("HTTP request did not return after liveness failure")
	}
}

func TestDiagnosticsTimeoutClearsLivenessDebt(t *testing.T) {
	routes := []manifest.BackendRoute{{ID: "health", Transport: "http", Method: http.MethodGet, Path: "/health"}}
	config := shortLivenessConfig()
	config.LivenessPingAfter = 25 * time.Millisecond
	harness := startStreamHarnessWithConfig(t, map[string]any{"ignoreDiagnostics": true, "replyBody": "healthy"}, routes, config)

	if got := string(harness.guest.DiagnosticsJSON()); got != "{}" {
		t.Fatalf("diagnostics after timeout = %q, want empty object", got)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "cancel" }, time.Second)

	response, err := harness.client.Get("http://unix/health")
	if err != nil {
		t.Fatalf("health request after diagnostics timeout: %v", err)
	}

	body, readErr := io.ReadAll(response.Body)

	response.Body.Close()

	if readErr != nil {
		t.Fatal(readErr)
	}

	if response.StatusCode != http.StatusOK || string(body) != "healthy" {
		t.Fatalf("health response after diagnostics timeout = %d %q, want 200 %q", response.StatusCode, body, "healthy")
	}

	baselinePings := 0

	for _, event := range readGuestEvents(t, harness.events) {
		if eventString(event, "type") == "ping" {
			baselinePings++
		}
	}

	if got := countGuestEventsFor(t, harness.events, "ping", 100*time.Millisecond); got != baselinePings {
		t.Fatalf("idle guest received %d additional pings after diagnostics timed out", got-baselinePings)
	}
}

func TestWaitForWebSocketCloseFramesUsesOneOverallBound(t *testing.T) {
	const timeout = 200 * time.Millisecond
	firstDone := make(chan struct{})

	close(firstDone)

	secondDone := make(chan struct{})

	close(secondDone)

	firstCloseSent := make(chan struct{})
	secondCloseSent := make(chan struct{})
	guest := New(Config{WriteTimeout: timeout})
	guest.streams = map[uint64]*guestStream{
		1: {kind: streamWebSocket, done: firstDone, closeSent: firstCloseSent},
		2: {kind: streamWebSocket, done: secondDone, closeSent: secondCloseSent},
	}

	time.AfterFunc(150*time.Millisecond, func() { close(firstCloseSent) })

	started := time.Now()

	if guest.waitForWebSocketCloseFrames() {
		t.Fatal("shutdown continued although a WebSocket close frame was never delivered")
	}

	if elapsed := time.Since(started); elapsed >= 300*time.Millisecond {
		t.Fatalf("WebSocket close wait took %s, want one overall bound near %s", elapsed, timeout)
	}
}

func TestQuietConnectionCostsOnePing(t *testing.T) {
	routes := []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}}
	harness := startStreamHarnessWithConfig(t, map[string]any{"noCredit": true}, routes, shortLivenessConfig())
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageText, []byte("one")); err != nil {
		t.Fatal(err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "data.complete" }, time.Second)
	waitForGuestEventCount(t, harness.events, "ping", 1, 200*time.Millisecond)

	if got := countGuestEventsFor(t, harness.events, "ping", 100*time.Millisecond); got != 1 {
		t.Fatalf("quiet connection received %d pings after its response, want one", got)
	}
}

func TestPingWaitsForSilenceAfterStreamDataBegins(t *testing.T) {
	routes := []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}}
	config := shortLivenessConfig()
	config.LivenessPingAfter = 80 * time.Millisecond
	harness := startStreamHarnessWithConfig(t, map[string]any{"noCredit": true}, routes, config)
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	if got := countGuestEventsFor(t, harness.events, "ping", 150*time.Millisecond); got != 0 {
		t.Fatalf("idle connection received %d pings", got)
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageText, []byte("one")); err != nil {
		t.Fatal(err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "data.complete" }, time.Second)

	if got := countGuestEventsFor(t, harness.events, "ping", 25*time.Millisecond); got != 0 {
		t.Fatalf("stream data was pinged %d times before the silence interval", got)
	}

	waitForGuestEventCount(t, harness.events, "ping", 1, 300*time.Millisecond)
}

func TestHungGuestIsKilledDuringRun(t *testing.T) {
	routes := []manifest.BackendRoute{{ID: "wait", Transport: "http", Method: http.MethodGet, Path: "/wait"}}
	harness := startStreamHarnessWithConfig(t, map[string]any{"holdHttpReply": true}, routes, shortLivenessConfig())
	harness.allowGuestError = true
	guestPID := harness.guest.command.Process.Pid

	if err := syscall.Kill(guestPID, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}

	killGuestInCleanup(t, guestPID)

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix/wait", nil)
	if err != nil {
		t.Fatal(err)
	}

	go func() {
		response, requestErr := harness.client.Do(request)

		if response != nil {
			response.Body.Close()
		}

		if requestErr != nil && ctx.Err() == nil {
			t.Errorf("HTTP request: %v", requestErr)
		}
	}()

	select {
	case <-harness.guest.waitDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("hung guest was not killed after it ignored the owed ping")
	}

	if harness.guest.Err() == nil {
		t.Fatal("hung guest exited without recording a liveness failure")
	}
}

func TestIdleHungGuestGetsNoPing(t *testing.T) {
	routes := []manifest.BackendRoute{{ID: "wait", Transport: "http", Method: http.MethodGet, Path: "/wait"}}
	harness := startStreamHarnessWithConfig(t, map[string]any{"holdHttpReply": true, "ignorePing": true}, routes, shortLivenessConfig())
	harness.allowGuestError = true

	if err := syscall.Kill(harness.guest.command.Process.Pid, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}

	killGuestInCleanup(t, harness.guest.command.Process.Pid)

	if got := countGuestEventsFor(t, harness.events, "ping", 60*time.Millisecond); got != 0 {
		t.Fatalf("idle stopped guest recorded %d pings without owed work", got)
	}

	if err := syscall.Kill(harness.guest.command.Process.Pid, syscall.SIGCONT); err != nil {
		t.Fatal(err)
	}

	if got := countGuestEventsFor(t, harness.events, "ping", 100*time.Millisecond); got != 0 {
		t.Fatalf("idle stopped guest received %d pings without owed work", got)
	}
}

func TestPingPassesSixteenOpenCalls(t *testing.T) {
	routes := []manifest.BackendRoute{{ID: "wait", Transport: "http", Method: http.MethodGet, Path: "/wait"}}
	harness := startStreamHarnessWithConfig(t, map[string]any{"holdRepliesUntil": 16}, routes, shortLivenessConfig())
	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	var requests sync.WaitGroup

	for index := 0; index < 16; index++ {
		requests.Add(1)

		go func() {
			defer requests.Done()

			request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix/wait", nil)
			if err != nil {
				t.Errorf("build HTTP request: %v", err)

				return
			}

			response, requestErr := harness.client.Do(request)

			if response != nil {
				response.Body.Close()
			}

			if requestErr != nil && ctx.Err() == nil {
				t.Errorf("HTTP request: %v", requestErr)
			}
		}()
	}

	waitForGuestEventCount(t, harness.events, "http.request", 16, time.Second)
	waitForGuestEventCount(t, harness.events, "ping", 1, 200*time.Millisecond)
	cancel()
	requests.Wait()
}

func TestGuestDeathClosesConnectionsAndKillsChildren(t *testing.T) {
	routes := []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}}
	harness := startStreamHarnessWithConfig(t, map[string]any{
		"startProcess":   true,
		"processCommand": "echo $$; exec sleep 30",
	}, routes, shortLivenessConfig())
	harness.allowGuestError = true
	processStart := waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "process.start" }, time.Second)
	childPID := int(eventInt(processStart, "pid"))
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := harness.guest.command.Process.Kill(); err != nil {
		t.Fatal(err)
	}

	_, _, readErr := connection.Read(ctx)

	if code := websocket.CloseStatus(readErr); code != websocket.StatusInternalError {
		t.Fatalf("guest death close code = %d (%v), want 1011", code, readErr)
	}

	assertGuestProcessGone(t, childPID, time.Second)
}

func TestGuestSeesEveryCloseBeforeShutdown(t *testing.T) {
	routes := []manifest.BackendRoute{
		{ID: "one", Transport: "websocket", Path: "/one"},
		{ID: "two", Transport: "websocket", Path: "/two"},
	}
	harness := startStreamHarnessWithConfig(t, nil, routes, shortLivenessConfig())
	first := dialStream(t, harness, "/one")
	second := dialStream(t, harness, "/two")

	defer first.CloseNow()

	defer second.CloseNow()

	harness.cancel()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancel()

	for _, connection := range []*websocket.Conn{first, second} {
		_, _, err := connection.Read(ctx)

		if code := websocket.CloseStatus(err); code != websocket.StatusServiceRestart {
			t.Fatalf("host shutdown close code = %d (%v), want 1012", code, err)
		}
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "shutdown" }, 2*time.Second)

	events := readGuestEvents(t, harness.events)
	shutdownIndex := -1
	closeCount := 0

	for index, event := range events {
		switch eventString(event, "type") {
		case "close":
			if eventInt(event, "code") != int64(websocket.StatusServiceRestart) {
				t.Errorf("close event = %#v, want 1012", event)
			}

			closeCount++
		case "shutdown":
			shutdownIndex = index
		}
	}

	if closeCount != 2 || shutdownIndex < 0 {
		t.Fatalf("events = %#v, want two close events and shutdown", events)
	}

	for index, event := range events {
		if eventString(event, "type") == "close" && index > shutdownIndex {
			t.Fatalf("guest received shutdown before every close: %#v", events)
		}
	}
}

func TestGuestIgnoringShutdownIsKilledAtDeadline(t *testing.T) {
	harness := startStreamHarnessWithConfig(t, map[string]any{"ignoreShutdown": true}, nil, shortLivenessConfig())

	harness.cancel()

	select {
	case <-harness.guest.waitDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("guest that ignored shutdown survived its configured deadline")
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "shutdown" }, 100*time.Millisecond)
}

func TestTwoGuestsInOneProcess(t *testing.T) {
	routes := []manifest.BackendRoute{{ID: "health", Transport: "http", Method: http.MethodGet, Path: "/health"}}
	first := startStreamHarnessWithConfig(t, map[string]any{"replyBody": "first"}, routes, shortLivenessConfig())
	first.allowGuestError = true
	firstPID := first.guest.command.Process.Pid
	second := startStreamHarnessWithConfig(t, map[string]any{"replyBody": "second"}, routes, shortLivenessConfig())

	if err := syscall.Kill(firstPID, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}

	killGuestInCleanup(t, firstPID)

	response, err := second.client.Get("http://unix/health")
	if err != nil {
		t.Fatal(err)
	}

	body, readErr := io.ReadAll(response.Body)

	response.Body.Close()

	if readErr != nil {
		t.Fatal(readErr)
	}

	if string(body) != "second" {
		t.Fatalf("second guest response = %q, want %q", body, "second")
	}

	type requestResult struct {
		status int
		body   string
		err    error
	}

	requestDone := make(chan requestResult, 1)

	go func() {
		response, requestErr := first.client.Get("http://unix/health")

		if requestErr != nil {
			requestDone <- requestResult{err: requestErr}

			return
		}

		body, readErr := io.ReadAll(response.Body)

		response.Body.Close()

		if readErr != nil {
			requestDone <- requestResult{err: readErr}

			return
		}

		requestDone <- requestResult{status: response.StatusCode, body: string(body)}
	}()

	select {
	case <-first.guest.waitDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("the first host did not kill its STOPped guest after owed work")
	}

	select {
	case result := <-requestDone:
		if result.err != nil {
			t.Fatalf("request to the STOPped guest: %v", result.err)
		}

		if result.status != http.StatusBadGateway {
			t.Fatalf("request in flight to the killed guest got %d %q, want 502", result.status, result.body)
		}
	case <-time.After(time.Second):
		t.Fatal("request to the STOPped guest did not return after it was killed")
	}

	responseAfterDeath, errAfterDeath := second.client.Get("http://unix/health")

	if errAfterDeath != nil {
		t.Fatalf("second host after the first guest died: %v", errAfterDeath)
	}

	bodyAfterDeath, readErrAfterDeath := io.ReadAll(responseAfterDeath.Body)

	responseAfterDeath.Body.Close()

	if readErrAfterDeath != nil {
		t.Fatal(readErrAfterDeath)
	}

	if responseAfterDeath.StatusCode != http.StatusOK || string(bodyAfterDeath) != "second" {
		t.Fatalf("second host after the first guest died: %d %q, want 200 %q", responseAfterDeath.StatusCode, bodyAfterDeath, "second")
	}

	if second.guest.Err() != nil {
		t.Fatalf("second guest failed when the first guest died: %v", second.guest.Err())
	}
}

func countGuestEventsFor(t *testing.T, path, eventType string, duration time.Duration) int {
	t.Helper()

	deadline := time.NewTimer(duration)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		count := 0

		for _, event := range readGuestEvents(t, path) {
			if eventString(event, "type") == eventType {
				count++
			}
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			return count
		}
	}
}

func waitForGuestEventCount(t *testing.T, path, eventType string, minimum int, timeout time.Duration) {
	t.Helper()

	deadline := time.NewTimer(timeout)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		count := 0

		for _, event := range readGuestEvents(t, path) {
			if eventString(event, "type") == eventType {
				count++
			}
		}

		if count >= minimum {
			return
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatalf("guest recorded %d %q events, want at least %d", count, eventType, minimum)
		}
	}
}

func assertGuestProcessGone(t *testing.T, pid int, timeout time.Duration) {
	t.Helper()

	deadline := time.Now().Add(timeout)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		err := syscall.Kill(pid, 0)
		if errors.Is(err, syscall.ESRCH) {
			return
		}

		if time.Now().After(deadline) {
			t.Fatalf("guest child process %d remains alive: %v", pid, err)
		}

		<-ticker.C
	}
}

func killGuestInCleanup(t *testing.T, pid int) {
	t.Helper()
	t.Cleanup(func() {
		if err := syscall.Kill(pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
			t.Errorf("kill guest process %d during cleanup: %v", pid, err)
		}
	})
}

func numberOption(value any) int {
	if number, ok := value.(int); ok {
		return number
	}

	return 0
}

type streamHarness struct {
	t               *testing.T
	guest           *Guest
	client          *http.Client
	events          string
	cancel          context.CancelFunc
	runDone         chan error
	dir             string
	once            bool
	allowGuestError bool
}

func (harness *streamHarness) stop() {
	harness.t.Helper()

	if harness.once {
		return
	}

	harness.once = true

	if err := harness.guest.Err(); err != nil && !harness.allowGuestError {
		harness.t.Errorf("guest failed during stream harness: %v", err)
	}

	harness.cancel()

	select {
	case err := <-harness.runDone:
		if err != nil && !errors.Is(err, context.Canceled) {
			harness.t.Errorf("core.Run failed during stream harness shutdown: %v", err)
		}
	case <-time.After(3 * time.Second):
		harness.t.Error("core.Run did not stop within three seconds")
	}

	if harness.guest.connection != nil {
		_ = harness.guest.connection.Close()
	}

	if harness.guest.waitDone != nil {
		select {
		case <-harness.guest.waitDone:
		case <-time.After(3 * time.Second):
			harness.t.Error("testguest did not exit within three seconds after host EOF")
		}
	}

	harness.client.CloseIdleConnections()

	_ = os.RemoveAll(harness.dir)
}

func waitForReady(t *testing.T, client *http.Client) {
	t.Helper()

	deadline := time.NewTimer(2 * time.Second)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		response, err := client.Get("http://unix/_mndw/ready")
		if err == nil {
			response.Body.Close()

			if response.StatusCode == http.StatusOK {
				return
			}
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatalf("host did not become ready; last request error: %v", err)
		}
	}
}

func dialStream(t *testing.T, harness *streamHarness, path string) *websocket.Conn {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://unix"+path, &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		t.Fatalf("dial %s: %v", path, err)
	}

	return connection
}

func waitGuestEvent(t *testing.T, path string, predicate func(map[string]any) bool, timeout time.Duration) map[string]any {
	t.Helper()

	var found map[string]any

	waitForGuestEvents(t, path, func(events []map[string]any) bool {
		for _, event := range events {
			if predicate(event) {
				found = event

				return true
			}
		}

		return false
	}, timeout, "expected guest event was not recorded")

	return found
}

func waitForFullPluginBudget(t *testing.T, host *core.Host) {
	t.Helper()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	timeout := time.NewTimer(2 * time.Second)

	defer timeout.Stop()

	for {
		release, accepted := host.Budget().Hold(4 << 20)

		if accepted {
			release()

			if mismatches := host.Budget().Mismatches(); mismatches != 0 {
				t.Fatalf("the plugin budget saw %d releases of bytes it did not hold", mismatches)
			}

			return
		}

		select {
		case <-ticker.C:
		case <-timeout.C:
			t.Fatal("plugin message budget was not fully released within two seconds")
		}
	}
}

func waitForGuestEvents(t *testing.T, path string, predicate func([]map[string]any) bool, timeout time.Duration, failure string) {
	t.Helper()

	deadline := time.NewTimer(timeout)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		if predicate(readGuestEvents(t, path)) {
			return
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatalf("%s; guest events: %#v", failure, readGuestEvents(t, path))
		}
	}
}

func assertNoGuestEventDuring(t *testing.T, path string, predicate func(map[string]any) bool, duration time.Duration, failure string) {
	t.Helper()

	deadline := time.NewTimer(duration)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		for _, event := range readGuestEvents(t, path) {
			if predicate(event) {
				t.Fatal(failure)
			}
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			return
		}
	}
}

func assertNoAdditionalGuestEventDuring(t *testing.T, path string, predicate func(map[string]any) bool, duration time.Duration, failure string) {
	t.Helper()

	initial := countGuestEvents(readGuestEvents(t, path), predicate)
	deadline := time.NewTimer(duration)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		if count := countGuestEvents(readGuestEvents(t, path), predicate); count > initial {
			t.Fatalf("%s: matching event count grew from %d to %d", failure, initial, count)
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			return
		}
	}
}

func waitForCounterAtLeast(t *testing.T, path string, minimum int, timeout time.Duration) {
	t.Helper()

	deadline := time.NewTimer(timeout)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		if readCounter(t, path) >= minimum {
			return
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatalf("counter in %s did not reach %d", path, minimum)
		}
	}
}

func waitForCounterStable(t *testing.T, path string, quietPeriod, timeout time.Duration) int {
	t.Helper()

	deadline := time.NewTimer(timeout)

	defer deadline.Stop()

	ticker := time.NewTicker(10 * time.Millisecond)

	defer ticker.Stop()

	last := readCounter(t, path)
	stableSince := time.Now()

	for {
		select {
		case <-ticker.C:
			current := readCounter(t, path)

			if current != last {
				last = current
				stableSince = time.Now()
			} else if time.Since(stableSince) >= quietPeriod {
				return current
			}
		case <-deadline.C:
			t.Fatalf("child output counter did not settle within %s", timeout)
		}
	}
}

func waitForGuestFailure(t *testing.T, guest *Guest, timeout time.Duration) error {
	t.Helper()

	deadline := time.NewTimer(timeout)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		if err := guest.Err(); err != nil {
			return err
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatal("guest did not report the expected protocol error")
		}
	}
}

func assertCounterStableDuring(t *testing.T, path string, duration time.Duration, maximum int, failure string) {
	t.Helper()

	start := readCounter(t, path)

	if start >= maximum {
		t.Fatalf("counter reached %d before the blocked interval", start)
	}

	deadline := time.NewTimer(duration)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		current := readCounter(t, path)

		if current != start || current >= maximum {
			t.Fatalf("%s: counter changed from %d to %d", failure, start, current)
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			return
		}
	}
}

func readCounter(t *testing.T, path string) int {
	t.Helper()

	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return 0
	}

	if err != nil {
		t.Fatal(err)
	}

	value, err := strconv.Atoi(string(data))
	if err != nil {
		t.Fatalf("read counter %s: %v", path, err)
	}

	return value
}

func readGuestEvents(t *testing.T, path string) []map[string]any {
	t.Helper()

	content, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		t.Fatal(err)
	}

	var events []map[string]any
	lines := strings.Split(string(content), "\n")

	if len(content) > 0 && content[len(content)-1] != '\n' {
		lines = lines[:len(lines)-1]
	}

	for _, line := range lines {
		if line == "" {
			continue
		}

		var event map[string]any

		if err := json.Unmarshal([]byte(line), &event); err != nil {
			t.Fatalf("decode testguest event %q: %v", line, err)
		}

		events = append(events, event)
	}

	return events
}

func hasGuestEvent(events []map[string]any, predicate func(map[string]any) bool) bool {
	return countGuestEvents(events, predicate) > 0
}

func countGuestEvents(events []map[string]any, predicate func(map[string]any) bool) int {
	count := 0

	for _, event := range events {
		if predicate(event) {
			count++
		}
	}

	return count
}

func eventString(event map[string]any, key string) string {
	value, _ := event[key].(string)

	return value
}

func eventInt(event map[string]any, key string) int64 {
	value, _ := event[key].(float64)

	return int64(value)
}

func containsFile(path string) bool {
	_, err := os.Stat(path)

	return err == nil
}

func processGone(pid int, timeout time.Duration) bool {
	deadline := time.NewTimer(timeout)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		if err := syscall.Kill(pid, 0); errors.Is(err, syscall.ESRCH) {
			return true
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			return false
		}
	}
}
