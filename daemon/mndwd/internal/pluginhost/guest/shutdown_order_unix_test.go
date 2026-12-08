//go:build unix

package guest

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndwd/internal/manifest"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
	"mndwd/internal/pluginhost/services"
)

// playedGuest is the guest's end of the host connection, played by the test.
type playedGuest struct {
	t          *testing.T
	connection net.Conn
	standIn    *exec.Cmd
	launched   chan struct{}
}

// launch gives the host one end of a socket pair with small buffers, so one large data frame blocks the host's
// writer, and keeps the other end for the test.
func (played *playedGuest) launch(string, []string, io.Writer, []string, string) (net.Conn, *exec.Cmd, error) {
	descriptors, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		return nil, nil, err
	}

	_ = syscall.SetsockoptInt(descriptors[0], syscall.SOL_SOCKET, syscall.SO_SNDBUF, 4096)
	_ = syscall.SetsockoptInt(descriptors[1], syscall.SOL_SOCKET, syscall.SO_RCVBUF, 4096)

	connections := make([]net.Conn, 2)

	for index, descriptor := range descriptors {
		file := os.NewFile(uintptr(descriptor), "played-guest")
		connections[index], err = net.FileConn(file)

		_ = file.Close()

		if err != nil {
			return nil, nil, err
		}
	}

	standIn := exec.Command("sleep", "60")

	if err := standIn.Start(); err != nil {
		return nil, nil, err
	}

	played.connection, played.standIn = connections[1], standIn

	close(played.launched)

	return connections[0], standIn, nil
}

func (played *playedGuest) read() (map[string]any, []byte) {
	played.t.Helper()

	_ = played.connection.SetReadDeadline(time.Now().Add(2 * time.Second))

	value, err := frame.DecodeFrame(played.connection)
	if err != nil {
		played.t.Fatalf("read host frame: %v", err)
	}

	header := make(map[string]any, len(value.Header))

	for name, raw := range value.Header {
		var decoded any

		_ = json.Unmarshal(raw, &decoded)
		header[name] = decoded
	}

	return header, value.Payload
}

func (played *playedGuest) write(fields map[string]any, payload []byte) {
	played.t.Helper()

	wire, err := frame.EncodeFrame(makeFrame(fields["t"].(string), withoutType(fields), payload))
	if err != nil {
		played.t.Fatal(err)
	}

	_ = played.connection.SetWriteDeadline(time.Now().Add(2 * time.Second))

	if _, err := played.connection.Write(wire); err != nil {
		played.t.Fatalf("write guest frame: %v", err)
	}
}

func withoutType(fields map[string]any) map[string]any {
	result := make(map[string]any, len(fields))

	for name, value := range fields {
		if name != "t" {
			result[name] = value
		}
	}

	return result
}

func TestShutdownPassesQueuedWebSocketDataWithoutDisturbingGuest(t *testing.T) {
	directory, err := os.MkdirTemp("", "mndw-so")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(directory) })

	storage, err := services.NewStorage(filepath.Join(directory, "data"))
	if err != nil {
		t.Fatal(err)
	}

	played := &playedGuest{t: t, launched: make(chan struct{})}
	guest := New(Config{
		PluginID: "test.plugin", Storage: storage, GateService: func(string) error { return nil },
		Routes: []manifest.BackendRoute{
			{ID: "one", Transport: "websocket", Path: "/one"},
			{ID: "two", Transport: "websocket", Path: "/two"},
		},
		ShutdownTimeout: 2 * time.Second, launch: played.launch,
	})
	socketPath := filepath.Join(directory, "host.sock")
	runContext, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)

	go func() {
		runDone <- core.Run(runContext, core.Config{SocketPath: socketPath, PluginID: "test.plugin", ProtocolVersion: 1, PluginScope: core.NewScope()}, guest)
	}()

	t.Cleanup(func() {
		cancel()

		if played.standIn != nil {
			_ = played.standIn.Process.Kill()
		}

		<-runDone
	})

	<-played.launched
	played.read()
	played.write(map[string]any{"t": "ready", "proto": 1}, nil)

	client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
	}}}

	waitForReady(t, client)

	// The test answers each ws.open itself, so each browser dials while the test reads the call.
	sids := make(map[string]uint64, 2)
	browsers := make(map[string]*websocket.Conn, 2)

	for _, path := range []string{"/one", "/two"} {
		dialed := make(chan *websocket.Conn, 1)

		go func() {
			connection, _, err := websocket.Dial(context.Background(), "ws://unix"+path, &websocket.DialOptions{HTTPClient: client})
			if err != nil {
				t.Errorf("dial %s: %v", path, err)
			}

			dialed <- connection
		}()

		call, _ := played.read()

		played.write(map[string]any{"t": "ok", "id": call["id"]}, nil)

		sids[path] = uint64(call["sid"].(float64))
		browsers[path] = <-dialed

		if browsers[path] == nil {
			t.FailNow()
		}

		defer browsers[path].CloseNow()
	}

	message := bytes.Repeat([]byte("x"), 32<<10)

	for _, path := range []string{"/one", "/two"} {
		if err := browsers[path].Write(context.Background(), websocket.MessageText, message); err != nil {
			t.Fatalf("browser write %s: %v", path, err)
		}
	}

	// The first stream's frame is blocked in the writer, and the second waits in the data lane behind it.
	first, firstOK := guest.stream(sids["/one"])
	second, secondOK := guest.stream(sids["/two"])

	if !firstOK || !secondOK {
		t.Fatal("WebSocket streams are not registered")
	}

	waitFor := func(what string, condition func() bool) {
		t.Helper()

		deadline := time.Now().Add(2 * time.Second)

		for !condition() {
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %s", what)
			}

			runtime.Gosched()
		}
	}
	sending := func(stream *guestStream) bool {
		stream.mu.Lock()

		defer stream.mu.Unlock()

		return stream.sending
	}

	waitFor("both streams to be sending, one frame queued", func() bool {
		return sending(first) && sending(second) && len(guest.writer.data) == 1
	})

	cancel()
	waitFor("shutdown to be queued", func() bool { return len(guest.writer.control) == 1 })

	// Whichever browser message reached the guest first is the blocked one; the other stream's frame is queued.
	var order []string

	for len(order) < 3 {
		header, _ := played.read()
		kind := header["t"].(string)

		if kind == "data" {
			kind += map[uint64]string{sids["/one"]: ":one", sids["/two"]: ":two"}[uint64(header["sid"].(float64))]
		}

		order = append(order, kind)
	}

	blocked := map[string]bool{"data:one": true, "data:two": true}

	if !blocked[order[0]] || order[1] != "shutdown" || !blocked[order[2]] || order[0] == order[2] {
		t.Fatalf("host frames = %v, want the blocked data, then shutdown ahead of the other stream's queued data", order)
	}

	// No credit for the late frame; the guest saves state and the host still answers.
	played.write(map[string]any{"t": "call", "id": 1, "op": "storage.put", "name": "state"}, []byte("document"))

	for {
		header, _ := played.read()

		if header["t"] == "ok" && header["id"] == float64(1) {
			break
		}

		if header["t"] == "err" {
			t.Fatalf("storage.put during shutdown: %v", header)
		}
	}

	_ = played.standIn.Process.Kill()

	select {
	case <-runDone:
		runDone <- nil
	case <-time.After(3 * time.Second):
		t.Fatal("host did not stop after the guest exited")
	}

	if err := guest.Err(); err != nil {
		t.Fatalf("guest error = %v, want none", err)
	}
}
