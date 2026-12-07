//go:build unix

package guest

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndw.local/contracts/manifest"
)

func countDataFrames(events []map[string]any) int {
	return countGuestEvents(events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame"
	})
}

// Every message the host sends on a stream costs its length plus 64 bytes, in the window and in the plugin
// budget, so an empty message is not free: a window of 640 bytes admits at most ten of them, and then
// the gate closes. The guest of this row returns credit only when the release file appears.
func TestEmptyBrowserMessagesCloseTheGate(t *testing.T) {
	const (
		window   = 640
		messages = 2000
	)

	releaseFile := filepath.Join(t.TempDir(), "release")
	harness := startStreamHarness(t, map[string]any{
		"window": window, "creditAllOnRelease": true, "releaseFile": releaseFile, "recordSizesOnly": true,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)

	defer cancel()

	connection.CloseRead(ctx)

	go func() {
		for range messages {
			if connection.Write(ctx, websocket.MessageText, nil) != nil {
				return
			}
		}
	}()

	// The host reads while the remainder is above zero: ten empty messages of 64 bytes fill the 640-byte window.
	// Wait for them, so that the check below starts when the gate has closed and not while they still arrive.
	waitForGuestEvents(t, harness.events, func(events []map[string]any) bool {
		return countDataFrames(events) >= window/64
	}, 5*time.Second, "the empty messages did not reach the guest")

	assertNoAdditionalGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame"
	}, 300*time.Millisecond, "empty messages were still being read")

	delivered := countDataFrames(readGuestEvents(t, harness.events))

	if delivered > window/64+1 {
		t.Fatalf("%d empty messages reached the guest with no credit, want at most window/64+1 = %d", delivered, window/64+1)
	}

	if used, want := harness.guest.host.Budget().Used(), int64(delivered*64); used != want {
		t.Fatalf("plugin budget in use = %d, want %d (64 bytes for each of the %d messages held)", used, want, delivered)
	}

	if err := os.WriteFile(releaseFile, []byte("credit"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Credit of 64 bytes per empty message reopens the gate: the rest arrive, and the budget is empty again.
	waitForGuestEvents(t, harness.events, func(events []map[string]any) bool {
		return countDataFrames(events) == messages
	}, 15*time.Second, "empty messages did not resume after the credit came back")

	waitForFullPluginBudget(t, harness.guest.host)
}

func TestEmptyProcessLinesCloseTheGate(t *testing.T) {
	const (
		window = 640
		lines  = 2000
	)

	releaseFile := filepath.Join(t.TempDir(), "release")
	harness := startStreamHarness(t, map[string]any{
		"startProcess": true, "processCommand": "i=0; while [ $i -lt 2000 ]; do echo; i=$((i+1)); done",
		"processWindow": window, "creditAllOnRelease": true, "releaseFile": releaseFile, "recordSizesOnly": true,
	}, nil)

	// The host reads while the remainder is above zero: ten empty lines of 64 bytes fill the 640-byte window.
	// Wait for them, so that the check below starts when the gate has closed and not while they still arrive.
	waitForGuestEvents(t, harness.events, func(events []map[string]any) bool {
		return countDataFrames(events) >= window/64
	}, 5*time.Second, "the empty lines did not reach the guest")

	assertNoAdditionalGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame"
	}, 300*time.Millisecond, "empty lines were still being read")

	delivered := countDataFrames(readGuestEvents(t, harness.events))

	if delivered > window/64+1 {
		t.Fatalf("%d empty lines reached the guest with no credit, want at most window/64+1 = %d", delivered, window/64+1)
	}

	if used, want := harness.guest.host.Budget().Used(), int64(delivered*64); used != want {
		t.Fatalf("plugin budget in use = %d, want %d (64 bytes for each of the %d lines held)", used, want, delivered)
	}

	if err := os.WriteFile(releaseFile, []byte("credit"), 0o600); err != nil {
		t.Fatal(err)
	}

	closed := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close"
	}, 15*time.Second)

	if eventString(closed, "reason") != "exit" || eventInt(closed, "dropped") != 0 {
		t.Fatalf("process close = %#v, want exit with no lost line", closed)
	}

	if got := countDataFrames(readGuestEvents(t, harness.events)); got != lines {
		t.Fatalf("lines delivered = %d, want all %d", got, lines)
	}

	waitForFullPluginBudget(t, harness.guest.host)
}

// The route ceiling is the budget less one message cost, 4 MiB - 64. A message of exactly that size is held for
// the whole 4 MiB budget and is delivered; when it is gone the budget is empty again.
func TestLargestBrowserMessageIsDelivered(t *testing.T) {
	const size = 4<<20 - messageOverhead

	releaseFile := filepath.Join(t.TempDir(), "release")
	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageBytes": size}},
		"window":      size, "recordSizesOnly": true, "creditAllOnRelease": true, "releaseFile": releaseFile,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)

	defer cancel()

	connection.CloseRead(ctx)

	if err := connection.Write(ctx, websocket.MessageBinary, bytes.Repeat([]byte("x"), size)); err != nil {
		t.Fatalf("browser write: %v", err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame" && eventInt(event, "size") == size
	}, 10*time.Second)

	if used := harness.guest.host.Budget().Used(); used != 4<<20 {
		t.Fatalf("plugin budget in use = %d, want the whole 4 MiB (the message and its 64 bytes)", used)
	}

	// The guest takes the message: its credit of size + 64 gives the whole 4 MiB back.
	if err := os.WriteFile(releaseFile, []byte("credit"), 0o600); err != nil {
		t.Fatal(err)
	}

	waitForFullPluginBudget(t, harness.guest.host)
}

// A message that fits the budget by its length and not with its 64 bytes is refused with 1013, and only its own
// connection is closed. The first stream holds 1 MiB and 64 bytes; the second message leaves 10 bytes short.
func TestMessageThatCannotGetItsCostIsRefusedWith1013(t *testing.T) {
	const (
		firstSize  = 1 << 20
		secondSize = 4<<20 - firstSize - messageOverhead - 10
	)

	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageBytes": 4<<20 - messageOverhead}},
		"window":      4 << 20, "noCredit": true, "recordSizesOnly": true,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)

	defer cancel()

	first := dialStream(t, harness, "/ws")

	defer first.CloseNow()

	first.CloseRead(ctx)

	if err := first.Write(ctx, websocket.MessageBinary, bytes.Repeat([]byte("a"), firstSize)); err != nil {
		t.Fatalf("first browser write: %v", err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame" && eventInt(event, "size") == firstSize
	}, 10*time.Second)

	second := dialStream(t, harness, "/ws")

	defer second.CloseNow()

	second.CloseRead(ctx)

	// This message is 3 MiB - 74 bytes. With the first message's hold of 1 MiB + 64 the total is 4 MiB - 10, so core reads
	// it in full; its own 64 bytes would take the total to 4 MiB + 54, so the guest refuses it.
	_ = second.Write(ctx, websocket.MessageBinary, bytes.Repeat([]byte("b"), secondSize))

	closed := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "code") == 1013
	}, 10*time.Second)

	if eventInt(closed, "sid") != 2 {
		t.Fatalf("1013 close = %#v, want the second stream", closed)
	}

	events := readGuestEvents(t, harness.events)

	if countDataFrames(events) != 1 {
		t.Fatalf("data frames = %d, want only the first stream's message", countDataFrames(events))
	}

	if hasGuestEvent(events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventInt(event, "sid") == 1
	}) {
		t.Fatal("the refusal closed the first stream")
	}

	if used, want := harness.guest.host.Budget().Used(), int64(firstSize+messageOverhead); used != want {
		t.Fatalf("plugin budget in use = %d, want %d (the first message's hold only)", used, want)
	}

	first.CloseNow()

	waitForFullPluginBudget(t, harness.guest.host)
}
