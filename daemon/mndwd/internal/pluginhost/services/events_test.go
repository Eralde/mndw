package services

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndw.local/eventsock"
)

func TestNarrowEventTopicsUsesEveryGrantedRoot(t *testing.T) {
	capabilities := []string{"events:wan,mws,storage,plugin,daemon,net"}
	requested := []string{"wan", "mws", "storage", "plugin", "daemon", "net", "wifi"}

	topics, dropped, err := NarrowEventTopics(capabilities, requested)
	if err != nil {
		t.Fatal(err)
	}

	if !reflect.DeepEqual(topics, requested[:6]) || !reflect.DeepEqual(dropped, []string{"wifi"}) {
		t.Fatalf("topics, dropped = %v, %v; want %v, [wifi]", topics, dropped, requested[:6])
	}
}

func TestNarrowEventTopicsRejectsEmptyAndUngrantableRequests(t *testing.T) {
	if _, _, err := NarrowEventTopics([]string{"events:wan"}, nil); CodeOf(err) != CodeBadRequest {
		t.Fatalf("empty request = %v, want bad_request", err)
	}

	if _, _, err := NarrowEventTopics([]string{"events:wan"}, []string{"mws"}); CodeOf(err) != CodeNotPermitted {
		t.Fatalf("ungranted request = %v, want not_permitted", err)
	}
}

func TestEventsSubscribePreservesEventJSON(t *testing.T) {
	path := serveEventSocket(t, func(connection *websocket.Conn) {
		ctx := context.Background()
		_, message, err := connection.Read(ctx)
		if err != nil {
			t.Errorf("read subscribe: %v", err)

			return
		}

		var request struct {
			Type   string   `json:"type"`
			Topics []string `json:"topics"`
		}

		if decodeErr := json.Unmarshal(message, &request); decodeErr != nil || request.Type != "subscribe" ||
			!reflect.DeepEqual(request.Topics, []string{"wan", "mws"}) {
			t.Errorf("subscribe = %s, %v; want wan,mws", message, decodeErr)

			return
		}

		if writeErr := connection.Write(ctx, websocket.MessageText, []byte(`{"type":"hello","ringSize":1024}`)); writeErr != nil {
			t.Errorf("write hello: %v", writeErr)

			return
		}

		_, message, err = connection.Read(ctx)
		if err != nil {
			t.Errorf("read initial history: %v", err)

			return
		}

		var historyRequest struct {
			Type string `json:"type"`
			ID   int64  `json:"id"`
		}

		if err := json.Unmarshal(message, &historyRequest); err != nil || historyRequest.Type != "history" {
			t.Errorf("initial history request = %s (%v)", message, err)

			return
		}

		if err := connection.Write(ctx, websocket.MessageText, []byte(fmt.Sprintf(`{"type":"history","id":%d,"events":[]}`, historyRequest.ID))); err != nil {
			t.Errorf("write initial history: %v", err)

			return
		}

		_ = connection.Write(ctx, websocket.MessageText, []byte(`{"type":"event","event":{"id":"e1","ts":2,"topic":"wan.future","source":"internal","payload":{"up":true},"future":{"v":3}}}`))

		for {
			if _, _, err := connection.Read(ctx); err != nil {
				return
			}
		}
	})

	service := NewEvents(EventsConfig{SocketPath: path, Capabilities: []string{"events:wan,mws"}})
	subscription, topics, dropped, err := service.Subscribe(context.Background(), []string{"wan", "mws", "net"}, "")
	if err != nil {
		t.Fatal(err)
	}

	defer func() { _ = subscription.Close() }()

	if !reflect.DeepEqual(topics, []string{"wan", "mws"}) || !reflect.DeepEqual(dropped, []string{"net"}) {
		t.Fatalf("effective topics = %v, dropped = %v", topics, dropped)
	}

	resync, err := subscription.Next(context.Background())
	if err != nil || string(resync) != `{"reason":"started","type":"resync"}` {
		t.Fatalf("first item = %s, %v; want started resync", resync, err)
	}

	event, err := subscription.Next(context.Background())
	want := `{"type":"event","event":{"id":"e1","ts":2,"topic":"wan.future","source":"internal","payload":{"up":true},"future":{"v":3}}}`

	if err != nil || string(event) != want {
		t.Fatalf("event = %s, %v; want unchanged event envelope %s", event, err, want)
	}
}

func TestEventsSubscribeForwardsAfterCursor(t *testing.T) {
	path := serveEventSocket(t, func(connection *websocket.Conn) {
		ctx := context.Background()
		_, _, err := connection.Read(ctx)
		if err != nil {
			t.Errorf("read subscribe: %v", err)

			return
		}

		if writeErr := connection.Write(ctx, websocket.MessageText, []byte(`{"type":"hello","ringSize":1024}`)); writeErr != nil {
			t.Errorf("write hello: %v", writeErr)

			return
		}

		_, message, err := connection.Read(ctx)
		if err != nil {
			t.Errorf("read replay: %v", err)

			return
		}

		var request struct {
			Type  string `json:"type"`
			After string `json:"after"`
		}

		if err := json.Unmarshal(message, &request); err != nil || request.Type != "replay" || request.After != "saved-id" {
			t.Errorf("replay request = %s (%v), want saved cursor", message, err)

			return
		}

		_ = connection.Write(ctx, websocket.MessageText, []byte(`{"type":"replay","events":[{"id":"next-id","ts":7,"topic":"wan.connected","source":"test","payload":{}}],"hasMore":false}`))

		for {
			if _, _, err := connection.Read(ctx); err != nil {
				return
			}
		}
	})

	service := NewEvents(EventsConfig{SocketPath: path, Capabilities: []string{"events:wan"}})
	subscription, _, _, err := service.Subscribe(context.Background(), []string{"wan"}, "saved-id")
	if err != nil {
		t.Fatal(err)
	}

	defer func() { _ = subscription.Close() }()

	got, err := subscription.Next(context.Background())
	want := `{"type":"event","event":{"id":"next-id","ts":7,"topic":"wan.connected","source":"test","payload":{}}}`

	if err != nil || string(got) != want {
		t.Fatalf("first item after saved cursor = %s (%v), want %s", got, err, want)
	}
}

func TestEventsAllowsOnlyOneActiveSubscription(t *testing.T) {
	service := NewEvents(EventsConfig{SocketPath: "/missing/events.sock", Capabilities: []string{"events:wan"}})
	first, _, _, err := service.Subscribe(context.Background(), []string{"wan"}, "")
	if err != nil {
		t.Fatal(err)
	}

	if _, _, _, secondErr := service.Subscribe(context.Background(), []string{"wan"}, ""); CodeOf(secondErr) != CodeLimit {
		t.Fatalf("second subscription = %v, want limit", secondErr)
	}

	if closeErr := first.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}

	second, _, _, err := service.Subscribe(context.Background(), []string{"wan"}, "")
	if err != nil {
		t.Fatalf("subscribe after close = %v, want the slot released", err)
	}

	if err := second.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestEventsPermanentRefusalFreesSubscriptionSlot(t *testing.T) {
	path := serveEventSocket(t, func(connection *websocket.Conn) {
		if _, _, err := connection.Read(context.Background()); err != nil {
			t.Errorf("read subscribe: %v", err)

			return
		}

		_ = connection.Write(context.Background(), websocket.MessageText, []byte(`{"type":"error","code":"not_permitted","message":"refused"}`))
	})
	service := NewEvents(EventsConfig{SocketPath: path, Capabilities: []string{"events:wan"}})
	first, _, _, err := service.Subscribe(context.Background(), []string{"wan"}, "")
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	_, nextErr := first.Next(ctx)

	cancel()

	if !errors.Is(nextErr, eventsock.ErrTopicNotGranted) {
		_ = first.Close()

		t.Fatalf("permanently refused subscription error = %v, want not_permitted", nextErr)
	}

	if closeErr := first.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}

	second, _, _, err := service.Subscribe(context.Background(), []string{"wan"}, "")
	if err != nil {
		t.Fatalf("subscribe after permanent refusal: %v", err)
	}

	if err := second.Close(); err != nil {
		t.Fatal(err)
	}
}

func serveEventSocket(t *testing.T, serve func(*websocket.Conn)) string {
	t.Helper()

	directory, err := os.MkdirTemp("", "evs")
	if err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(directory, "e.sock")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		_ = os.RemoveAll(directory)

		t.Fatal(err)
	}

	httpServer := &http.Server{Handler: http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		connection, acceptErr := websocket.Accept(writer, request, nil)

		if acceptErr != nil {
			return
		}

		defer func() { _ = connection.CloseNow() }()

		serve(connection)
	})}

	done := make(chan struct{})

	go func() {
		defer close(done)

		_ = httpServer.Serve(listener)
	}()

	t.Cleanup(func() {
		_ = httpServer.Close()
		_ = listener.Close()

		<-done

		_ = os.RemoveAll(directory)
	})

	return path
}
