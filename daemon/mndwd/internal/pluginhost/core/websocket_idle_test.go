package core

import (
	"bytes"
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const (
	idleTestInterval = 20 * time.Millisecond
	// manyProbesInterval is also each probe's limit, and a write slower than that limit closes the connection, so it
	// stays well above a scheduling delay under -race.
	manyProbesInterval = 10 * time.Millisecond
)

// gatedSocketGuest models a guest whose credit window is used up: it asks for the first browser message only, takes
// its read charge and holds it until the stream ends, and never asks for another message. With receiveFirst false it
// never asks at all, like a push-only Lua handler.
type gatedSocketGuest struct {
	*testGuest
	opened   chan Handle
	messages chan Event
	closed   chan Event
	held     atomic.Int64
}

func newGatedSocketGuest(receiveFirst bool) *gatedSocketGuest {
	gated := &gatedSocketGuest{
		testGuest: &testGuest{},
		opened:    make(chan Handle, 1),
		messages:  make(chan Event, 4),
		closed:    make(chan Event, 1),
	}
	gated.load = func(host *Host) error {
		return host.SocketRoute("/gated", 1, SocketRouteOptions{MaxMessageBytes: 64 << 10})
	}
	gated.testGuest.opened = func(_ int, handle Handle) {
		if receiveFirst && !gated.host.Receive(handle) {
			panic("Receive refused a live socket")
		}

		gated.opened <- handle
	}
	gated.event = func(event Event) {
		switch event.Kind {
		case EventSocketMessage:
			gated.held.Add(gated.host.TakeSocketReadCharge(event.Handle))

			gated.messages <- event
		case EventSocketClosed:
			gated.host.budget.Release(gated.held.Swap(0))

			gated.closed <- event
		}
	}

	return gated
}

func (gated *gatedSocketGuest) waitOpened(t *testing.T) Handle {
	t.Helper()

	select {
	case handle := <-gated.opened:
		return handle
	case <-time.After(time.Second):
		t.Fatal("socket did not open")
	}

	return 0
}

func TestGatedSocketEndsWhenTheBrowserLeaves(t *testing.T) {
	for _, row := range []struct {
		name         string
		receiveFirst bool
	}{
		{name: "window used up", receiveFirst: true},
		{name: "never receives", receiveFirst: false},
	} {
		t.Run(row.name, func(t *testing.T) {
			gated := newGatedSocketGuest(row.receiveFirst)
			client, stop := startTestHost(t, Config{idleProbeInterval: idleTestInterval}, gated.testGuest)

			defer stop()

			connection := dialUnixWebSocket(t, client, "/gated")

			defer connection.CloseNow()

			handle := gated.waitOpened(t)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)

			defer cancel()

			message := bytes.Repeat([]byte("x"), 40<<10)

			if err := connection.Write(ctx, websocket.MessageBinary, message); err != nil {
				t.Fatal(err)
			}

			if row.receiveFirst {
				select {
				case <-gated.messages:
				case <-time.After(time.Second):
					t.Fatal("first message did not reach the guest")
				}

				if used := gated.host.budget.Used(); used != int64(len(message)) {
					t.Fatalf("budget while the guest holds the message = %d, want %d", used, len(message))
				}

				// The next message waits on the wire in front of the close, as in a stream whose window is full.
				if err := connection.Write(ctx, websocket.MessageBinary, message); err != nil {
					t.Fatal(err)
				}
			}

			if err := connection.CloseNow(); err != nil {
				t.Fatal(err)
			}

			select {
			case event := <-gated.closed:
				if event.Handle != handle || event.CloseCode != int(websocket.StatusAbnormalClosure) {
					t.Fatalf("close event = handle %d code %d, want handle %d code 1006", event.Handle, event.CloseCode, handle)
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("guest got no close after the browser left; budget %d", gated.host.budget.Used())
			}

			if used := gated.host.budget.Used(); used != 0 {
				t.Fatalf("budget after the stream ended = %d, want 0", used)
			}

			if mismatches := gated.host.budget.Mismatches(); mismatches != 0 {
				t.Fatalf("budget mismatches = %d, want 0", mismatches)
			}

			if gated.host.socketExists(handle) {
				t.Fatal("socket still registered after the browser left")
			}

			select {
			case event := <-gated.messages:
				t.Fatalf("guest got a message it did not ask for: %d bytes", len(event.Data))
			default:
			}
		})
	}
}

// TestGatedSocketStaysOpenWhileTheBrowserStays drives well over the probes it takes to fill the socket with unread
// pongs (about 280 on Linux) through a peer set up like mndwd's gateway, which reads all the time and answers no ping.
func TestGatedSocketStaysOpenWhileTheBrowserStays(t *testing.T) {
	const wantPings = 400

	gated := newGatedSocketGuest(true)
	client, stop := startTestHost(t, Config{idleProbeInterval: manyProbesInterval}, gated.testGuest)

	defer stop()

	var pings atomic.Int32
	dialContext, dialCancel := context.WithTimeout(context.Background(), time.Second)

	defer dialCancel()

	connection, _, err := websocket.Dial(dialContext, "ws://unix/gated", &websocket.DialOptions{
		HTTPClient: client,
		OnPingReceived: func(context.Context, []byte) bool {
			pings.Add(1)

			return false
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	defer connection.CloseNow()

	handle := gated.waitOpened(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)

	defer cancel()

	// The peer reads all the time, like the gateway, and takes every ping without a pong.
	type read struct {
		data []byte
		err  error
	}

	reads := make(chan read, 4)

	go func() {
		for {
			_, data, err := connection.Read(ctx)
			reads <- read{data: data, err: err}

			if err != nil {
				return
			}
		}
	}()

	if err := connection.Write(ctx, websocket.MessageText, []byte("first")); err != nil {
		t.Fatal(err)
	}

	select {
	case <-gated.messages:
	case <-time.After(time.Second):
		t.Fatal("first message did not reach the guest")
	}

	if err := connection.Write(ctx, websocket.MessageText, []byte("second")); err != nil {
		t.Fatal(err)
	}

	started := time.Now()
	ticker := time.NewTicker(manyProbesInterval)

	defer ticker.Stop()

	for pings.Load() < wantPings {
		select {
		case event := <-gated.closed:
			t.Fatalf("gated stream ended after %d pings while the browser stayed: code %d", pings.Load(), event.CloseCode)
		case result := <-reads:
			t.Fatalf("browser read ended after %d pings while the stream is gated: %q %v", pings.Load(), result.data, result.err)
		case <-ctx.Done():
			t.Fatalf("browser saw %d pings, want at least %d", pings.Load(), wantPings)
		case <-ticker.C:
		}
	}

	t.Logf("%d pings in %v", pings.Load(), time.Since(started))

	if !gated.host.socketExists(handle) {
		t.Fatal("socket gone while the browser stayed")
	}

	// The stream still works both ways: the queued message comes after all the pings, and a host send arrives.
	if !gated.host.Receive(handle) {
		t.Fatal("Receive refused the gated socket")
	}

	select {
	case event := <-gated.messages:
		if string(event.Data) != "second" {
			t.Fatalf("second message = %q", event.Data)
		}
	case <-time.After(time.Second):
		t.Fatal("queued message did not reach the guest after Receive")
	}

	if !gated.host.Send(handle, websocket.MessageText, []byte("reply")) {
		t.Fatal("Send refused the socket")
	}

	select {
	case result := <-reads:
		if result.err != nil || string(result.data) != "reply" {
			t.Fatalf("browser read = %q %v, want reply", result.data, result.err)
		}
	case <-time.After(time.Second):
		t.Fatal("host send did not reach the browser")
	}

	// A reading stream still learns the browser's close code after all the pings.
	time.Sleep(5 * idleTestInterval)

	if !gated.host.Receive(handle) {
		t.Fatal("Receive refused the socket")
	}

	if err := connection.Close(websocket.StatusNormalClosure, "done"); err != nil {
		t.Fatal(err)
	}

	select {
	case event := <-gated.closed:
		if event.CloseCode != int(websocket.StatusNormalClosure) {
			t.Fatalf("close code = %d, want 1000", event.CloseCode)
		}
	case <-time.After(time.Second):
		t.Fatal("guest got no close")
	}

	if used := gated.host.budget.Used(); used != 0 {
		t.Fatalf("budget after close = %d, want 0", used)
	}
}

// TestGatedSocketKeepsAHostRequestedClose pins the shutdown rule: once the host asked for a close (1012 at shutdown),
// a probe that finds the browser gone does not replace that code.
func TestGatedSocketKeepsAHostRequestedClose(t *testing.T) {
	writeClose := make(chan struct{})
	gated := newGatedSocketGuest(false)
	client, stop := startTestHost(t, Config{
		idleProbeInterval:      idleTestInterval,
		beforeSocketCloseWrite: func() { <-writeClose },
	}, gated.testGuest)

	defer stop()

	connection := dialUnixWebSocket(t, client, "/gated")

	defer connection.CloseNow()

	handle := gated.waitOpened(t)

	if !gated.host.CloseSocket(handle, int(websocket.StatusServiceRestart), "mndw updating") {
		t.Fatal("CloseSocket refused the socket")
	}

	if err := connection.CloseNow(); err != nil {
		t.Fatal(err)
	}

	// Several probe intervals pass while the close frame is held back.
	time.Sleep(10 * idleTestInterval)
	close(writeClose)

	select {
	case event := <-gated.closed:
		if event.CloseCode != int(websocket.StatusServiceRestart) {
			t.Fatalf("close code = %d, want 1012", event.CloseCode)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("guest got no close")
	}
}

// TestGatedSocketSendsNoProbeAfterAHostClose pins the probe's own guard: once the host asked for a close, no new ping
// goes out while the close frame waits to be written.
func TestGatedSocketSendsNoProbeAfterAHostClose(t *testing.T) {
	writeClose := make(chan struct{})
	gated := newGatedSocketGuest(false)
	client, stop := startTestHost(t, Config{
		idleProbeInterval:      idleTestInterval,
		beforeSocketCloseWrite: func() { <-writeClose },
	}, gated.testGuest)

	defer stop()

	var pings atomic.Int32
	dialContext, dialCancel := context.WithTimeout(context.Background(), time.Second)

	defer dialCancel()

	connection, _, err := websocket.Dial(dialContext, "ws://unix/gated", &websocket.DialOptions{
		HTTPClient: client,
		OnPingReceived: func(context.Context, []byte) bool {
			pings.Add(1)

			return false
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	defer connection.CloseNow()

	handle := gated.waitOpened(t)

	go func() {
		_, _, _ = connection.Read(context.Background())
	}()

	deadline := time.Now().Add(3 * time.Second)

	for pings.Load() < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("peer saw %d pings before the close, want at least 2", pings.Load())
		}

		time.Sleep(idleTestInterval)
	}

	if !gated.host.CloseSocket(handle, int(websocket.StatusServiceRestart), "mndw updating") {
		t.Fatal("CloseSocket refused the socket")
	}

	// A probe already in flight may still land.
	time.Sleep(2 * idleTestInterval)

	before := pings.Load()

	time.Sleep(10 * idleTestInterval)

	if after := pings.Load(); after != before {
		t.Fatalf("peer saw %d pings after the host asked for a close, want 0", after-before)
	}

	close(writeClose)

	select {
	case event := <-gated.closed:
		if event.CloseCode != int(websocket.StatusServiceRestart) {
			t.Fatalf("close code = %d, want 1012", event.CloseCode)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("guest got no close")
	}
}
