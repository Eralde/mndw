//go:build unix

package guest

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/pluginhost/core"
)

func TestNativeGuestWebSocketBudgetRefusalIsReportedInDiagnostics(t *testing.T) {
	const messageCount = 3
	const messageBytes = 1 << 20

	startFile := filepath.Join(t.TempDir(), "start-large-send")
	harness := startStreamHarness(t, map[string]any{
		"sendLargeOnWs": true, "largeMessageBytes": messageBytes, "largeSendCount": messageCount + 1, "releaseLargeFile": startFile,
	}, []manifest.BackendRoute{{ID: "socket", Transport: "websocket", Path: "/ws", MaxMessageBytes: messageBytes}})
	connections := make([]*websocket.Conn, 0, messageCount+1)

	defer func() {
		for _, connection := range connections {
			connection.CloseNow()
		}
	}()

	for range messageCount + 1 {
		connections = append(connections, dialStream(t, harness, "/ws"))
	}

	if err := os.WriteFile(startFile, []byte("send"), 0o600); err != nil {
		t.Fatal(err)
	}

	readCtx, cancelRead := context.WithTimeout(context.Background(), 5*time.Second)

	defer cancelRead()

	_, _, readErr := connections[messageCount].Read(readCtx)

	if websocket.CloseStatus(readErr) != websocket.StatusTryAgainLater {
		t.Fatalf("fourth browser connection close = %d, error %v; want 1013", websocket.CloseStatus(readErr), readErr)
	}

	for index := 0; index < messageCount; index++ {
		connections[index].SetReadLimit(messageBytes)

		kind, data, err := connections[index].Read(readCtx)
		if err != nil || kind != websocket.MessageText || len(data) != messageBytes {
			t.Fatalf("browser message %d = kind %d, %d bytes, error %v; want %d-byte text message", index, kind, len(data), err, messageBytes)
		}
	}

	diagnostics := readNativeGuestDiagnostics(t, harness)

	if got := diagnostics.Counters["websocket_1013_budget"]; got != 1 {
		t.Fatalf("websocket_1013_budget = %d, want 1", got)
	}

	if got := diagnostics.Counters["budget_refused_answers"]; got != 0 {
		t.Fatalf("budget_refused_answers = %d, want 0", got)
	}
}

func TestNativeGuestRefusedHTTPAnswerIsReportedInDiagnostics(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{"replyBodyBytes": 1 << 20}, []manifest.BackendRoute{
		{ID: "budget", Transport: "http", Method: http.MethodGet, Path: "/budget"},
	})
	releaseBudget, accepted := harness.guest.host.Budget().Hold(maxHeldBytes)

	if !accepted {
		t.Fatal("could not reserve the outbound budget for the test")
	}

	defer releaseBudget()

	response, err := harness.client.Get("http://unix/budget")
	if err != nil {
		t.Fatal(err)
	}

	body, readErr := io.ReadAll(response.Body)
	closeErr := response.Body.Close()

	if readErr != nil || closeErr != nil {
		t.Fatalf("read refused HTTP answer: read=%v close=%v", readErr, closeErr)
	}

	if response.StatusCode != http.StatusServiceUnavailable || len(body) == 0 {
		t.Fatalf("budget-refused native guest HTTP answer = %d with %d body bytes, want 503", response.StatusCode, len(body))
	}

	releaseBudget()

	diagnostics := readNativeGuestDiagnostics(t, harness)

	if got := diagnostics.Counters["budget_refused_answers"]; got != 1 {
		t.Fatalf("budget_refused_answers = %d, want 1", got)
	}

	if got := diagnostics.Counters["websocket_1013_budget"]; got != 0 {
		t.Fatalf("websocket_1013_budget = %d, want 0", got)
	}
}
func TestNativeGuestRefusedWebSocketAnswerIsReportedInDiagnostics(t *testing.T) {
	const messageCount = 3
	const messageBytes = 1 << 20

	startFile := filepath.Join(t.TempDir(), "start-large-send")
	harness := startStreamHarness(t, map[string]any{
		"sendLargeOnWs": true, "largeMessageBytes": messageBytes, "largeSendCount": messageCount,
		"largeSendRoute": "large", "releaseLargeFile": startFile,
		"wsOpenResponseBytes": 1 << 20, "wsOpenResponseRoute": "budget",
	}, []manifest.BackendRoute{
		{ID: "large", Transport: "websocket", Path: "/large", MaxMessageBytes: messageBytes},
		{ID: "budget", Transport: "websocket", Path: "/budget"},
	})
	connections := make([]*websocket.Conn, 0, messageCount)

	defer func() {
		for _, connection := range connections {
			connection.CloseNow()
		}
	}()

	for range messageCount {
		connections = append(connections, dialStream(t, harness, "/large"))
	}

	if err := os.WriteFile(startFile, []byte("send"), 0o600); err != nil {
		t.Fatal(err)
	}

	waitForGuestEvents(t, harness.events, func(events []map[string]any) bool {
		return countGuestEvents(events, func(event map[string]any) bool {
			return eventString(event, "type") == "send.large.done"
		}) == messageCount
	}, 3*time.Second, "three unread 1 MiB WebSocket messages were not sent")
	waitForNativeGuestOutboundBudgetAtLeast(t, harness, core.PluginBudgetBytes-(1<<20)+1)

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancel()

	connection, response, err := websocket.Dial(ctx, "ws://unix/budget", &websocket.DialOptions{HTTPClient: harness.client})
	if err == nil || response == nil || response.StatusCode != http.StatusServiceUnavailable {
		if connection != nil {
			connection.CloseNow()
		}

		if response != nil && response.Body != nil {
			response.Body.Close()
		}

		t.Fatalf("budget-refused native guest WebSocket answer = response %#v, error %v; want 503", response, err)
	}

	if response.Body != nil {
		response.Body.Close()
	}

	readCtx, cancelRead := context.WithTimeout(context.Background(), 5*time.Second)

	defer cancelRead()

	for index, connection := range connections {
		connection.SetReadLimit(messageBytes)

		kind, data, err := connection.Read(readCtx)
		if err != nil || kind != websocket.MessageText || len(data) != messageBytes {
			t.Fatalf("browser message %d = kind %d, %d bytes, error %v; want %d-byte text message", index, kind, len(data), err, messageBytes)
		}
	}

	diagnostics := readNativeGuestDiagnostics(t, harness)

	if got := diagnostics.Counters["budget_refused_answers"]; got != 1 {
		t.Fatalf("budget_refused_answers = %d, want 1", got)
	}

	if got := diagnostics.Counters["websocket_1013_budget"]; got != 0 {
		t.Fatalf("websocket_1013_budget = %d, want 0", got)
	}
}

func TestNativeGuestCeilingWebSocketAnswerIsNotBudgetRefusal(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{"wsOpenResponseBytes": (1 << 20) + 1}, []manifest.BackendRoute{
		{ID: "socket", Transport: "websocket", Path: "/ws"},
	})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancel()

	connection, response, err := websocket.Dial(ctx, "ws://unix/ws", &websocket.DialOptions{HTTPClient: harness.client})
	if err == nil || response == nil || response.StatusCode != http.StatusServiceUnavailable {
		if connection != nil {
			connection.CloseNow()
		}

		if response != nil && response.Body != nil {
			response.Body.Close()
		}

		t.Fatalf("ceiling-refused native guest WebSocket answer = response %#v, error %v; want 503", response, err)
	}

	if response.Body != nil {
		response.Body.Close()
	}

	diagnostics := readNativeGuestDiagnostics(t, harness)

	if got := diagnostics.Counters["budget_refused_answers"]; got != 0 {
		t.Fatalf("budget_refused_answers after ceiling refusal = %d, want 0", got)
	}
}

func waitForNativeGuestOutboundBudgetAtLeast(t *testing.T, harness *streamHarness, minimum int64) {
	t.Helper()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	timeout := time.NewTimer(3 * time.Second)

	defer timeout.Stop()

	for {
		if used := harness.guest.host.Budget().Used(); used >= minimum {
			return
		}

		select {
		case <-ticker.C:
		case <-timeout.C:
			t.Fatalf("unread WebSocket messages held less than %d plugin budget bytes", minimum)
		}
	}
}

func readNativeGuestDiagnostics(t *testing.T, harness *streamHarness) struct {
	Counters map[string]uint64 `json:"counters"`
	Plugin   map[string]string `json:"plugin"`
} {
	t.Helper()

	response, err := harness.client.Get("http://unix/_mndw/diagnostics")
	if err != nil {
		t.Fatalf("GET native guest diagnostics: %v", err)
	}

	defer response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("native guest diagnostics status = %d, want 200", response.StatusCode)
	}

	var diagnostics struct {
		Counters map[string]uint64 `json:"counters"`
		Plugin   map[string]string `json:"plugin"`
	}

	if err := json.NewDecoder(response.Body).Decode(&diagnostics); err != nil {
		t.Fatalf("decode native guest diagnostics: %v", err)
	}

	if diagnostics.Plugin["guest"] != "ready" {
		t.Fatalf("native guest diagnostics plugin = %#v, want guest=ready", diagnostics.Plugin)
	}

	for _, name := range []string{"websocket_1013_budget", "budget_refused_answers"} {
		if _, ok := diagnostics.Counters[name]; !ok {
			t.Fatalf("native guest diagnostics omitted %q: %#v", name, diagnostics.Counters)
		}
	}

	return diagnostics
}
