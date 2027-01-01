package eventsocket

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndw.local/eventsock"
	"mndwd/internal/events"
	"mndwd/internal/pluginhost/services"
)

type eventErrorFrame struct {
	Type    string `json:"type"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

func TestGoEventsockClientReadsRealEventSocketCodes(t *testing.T) {
	path := eventSocketTestPath(t)
	server := NewServer(path, "demo", []string{"wan"}, events.NewBus(), nil)

	if err := server.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	t.Run("not_permitted", func(t *testing.T) {
		connection, transport := dialEventSocket(t, path)

		writeEventSocketFrame(t, connection, []byte(`{"type":"subscribe","topics":["wifi"]}`))

		var wire eventErrorFrame

		if err := json.Unmarshal(readEventSocketFrame(t, connection), &wire); err != nil {
			t.Fatal(err)
		}

		if wire.Type != "error" || wire.Code != events.SocketCodeNotPermitted {
			t.Fatalf("ungranted socket answer = %#v, want not_permitted", wire)
		}

		host := services.NewEvents(services.EventsConfig{SocketPath: path, Capabilities: []string{"events:wan"}})
		_, _, _, hostErr := host.Subscribe(context.Background(), []string{"wifi"}, "")

		if got := string(services.CodeOf(hostErr)); got != wire.Code {
			t.Fatalf("not_permitted socket code = %q, hosted backend code = %q", wire.Code, got)
		}

		_ = connection.CloseNow()

		transport.CloseIdleConnections()

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)

		defer cancel()

		err := eventsock.Run(ctx, eventsock.Config{
			Socket:  path,
			Topics:  []string{"wifi"},
			OnEvent: func(context.Context, eventsock.Event) {},
		})

		if !errors.Is(err, eventsock.ErrTopicNotGranted) {
			t.Fatalf("go-eventsock refusal = %v, want ErrTopicNotGranted from not_permitted", err)
		}
	})

	t.Run("cursor_expired", func(t *testing.T) {
		connection, transport := dialEventSocket(t, path)

		writeEventSocketFrame(t, connection, []byte(`{"type":"subscribe","topics":["wan"]}`))

		if frame := readEventSocketFrame(t, connection); !strings.Contains(string(frame), `"type":"hello"`) {
			t.Fatalf("subscribe answer = %s, want hello", frame)
		}

		writeEventSocketFrame(t, connection, []byte(`{"type":"replay","after":"missing-event","limit":100}`))

		var wire eventErrorFrame

		if err := json.Unmarshal(readEventSocketFrame(t, connection), &wire); err != nil {
			t.Fatal(err)
		}

		if wire.Type != "error" || wire.Code != events.SocketCodeCursorExpired {
			t.Fatalf("expired cursor socket answer = %#v, want cursor_expired", wire)
		}

		_ = connection.CloseNow()

		transport.CloseIdleConnections()

		host := services.NewEvents(services.EventsConfig{SocketPath: path, Capabilities: []string{"events:wan"}})
		subscription, _, _, err := host.Subscribe(context.Background(), []string{"wan"}, "missing-event")
		if err != nil {
			t.Fatal(err)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		payload, err := subscription.Next(ctx)

		cancel()

		_ = subscription.Close()

		if err != nil {
			t.Fatalf("hosted backend resync answer: %v", err)
		}

		var resync struct {
			Type   string `json:"type"`
			Reason string `json:"reason"`
		}

		if err := json.Unmarshal(payload, &resync); err != nil {
			t.Fatal(err)
		}

		if resync.Type != "resync" || resync.Reason != wire.Code {
			t.Fatalf("cursor-expired socket code = %q, hosted backend resync = %#v", wire.Code, resync)
		}

		clientCtx, stopClient := context.WithTimeout(context.Background(), 5*time.Second)

		defer stopClient()

		reasons := make(chan eventsock.ResyncReason, 1)
		result := make(chan error, 1)

		go func() {
			result <- eventsock.Run(clientCtx, eventsock.Config{
				Socket:  path,
				Topics:  []string{"wan"},
				After:   "missing-event",
				OnEvent: func(context.Context, eventsock.Event) {},
				OnResync: func(_ context.Context, reason eventsock.ResyncReason) {
					reasons <- reason

					stopClient()
				},
			})
		}()

		select {
		case reason := <-reasons:
			if string(reason) != wire.Code {
				t.Fatalf("go-eventsock resync reason = %q, socket code = %q", reason, wire.Code)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("go-eventsock did not report cursor_expired from the real socket")
		}

		if err := <-result; !errors.Is(err, context.Canceled) {
			t.Fatalf("go-eventsock after resync = %v, want context cancellation", err)
		}
	})
}

func readPublishErrorCode(t *testing.T, connection *websocket.Conn, fixture string) string {
	t.Helper()

	var got eventErrorFrame

	if err := json.Unmarshal(readEventSocketFrame(t, connection), &got); err != nil {
		t.Fatal(err)
	}

	fixturePath := filepath.Join("..", "..", "..", "..", "contracts", "events", "fixtures", fixture)
	wantData, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatal(err)
	}

	var want eventErrorFrame

	if err := json.Unmarshal(wantData, &want); err != nil {
		t.Fatal(err)
	}

	if got != want {
		t.Fatalf("event socket error = %#v, want fixture %#v", got, want)
	}

	return got.Code
}
