//go:build unix

package guest

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndw.local/contracts/manifest"
)

// A browser message stays charged from its read until the guest's credit for it returns, so a guest
// call that arrives meanwhile is measured against the same 4 MiB as the message. A call carries at most
// 1 MiB, so the message is 3.5 MiB: together they pass 4 MiB, apart each fits.
func TestPluginHoldsAtMostOneBudget(t *testing.T) {
	const (
		size     = 3<<20 + 512<<10
		callSize = 1 << 20
	)

	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageBytes": 4<<20 - messageOverhead}},
		"window":      uint64(size), "noCredit": true,
		"callPayloadAfterData": 1, "callPayloadBytes": callSize,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageBinary, []byte(strings.Repeat("x", size))); err != nil {
		t.Fatalf("browser message write: %v", err)
	}

	result := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "call.result"
	}, 5*time.Second)

	if eventString(result, "code") != "busy" {
		t.Fatalf("1 MiB guest call beside an uncredited 3.5 MiB browser message = %#v, want err/busy", result)
	}
}

// Calls, browser messages and process lines are charged to one counter. A 3 MiB message and a
// 1 MiB line fill it, so the next line is dropped and counted and a call finds no room. The process
// stays alive for a second after its lines, because a stream that ends gives its held bytes back.
func TestOneBudgetAcrossCallsMessagesAndLines(t *testing.T) {
	const (
		messageSize = 3 << 20
		lineBytes   = 1<<20 - 128 // costs 1 MiB - 64: with the message and its 64 bytes, exactly 4 MiB
	)

	flag := filepath.Join(t.TempDir(), "emit-lines")
	command := fmt.Sprintf("until [ -f %s ]; do sleep 0.02; done; for n in 1 2; do head -c %d /dev/zero | tr '\\0' x; echo; done; sleep 1", flag, lineBytes)
	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageBytes": 4<<20 - messageOverhead}},
		"window":      uint64(messageSize), "noCredit": true,
		"startProcess": true, "processCommand": command, "processMaxLineBytes": 1 << 20, "processWindow": uint64(4 << 20),
		"callPayloadAfterData": 2, "callPayloadBytes": 1 << 20,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})

	// The test guest reads the next frame as the answer to process.start, so the browser must not dial
	// before that answer is in: a ws.open call that arrives first ends the guest.
	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "process.start"
	}, 5*time.Second)

	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageBinary, []byte(strings.Repeat("m", messageSize))); err != nil {
		t.Fatalf("browser message write: %v", err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame" && eventInt(event, "size") == messageSize
	}, 5*time.Second)

	if err := os.WriteFile(flag, []byte("go"), 0o600); err != nil {
		t.Fatal(err)
	}

	result := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "call.result"
	}, 5*time.Second)

	if eventString(result, "code") != "busy" {
		t.Fatalf("1 MiB guest call with the budget full = %#v, want err/busy", result)
	}

	closed := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close" && eventString(event, "reason") == "exit"
	}, 10*time.Second)

	if eventInt(closed, "dropped") != 1 {
		t.Fatalf("process close = %#v, want one line dropped because the budget holds the message and the first line", closed)
	}

	lines := countGuestEvents(readGuestEvents(t, harness.events), func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame" && eventInt(event, "size") == lineBytes
	})

	if lines != 1 {
		t.Fatalf("process lines delivered = %d, want 1", lines)
	}
}

// A browser burst the SDK used to refuse for its own reassembly budget is now refused by the host:
// the fifth 1 MiB message closes only its connection with 1013 and never reaches the guest.
func TestHostRefusesWhatTheSdkUsedTo(t *testing.T) {
	const size = 1<<20 - 64 // held for 1 MiB with its 64 bytes: four fill the budget

	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageBytes": size}},
		"window":      uint64(size), "noCredit": true,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connections := make([]*websocket.Conn, 0, 5)

	defer func() {
		for _, connection := range connections {
			connection.CloseNow()
		}
	}()

	for index := range 5 {
		connections = append(connections, dialStream(t, harness, "/ws"))

		writeCtx, cancelWrite := context.WithTimeout(context.Background(), 10*time.Second)
		err := connections[index].Write(writeCtx, websocket.MessageBinary, []byte(strings.Repeat("b", size)))

		cancelWrite()

		if err != nil {
			t.Fatalf("browser message %d write: %v", index+1, err)
		}

		if index == 4 {
			break
		}

		waitForGuestEvents(t, harness.events, func(events []map[string]any) bool {
			return countGuestEvents(events, func(event map[string]any) bool {
				return eventString(event, "type") == "data.frame"
			}) == index+1
		}, 5*time.Second, "browser message did not reach the guest")
	}

	readCtx, cancelRead := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancelRead()

	_, _, readErr := connections[4].Read(readCtx)

	if websocket.CloseStatus(readErr) != websocket.StatusTryAgainLater {
		t.Fatalf("fifth browser connection close = %d, error %v; want 1013", websocket.CloseStatus(readErr), readErr)
	}

	frames := countGuestEvents(readGuestEvents(t, harness.events), func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame"
	})

	if frames != 4 {
		t.Fatalf("messages that reached the guest = %d, want 4 (the fifth was refused by the host)", frames)
	}
}

// Held bytes go back when the guest's credit returns, and when the stream ends without credit.
func TestHeldBytesGoBackOnCreditOrStreamEnd(t *testing.T) {
	const size = 3 << 20

	// The window is above the message so that the host goes on reading the browser and sees it leave.
	for _, test := range []struct {
		name   string
		credit bool
	}{{"credit returns", true}, {"stream ends", false}} {
		t.Run(test.name, func(t *testing.T) {
			harness := startStreamHarness(t, map[string]any{
				"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageBytes": 4<<20 - messageOverhead}},
				"window":      uint64(4 << 20), "noCredit": !test.credit,
			}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
			connection := dialStream(t, harness, "/ws")

			defer connection.CloseNow()

			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

			defer cancel()

			if err := connection.Write(ctx, websocket.MessageBinary, []byte(strings.Repeat("x", size))); err != nil {
				t.Fatalf("browser message write: %v", err)
			}

			waitGuestEvent(t, harness.events, func(event map[string]any) bool {
				return eventString(event, "type") == "data.frame"
			}, 5*time.Second)

			if !test.credit {
				if err := connection.Close(websocket.StatusNormalClosure, "done"); err != nil {
					t.Fatalf("browser close: %v", err)
				}
			}

			waitForFullPluginBudget(t, harness.guest.host)
		})
	}
}

// An HTTP body sent to the guest counts against the budget until the guest answers: with a 3.5 MiB
// browser message held, a 1 MiB POST finds no room and the browser gets 503. After the message's
// credit returns, the same POST reaches the guest.
func TestHostCallBodyCountsAgainstBudget(t *testing.T) {
	const (
		messageSize = 3<<20 + 512<<10
		bodySize    = 1 << 20
	)

	releaseFile := filepath.Join(t.TempDir(), "credit-now")
	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{
			"socket": map[string]any{"maxMessageBytes": 4<<20 - messageOverhead},
			"upload": map[string]any{"maxBodyBytes": bodySize},
		},
		"window": uint64(messageSize), "noCredit": true, "creditOnRelease": true, "releaseFile": releaseFile,
	}, []manifest.BackendRoute{
		{ID: "socket", Transport: "websocket", Path: "/ws"},
		{ID: "upload", Transport: "http", Method: http.MethodPost, Path: "/upload"},
	})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageBinary, []byte(strings.Repeat("x", messageSize))); err != nil {
		t.Fatalf("browser message write: %v", err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame"
	}, 5*time.Second)

	post := func() int {
		response, err := harness.client.Post("http://unix/upload", "application/octet-stream", strings.NewReader(strings.Repeat("u", bodySize)))
		if err != nil {
			t.Fatal(err)
		}

		response.Body.Close()

		return response.StatusCode
	}

	if status := post(); status != http.StatusServiceUnavailable {
		t.Fatalf("1 MiB POST beside an uncredited 3.5 MiB browser message = %d, want 503", status)
	}

	if err := os.WriteFile(releaseFile, []byte("credit"), 0o600); err != nil {
		t.Fatal(err)
	}

	waitForFullPluginBudget(t, harness.guest.host)

	if status := post(); status != http.StatusOK {
		t.Fatalf("the same POST after the credit returned = %d, want 200", status)
	}

	waitForFullPluginBudget(t, harness.guest.host)
}

// The body's charge ends once, when its call ends: by the browser's cancel or by the guest's death.
func TestHostCallBodyIsReleasedWhenTheCallEnds(t *testing.T) {
	const bodySize = 1 << 20

	for _, test := range []struct {
		name string
		end  func(harness *streamHarness, cancel context.CancelFunc)
	}{
		{"browser cancels", func(_ *streamHarness, cancel context.CancelFunc) { cancel() }},
		{"guest dies", func(harness *streamHarness, _ context.CancelFunc) {
			harness.allowGuestError = true

			_ = harness.guest.command.Process.Kill()
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			harness := startStreamHarness(t, map[string]any{
				"holdHttpReply": true,
				"readyRoutes":   map[string]any{"upload": map[string]any{"maxBodyBytes": bodySize}},
			}, []manifest.BackendRoute{{ID: "upload", Transport: "http", Method: http.MethodPost, Path: "/upload"}})
			ctx, cancel := context.WithCancel(context.Background())

			defer cancel()

			go func() {
				request, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://unix/upload", strings.NewReader(strings.Repeat("u", bodySize)))
				if err != nil {
					return
				}

				if response, err := harness.client.Do(request); err == nil {
					response.Body.Close()
				}
			}()

			waitGuestEvent(t, harness.events, func(event map[string]any) bool {
				return eventString(event, "type") == "http.request"
			}, 5*time.Second)

			if used := harness.guest.budget.Used(); used != bodySize {
				t.Fatalf("budget held while the guest has not answered = %d, want %d", used, bodySize)
			}

			test.end(harness, cancel)

			waitForFullPluginBudget(t, harness.guest.host)

			time.Sleep(50 * time.Millisecond)

			if used := harness.guest.budget.Used(); used != 0 {
				t.Fatalf("budget after the call ended = %d, want 0", used)
			}
		})
	}
}

// A credit releases only what its stream holds. Bytes-mode output is never charged, so its credit must
// leave the bytes that a held browser message still keeps charged.
func TestBytesModeCreditDoesNotReleaseOtherHolders(t *testing.T) {
	const size = 1 << 20

	flag := filepath.Join(t.TempDir(), "emit-bytes")
	command := fmt.Sprintf("until [ -f %s ]; do sleep 0.02; done; printf hello; sleep 1", flag)
	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageBytes": size}},
		"window":      uint64(size), "noCredit": true,
		"traceroute":   true, // credits the process stream only; the browser message stays uncredited
		"startProcess": true, "processCommand": command, "processStdout": "bytes",
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})

	// The test guest reads the next frame as the answer to process.start, so the browser must not dial
	// before that answer is in: a ws.open call that arrives first ends the guest.
	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "process.start"
	}, 5*time.Second)

	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageBinary, []byte(strings.Repeat("m", size))); err != nil {
		t.Fatalf("browser message write: %v", err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame" && eventInt(event, "size") == size
	}, 5*time.Second)

	if err := os.WriteFile(flag, []byte("go"), 0o600); err != nil {
		t.Fatal(err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "credit.sent" && eventInt(event, "bytes") == int64(len("hello")+messageOverhead)
	}, 5*time.Second)

	for range 20 {
		if used := harness.guest.budget.Used(); used != size+messageOverhead {
			t.Fatalf("budget after the bytes-mode credit = %d, want the browser message's %d", used, size+messageOverhead)
		}

		time.Sleep(10 * time.Millisecond)
	}
}

// The host's counters block shows how full the plugin's budget is, even when the budget is so full that the
// guest's own diagnostics answer is refused and the plugin block comes back empty.
func TestDiagnosticsShowBudgetUseWhileTheBudgetIsFull(t *testing.T) {
	const size = 4<<20 - messageOverhead // held for exactly the 4 MiB limit

	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{"socket": map[string]any{"maxMessageBytes": size}},
		"window":      uint64(size), "noCredit": true,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws"}})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageBinary, []byte(strings.Repeat("m", size))); err != nil {
		t.Fatalf("browser message write: %v", err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame"
	}, 5*time.Second)

	response, err := harness.client.Get("http://unix/_mndw/diagnostics")
	if err != nil {
		t.Fatal(err)
	}

	defer response.Body.Close()

	var diagnostics struct {
		Counters struct {
			Used  *int64 `json:"budget_used_bytes"`
			Limit *int64 `json:"budget_limit_bytes"`
		} `json:"counters"`
	}

	if err := json.NewDecoder(response.Body).Decode(&diagnostics); err != nil {
		t.Fatal(err)
	}

	if diagnostics.Counters.Used == nil || *diagnostics.Counters.Used != 4<<20 ||
		diagnostics.Counters.Limit == nil || *diagnostics.Counters.Limit != 4<<20 {
		t.Fatalf("budget_used_bytes = %v, budget_limit_bytes = %v with the budget full; want %d and %d",
			diagnostics.Counters.Used, diagnostics.Counters.Limit, 4<<20, 4<<20)
	}
}

// The body's charge ends when the guest's answer arrives, before the answer itself is reserved. With a
// 3.5 MiB message held, a 512 KiB POST fills the budget exactly; the 2-byte answer must still fit, so the
// browser gets the 200 for work the guest did.
func TestHostCallBodyIsReleasedBeforeItsAnswerIsReserved(t *testing.T) {
	const (
		messageSize = 3<<20 + 512<<10 - messageOverhead // held for 3.5 MiB with its 64 bytes
		bodySize    = 512 << 10
	)

	harness := startStreamHarness(t, map[string]any{
		"readyRoutes": map[string]any{
			"socket": map[string]any{"maxMessageBytes": 4<<20 - messageOverhead},
			"upload": map[string]any{"maxBodyBytes": bodySize},
		},
		"window": uint64(messageSize), "noCredit": true, "replyBody": "ok",
	}, []manifest.BackendRoute{
		{ID: "socket", Transport: "websocket", Path: "/ws"},
		{ID: "upload", Transport: "http", Method: http.MethodPost, Path: "/upload"},
	})
	connection := dialStream(t, harness, "/ws")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageBinary, []byte(strings.Repeat("x", messageSize))); err != nil {
		t.Fatalf("browser message write: %v", err)
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame"
	}, 5*time.Second)

	response, err := harness.client.Post("http://unix/upload", "application/octet-stream", strings.NewReader(strings.Repeat("u", bodySize)))
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	handled := hasGuestEvent(readGuestEvents(t, harness.events), func(event map[string]any) bool {
		return eventString(event, "type") == "http.request"
	})

	if response.StatusCode != http.StatusOK || !handled {
		t.Fatalf("512 KiB POST that fit, answered with 2 bytes = %d (guest handled it: %v); want 200", response.StatusCode, handled)
	}
}
