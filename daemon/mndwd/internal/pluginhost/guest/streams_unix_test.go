//go:build unix

package guest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndw.local/contracts/manifest"
	"mndwd/internal/pluginhost/core"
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
		return eventString(event, "type") == "data.piece" && eventString(event, "data") == "aaaaaa"
	}, time.Second)
	assertNoGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.piece" && eventString(event, "data") != "aaaaaa"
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

	waitGuestEvent(t, harness.events, func(event map[string]any) bool { return eventString(event, "type") == "data.piece" }, 2*time.Second)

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

func TestCallReassemblyUsesTheSharedPluginBudget(t *testing.T) {
	releaseFile := filepath.Join(t.TempDir(), "send-call")
	harness := startStreamHarness(t, map[string]any{
		"callPayload": true, "callPayloadReleaseFile": releaseFile,
	}, nil)
	releaseBudget, accepted := harness.guest.host.HoldOutboundBytes(4 << 20)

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
		t.Fatalf("call reassembly result = %#v, want busy while the shared budget is full", result)
	}
}

func TestCaptureReservesOutputBudgetBeforeRunning(t *testing.T) {
	releaseFile := filepath.Join(t.TempDir(), "run-capture")
	harness := startStreamHarness(t, map[string]any{
		"processCapture": true, "captureCommand": "printf output", "captureReleaseFile": releaseFile,
	}, nil)
	releaseBudget, accepted := harness.guest.host.HoldOutboundBytes(4 << 20)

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

func TestLargeMessageWithSmallWindow(t *testing.T) {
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

	events := readGuestEvents(t, harness.events)
	var pieces []map[string]any

	for _, event := range events {
		if eventString(event, "type") == "data.piece" {
			pieces = append(pieces, event)
		}
	}

	if len(pieces) != 2 || eventInt(pieces[0], "declaredSize") != 5 || eventInt(pieces[0], "size") != 3 || eventInt(pieces[1], "size") != 2 {
		t.Fatalf("small-window pieces = %#v, want sizes 3 and 2 with declared size 5", pieces)
	}
}

func TestFiveLargeMessagesOverBudgetClose1013(t *testing.T) {
	dir := t.TempDir()
	startFile := filepath.Join(dir, "start-large-send")
	harness := startStreamHarness(t, map[string]any{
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
		"startProcessOnWs": true, "processCommand": "printf '  1  192.168.1.1  0.412 ms\\n'; exec sleep 30",
		"traceroute": true,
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
		t.Fatalf("short traceroute transcript unexpectedly received a host credit: %#v", readGuestEvents(t, harness.events))
	}
}

func startStreamHarness(t *testing.T, behavior map[string]any, routes []manifest.BackendRoute) *streamHarness {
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
	guest := New(Config{Path: testGuestBinary, Args: []string{scriptPath}, PluginID: "test.plugin", Routes: routes})
	runContext, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	acceptTimeout := time.Duration(numberOption(behavior["acceptTimeoutMs"])) * time.Millisecond

	go func() {
		runDone <- core.Run(runContext, core.Config{
			SocketPath: socketPath, PluginID: "test.plugin", ProtocolVersion: 1, PluginScope: core.NewScope(),
			AcceptTimeout: acceptTimeout, ProcessPermit: func(string) error { return nil }, ProcessStopGrace: 20 * time.Millisecond, PipeIdleLimit: 80 * time.Millisecond,
		}, guest)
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
		release, accepted := host.HoldOutboundBytes(4 << 20)

		if accepted {
			release()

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
