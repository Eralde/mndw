package core

import (
	"context"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func dialUnixWebSocket(t *testing.T, client *http.Client, path string) *websocket.Conn {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://unix"+path, &websocket.DialOptions{HTTPClient: client})
	if err != nil {
		t.Fatal(err)
	}

	return connection
}

func TestWebSocketReceiveIsPullAndPeerCloseStalesHandle(t *testing.T) {
	opened := make(chan Handle, 1)
	messageArrived := make(chan Event, 1)
	closed := make(chan Event, 1)
	staleSend := make(chan bool, 1)
	var socketHandle Handle
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		if err := host.SocketRoute("/echo", 1, 128); err != nil {
			return err
		}

		return host.Route(http.MethodGet, "/receive", 2)
	}
	guest.opened = func(route int, socket Handle) {
		if route != 1 {
			t.Errorf("opened route = %d, want 1", route)
		}

		socketHandle = socket
		opened <- socket
	}
	guest.request = func(_ int, handle Handle) {
		if !guest.host.Receive(socketHandle) {
			t.Error("Receive returned false for a live socket")
		}

		guest.host.Respond(handle, Response{Status: http.StatusOK})
	}
	guest.event = func(event Event) {
		switch event.Kind {
		case EventSocketMessage:
			messageArrived <- event

			if !guest.host.Send(event.Handle, event.MessageType, event.Data) {
				t.Error("Send returned false for a live socket")
			}

			guest.host.Receive(event.Handle)
		case EventSocketClosed:
			closed <- event
			staleSend <- guest.host.Send(event.Handle, websocket.MessageText, []byte("late"))
		}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	connection := dialUnixWebSocket(t, client, "/echo")

	defer connection.CloseNow()

	<-opened

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageText, []byte("hello")); err != nil {
		t.Fatal(err)
	}

	select {
	case event := <-messageArrived:
		t.Fatalf("message arrived before Receive: %#v", event)
	case <-time.After(25 * time.Millisecond):
	}

	response, err := client.Get("http://unix/receive")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	kind, data, err := connection.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}

	if kind != websocket.MessageText || string(data) != "hello" {
		t.Fatalf("echo = %v %q", kind, data)
	}

	if err := connection.Close(websocket.StatusNormalClosure, "done"); err != nil {
		t.Fatal(err)
	}

	select {
	case event := <-closed:
		if event.Kind != EventSocketClosed {
			t.Fatalf("close event = %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("peer close event did not arrive")
	}

	if <-staleSend {
		t.Fatal("Send on a closed handle returned true")
	}
}

func TestWebSocketMessageLimitClosesWith1009(t *testing.T) {
	closed := make(chan Event, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error { return host.SocketRoute("/limited", 1, 4) }
	guest.opened = func(_ int, socket Handle) { guest.host.Receive(socket) }
	guest.event = func(event Event) {
		if event.Kind == EventSocketClosed {
			closed <- event
		}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	connection := dialUnixWebSocket(t, client, "/limited")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageText, []byte("12345")); err != nil {
		t.Fatal(err)
	}

	_, _, err := connection.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusMessageTooBig {
		t.Fatalf("client close status = %d, error = %v, want 1009", websocket.CloseStatus(err), err)
	}

	select {
	case event := <-closed:
		if event.CloseCode != int(websocket.StatusMessageTooBig) {
			t.Fatalf("host close code = %d, want 1009", event.CloseCode)
		}
	case <-time.After(time.Second):
		t.Fatal("oversized message did not close the guest socket")
	}
}

func TestWebSocketCloseDrainsQueuedMessages(t *testing.T) {
	const messageCount = 64
	const messageSize = 32 << 10
	closeAccepted := make(chan bool, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error { return host.SocketRoute("/close", 1, messageSize) }
	guest.opened = func(_ int, socket Handle) {
		accepted := true

		for index := 0; index < messageCount; index++ {
			data := make([]byte, messageSize)

			copy(data, fmt.Sprintf("msg-%02d", index))

			if !guest.host.Send(socket, websocket.MessageText, data) {
				accepted = false
			}
		}

		closeAccepted <- accepted && guest.host.CloseSocket(socket, int(websocket.StatusNormalClosure), "done")
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	connection := dialUnixWebSocket(t, client, "/close")

	defer connection.CloseNow()

	if !<-closeAccepted {
		t.Fatal("Send or CloseSocket rejected a live socket")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)

	defer cancel()

	for index := 0; index < messageCount; index++ {
		kind, data, err := connection.Read(ctx)
		if err != nil {
			t.Fatalf("message %d arrived after close or failed: %v", index, err)
		}

		if kind != websocket.MessageText || len(data) != messageSize || string(data[:6]) != fmt.Sprintf("msg-%02d", index) {
			t.Fatalf("message %d = kind %d, length %d, prefix %q", index, kind, len(data), data[:min(6, len(data))])
		}
	}

	_, _, err := connection.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
		t.Fatalf("close status = %d, error = %v, want 1000 after all messages", websocket.CloseStatus(err), err)
	}
}

func TestWebSocketOpenedEventHonorsRequestTimeout(t *testing.T) {
	requestEntered := make(chan struct{})
	requestRelease := make(chan struct{})
	opened := make(chan struct{}, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		if err := host.Route(http.MethodGet, "/blocked", 1); err != nil {
			return err
		}

		return host.SocketRoute("/open", 2, 128)
	}
	guest.request = func(_ int, handle Handle) {
		close(requestEntered)
		<-requestRelease
		guest.host.Respond(handle, Response{Status: http.StatusOK})
	}
	guest.opened = func(int, Handle) { opened <- struct{}{} }
	client, stop := startTestHost(t, Config{RequestTimeout: 75 * time.Millisecond}, guest)

	defer func() {
		select {
		case <-requestRelease:
		default:
			close(requestRelease)
		}

		stop()
	}()

	blockedResponse := make(chan int, 1)

	go func() {
		response, err := client.Get("http://unix/blocked")
		if err != nil {
			blockedResponse <- 0

			return
		}

		response.Body.Close()

		blockedResponse <- response.StatusCode
	}()

	<-requestEntered

	if status := <-blockedResponse; status != http.StatusGatewayTimeout {
		t.Fatalf("blocked request status = %d, want 504", status)
	}

	connection := dialUnixWebSocket(t, client, "/open")

	defer connection.CloseNow()

	readResult := make(chan error, 1)

	go func() {
		_, _, err := connection.Read(context.Background())
		readResult <- err
	}()

	select {
	case err := <-readResult:
		if err == nil {
			t.Fatal("socket stayed open after the Opened event timed out")
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("socket-open event remained blocked beyond RequestTimeout")
	}

	select {
	case <-opened:
		t.Fatal("guest received Opened after its event send timed out")
	default:
	}
}

func TestWebSocketSendOrderAndQueueOverflow(t *testing.T) {
	t.Run("ordered queued messages", func(t *testing.T) {
		sendResults := make(chan []bool, 1)
		guest := &testGuest{}
		guest.load = func(host *Host) error { return host.SocketRoute("/queue", 1, 128) }
		guest.opened = func(_ int, socket Handle) {
			results := make([]bool, 64)

			for index := range results {
				results[index] = guest.host.Send(socket, websocket.MessageText, []byte(fmt.Sprintf("msg-%02d", index)))
			}

			sendResults <- results
		}
		client, stop := startTestHost(t, Config{}, guest)

		defer stop()

		connection := dialUnixWebSocket(t, client, "/queue")

		defer connection.CloseNow()

		results := <-sendResults
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)

		defer cancel()

		for index, accepted := range results {
			if !accepted {
				t.Fatalf("Send %d returned false", index)
			}

			kind, data, err := connection.Read(ctx)
			if err != nil {
				t.Fatal(err)
			}

			if kind != websocket.MessageText || string(data) != fmt.Sprintf("msg-%02d", index) {
				t.Fatalf("message %d = %q", index, data)
			}
		}
	})

	t.Run("full queue closes without blocking loop", func(t *testing.T) {
		sendResults := make(chan []bool, 1)
		timerFired := make(chan struct{}, 1)
		guest := &testGuest{}
		guest.load = func(host *Host) error {
			return host.SocketRoute("/overflow", 1, 128)
		}
		guest.opened = func(_ int, socket Handle) {
			guest.host.StartTimer(5*time.Millisecond, 0)

			results := make([]bool, 66)
			data := make([]byte, 1<<20)

			for index := range results {
				results[index] = guest.host.Send(socket, websocket.MessageBinary, data)
			}

			sendResults <- results
		}
		guest.event = func(event Event) {
			if event.Kind == EventTimer {
				timerFired <- struct{}{}
			}
		}
		client, stop := startTestHost(t, Config{}, guest)

		defer stop()

		connection := dialUnixWebSocket(t, client, "/overflow")

		defer connection.CloseNow()

		results := <-sendResults

		for index, accepted := range results[:len(results)-1] {
			if !accepted {
				t.Fatalf("Send %d returned false before the queue filled", index)
			}
		}

		if results[len(results)-1] {
			t.Fatal("send after 64 queued messages returned true")
		}

		select {
		case <-timerFired:
		case <-time.After(time.Second):
			t.Fatal("overflow blocked the event loop; timer event did not arrive")
		}

		ctx, cancel := context.WithTimeout(context.Background(), time.Second)

		defer cancel()

		if _, _, err := connection.Read(ctx); err == nil {
			t.Fatal("overflowed socket remained open")
		}
	})
}
