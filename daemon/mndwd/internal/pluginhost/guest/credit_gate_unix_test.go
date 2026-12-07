//go:build unix

package guest

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndw.local/contracts/manifest"
)

// The host reads a stream's next message from its source only while the window's remainder is above
// zero, and sends what it read at once, whole. The remainder may go below zero by that one message. Every
// message costs its length plus 64 bytes. The guest of this row never returns credit until the release
// file appears, so what it sees before is exactly what the host was willing to read and send.
func TestSourceReadWaitsForPositiveRemainder(t *testing.T) {
	releaseFile := filepath.Join(t.TempDir(), "release")
	harness := startStreamHarness(t, map[string]any{
		"startProcess": true, "processCommand": "printf 'line000001\\nline000002\\nline000003\\nline000004\\n'",
		"processWindow": 200, "creditAllOnRelease": true, "releaseFile": releaseFile,
	}, nil)

	dataFrame := func(data string) func(map[string]any) bool {
		return func(event map[string]any) bool {
			return eventString(event, "type") == "data.frame" && eventString(event, "data") == data
		}
	}

	// A 10-byte line costs 74 bytes of the 200. After two the remainder is 52, so the third is read
	// and sent whole; it takes the remainder to -22.
	waitGuestEvent(t, harness.events, dataFrame("line000001"), 2*time.Second)
	waitGuestEvent(t, harness.events, dataFrame("line000002"), 2*time.Second)
	waitGuestEvent(t, harness.events, dataFrame("line000003"), 2*time.Second)

	// The remainder is below zero: the fourth line stays in the child's pipe.
	assertNoGuestEventDuring(t, harness.events, dataFrame("line000004"), 150*time.Millisecond,
		"the host read the fourth line while the remainder was below zero")

	if used, want := harness.guest.host.Budget().Used(), int64(3*(10+64)); used != want {
		t.Fatalf("plugin budget in use = %d, want %d (three lines read, 64 bytes each over their length)", used, want)
	}

	if err := os.WriteFile(releaseFile, []byte("credit"), 0o600); err != nil {
		t.Fatal(err)
	}

	waitGuestEvent(t, harness.events, dataFrame("line000004"), 2*time.Second)

	closed := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close"
	}, 3*time.Second)

	if eventString(closed, "reason") != "exit" || eventInt(closed, "dropped") != 0 {
		t.Fatalf("process close = %#v, want exit with no lost line", closed)
	}

	var completed []string

	for _, event := range readGuestEvents(t, harness.events) {
		if eventString(event, "type") == "data.complete" {
			completed = append(completed, eventString(event, "data"))
		}
	}

	if fmt.Sprint(completed) != "[line000001 line000002 line000003 line000004]" {
		t.Fatalf("completed lines = %v, want all four, in order", completed)
	}

	waitForFullPluginBudget(t, harness.guest.host)
}

// A 1 MiB message on a 64 KiB window is read while the remainder is above zero and sent whole. It takes
// the remainder far below zero, so the next message is not read until credit returns.
func TestMessageLargerThanWindowIsSentWhole(t *testing.T) {
	const (
		firstSize = 40 << 10
		bigSize   = 1 << 20
	)

	releaseFile := filepath.Join(t.TempDir(), "release")
	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageBytes": bigSize}},
		"window":      64 << 10, "creditAllOnRelease": true, "releaseFile": releaseFile,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	writeFailed := make(chan error, 1)

	go func() {
		for _, size := range []int{firstSize, bigSize, 100} {
			if err := connection.Write(ctx, websocket.MessageBinary, bytes.Repeat([]byte("x"), size)); err != nil {
				writeFailed <- err

				return
			}
		}
	}()

	dataFrameOfSize := func(size int) func(map[string]any) bool {
		return func(event map[string]any) bool {
			return eventString(event, "type") == "data.frame" && eventInt(event, "size") == int64(size)
		}
	}

	waitGuestEvent(t, harness.events, dataFrameOfSize(firstSize), 3*time.Second)

	// The remainder is 24 KiB, so the big message is read and sent as one frame, with no credit back yet.
	waitGuestEvent(t, harness.events, dataFrameOfSize(bigSize), 3*time.Second)

	assertNoGuestEventDuring(t, harness.events, dataFrameOfSize(100), 150*time.Millisecond,
		"the host read the next message while the remainder was far below zero")

	if used, want := harness.guest.host.Budget().Used(), int64(firstSize+bigSize+2*64); used != want {
		t.Fatalf("plugin budget in use = %d, want %d (the two messages read, not the third)", used, want)
	}

	if err := os.WriteFile(releaseFile, []byte("credit"), 0o600); err != nil {
		t.Fatal(err)
	}

	waitGuestEvent(t, harness.events, dataFrameOfSize(100), 3*time.Second)

	select {
	case err := <-writeFailed:
		t.Fatalf("browser write: %v", err)
	default:
	}
}

// Eight streams whose author takes nothing: each holds at most its window plus one message, and the
// plugin budget bounds the sum. The streams that do not fit are refused with 1013.
func TestManyStuckStreamsStayWithinBudget(t *testing.T) {
	const (
		streams     = 8
		window      = 512 << 10
		messageSize = 400 << 10
	)

	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageBytes": messageSize}},
		"window":      window, "noCredit": true, "recordSizesOnly": true,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)

	defer cancel()

	for range streams {
		connection := dialStream(t, harness, "/ws")

		defer connection.CloseNow()

		// The clients only write. CloseRead reads for them, so a close the host sends is answered at once
		// and the guest's `close 1013` does not wait for the close handshake to time out.
		connection.CloseRead(ctx)

		go func() {
			for range 3 {
				if connection.Write(ctx, websocket.MessageBinary, bytes.Repeat([]byte("x"), messageSize)) != nil {
					return
				}
			}
		}()
	}

	framesOf := func(events []map[string]any) map[int64]int {
		counts := make(map[int64]int)

		for _, event := range events {
			if eventString(event, "type") == "data.frame" {
				counts[eventInt(event, "sid")]++
			}
		}

		return counts
	}

	refused := func(events []map[string]any) map[int64]bool {
		sids := make(map[int64]bool)

		for _, event := range events {
			if eventString(event, "type") == "close" && eventInt(event, "code") == 1013 {
				sids[eventInt(event, "sid")] = true
			}
		}

		return sids
	}

	// Every stream ends up either refused or holding window plus one message: two of its three messages.
	waitForGuestEvents(t, harness.events, func(events []map[string]any) bool {
		counts, closed := framesOf(events), refused(events)
		settled := 0

		for sid := int64(1); sid <= streams; sid++ {
			if closed[sid] || counts[sid] >= 2 {
				settled++
			}
		}

		return settled == streams
	}, 10*time.Second, "streams did not settle")

	assertNoAdditionalGuestEventDuring(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame"
	}, 200*time.Millisecond, "a stuck stream was read past its window plus one message")

	events := readGuestEvents(t, harness.events)
	counts, closed := framesOf(events), refused(events)

	if len(closed) == 0 {
		t.Fatalf("no stream was refused with 1013: %d messages of %d bytes cannot fit the 4 MiB budget", streams*2, messageSize)
	}

	for sid := int64(1); sid <= streams; sid++ {
		if counts[sid] > 2 {
			t.Fatalf("stream %d was sent %d messages, want at most its window plus one message (2)", sid, counts[sid])
		}

		if !closed[sid] && counts[sid] != 2 {
			t.Fatalf("stream %d was sent %d messages, want 2 (one message past its window)", sid, counts[sid])
		}
	}

	if mismatches := harness.guest.host.Budget().Mismatches(); mismatches != 0 {
		t.Fatalf("the plugin budget saw %d releases of bytes it did not hold", mismatches)
	}
}
