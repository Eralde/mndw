package eventsocket

import (
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"mndwd/internal/events"
)

func TestServerSocketModeIs0600(t *testing.T) {
	path := eventSocketTestPath(t)
	server := NewServer(path, "demo", []string{"wan"}, events.NewBus(), nil)

	if err := server.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("event socket mode = %o, want 600", got)
	}
}

func TestServerRemovesStaleSocketFileBeforeListen(t *testing.T) {
	path := eventSocketTestPath(t)
	stale, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}

	unixListener, ok := stale.(*net.UnixListener)

	if !ok {
		t.Fatal("Unix listener has unexpected type")
	}

	unixListener.SetUnlinkOnClose(false)

	err = stale.Close()
	if err != nil {
		t.Fatal(err)
	}

	_, err = os.Lstat(path)
	if err != nil {
		t.Fatalf("stale socket path is missing: %v", err)
	}

	server := NewServer(path, "demo", []string{"wan"}, events.NewBus(), nil)

	err = server.Start()
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}

	if info.Mode()&os.ModeSocket == 0 {
		t.Fatalf("event socket path mode = %v, want Unix socket", info.Mode())
	}
}

func TestServerCloseDropsAClientThatDoesNotReadWithinTheDrainTime(t *testing.T) {
	path := eventSocketTestPath(t)
	server := NewServer(path, "demo", []string{"wan"}, events.NewBus(), nil)
	server.drainTimeout = 20 * time.Millisecond

	if err := server.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	_, transport, _ := subscribeToEventSocket(t, path, []string{"wan"})

	defer transport.CloseIdleConnections()

	closed := make(chan struct{})

	go func() {
		_ = server.Close()

		close(closed)
	}()

	select {
	case <-closed:
	case <-time.After(2 * time.Second):
		t.Fatal("Close did not return while a client held its connection without reading")
	}

	handlersDone := make(chan struct{})

	go func() {
		server.handlers.Wait()
		close(handlersDone)
	}()

	select {
	case <-handlersDone:
	case <-time.After(time.Second):
		t.Fatal("a WebSocket handler is still running after Close returned")
	}
}

func eventSocketTestPath(t *testing.T) string {
	t.Helper()

	directory, err := os.MkdirTemp("", "evs")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(directory) })

	return filepath.Join(directory, "events.sock")
}
