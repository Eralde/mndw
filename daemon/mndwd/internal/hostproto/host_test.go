//go:build hostproto

package hostproto

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/coder/websocket"
)

const testGuestEnvironment = "MNDW_HOSTPROTO_TEST_GUEST"
const testGuestModeEnvironment = "MNDW_HOSTPROTO_TEST_GUEST_MODE"

func TestMain(m *testing.M) {
	if os.Getenv(testGuestEnvironment) == "1" {
		file := os.NewFile(3, "host-proto-test-guest")

		if file == nil {
			os.Exit(2)
		}

		if err := runTestGuest(file); err != nil {
			_, _ = fmt.Fprintln(os.Stderr, err)

			os.Exit(1)
		}

		os.Exit(0)
	}

	os.Exit(m.Run())
}

func TestPrototypeAnswersStateAndEcho(t *testing.T) {
	root := newSocketTestDir(t)
	guestPath, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	t.Setenv(testGuestEnvironment, "1")
	t.Setenv(testGuestModeEnvironment, "normal")
	t.Setenv("GORACE", "atexit_sleep_ms=0")
	t.Setenv("MNDW_BACKEND_SOCKET", filepath.Join(root, "host.sock"))
	t.Setenv("MNDW_BACKEND_PROTOCOL", "1")
	t.Setenv("MNDW_PLUGIN_ID", "prototype-test")

	cfg, err := parseHostConfig([]string{"--guest", guestPath})
	if err != nil {
		t.Fatal(err)
	}

	hosts, err := startHosts(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}

	defer closeHosts(hosts)

	client := unixHTTPClient(cfg.socketPaths[0])

	defer client.CloseIdleConnections()

	response, err := client.Get("http://mndw/state")
	if err != nil {
		t.Fatal(err)
	}

	body, readErr := io.ReadAll(response.Body)
	closeErr := response.Body.Close()

	if readErr != nil {
		t.Fatal(readErr)
	}

	if closeErr != nil {
		t.Fatal(closeErr)
	}

	if response.StatusCode != http.StatusOK || string(body) != `{"state":"ready"}` {
		t.Fatalf("GET /state = %d %q, want 200 %q", response.StatusCode, body, `{"state":"ready"}`)
	}

	response, err = client.Get("http://mndw/_mndw/ready")
	if err != nil {
		t.Fatal(err)
	}

	var readiness struct {
		PluginID        string `json:"pluginId"`
		ProtocolVersion int    `json:"protocolVersion"`
	}

	if err := json.NewDecoder(response.Body).Decode(&readiness); err != nil {
		t.Fatal(err)
	}

	_ = response.Body.Close()

	if response.StatusCode != http.StatusOK || readiness.PluginID != "prototype-test" || readiness.ProtocolVersion != 1 {
		t.Fatalf("readiness = %d %#v, want 200 plugin prototype-test protocol 1", response.StatusCode, readiness)
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://mndw/trace", &websocket.DialOptions{HTTPClient: client})
	if err != nil {
		t.Fatal(err)
	}

	defer connection.CloseNow()

	if err := connection.Write(ctx, websocket.MessageText, []byte(`{"type":"start"}`)); err != nil {
		t.Fatal(err)
	}

	messageType, message, err := connection.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}

	wantMessage := `{"type":"error","code":"INVALID_INPUT","message":"Invalid message"}`

	if messageType != websocket.MessageText || string(message) != wantMessage {
		t.Fatalf("WebSocket echo = (%v, %q), want text %q", messageType, message, wantMessage)
	}
}

func TestPrototypeSharedModeServesEverySocket(t *testing.T) {
	root := newSocketTestDir(t)
	guestPath, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	t.Setenv(testGuestEnvironment, "1")
	t.Setenv(testGuestModeEnvironment, "normal")
	t.Setenv("GORACE", "atexit_sleep_ms=0")

	cfg, err := parseHostConfig([]string{"--guest", guestPath, "--guests", "2", "--socket-dir", root})
	if err != nil {
		t.Fatal(err)
	}

	hosts, err := startHosts(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}

	defer closeHosts(hosts)

	for _, socketPath := range cfg.socketPaths {
		client := unixHTTPClient(socketPath)
		response, err := client.Get("http://mndw/state")
		if err != nil {
			t.Fatalf("GET /state through %s: %v", filepath.Base(socketPath), err)
		}

		body, readErr := io.ReadAll(response.Body)
		closeErr := response.Body.Close()

		client.CloseIdleConnections()

		if readErr != nil {
			t.Fatal(readErr)
		}

		if closeErr != nil {
			t.Fatal(closeErr)
		}

		if response.StatusCode != http.StatusOK || string(body) != `{"state":"ready"}` {
			t.Fatalf("GET /state through %s = %d %q, want 200 %q", filepath.Base(socketPath), response.StatusCode, body, `{"state":"ready"}`)
		}
	}
}

func TestGuestProtocolErrorsReportFailure(t *testing.T) {
	for _, mode := range []string{"wrong-id", "bad-length", "unknown-type"} {
		t.Run(mode, func(t *testing.T) {
			host, client := startTestHost(t, mode, context.Background())

			response, err := client.Get("http://mndw/state")
			if err != nil {
				t.Fatal(err)
			}

			_ = response.Body.Close()

			if response.StatusCode != http.StatusBadGateway {
				t.Fatalf("GET /state status = %d, want %d", response.StatusCode, http.StatusBadGateway)
			}

			select {
			case failure := <-host.failure:
				if failure == nil {
					t.Fatal("host reported a nil guest failure")
				}
			default:
				t.Fatal("host did not report guest protocol failure")
			}

			select {
			case <-host.processDone:
			case <-time.After(time.Second):
				t.Fatal("guest process remained alive after protocol failure")
			}
		})
	}
}

func TestCancelClosesSocketAndWaitsForGuest(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	host, _ := startTestHost(t, "normal", ctx)

	cancel()

	select {
	case <-host.processDone:
	case <-time.After(time.Second):
		t.Fatal("guest process Wait did not return after context cancellation")
	}

	if _, err := os.Lstat(host.socketPath); !os.IsNotExist(err) {
		t.Fatalf("socket path still exists after context cancellation: %v", err)
	}
}

func TestGuestExitReportsFailure(t *testing.T) {
	host, _ := startTestHost(t, "exit", context.Background())

	select {
	case failure := <-host.failure:
		if failure == nil {
			t.Fatal("host reported a nil guest failure")
		}
	case <-time.After(time.Second):
		t.Fatal("host did not report guest exit")
	}
}

func TestWriteFrameUsesFixedBigEndianBytesAndReadFrameDecodesThem(t *testing.T) {
	var output bytes.Buffer

	if err := writeFrame(&output, protocolHeader{Type: "ok"}, []byte("xy")); err != nil {
		t.Fatal(err)
	}

	want := []byte{0, 0, 0, 13, '{', '"', 't', '"', ':', '"', 'o', 'k', '"', '}', '\n', 'x', 'y'}

	if !bytes.Equal(output.Bytes(), want) {
		t.Fatalf("writeFrame bytes = %v, want %v", output.Bytes(), want)
	}

	header, payload, err := readFrame(bytes.NewReader(want))
	if err != nil {
		t.Fatal(err)
	}

	if header.Type != "ok" || string(payload) != "xy" {
		t.Fatalf("readFrame = (%#v, %q), want type ok and payload xy", header, payload)
	}
}

func TestReadFrameRejectsInvalidLengthsSeparatorsAndPayloadSize(t *testing.T) {
	tooLong := make([]byte, 4)

	binary.BigEndian.PutUint32(tooLong, maxFrameHeader+1+maxFrameBody+1)

	oversizedPayload := append([]byte("{\"t\":\"ok\"}\n"), bytes.Repeat([]byte{'x'}, maxFrameBody+1)...)

	tests := []struct {
		name  string
		frame []byte
	}{
		{name: "zero length", frame: []byte{0, 0, 0, 0}},
		{name: "over maximum frame length", frame: tooLong},
		{name: "missing newline", frame: frameBytes([]byte("{}xy"))},
		{name: "payload over limit", frame: frameBytes(oversizedPayload)},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if _, _, err := readFrame(bytes.NewReader(test.frame)); err == nil {
				t.Fatal("readFrame succeeded, want an error")
			}
		})
	}
}

func frameBytes(body []byte) []byte {
	frame := make([]byte, 4+len(body))

	binary.BigEndian.PutUint32(frame[:4], uint32(len(body)))
	copy(frame[4:], body)

	return frame
}

func startTestHost(t *testing.T, mode string, ctx context.Context) (*prototypeHost, *http.Client) {
	t.Helper()

	root := newSocketTestDir(t)
	guestPath, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	t.Setenv(testGuestEnvironment, "1")
	t.Setenv(testGuestModeEnvironment, mode)
	t.Setenv("GORACE", "atexit_sleep_ms=0")
	t.Setenv("MNDW_BACKEND_SOCKET", filepath.Join(root, "host.sock"))
	t.Setenv("MNDW_BACKEND_PROTOCOL", "1")
	t.Setenv("MNDW_PLUGIN_ID", "prototype-test")

	cfg, err := parseHostConfig([]string{"--guest", guestPath})
	if err != nil {
		t.Fatal(err)
	}

	hosts, err := startHosts(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		closeHosts(hosts)
	})

	client := unixHTTPClient(cfg.socketPaths[0])

	t.Cleanup(func() {
		client.CloseIdleConnections()
	})

	return hosts[0], client
}

func newSocketTestDir(t *testing.T) string {
	t.Helper()

	directory, err := os.MkdirTemp("", "hp-")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		if err := os.RemoveAll(directory); err != nil {
			t.Errorf("remove socket test directory: %v", err)
		}
	})

	return directory
}

func unixHTTPClient(socketPath string) *http.Client {
	return &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
	}}}
}

func runTestGuest(file *os.File) error {
	defer file.Close()

	if _, _, err := readFrame(file); err != nil {
		return err
	}

	if err := writeFrame(file, protocolHeader{Type: "ready"}, nil); err != nil {
		return err
	}

	if os.Getenv(testGuestModeEnvironment) == "exit" {
		return nil
	}

	for {
		request, _, err := readFrame(file)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}

			return err
		}

		switch request.Type {
		case "call":
			switch request.Op {
			case "http.request":
				if os.Getenv(testGuestModeEnvironment) == "bad-length" {
					_, err = file.Write([]byte{0, 0, 0, 0})

					break
				}

				if os.Getenv(testGuestModeEnvironment) == "unknown-type" {
					err = writeFrame(file, protocolHeader{Type: "unexpected", ID: request.ID}, nil)

					break
				}

				responseID := request.ID

				if os.Getenv(testGuestModeEnvironment) == "wrong-id" {
					responseID += "-wrong"
				}

				err = writeFrame(file, protocolHeader{
					Type:    "ok",
					ID:      responseID,
					Status:  http.StatusOK,
					Headers: map[string]string{"Content-Type": "application/json"},
				}, []byte(`{"state":"ready"}`))
			case "ws.open":
				err = writeFrame(file, protocolHeader{Type: "ok", ID: request.ID, SID: "trace"}, nil)
			default:
				return fmt.Errorf("unexpected call operation %q", request.Op)
			}
		case "data":
			err = writeFrame(file, protocolHeader{Type: "data", SID: request.SID}, []byte(`{"type":"error","code":"INVALID_INPUT","message":"Invalid message"}`))
		default:
			return fmt.Errorf("unexpected host frame %q", request.Type)
		}

		if err != nil {
			return err
		}
	}
}
