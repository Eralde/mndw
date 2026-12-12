package core

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
	"unsafe"

	"github.com/coder/websocket"
)

var readMessageAllocationSink []byte

func TestReadMessageSmallMessageAllocations(t *testing.T) {
	const runs = 1000

	payload := []byte("small message")
	budget := NewBudget(1 << 20)
	socket := &socketConn{host: &Host{budget: budget}}
	reader := bytes.NewReader(payload)
	read := func() {
		reader.Reset(payload)

		message, charged, err := socket.readMessage(reader)
		if err != nil {
			t.Fatal(err)
		}

		if !bytes.Equal(message, payload) {
			t.Fatalf("read message = %q, want %q", message, payload)
		}

		readMessageAllocationSink = message

		if !budget.Release(charged) {
			t.Fatalf("release read charge %d failed", charged)
		}
	}

	allocationsPerMessage := testing.AllocsPerRun(runs, read)

	runtime.GC()

	var before runtime.MemStats
	var after runtime.MemStats

	runtime.ReadMemStats(&before)

	for range runs {
		read()
	}

	runtime.ReadMemStats(&after)

	bytesPerMessage := (after.TotalAlloc - before.TotalAlloc) / runs

	t.Logf("small WebSocket message allocated %d bytes and %.2f allocations per read", bytesPerMessage, allocationsPerMessage)

	if bytesPerMessage > 4<<10 {
		t.Fatalf("small WebSocket message allocated %d bytes per read, want at most %d", bytesPerMessage, 4<<10)
	}

	if allocationsPerMessage > 2 {
		t.Fatalf("small WebSocket message used %.2f allocations per read, want at most 2", allocationsPerMessage)
	}
}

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
		if err := host.SocketRoute("/echo", 1, SocketRouteOptions{MaxMessageBytes: 128}); err != nil {
			return err
		}

		return host.Route(http.MethodGet, "/receive", 2, RouteOptions{})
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

func TestAcceptHookRefusesWithStatus(t *testing.T) {
	statuses := []int{400, 401, 403, 404, 409, 429, 503, 418}

	for _, status := range statuses {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			guest := &testGuest{}
			guest.load = func(host *Host) error {
				return host.SocketRoute("/refuse", 1, SocketRouteOptions{MaxMessageBytes: 128, AcceptHook: true})
			}
			guest.opened = func(_ int, socket Handle) {
				if !guest.host.RefuseSocket(socket, status, fmt.Sprintf("refused %d", status)) {
					t.Errorf("RefuseSocket(%d) returned false", status)
				}
			}
			client, stop := startTestHost(t, Config{}, guest)

			defer stop()

			ctx, cancel := context.WithTimeout(context.Background(), time.Second)

			defer cancel()

			connection, response, err := websocket.Dial(ctx, "ws://unix/refuse", &websocket.DialOptions{HTTPClient: client})

			if connection != nil {
				connection.CloseNow()
			}

			if err == nil {
				t.Fatal("WebSocket upgrade succeeded after refusal")
			}

			if response == nil {
				t.Fatalf("refusal response is nil: %v", err)
			}

			body, readErr := io.ReadAll(response.Body)

			response.Body.Close()

			want := status

			if status == 418 {
				want = http.StatusServiceUnavailable
			}

			if response.StatusCode != want {
				t.Fatalf("refusal status = %d, want %d", response.StatusCode, want)
			}

			if got := response.Header.Get("Content-Type"); got != "application/json" {
				t.Fatalf("refusal Content-Type = %q, want application/json", got)
			}

			var result struct {
				Error string `json:"error"`
			}

			if readErr != nil || json.Unmarshal(body, &result) != nil || result.Error != fmt.Sprintf("refused %d", status) {
				t.Fatalf("refusal body = %q err=%v, want refusal message", body, readErr)
			}
		})
	}
}

func TestAcceptHookRefusalMessageDefaultsAndIsCapped(t *testing.T) {
	for _, test := range []struct {
		name    string
		message string
		want    string
	}{
		{name: "default"},
		{name: "capped", message: strings.Repeat("x", 1024), want: strings.Repeat("x", 512)},
		{name: "JSON escaping", message: "quote\" newline\n back\\", want: "quote\" newline\n back\\"},
		{name: "UTF-8 safe cut", message: strings.Repeat("x", 511) + "é", want: strings.Repeat("x", 511)},
	} {
		if test.want == "" {
			test.want = "websocket refused"
		}

		t.Run(test.name, func(t *testing.T) {
			guest := &testGuest{}
			guest.load = func(host *Host) error {
				return host.SocketRoute("/refuse-message", 1, SocketRouteOptions{MaxMessageBytes: 128, AcceptHook: true})
			}
			guest.opened = func(_ int, socket Handle) {
				if !guest.host.RefuseSocket(socket, http.StatusTooManyRequests, test.message) {
					t.Error("RefuseSocket returned false")
				}
			}
			client, stop := startTestHost(t, Config{}, guest)

			defer stop()

			ctx, cancel := context.WithTimeout(context.Background(), time.Second)

			defer cancel()

			connection, response, err := websocket.Dial(ctx, "ws://unix/refuse-message", &websocket.DialOptions{HTTPClient: client})

			if connection != nil {
				connection.CloseNow()
			}

			if err == nil || response == nil || response.StatusCode != http.StatusTooManyRequests {
				t.Fatalf("refusal response = %v err=%v", response, err)
			}

			body, readErr := io.ReadAll(response.Body)

			response.Body.Close()

			var result struct {
				Error string `json:"error"`
			}

			if readErr != nil || json.Unmarshal(body, &result) != nil || result.Error != test.want || !utf8.ValidString(result.Error) {
				t.Fatalf("refusal body = %q err=%v, want error %q", body, readErr, test.want)
			}
		})
	}
}

func TestAcceptHookAcceptsSocketAndEchoesMessage(t *testing.T) {
	accepted := make(chan bool, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/accept", 1, SocketRouteOptions{MaxMessageBytes: 128, AcceptHook: true})
	}
	guest.opened = func(_ int, socket Handle) {
		first := guest.host.AcceptSocket(socket)
		second := guest.host.AcceptSocket(socket)
		accepted <- first && !second

		guest.host.Receive(socket)
	}
	guest.event = func(event Event) {
		if event.Kind == EventSocketMessage && !guest.host.Send(event.Handle, event.MessageType, event.Data) {
			t.Error("Send returned false for a live accepted socket")
		}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://unix/accept", &websocket.DialOptions{HTTPClient: client, Subprotocols: []string{"mndw.test.v1"}})
	if err != nil {
		t.Fatalf("accepted WebSocket dial: %v", err)
	}

	defer connection.CloseNow()

	if !<-accepted {
		t.Fatal("first AcceptSocket should succeed and the duplicate should fail")
	}

	if got := connection.Subprotocol(); got != "mndw.test.v1" {
		t.Fatalf("accepted subprotocol = %q, want mndw.test.v1", got)
	}

	if err := connection.Write(ctx, websocket.MessageText, []byte("hello")); err != nil {
		t.Fatalf("write accepted socket message: %v", err)
	}

	kind, data, err := connection.Read(ctx)
	if err != nil || kind != websocket.MessageText || string(data) != "hello" {
		t.Fatalf("accepted socket echo = kind %d, %q, error %v", kind, data, err)
	}
}

func TestAcceptTimeoutIs503(t *testing.T) {
	opened := make(chan Handle, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/timeout", 1, SocketRouteOptions{MaxMessageBytes: 128, AcceptHook: true})
	}
	guest.opened = func(_ int, socket Handle) { opened <- socket }
	client, stop := startTestHost(t, Config{AcceptTimeout: 25 * time.Millisecond}, guest)

	defer stop()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, response, err := websocket.Dial(ctx, "ws://unix/timeout", &websocket.DialOptions{HTTPClient: client})

	if connection != nil {
		connection.CloseNow()
	}

	if err == nil {
		t.Fatal("WebSocket upgrade succeeded without an accept decision")
	}

	if response == nil {
		t.Fatalf("accept timeout response is nil: %v", err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("accept timeout status = %d, want 503", response.StatusCode)
	}

	select {
	case handle := <-opened:
		if guest.host.AcceptSocket(handle) {
			t.Fatal("AcceptSocket succeeded after the opening timed out")
		}
	case <-time.After(time.Second):
		t.Fatal("guest did not receive opening handle before timeout")
	}
}

func TestAcceptTimeoutIncludesOpenedCallbackTime(t *testing.T) {
	opened := make(chan struct{}, 1)
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseEvent := func() { releaseOnce.Do(func() { close(release) }) }
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/accept-window", 1, SocketRouteOptions{MaxMessageBytes: 128, AcceptHook: true})
	}
	guest.opened = func(_ int, _ Handle) {
		opened <- struct{}{}

		<-release
	}
	client, stop := startTestHost(t, Config{AcceptTimeout: 120 * time.Millisecond, RequestTimeout: 500 * time.Millisecond}, guest)

	defer stop()

	defer releaseEvent()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	started := time.Now()
	result := make(chan *http.Response, 1)
	resultErr := make(chan error, 1)

	go func() {
		_, response, err := websocket.Dial(ctx, "ws://unix/accept-window", &websocket.DialOptions{HTTPClient: client})

		if response != nil {
			result <- response
		} else {
			resultErr <- err
		}
	}()

	select {
	case <-opened:
	case <-time.After(time.Second):
		t.Fatal("guest did not receive the opening event")
	}

	time.Sleep(80 * time.Millisecond)
	releaseEvent()

	select {
	case response := <-result:
		defer response.Body.Close()

		if response.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("accept status = %d, want 503", response.StatusCode)
		}

		if elapsed := time.Since(started); elapsed >= 200*time.Millisecond {
			t.Fatalf("accept window took %s, want one 120ms deadline for open and decision", elapsed)
		}
	case err := <-resultErr:
		t.Fatalf("accept request ended without an HTTP refusal response: %v", err)
	case <-time.After(time.Second):
		t.Fatal("accept request did not time out")
	}
}

func TestAcceptTimeoutDefaultsToFiveSeconds(t *testing.T) {
	config := hostDefaults(Config{})

	if config.AcceptTimeout != 5*time.Second {
		t.Fatalf("default accept timeout = %s, want 5s", config.AcceptTimeout)
	}

	if config.RequestTimeout != defaultRequestTimeout {
		t.Fatalf("default request timeout = %s, want %s", config.RequestTimeout, defaultRequestTimeout)
	}
}

func TestAcceptHookCanReadUpgradeRequest(t *testing.T) {
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/authorize", 1, SocketRouteOptions{MaxMessageBytes: 128, AcceptHook: true})
	}
	guest.opened = func(_ int, socket Handle) {
		request, ok := guest.host.SocketRequest(socket)

		if !ok {
			t.Error("SocketRequest returned false for a live opening socket")

			return
		}

		if request.Method != http.MethodGet || request.Path != "/authorize" || request.RawQuery != "token=ok" || request.Headers.Get("X-Auth") != "yes" || request.Protocol != "mndw.test.v1" {
			guest.host.RefuseSocket(socket, http.StatusForbidden, "")

			return
		}

		if !guest.host.AcceptSocket(socket) {
			t.Error("AcceptSocket returned false for a live opening socket")
		}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	options := &websocket.DialOptions{
		HTTPClient:   client,
		HTTPHeader:   http.Header{"X-Auth": []string{"yes"}},
		Subprotocols: []string{"mndw.test.v1"},
	}

	connection, _, err := websocket.Dial(ctx, "ws://unix/authorize?token=ok", options)
	if err != nil {
		t.Fatalf("authorized WebSocket dial: %v", err)
	}

	if got := connection.Subprotocol(); got != "mndw.test.v1" {
		t.Fatalf("accepted subprotocol = %q, want mndw.test.v1", got)
	}

	connection.CloseNow()

	_, response, err := websocket.Dial(ctx, "ws://unix/authorize?token=ok", &websocket.DialOptions{
		HTTPClient:   client,
		Subprotocols: []string{"mndw.test.v1"},
	})
	if err == nil || response == nil {
		if response != nil {
			response.Body.Close()
		}

		t.Fatalf("unauthenticated WebSocket dial = response %v, error %v; want HTTP 403", response, err)
	}

	defer response.Body.Close()

	if response.StatusCode != http.StatusForbidden {
		t.Fatalf("unauthenticated response status = %d, want 403", response.StatusCode)
	}
}

func TestSubprotocolIsEchoed(t *testing.T) {
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/protocol", 1, SocketRouteOptions{MaxMessageBytes: 128})
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://unix/protocol", &websocket.DialOptions{HTTPClient: client, Subprotocols: []string{"mndw.test.v1"}})
	if err != nil {
		t.Fatal(err)
	}

	defer connection.CloseNow()

	if got := connection.Subprotocol(); got != "mndw.test.v1" {
		t.Fatalf("negotiated subprotocol = %q, want mndw.test.v1", got)
	}
}

func TestOversizeMessageClosesWith1009(t *testing.T) {
	closed := make(chan Event, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error { return host.SocketRoute("/limited", 1, SocketRouteOptions{MaxMessageBytes: 4}) }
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

func TestWebSocketRouteRejectsMessageCapAbovePluginBudget(t *testing.T) {
	host := &Host{httpRoutes: make(map[string]map[string]int), socketRoute: make(map[string]socketRoute)}

	err := host.SocketRoute("/too-large", 1, SocketRouteOptions{MaxMessageBytes: MaxSocketMessageBytes + 1})
	var processError *ProcessError

	if !errors.As(err, &processError) || processError.Code != ErrorLimit {
		t.Fatalf("SocketRoute error = %v, want typed limit error", err)
	}
}

func TestBinaryMessageKeepsKind(t *testing.T) {
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/binary", 1, SocketRouteOptions{MaxMessageBytes: 128})
	}
	guest.opened = func(_ int, socket Handle) { guest.host.Receive(socket) }
	guest.event = func(event Event) {
		if event.Kind == EventSocketMessage && !guest.host.Send(event.Handle, event.MessageType, event.Data) {
			t.Error("Send returned false for a live binary message")
		}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	connection := dialUnixWebSocket(t, client, "/binary")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	want := []byte{0, 1, 2, 255}

	if err := connection.Write(ctx, websocket.MessageBinary, want); err != nil {
		t.Fatal(err)
	}

	kind, got, err := connection.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}

	if kind != websocket.MessageBinary || string(got) != string(want) {
		t.Fatalf("echo = kind %d, %v; want binary %v", kind, got, want)
	}
}

func TestWebSocketCloseDrainsQueuedMessages(t *testing.T) {
	const messageCount = 64
	const messageSize = 4 << 10
	closeAccepted := make(chan bool, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/close", 1, SocketRouteOptions{MaxMessageBytes: messageSize})
	}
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
		if err := host.Route(http.MethodGet, "/blocked", 1, RouteOptions{}); err != nil {
			return err
		}

		return host.SocketRoute("/open", 2, SocketRouteOptions{MaxMessageBytes: 128})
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

func TestIdleWebSocketHasNoPreallocatedWriteQueue(t *testing.T) {
	type queueState struct {
		empty        bool
		wakeCapacity int
	}

	state := make(chan queueState, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/idle-queue", 1, SocketRouteOptions{MaxMessageBytes: 128})
	}
	guest.opened = func(_ int, handle Handle) {
		socket, ok := guest.host.socket(handle)

		if !ok {
			state <- queueState{}

			return
		}

		socket.queueMu.Lock()

		empty := socket.writeHead == nil && socket.writeTail == nil && socket.queuedBytes == 0

		socket.queueMu.Unlock()

		state <- queueState{empty: empty, wakeCapacity: cap(socket.writeWake)}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	connection := dialUnixWebSocket(t, client, "/idle-queue")

	defer connection.CloseNow()

	got := <-state

	if !got.empty || got.wakeCapacity != 1 {
		t.Fatalf("idle write queue = empty %t, wake capacity %d; want no queued nodes and a one-slot wake", got.empty, got.wakeCapacity)
	}

	if size := unsafe.Sizeof(outgoingMessage{}); size > uintptr(MessageOverheadBytes) {
		t.Fatalf("queue node size = %d bytes; per-message overhead charge is %d", size, MessageOverheadBytes)
	}
}

func TestFullQueueClosesWith1013(t *testing.T) {
	t.Run("ordered queued messages", func(t *testing.T) {
		const messageCount = 300

		sendResults := make(chan []bool, 1)
		guest := &testGuest{}
		guest.load = func(host *Host) error { return host.SocketRoute("/queue", 1, SocketRouteOptions{MaxMessageBytes: 128}) }
		guest.opened = func(_ int, socket Handle) {
			results := make([]bool, messageCount)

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
			return host.SocketRoute("/overflow", 1, SocketRouteOptions{MaxMessageBytes: 128})
		}
		guest.opened = func(_ int, socket Handle) {
			guest.host.StartTimer(5*time.Millisecond, 0)

			results := make([]bool, 8)
			data := make([]byte, 300<<10)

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

		connection.SetReadLimit(300 << 10)

		defer connection.CloseNow()

		results := <-sendResults

		firstRejected := -1

		for index, accepted := range results {
			if !accepted {
				firstRejected = index

				break
			}
		}

		if firstRejected < 1 {
			t.Fatalf("first rejected send index = %d, want at least one accepted message", firstRejected)
		}

		select {
		case <-timerFired:
		case <-time.After(time.Second):
			t.Fatal("overflow blocked the event loop; timer event did not arrive")
		}

		ctx, cancel := context.WithTimeout(context.Background(), time.Second)

		defer cancel()

		var closeErr error

		for range len(results) + 1 {
			_, _, closeErr = connection.Read(ctx)

			if closeErr != nil {
				break
			}
		}

		if websocket.CloseStatus(closeErr) != websocket.StatusTryAgainLater {
			t.Fatalf("overflow close status = %d, error = %v, want 1013", websocket.CloseStatus(closeErr), closeErr)
		}

		if got := guest.host.counters.snapshot().WebSocket1013Queue; got != 1 {
			t.Fatalf("queue 1013 counter = %d, want 1", got)
		}
	})
}

func TestQueueByteLimitAndDiscardReleasesOutboundBudget(t *testing.T) {
	const queuedSmallMessages = (websocketQueueByteLimit-1)/(MessageOverheadBytes+1) + 1
	const smallMessageCount = queuedSmallMessages + 1
	const queuedSmallMessageCost = int64(queuedSmallMessages * (MessageOverheadBytes + 1))
	large := make([]byte, PluginBudgetBytes-queuedSmallMessageCost-MessageOverheadBytes)
	fullBudgetMessage := make([]byte, MaxSocketMessageBytes)
	firstHandle := make(chan Handle, 1)
	firstSent := make(chan bool, 1)
	probeSent := make(chan bool, 1)
	closed := make(chan Handle, 2)
	var opened atomic.Int32
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/queue-cap", 1, SocketRouteOptions{MaxMessageBytes: MaxSocketMessageBytes})
	}
	guest.opened = func(_ int, socket Handle) {
		if opened.Add(1) == 1 {
			firstHandle <- socket
			firstSent <- guest.host.Send(socket, websocket.MessageBinary, large)

			return
		}

		probeSent <- guest.host.Send(socket, websocket.MessageBinary, fullBudgetMessage)
	}
	guest.event = func(event Event) {
		if event.Kind == EventSocketClosed {
			closed <- event.Handle
		}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	first := dialUnixWebSocket(t, client, "/queue-cap")

	first.SetReadLimit(PluginBudgetBytes)

	defer first.CloseNow()

	handle := <-firstHandle

	if !<-firstSent {
		t.Fatal("initial in-flight message was refused")
	}

	socket, ok := guest.host.socket(handle)

	if !ok {
		t.Fatal("first socket disappeared before queue fill")
	}

	deadline := time.Now().Add(time.Second)

	for {
		socket.queueMu.Lock()

		queued := socket.queuedBytes

		socket.queueMu.Unlock()

		if queued == 0 {
			break
		}

		if time.Now().After(deadline) {
			t.Fatal("writer did not take the initial message")
		}

		time.Sleep(time.Millisecond)
	}

	results := make([]bool, smallMessageCount)

	for index := range results {
		results[index] = guest.host.Send(handle, websocket.MessageText, []byte("x"))
	}

	for index := 0; index < queuedSmallMessages; index++ {
		if !results[index] {
			t.Fatalf("queued message %d was refused, want first %d accepted", index, queuedSmallMessages)
		}
	}

	if results[queuedSmallMessages] {
		t.Fatalf("message %d was accepted after the 256 KiB queue filled", queuedSmallMessages+1)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	kind, data, err := first.Read(ctx)
	if err != nil || kind != websocket.MessageBinary || len(data) != len(large) {
		t.Fatalf("in-flight message = kind %d, length %d, error %v", kind, len(data), err)
	}

	_, _, err = first.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusTryAgainLater {
		t.Fatalf("queue-byte close status = %d, error %v, want 1013", websocket.CloseStatus(err), err)
	}

	select {
	case <-closed:
	case <-ctx.Done():
		t.Fatal("overflowed socket did not finish closing")
	}

	if got := guest.host.counters.snapshot(); got.WebSocket1013Queue != 1 || got.WebSocket1013Budget != 0 {
		t.Fatalf("overflow counters = %#v, want one queue close and no budget close", got)
	}

	if got := guest.host.budget.Used(); got != 0 {
		t.Fatalf("outbound budget after queued-message discard = %d, want 0", got)
	}

	probe := dialUnixWebSocket(t, client, "/queue-cap")

	probe.SetReadLimit(PluginBudgetBytes)

	defer probe.CloseNow()

	select {
	case accepted := <-probeSent:
		if !accepted {
			t.Fatal("fresh full-budget message was refused after queued messages were discarded")
		}
	case <-ctx.Done():
		t.Fatal("fresh connection did not attempt a full-budget send")
	}

	kind, data, err = probe.Read(ctx)
	if err != nil || kind != websocket.MessageBinary || len(data) != len(fullBudgetMessage) {
		t.Fatalf("fresh full-budget message = kind %d, length %d, error %v", kind, len(data), err)
	}
}

func TestEmptyMessagesAreBoundedByQueueOverhead(t *testing.T) {
	const queuedEmptyMessages = websocketQueueByteLimit / MessageOverheadBytes
	const attemptedMessageCount = queuedEmptyMessages + 1

	large := make([]byte, 1<<20)
	firstHandle := make(chan Handle, 1)
	firstSent := make(chan bool, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/empty-queue", 1, SocketRouteOptions{MaxMessageBytes: MaxSocketMessageBytes})
	}
	guest.opened = func(_ int, socket Handle) {
		firstHandle <- socket
		firstSent <- guest.host.Send(socket, websocket.MessageBinary, large)
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	connection := dialUnixWebSocket(t, client, "/empty-queue")

	connection.SetReadLimit(PluginBudgetBytes)

	defer connection.CloseNow()

	handle := <-firstHandle

	if !<-firstSent {
		t.Fatal("initial in-flight message was refused")
	}

	socket, ok := guest.host.socket(handle)

	if !ok {
		t.Fatal("socket disappeared before the empty-message queue filled")
	}

	deadline := time.Now().Add(time.Second)

	for {
		socket.queueMu.Lock()

		queued := socket.queuedBytes

		socket.queueMu.Unlock()

		if queued == 0 {
			break
		}

		if time.Now().After(deadline) {
			t.Fatal("writer did not take the initial message")
		}

		time.Sleep(time.Millisecond)
	}

	firstRejected := -1

	for index := 0; index < attemptedMessageCount; index++ {
		if !guest.host.Send(handle, websocket.MessageText, nil) {
			firstRejected = index

			break
		}
	}

	if firstRejected != queuedEmptyMessages {
		t.Fatalf("first rejected empty message index = %d, want %d accepted and then 1013", firstRejected, queuedEmptyMessages)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	kind, data, err := connection.Read(ctx)
	if err != nil || kind != websocket.MessageBinary || len(data) != len(large) {
		t.Fatalf("in-flight message = kind %d, length %d, error %v", kind, len(data), err)
	}

	_, _, err = connection.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusTryAgainLater {
		t.Fatalf("empty-message overflow close = %d, error %v, want 1013", websocket.CloseStatus(err), err)
	}
}

func TestLargeMessageBehindSmallOneStaysOpen(t *testing.T) {
	sent := make(chan []bool, 1)
	large := bytes.Repeat([]byte("x"), 300<<10)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/large", 1, SocketRouteOptions{MaxMessageBytes: MaxSocketMessageBytes})
	}
	guest.opened = func(_ int, socket Handle) {
		sent <- []bool{
			guest.host.Send(socket, websocket.MessageText, []byte("small")),
			guest.host.Send(socket, websocket.MessageBinary, large),
		}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	connection := dialUnixWebSocket(t, client, "/large")

	connection.SetReadLimit(PluginBudgetBytes)

	defer connection.CloseNow()

	if results := <-sent; !results[0] || !results[1] {
		t.Fatalf("queued sends = %v, want both accepted", results)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)

	defer cancel()

	kind, data, err := connection.Read(ctx)
	if err != nil || kind != websocket.MessageText || string(data) != "small" {
		t.Fatalf("first message = kind %d, %d bytes, error %v", kind, len(data), err)
	}

	kind, data, err = connection.Read(ctx)
	if err != nil || kind != websocket.MessageBinary || string(data) != string(large) {
		t.Fatalf("large message = kind %d, %d bytes, error %v", kind, len(data), err)
	}
}

func TestPluginBudgetClosesOnlyTheOverflowingConnection(t *testing.T) {
	largeHandle := make(chan Handle, 1)
	secondSend := make(chan bool, 1)
	large := make([]byte, MaxSocketMessageBytes)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		if err := host.SocketRoute("/budget-large", 1, SocketRouteOptions{MaxMessageBytes: MaxSocketMessageBytes}); err != nil {
			return err
		}

		return host.SocketRoute("/budget-small", 2, SocketRouteOptions{MaxMessageBytes: MaxSocketMessageBytes})
	}
	guest.opened = func(route int, socket Handle) {
		if route == 1 {
			largeHandle <- socket

			if !guest.host.Send(socket, websocket.MessageBinary, large) {
				t.Error("maximum-sized message was refused by an empty budget")
			}

			return
		}

		secondSend <- guest.host.Send(socket, websocket.MessageText, []byte("overflow"))
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	largeConnection := dialUnixWebSocket(t, client, "/budget-large")

	largeConnection.SetReadLimit(PluginBudgetBytes)

	defer largeConnection.CloseNow()

	largeSocket := <-largeHandle

	smallConnection := dialUnixWebSocket(t, client, "/budget-small")

	defer smallConnection.CloseNow()

	if <-secondSend {
		t.Fatal("message beyond the plugin budget was accepted")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	kind, data, err := largeConnection.Read(ctx)
	if err != nil || kind != websocket.MessageBinary || len(data) != len(large) {
		t.Fatalf("first connection message = kind %d, %d bytes, error %v", kind, len(data), err)
	}

	if !guest.host.Send(largeSocket, websocket.MessageText, []byte("still-open")) {
		t.Fatal("first connection was closed by another connection's budget overflow")
	}

	kind, data, err = largeConnection.Read(ctx)
	if err != nil || kind != websocket.MessageText || string(data) != "still-open" {
		t.Fatalf("first connection follow-up = kind %d, %q, error %v", kind, data, err)
	}

	_, _, err = smallConnection.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusTryAgainLater {
		t.Fatalf("overflowing connection close status = %d, error = %v, want 1013", websocket.CloseStatus(err), err)
	}

	got := guest.host.counters.snapshot()

	if got.WebSocket1013Queue != 0 || got.WebSocket1013Budget != 1 {
		t.Fatalf("1013 counters = %#v, want one budget close and no queue closes", got)
	}
}

func TestFastSenderIsSlowedNotClosed(t *testing.T) {
	const messageCount = 64
	const messageSize = 64 << 10

	firstMessage := make(chan struct{})
	releaseFirst := make(chan struct{})
	var releaseOnce sync.Once
	releaseGuest := func() { releaseOnce.Do(func() { close(releaseFirst) }) }
	messages := make(chan Event, messageCount)
	writeResult := make(chan error, 1)
	var received int
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/slow", 1, SocketRouteOptions{MaxMessageBytes: MaxSocketMessageBytes})
	}
	guest.opened = func(_ int, handle Handle) { guest.host.Receive(handle) }
	guest.event = func(event Event) {
		if event.Kind != EventSocketMessage {
			return
		}

		received++
		messages <- event

		if received == 1 {
			close(firstMessage)
			<-releaseFirst
		}

		if received < messageCount {
			if !guest.host.Receive(event.Handle) {
				t.Error("Receive refused while draining a live connection")
			}
		} else if !guest.host.Send(event.Handle, websocket.MessageText, []byte("alive")) {
			t.Error("final liveness Send was refused")
		}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	defer releaseGuest()

	connection := dialUnixWebSocket(t, client, "/slow")

	defer connection.CloseNow()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)

	defer cancel()

	go func() {
		for index := 0; index < messageCount; index++ {
			payload := bytes.Repeat([]byte{byte(index)}, messageSize)

			if err := connection.Write(ctx, websocket.MessageBinary, payload); err != nil {
				writeResult <- fmt.Errorf("write message %d: %w", index, err)

				return
			}
		}

		writeResult <- nil
	}()

	select {
	case <-firstMessage:
	case <-ctx.Done():
		t.Fatal("first message did not reach the guest")
	}

	select {
	case err := <-writeResult:
		t.Fatalf("fast sender finished before the guest resumed: %v", err)
	case <-time.After(50 * time.Millisecond):
	}

	releaseGuest()

	for index := 0; index < messageCount; index++ {
		select {
		case event := <-messages:
			if event.MessageType != websocket.MessageBinary || len(event.Data) != messageSize || event.Data[0] != byte(index) {
				t.Fatalf("received message %d = type %d, length %d, first byte %d", index, event.MessageType, len(event.Data), event.Data[0])
			}
		case <-ctx.Done():
			t.Fatalf("received %d of %d messages", index, messageCount)
		}
	}

	if err := <-writeResult; err != nil {
		t.Fatalf("sender did not resume after guest reads: %v", err)
	}

	kind, data, err := connection.Read(ctx)
	if err != nil || kind != websocket.MessageText || string(data) != "alive" {
		t.Fatalf("liveness message = kind %d, %q, error %v", kind, data, err)
	}
}

func TestLuaReadBudgetThreeConnections(t *testing.T) {
	const messageSize = 3 << 19 // 1.5 MiB
	firstEvent := make(chan struct{})
	releaseEvent := make(chan struct{})
	messages := make(chan Event, 4)
	budgetReleased := make(chan struct{}, 1)
	var messageCount atomic.Int32
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseEvent) }) }
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/read-budget", 1, SocketRouteOptions{MaxMessageBytes: MaxSocketMessageBytes})
	}
	guest.opened = func(_ int, socket Handle) {
		if !guest.host.Receive(socket) {
			t.Error("Receive refused a newly opened connection")
		}
	}
	guest.event = func(event Event) {
		if event.Kind != EventSocketMessage {
			if event.Kind == EventTimer {
				budgetReleased <- struct{}{}
			}

			return
		}

		messages <- event

		switch messageCount.Add(1) {
		case 1:
			close(firstEvent)
			<-releaseEvent
		case 2:
			guest.host.StartTimer(time.Millisecond, 0)
		}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer func() {
		release()
		stop()
	}()

	connections := make([]*websocket.Conn, 3)

	for index := range connections {
		connections[index] = dialUnixWebSocket(t, client, "/read-budget")

		defer connections[index].CloseNow()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	data := bytes.Repeat([]byte("x"), messageSize)

	if err := connections[0].Write(ctx, websocket.MessageBinary, data); err != nil {
		t.Fatal(err)
	}

	select {
	case <-firstEvent:
	case <-ctx.Done():
		t.Fatal("first message did not reach the guest")
	}

	if err := connections[1].Write(ctx, websocket.MessageBinary, data); err != nil {
		t.Fatalf("second message write: %v", err)
	}

	if err := connections[2].Write(ctx, websocket.MessageBinary, data); err != nil {
		t.Fatalf("third message write: %v", err)
	}

	_, _, err := connections[2].Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusTryAgainLater {
		t.Fatalf("third connection close status = %d, error = %v, want 1013", websocket.CloseStatus(err), err)
	}

	release()

	for index := 0; index < 2; index++ {
		select {
		case event := <-messages:
			if len(event.Data) != messageSize {
				t.Fatalf("message %d length = %d, want %d", index+1, len(event.Data), messageSize)
			}
		case <-ctx.Done():
			t.Fatalf("message %d did not reach the guest", index+1)
		}
	}

	select {
	case <-budgetReleased:
	case <-ctx.Done():
		t.Fatal("read budget release barrier did not fire")
	}

	// This guest uses the dispatch completion path that Lua keeps: once Event returns,
	// its browser-message charge is released even though native guests defer it.
	chargedAfterDispatch := guest.host.budget.Used()

	if chargedAfterDispatch != 0 {
		t.Fatalf("read budget after Lua-style dispatch = %d, want 0", chargedAfterDispatch)
	}

	fresh := dialUnixWebSocket(t, client, "/read-budget")

	defer fresh.CloseNow()

	if err := fresh.Write(ctx, websocket.MessageBinary, bytes.Repeat([]byte("z"), int(MaxSocketMessageBytes))); err != nil {
		t.Fatalf("fresh connection full-budget write: %v", err)
	}

	select {
	case event := <-messages:
		if len(event.Data) != int(MaxSocketMessageBytes) {
			t.Fatalf("fresh message length = %d, want %d", len(event.Data), MaxSocketMessageBytes)
		}
	case <-ctx.Done():
		t.Fatal("fresh full-budget message did not reach the guest after earlier reads completed")
	}

	got := guest.host.counters.snapshot()

	if got.WebSocket1013Budget != 1 || got.WebSocket1013Queue != 0 {
		t.Fatalf("1013 counters = %#v, want one read-budget close and no queue closes", got)
	}
}

func TestReadBudgetReleasedWhenSocketClosesWithMessageWaiting(t *testing.T) {
	requestEntered := make(chan struct{})
	releaseRequest := make(chan struct{})
	var releaseOnce sync.Once
	releaseGuest := func() { releaseOnce.Do(func() { close(releaseRequest) }) }
	guestMessages := make(chan Event, 2)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		if err := host.Route(http.MethodGet, "/block-event-loop", 1, RouteOptions{}); err != nil {
			return err
		}

		if err := host.SocketRoute("/waiting-message", 2, SocketRouteOptions{MaxMessageBytes: MaxSocketMessageBytes}); err != nil {
			return err
		}

		return host.SocketRoute("/read-budget-probe", 3, SocketRouteOptions{MaxMessageBytes: MaxSocketMessageBytes})
	}
	guest.request = func(_ int, handle Handle) {
		close(requestEntered)
		<-releaseRequest
		guest.host.Respond(handle, Response{Status: http.StatusOK})
	}
	guest.event = func(event Event) {
		if event.Kind == EventSocketMessage {
			guestMessages <- event
		}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	defer releaseGuest()

	blockedResponse := make(chan int, 1)

	go func() {
		response, err := client.Get("http://unix/block-event-loop")
		if err != nil {
			blockedResponse <- 0

			return
		}

		response.Body.Close()

		blockedResponse <- response.StatusCode
	}()

	select {
	case <-requestEntered:
	case <-time.After(time.Second):
		t.Fatal("HTTP request did not block the guest event loop")
	}

	first := dialUnixWebSocket(t, client, "/waiting-message")

	defer first.CloseNow()

	probe := dialUnixWebSocket(t, client, "/read-budget-probe")

	defer probe.CloseNow()

	firstHandle, ok := socketHandleForPath(guest.host, "/waiting-message")

	if !ok {
		t.Fatal("waiting-message socket was not registered")
	}

	probeHandle, ok := socketHandleForPath(guest.host, "/read-budget-probe")

	if !ok {
		t.Fatal("read-budget probe socket was not registered")
	}

	if !guest.host.Receive(firstHandle) || !guest.host.Receive(probeHandle) {
		t.Fatal("Receive refused a live socket before its Opened event was dispatched")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)

	defer cancel()

	fullMessage := bytes.Repeat([]byte("x"), int(MaxSocketMessageBytes))

	if err := first.Write(ctx, websocket.MessageBinary, fullMessage); err != nil {
		t.Fatalf("first full-budget write: %v", err)
	}

	firstSocket, _ := guest.host.socket(firstHandle)
	deadline := time.Now().Add(3 * time.Second)

	for {
		firstSocket.readMu.Lock()

		charged := firstSocket.readBytes

		firstSocket.readMu.Unlock()

		if charged == MaxSocketMessageBytes {
			break
		}

		if time.Now().After(deadline) {
			t.Fatalf("waiting message charge = %d, want %d", charged, MaxSocketMessageBytes)
		}

		time.Sleep(time.Millisecond)
	}

	if !guest.host.CloseSocket(firstHandle, int(websocket.StatusNormalClosure), "test close") {
		t.Fatal("CloseSocket refused the waiting-message connection")
	}

	_, _, err := first.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusNormalClosure {
		t.Fatalf("first connection close = %d, error %v, want 1000", websocket.CloseStatus(err), err)
	}

	deadline = time.Now().Add(3 * time.Second)

	for {
		used := guest.host.budget.Used()

		if used == 0 {
			break
		}

		if time.Now().After(deadline) {
			t.Fatalf("read budget after first socket close = %d, want 0", used)
		}

		time.Sleep(time.Millisecond)
	}

	probeSocket, ok := guest.host.socket(probeHandle)

	if !ok {
		t.Fatal("probe socket closed before its full-budget write")
	}

	if err := probe.Write(ctx, websocket.MessageBinary, fullMessage); err != nil {
		t.Fatalf("probe full-budget write after close: %v", err)
	}

	deadline = time.Now().Add(3 * time.Second)

	for {
		probeSocket.readMu.Lock()

		charged := probeSocket.readBytes

		probeSocket.readMu.Unlock()

		if charged == MaxSocketMessageBytes {
			break
		}

		if guest.host.counters.snapshot().WebSocket1013Budget > 0 {
			t.Fatal("probe overflowed the read budget after the first socket closed")
		}

		if time.Now().After(deadline) {
			t.Fatal("probe message did not acquire the full read budget")
		}

		time.Sleep(time.Millisecond)
	}

	releaseGuest()

	if status := <-blockedResponse; status != http.StatusOK {
		t.Fatalf("blocked request status = %d, want 200", status)
	}

	select {
	case event := <-guestMessages:
		if event.Handle != probeHandle || len(event.Data) != int(MaxSocketMessageBytes) {
			t.Fatalf("probe event = handle %d, length %d; want handle %d and %d bytes", event.Handle, len(event.Data), probeHandle, MaxSocketMessageBytes)
		}
	case <-ctx.Done():
		t.Fatal("probe message did not reach the guest")
	}
}

func socketHandleForPath(host *Host, path string) (Handle, bool) {
	host.socketMu.Lock()

	defer host.socketMu.Unlock()

	for handle, socket := range host.sockets {
		if socket.request.Path == path && !socket.closed.Load() {
			return handle, true
		}
	}

	return 0, false
}

func TestRequestOverDescriptorCapGets503(t *testing.T) {
	opened := make(chan Handle, 1)
	closed := make(chan struct{}, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		if err := host.SocketRoute("/descriptor", 1, SocketRouteOptions{MaxMessageBytes: 128}); err != nil {
			return err
		}

		return host.Route(http.MethodGet, "/http-descriptor", 2, RouteOptions{})
	}
	guest.opened = func(_ int, socket Handle) {
		opened <- socket

		guest.host.Receive(socket)
	}
	guest.request = func(_ int, request Handle) { guest.host.Respond(request, Response{Status: http.StatusOK}) }
	guest.event = func(event Event) {
		if event.Kind == EventSocketClosed {
			closed <- struct{}{}
		}
	}
	client, stop := startTestHost(t, Config{Limiter: NewLimiter(16, 1)}, guest)

	defer stop()

	first := dialUnixWebSocket(t, client, "/descriptor")

	defer first.CloseNow()

	<-opened

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, response, err := websocket.Dial(ctx, "ws://unix/descriptor", &websocket.DialOptions{HTTPClient: client})

	if connection != nil {
		connection.CloseNow()
	}

	if err == nil || response == nil {
		t.Fatalf("second WebSocket dial = response %v, error %v; want HTTP 503", response, err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("second connection status = %d, want 503", response.StatusCode)
	}

	responseHTTP, err := client.Get("http://unix/http-descriptor")
	if err != nil {
		t.Fatalf("GET over descriptor cap: %v", err)
	}

	responseHTTP.Body.Close()

	if responseHTTP.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("HTTP request over descriptor cap = %d, want 503", responseHTTP.StatusCode)
	}

	if err := first.Close(websocket.StatusNormalClosure, "done"); err != nil {
		t.Fatalf("close first WebSocket: %v", err)
	}

	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("WebSocket close event did not arrive")
	}

	responseHTTP, err = client.Get("http://unix/http-descriptor")
	if err != nil {
		t.Fatalf("GET after descriptor release: %v", err)
	}

	responseHTTP.Body.Close()

	if responseHTTP.StatusCode != http.StatusOK {
		t.Fatalf("HTTP request after WebSocket close = %d, want 200", responseHTTP.StatusCode)
	}

	for index := 0; index < 3; index++ {
		responseHTTP, err = client.Get("http://unix/http-descriptor")
		if err != nil {
			t.Fatalf("GET %d after the first successful HTTP request: %v", index+1, err)
		}

		responseHTTP.Body.Close()

		if responseHTTP.StatusCode != http.StatusOK {
			t.Fatalf("HTTP request %d after the first successful request = %d, want 200", index+1, responseHTTP.StatusCode)
		}
	}
}

func TestSocketDescriptorReleasedAfterNormalClose(t *testing.T) {
	closed := make(chan Handle, 5)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.SocketRoute("/descriptor-release", 1, SocketRouteOptions{MaxMessageBytes: 128})
	}
	guest.opened = func(_ int, socket Handle) { guest.host.Receive(socket) }
	guest.event = func(event Event) {
		if event.Kind == EventSocketClosed {
			closed <- event.Handle
		}
	}
	client, stop := startTestHost(t, Config{Limiter: NewLimiter(16, 2)}, guest)

	defer stop()

	for index := 0; index < 5; index++ {
		connection := dialUnixWebSocket(t, client, "/descriptor-release")

		if err := connection.Close(websocket.StatusNormalClosure, "done"); err != nil {
			connection.CloseNow()
			t.Fatalf("close connection %d: %v", index, err)
		}

		select {
		case <-closed:
		case <-time.After(time.Second):
			t.Fatalf("connection %d did not deliver a close event", index)
		}
	}
}

// A close the host asked for keeps its code for the guest, whichever goroutine reaches finishClose first. The
// read loop can lose the connection with no code of its own (-1) while the write loop is still closing it.
func TestFinishCloseKeepsTheCodeTheHostRequested(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	host := &Host{ctx: ctx, events: make(chan internalEvent, 1), budget: NewBudget(1 << 20)}
	socket := &socketConn{host: host, handle: 7, done: make(chan struct{})}

	socket.closeRequested.Store(true)
	socket.closeCode.Store(1012)
	socket.finishClose(-1, errors.New("read failed"))

	select {
	case event := <-host.events:
		if event.kind != internalSocketClosed || event.handle != 7 || event.closeCode != 1012 {
			t.Fatalf("close event = kind %v handle %d code %d, want internalSocketClosed 7 with 1012",
				event.kind, event.handle, event.closeCode)
		}
	case <-time.After(time.Second):
		t.Fatal("finishClose delivered no close event")
	}
}
