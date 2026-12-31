package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"

	"mndwd/internal/authz"
	"mndwd/internal/events"
)

func TestDeviceLogoutClosesTheEventSocketsOfThatSession(t *testing.T) {
	var deviceChecks atomic.Int64

	device := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		deviceChecks.Add(1)
	}))

	defer device.Close()

	verifier := authz.New(device.URL, false, slog.New(slog.DiscardHandler), authz.Options{})
	bus := events.NewBus()
	sessions := events.NewSessions()
	mux := http.NewServeMux()

	mux.Handle("GET /ws/events", verifier.Middleware(events.NewWebSocketHandler(bus, func(*http.Request) bool { return true }, events.WithSessions(sessions, authz.SessionKey))))
	mux.Handle("/auth", endSessionOnLogout(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}), verifier, sessions))

	server := httptest.NewServer(mux)

	defer server.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws"+server.URL[4:]+"/ws/events", &websocket.DialOptions{
		HTTPHeader: http.Header{"Cookie": {"session=one"}},
	})
	if err != nil {
		t.Fatal(err)
	}

	defer connection.CloseNow()

	// The hello and the replay answer follow the subscribe, so the subscription is in place once they arrive.
	for _, message := range []string{`{"type":"subscribe","topics":["net"]}`, `{"type":"replay","after":"","limit":1}`} {
		if err := connection.Write(ctx, websocket.MessageText, []byte(message)); err != nil {
			t.Fatal(err)
		}
	}

	for range 2 {
		if _, _, err := connection.Read(ctx); err != nil {
			t.Fatal(err)
		}
	}

	send := func(method, cookie string) {
		t.Helper()

		request, err := http.NewRequest(method, server.URL+"/auth", nil)
		if err != nil {
			t.Fatal(err)
		}

		request.Header.Set("Cookie", cookie)

		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}

		_ = response.Body.Close()
	}

	// Neither a plain request of this session nor another session's logout touches the socket.
	send(http.MethodGet, "session=one")
	send(http.MethodDelete, "session=two")
	bus.Publish(contractEvents.Event{
		ID:      "01J5KZ00000000000000000001",
		Ts:      time.Now().UnixMilli(),
		Topic:   "net.ip_changed",
		Source:  contractEvents.SourceInternal,
		Payload: []byte(`{}`),
	})

	if _, message, readErr := connection.Read(ctx); readErr != nil || !strings.Contains(string(message), "net.ip_changed") {
		t.Fatalf("socket before its own logout: message %s, error %v; want the event", message, readErr)
	}

	if got := deviceChecks.Load(); got != 1 {
		t.Fatalf("device checks before the logout = %d, want 1 (the upgrade, cached since)", got)
	}

	send(http.MethodDelete, "session=one")

	_, _, err = connection.Read(ctx)

	var closeErr websocket.CloseError

	if !errors.As(err, &closeErr) || closeErr.Code != events.CloseSessionEnded || closeErr.Reason != events.CloseReasonSessionEnded {
		t.Fatalf("read error = %v, want close %d %s", err, events.CloseSessionEnded, events.CloseReasonSessionEnded)
	}

	// The logged-out cookie no longer passes from the cache: the next gated request asks the device.
	probe := httptest.NewRequest(http.MethodGet, "/api/mgmt/list", nil)

	probe.Header.Set("Cookie", "session=one")

	_ = verifier.Authenticate(probe)

	if got := deviceChecks.Load(); got != 2 {
		t.Fatalf("device checks after the logout = %d, want 2", got)
	}
}
