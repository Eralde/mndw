package backend

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	contractprotocol "github.com/eralde/mndw/daemon/contracts-go/protocol"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
)

func newWebSocketPairForProxyTest(t *testing.T) (*websocket.Conn, *websocket.Conn, net.Conn) {
	t.Helper()

	type acceptedWebSocket struct {
		connection *websocket.Conn
		browser    net.Conn
	}

	accepted := make(chan acceptedWebSocket, 1)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		captureWriter := &webSocketCaptureResponseWriter{ResponseWriter: writer}
		connection, err := websocket.Accept(captureWriter, request, nil)
		if err != nil {
			return
		}

		accepted <- acceptedWebSocket{connection: connection, browser: captureWriter.connection}
	}))

	t.Cleanup(server.Close)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	peer, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial websocket test peer: %v", err)
	}

	select {
	case acceptedPair := <-accepted:
		t.Cleanup(func() {
			_ = acceptedPair.connection.CloseNow()
			_ = acceptedPair.browser.Close()
			_ = peer.CloseNow()
		})

		return acceptedPair.connection, peer, acceptedPair.browser
	case <-ctx.Done():
		_ = peer.CloseNow()

		t.Fatal("websocket test server did not accept peer")
	}

	return nil, nil, nil
}

type capturedWebSocketFrame struct {
	opcode  byte
	payload []byte
}

type webSocketFrameCapture struct {
	mu                sync.Mutex
	buffer            []byte
	handshakeComplete bool
	frames            []capturedWebSocketFrame
}

func (capture *webSocketFrameCapture) record(data []byte) {
	capture.mu.Lock()

	defer capture.mu.Unlock()

	capture.recordLocked(data)
}

func (capture *webSocketFrameCapture) recordLocked(data []byte) {
	capture.buffer = append(capture.buffer, data...)

	if !capture.handshakeComplete {
		const handshakeEnd = "\r\n\r\n"
		index := bytes.Index(capture.buffer, []byte(handshakeEnd))

		if index < 0 {
			return
		}

		capture.buffer = capture.buffer[index+len(handshakeEnd):]
		capture.handshakeComplete = true
	}

	for len(capture.buffer) >= 2 {
		first := capture.buffer[0]
		second := capture.buffer[1]
		payloadLength := uint64(second & 0x7f)
		headerLength := 2

		switch payloadLength {
		case 126:
			if len(capture.buffer) < 4 {
				return
			}

			payloadLength = uint64(capture.buffer[2])<<8 | uint64(capture.buffer[3])
			headerLength = 4
		}

		masked := second&0x80 != 0
		maskOffset := headerLength

		if masked {
			headerLength += 4
		}

		if uint64(len(capture.buffer)) < uint64(headerLength)+payloadLength {
			return
		}

		payload := bytes.Clone(capture.buffer[headerLength : headerLength+int(payloadLength)])

		if masked {
			mask := capture.buffer[maskOffset : maskOffset+4]

			for index := range payload {
				payload[index] ^= mask[index%4]
			}
		}

		capture.frames = append(capture.frames, capturedWebSocketFrame{opcode: first & 0x0f, payload: payload})
		capture.buffer = capture.buffer[headerLength+int(payloadLength):]
	}
}

func (capture *webSocketFrameCapture) snapshot() []capturedWebSocketFrame {
	capture.mu.Lock()

	defer capture.mu.Unlock()

	frames := make([]capturedWebSocketFrame, len(capture.frames))

	for index, frame := range capture.frames {
		frames[index] = capturedWebSocketFrame{opcode: frame.opcode, payload: bytes.Clone(frame.payload)}
	}

	return frames
}

type webSocketFrameCaptureConn struct {
	net.Conn
	captureReads bool
	capture      *webSocketFrameCapture
}

type blockedWebSocketWriteConn struct {
	net.Conn
	handshakeDone atomic.Bool
	handshakeMu   sync.Mutex
	handshakeTail []byte
	blocked       chan struct{}
	release       chan struct{}
	closed        chan struct{}
	blockedOnce   sync.Once
	closeOnce     sync.Once
	releaseOnce   sync.Once
}

func (connection *blockedWebSocketWriteConn) Read(buffer []byte) (int, error) {
	readBytes, err := connection.Conn.Read(buffer)

	if readBytes > 0 && !connection.handshakeDone.Load() {
		connection.handshakeMu.Lock()

		handshake := append(connection.handshakeTail, buffer[:readBytes]...)

		if bytes.Contains(handshake, []byte("\r\n\r\n")) {
			connection.handshakeDone.Store(true)
		} else if len(handshake) > 3 {
			connection.handshakeTail = bytes.Clone(handshake[len(handshake)-3:])
		}

		connection.handshakeMu.Unlock()
	}

	return readBytes, err
}

func (connection *blockedWebSocketWriteConn) Write(buffer []byte) (int, error) {
	if connection.handshakeDone.Load() {
		connection.blockedOnce.Do(func() {
			close(connection.blocked)
		})

		select {
		case <-connection.release:
			return connection.Conn.Write(buffer)
		case <-connection.closed:
			return 0, net.ErrClosed
		}
	}

	return connection.Conn.Write(buffer)
}

func (connection *blockedWebSocketWriteConn) Release() {
	connection.releaseOnce.Do(func() {
		close(connection.release)
	})
}

func (connection *blockedWebSocketWriteConn) Close() error {
	connection.closeOnce.Do(func() {
		close(connection.closed)
	})

	return connection.Conn.Close()
}

func (connection *webSocketFrameCaptureConn) Read(buffer []byte) (int, error) {
	readBytes, err := connection.Conn.Read(buffer)

	if connection.captureReads && readBytes > 0 {
		connection.capture.record(buffer[:readBytes])
	}

	return readBytes, err
}

func (connection *webSocketFrameCaptureConn) Write(buffer []byte) (int, error) {
	if connection.captureReads {
		return connection.Conn.Write(buffer)
	}

	// The peer can read the bytes before Conn.Write returns, so keep snapshots behind recording.
	connection.capture.mu.Lock()

	defer connection.capture.mu.Unlock()

	writtenBytes, err := connection.Conn.Write(buffer)

	if writtenBytes > 0 {
		connection.capture.recordLocked(buffer[:writtenBytes])
	}

	return writtenBytes, err
}

func newFrameCaptureWebSocketPairForProxyTest(
	t *testing.T,
	captureReads bool,
) (*websocket.Conn, *websocket.Conn, *webSocketFrameCapture, net.Conn) {
	t.Helper()

	type acceptedWebSocket struct {
		connection *websocket.Conn
		browser    net.Conn
	}

	accepted := make(chan acceptedWebSocket, 1)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		captureWriter := &webSocketCaptureResponseWriter{ResponseWriter: writer}
		connection, err := websocket.Accept(captureWriter, request, nil)
		if err != nil {
			return
		}

		accepted <- acceptedWebSocket{connection: connection, browser: captureWriter.connection}
	}))

	t.Cleanup(server.Close)

	capture := &webSocketFrameCapture{}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			connection, err := (&net.Dialer{}).DialContext(ctx, network, address)
			if err != nil {
				return nil, err
			}

			return &webSocketFrameCaptureConn{Conn: connection, captureReads: captureReads, capture: capture}, nil
		},
	}

	t.Cleanup(transport.CloseIdleConnections)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	peer, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: transport},
	})
	if err != nil {
		t.Fatalf("dial frame-counting websocket test peer: %v", err)
	}

	select {
	case acceptedPair := <-accepted:
		t.Cleanup(func() {
			_ = acceptedPair.connection.CloseNow()
			_ = acceptedPair.browser.Close()
			_ = peer.CloseNow()
		})

		return acceptedPair.connection, peer, capture, acceptedPair.browser
	case <-ctx.Done():
		_ = peer.CloseNow()

		t.Fatal("frame-counting websocket test server did not accept peer")
	}

	return nil, nil, nil, nil
}

func newBlockedWriteWebSocketPairForProxyTest(
	t *testing.T,
) (*websocket.Conn, *websocket.Conn, *blockedWebSocketWriteConn) {
	t.Helper()

	accepted := make(chan *websocket.Conn, 1)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		connection, err := websocket.Accept(writer, request, nil)
		if err != nil {
			return
		}

		accepted <- connection
	}))

	t.Cleanup(server.Close)

	blockedConnections := make(chan *blockedWebSocketWriteConn, 1)
	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			connection, err := (&net.Dialer{}).DialContext(ctx, network, address)
			if err != nil {
				return nil, err
			}

			blocked := &blockedWebSocketWriteConn{
				Conn:    connection,
				blocked: make(chan struct{}),
				release: make(chan struct{}),
				closed:  make(chan struct{}),
			}
			blockedConnections <- blocked

			return blocked, nil
		},
	}

	t.Cleanup(transport.CloseIdleConnections)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	peer, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: transport},
	})
	if err != nil {
		t.Fatalf("dial blocked-write websocket test peer: %v", err)
	}

	select {
	case connection := <-accepted:
		var blocked *blockedWebSocketWriteConn

		select {
		case blocked = <-blockedConnections:
		case <-ctx.Done():
			_ = connection.CloseNow()
			_ = peer.CloseNow()

			t.Fatal("websocket test transport did not connect")
		}

		t.Cleanup(func() {
			_ = connection.CloseNow()
			_ = peer.CloseNow()
		})

		return connection, peer, blocked
	case <-ctx.Done():
		_ = peer.CloseNow()

		t.Fatal("websocket test server did not accept peer")
	}

	return nil, nil, nil
}

func startWebSocketProxyForTest(t *testing.T, readLimit int64) (*websocket.Conn, *websocket.Conn) {
	t.Helper()

	backend, upstreamProxy, _ := newWebSocketPairForProxyTest(t)
	browser := startWebSocketProxyWithUpstreamForTest(t, upstreamProxy, readLimit)

	backend.SetReadLimit(readLimit * 2)

	return browser, backend
}

func startWebSocketProxyWithUpstreamForTest(t *testing.T, upstream *websocket.Conn, readLimit int64) *websocket.Conn {
	t.Helper()

	return startWebSocketProxyWithUpstreamAndWatchdogTicksForTest(t, upstream, readLimit, nil)
}

func startWebSocketProxyWithUpstreamAndWatchdogTicksForTest(
	t *testing.T,
	upstream *websocket.Conn,
	readLimit int64,
	ticks <-chan time.Time,
) *websocket.Conn {
	t.Helper()

	clientProxy, browser, browserConn := newWebSocketPairForProxyTest(t)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})

	clientProxy.SetReadLimit(readLimit)
	browser.SetReadLimit(readLimit * 2)
	upstream.SetReadLimit(readLimit)

	go func() {
		proxyWebSocketWithBrowserConn(ctx, clientProxy, upstream, browserConn, nil, "test-plugin", "test-route", ticks)
		close(done)
	}()

	t.Cleanup(func() {
		_ = browser.CloseNow()
		_ = upstream.CloseNow()

		cancel()

		select {
		case <-done:
		case <-time.After(time.Second):
			t.Error("websocket proxy did not stop")
		}
	})

	return browser
}

func sendWebSocketWatchdogTick(t *testing.T, ticks chan<- time.Time) {
	t.Helper()

	select {
	case ticks <- time.Now():
	case <-time.After(time.Second):
		t.Fatal("websocket watchdog did not receive a tick")
	}
}

func startWebSocketProxyWithFrameCaptureForTest(
	t *testing.T,
) (*websocket.Conn, *websocket.Conn, *webSocketFrameCapture, *webSocketFrameCapture) {
	t.Helper()

	backend, upstreamProxy, upstreamCapture, _ := newFrameCaptureWebSocketPairForProxyTest(t, false)
	clientProxy, browser, browserCapture, browserConn := newFrameCaptureWebSocketPairForProxyTest(t, true)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})

	clientProxy.SetReadLimit(websocketProxyReadLimit)
	browser.SetReadLimit(websocketProxyReadLimit * 2)
	upstreamProxy.SetReadLimit(websocketProxyReadLimit)
	backend.SetReadLimit(websocketProxyReadLimit * 2)

	go func() {
		proxyWebSocketWithBrowserConn(ctx, clientProxy, upstreamProxy, browserConn, nil, "test-plugin", "test-route", nil)
		close(done)
	}()

	t.Cleanup(func() {
		_ = browser.CloseNow()
		_ = backend.CloseNow()
		_ = upstreamProxy.CloseNow()
		_ = clientProxy.CloseNow()

		cancel()

		select {
		case <-done:
		case <-time.After(time.Second):
			t.Error("frame-counting websocket proxy did not stop")
		}
	})

	return browser, backend, upstreamCapture, browserCapture
}

func TestGatewayWebSocketClosesBlockedUpstreamWriteAfterBrowserLeaves(t *testing.T) {
	backend, upstreamProxy, blocked := newBlockedWriteWebSocketPairForProxyTest(t)
	ticks := make(chan time.Time)
	browser := startWebSocketProxyWithUpstreamAndWatchdogTicksForTest(t, upstreamProxy, 1024, ticks)
	writeContext, cancelWrite := context.WithTimeout(context.Background(), time.Second)

	defer cancelWrite()

	if err := browser.Write(writeContext, websocket.MessageBinary, []byte("browser message")); err != nil {
		t.Fatalf("write browser message: %v", err)
	}

	select {
	case <-blocked.blocked:
	case <-time.After(time.Second):
		t.Fatal("proxy did not block while writing to upstream")
	}

	if err := browser.CloseNow(); err != nil {
		t.Fatalf("close browser: %v", err)
	}

	backendRead := make(chan error, 1)

	go func() {
		_, _, err := backend.Read(context.Background())
		backendRead <- err
	}()

	sendWebSocketWatchdogTick(t, ticks)
	sendWebSocketWatchdogTick(t, ticks)

	select {
	case err := <-backendRead:
		if err == nil {
			t.Fatal("backend read succeeded after the browser left")
		}
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("upstream hop stayed open after the browser left during a blocked write")
	}
}

func TestGatewayWebSocketKeepsBrowserOpenWhileUpstreamWriteIsBlocked(t *testing.T) {
	backend, upstreamProxy, blocked := newBlockedWriteWebSocketPairForProxyTest(t)
	ticks := make(chan time.Time)
	browser := startWebSocketProxyWithUpstreamAndWatchdogTicksForTest(t, upstreamProxy, 1024, ticks)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	if err := browser.Write(ctx, websocket.MessageText, []byte("browser message")); err != nil {
		t.Fatalf("write browser message: %v", err)
	}

	select {
	case <-blocked.blocked:
	case <-ctx.Done():
		t.Fatal("proxy did not block while writing to upstream")
	}

	for range 4 {
		sendWebSocketWatchdogTick(t, ticks)
	}

	select {
	case <-blocked.closed:
		t.Fatal("upstream write was closed while browser remained connected")
	default:
	}

	blocked.Release()

	_, message, err := backend.Read(ctx)
	if err != nil || string(message) != "browser message" {
		t.Fatalf("backend read = %q, %v; want browser message", message, err)
	}

	if err := backend.Write(ctx, websocket.MessageText, []byte("plugin reply")); err != nil {
		t.Fatalf("plugin reply: %v", err)
	}

	_, message, err = browser.Read(ctx)
	if err != nil || string(message) != "plugin reply" {
		t.Fatalf("browser read = %q, %v; want plugin reply", message, err)
	}
}

func TestGatewayWebSocketFrameCountsForSmallAndLargeMessages(t *testing.T) {
	for _, direction := range []struct {
		name             string
		backendToBrowser bool
	}{
		{name: "browser to backend"},
		{name: "backend to browser", backendToBrowser: true},
	} {
		for _, message := range []struct {
			name                    string
			payload                 []byte
			fragmented              bool
			wantFramePayloadLengths []int
		}{
			{name: "fragmented small", payload: []byte("small websocket payload"), fragmented: true, wantFramePayloadLengths: []int{23}},
			{name: "exact buffer", payload: bytes.Repeat([]byte("x"), websocketProxyBufferSize), wantFramePayloadLengths: []int{websocketProxyBufferSize}},
			{
				name:                    "one byte over buffer",
				payload:                 bytes.Repeat([]byte("x"), websocketProxyBufferSize+1),
				wantFramePayloadLengths: []int{websocketProxyBufferSize + 1, 0},
			},
			{
				name:                    "large message",
				payload:                 bytes.Repeat([]byte("x"), 20000),
				wantFramePayloadLengths: []int{websocketProxyBufferSize + 1, websocketProxyBufferSize + 1, 20000 - 2*(websocketProxyBufferSize+1), 0},
			},
		} {
			t.Run(direction.name+"/"+message.name, func(t *testing.T) {
				browser, backend, upstreamCapture, browserCapture := startWebSocketProxyWithFrameCaptureForTest(t)
				ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				sentinelPayload := []byte("frame capture sentinel")

				defer cancel()

				sender, receiver := browser, backend
				capture := upstreamCapture

				if direction.backendToBrowser {
					sender, receiver = backend, browser
					capture = browserCapture
				}

				if message.fragmented {
					writer, err := sender.Writer(ctx, websocket.MessageBinary)
					if err != nil {
						t.Fatalf("open fragmented source message: %v", err)
					}

					split := len(message.payload) / 2

					if _, err := writer.Write(message.payload[:split]); err != nil {
						t.Fatalf("write first source fragment: %v", err)
					}

					if _, err := writer.Write(message.payload[split:]); err != nil {
						t.Fatalf("write second source fragment: %v", err)
					}

					if err := writer.Close(); err != nil {
						t.Fatalf("finish fragmented source message: %v", err)
					}
				} else if err := sender.Write(ctx, websocket.MessageBinary, message.payload); err != nil {
					t.Fatalf("write source websocket message: %v", err)
				}

				messageType, payload, err := receiver.Read(ctx)
				if err != nil {
					t.Fatalf("read proxied websocket message: %v", err)
				}

				if messageType != websocket.MessageBinary || !bytes.Equal(payload, message.payload) {
					t.Fatalf("proxied message = (%v, %d bytes, equal=%v), want binary %d-byte payload unchanged",
						messageType, len(payload), bytes.Equal(payload, message.payload), len(message.payload))
				}

				if err := sender.Write(ctx, websocket.MessageBinary, sentinelPayload); err != nil {
					t.Fatalf("write frame-capture sentinel: %v", err)
				}

				messageType, sentinel, err := receiver.Read(ctx)
				if err != nil {
					t.Fatalf("read frame-capture sentinel: %v", err)
				}

				if messageType != websocket.MessageBinary || !bytes.Equal(sentinel, sentinelPayload) {
					t.Fatalf("proxied sentinel = (%v, %q), want binary %q", messageType, sentinel, sentinelPayload)
				}

				frames := capture.snapshot()

				wantFramePayloadLengths := append([]int{}, message.wantFramePayloadLengths...)
				wantFramePayloadLengths = append(wantFramePayloadLengths, len(sentinelPayload))

				if len(frames) != len(wantFramePayloadLengths) {
					t.Fatalf("proxied messages used %d frames, want %d", len(frames), len(wantFramePayloadLengths))
				}

				var framedPayload []byte

				for index, frame := range frames {
					if len(frame.payload) != wantFramePayloadLengths[index] {
						t.Fatalf("frame %d payload length = %d, want %d", index, len(frame.payload), wantFramePayloadLengths[index])
					}

					wantOpcode := byte(0)

					if index == 0 || index == len(message.wantFramePayloadLengths) {
						wantOpcode = 2
					}

					if frame.opcode != wantOpcode {
						t.Fatalf("frame %d opcode = %d, want %d", index, frame.opcode, wantOpcode)
					}

					framedPayload = append(framedPayload, frame.payload...)
				}

				wantFramedPayload := append(append([]byte{}, message.payload...), sentinelPayload...)

				if !bytes.Equal(framedPayload, wantFramedPayload) {
					t.Fatalf("raw frame payload = %d bytes, equal=%v; want %d unchanged bytes",
						len(framedPayload), bytes.Equal(framedPayload, wantFramedPayload), len(wantFramedPayload))
				}
			})
		}
	}
}

func newTruncatedWebSocketBackendForProxyTest(t *testing.T, first, partial []byte) (*websocket.Conn, <-chan error) {
	t.Helper()

	writeResult := make(chan error, 1)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		hijacker, ok := writer.(http.Hijacker)

		if !ok {
			writeResult <- errors.New("test server does not support WebSocket hijacking")

			return
		}

		connection, buffered, err := hijacker.Hijack()
		if err != nil {
			writeResult <- err

			return
		}

		defer connection.Close()

		key := request.Header.Get("Sec-WebSocket-Key")
		acceptHash := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		accept := base64.StdEncoding.EncodeToString(acceptHash[:])
		response := "HTTP/1.1 101 Switching Protocols\r\n" +
			"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n"

		if _, err := buffered.WriteString(response); err != nil {
			writeResult <- err

			return
		}

		if err := buffered.Flush(); err != nil {
			writeResult <- err

			return
		}

		writeFrame := func(opcode byte, payload []byte, declaredLength uint16) error {
			header := []byte{opcode, 126, byte(declaredLength >> 8), byte(declaredLength)}

			if _, err := connection.Write(header); err != nil {
				return err
			}

			_, err := connection.Write(payload)

			return err
		}

		if err := writeFrame(0x01, first, uint16(len(first))); err != nil {
			writeResult <- err

			return
		}

		writeResult <- writeFrame(0x00, partial, uint16(len(partial)*2))
	}))

	t.Cleanup(server.Close)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	backend, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial truncated-frame test backend: %v", err)
	}

	return backend, writeResult
}

func readWebSocketCloseCode(ctx context.Context, connection *websocket.Conn) (websocket.StatusCode, error) {
	for {
		_, _, err := connection.Read(ctx)
		if err == nil {
			continue
		}

		var closeErr websocket.CloseError

		if errors.As(err, &closeErr) {
			return closeErr.Code, nil
		}

		return 0, err
	}
}

func readWebSocketMessageError(ctx context.Context, connection *websocket.Conn) error {
	_, reader, err := connection.Reader(ctx)
	if err != nil {
		return err
	}

	_, err = io.Copy(io.Discard, reader)

	return err
}

func TestGatewayWebSocketOverLimitClosesSenderWith1009(t *testing.T) {
	t.Run("browser to backend", func(t *testing.T) {
		const readLimit = 1024

		browser, backend := startWebSocketProxyForTest(t, readLimit)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

		defer cancel()

		writer, err := browser.Writer(ctx, websocket.MessageBinary)
		if err != nil {
			t.Fatalf("open oversized browser message writer: %v", err)
		}

		_, _ = writer.Write(bytes.Repeat([]byte("x"), readLimit+1))
		_ = writer.Close()

		backendReadErr := readWebSocketMessageError(ctx, backend)

		if backendReadErr == nil {
			t.Fatal("backend received a completed data message before the connection closed")
		}

		var closeErr websocket.CloseError

		if errors.As(backendReadErr, &closeErr) {
			t.Fatalf("backend received close code %d, want disconnect without a close frame", closeErr.Code)
		}

		code, err := readWebSocketCloseCode(ctx, browser)
		if err != nil {
			t.Fatalf("read browser close: %v", err)
		}

		if code != websocket.StatusMessageTooBig {
			t.Fatalf("browser close code = %d, want 1009", code)
		}
	})

	t.Run("backend to browser", func(t *testing.T) {
		const readLimit = 1024

		browser, backend := startWebSocketProxyForTest(t, readLimit)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

		defer cancel()

		writer, err := backend.Writer(ctx, websocket.MessageBinary)
		if err != nil {
			t.Fatalf("open oversized backend message writer: %v", err)
		}

		_, _ = writer.Write(bytes.Repeat([]byte("x"), readLimit+1))
		_ = writer.Close()

		browserReadErr := readWebSocketMessageError(ctx, browser)

		if browserReadErr == nil {
			t.Fatal("browser received a completed data message before the 1011 close")
		}

		var closeErr websocket.CloseError

		if !errors.As(browserReadErr, &closeErr) || closeErr.Code != websocket.StatusInternalError {
			t.Fatalf("browser message read error = %v, want 1011 before message completion", browserReadErr)
		}

		code, err := readWebSocketCloseCode(ctx, backend)
		if err != nil {
			t.Fatalf("read backend close: %v", err)
		}

		if code != websocket.StatusMessageTooBig {
			t.Fatalf("backend close code = %d, want 1009", code)
		}
	})
}

func TestGatewayWebSocketBackendDropMidMessageDoesNotCompleteTruncatedMessage(t *testing.T) {
	for _, test := range []struct {
		name        string
		firstSize   int
		partialSize int
	}{
		{name: "error during initial fill", firstSize: 100, partialSize: 101},
		{name: "error after streaming starts", firstSize: 16 << 10, partialSize: (16 << 10) + 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			first := bytes.Repeat([]byte("a"), test.firstSize)
			// Keep the cut off an 8 KiB read boundary; a cut exactly between frames can complete a prefix, an accepted limitation.
			partial := bytes.Repeat([]byte("b"), test.partialSize)
			backend, backendWrite := newTruncatedWebSocketBackendForProxyTest(t, first, partial)
			browser := startWebSocketProxyWithUpstreamForTest(t, backend, 1<<20)
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

			defer cancel()

			select {
			case err := <-backendWrite:
				if err != nil {
					t.Fatalf("backend failed while writing its truncated continuation frame: %v", err)
				}
			case <-ctx.Done():
				t.Fatal("backend did not drop mid-message")
			}

			messageType, reader, err := browser.Reader(ctx)
			if err != nil {
				t.Fatalf("open forwarded browser message reader: %v", err)
			}

			if messageType != websocket.MessageText {
				t.Fatalf("forwarded message type = %v, want text", messageType)
			}

			forwardedBytes, err := io.Copy(io.Discard, reader)

			if forwardedBytes != int64(test.firstSize+test.partialSize) {
				t.Fatalf("forwarded unfinished message has %d bytes, want %d", forwardedBytes, test.firstSize+test.partialSize)
			}

			var closeErr websocket.CloseError

			if !errors.As(err, &closeErr) || closeErr.Code != websocket.StatusInternalError {
				t.Fatalf("browser message read = %d bytes, %v; want unfinished message then 1011", forwardedBytes, err)
			}
		})
	}
}

func TestGatewayWebSocketForwardsBeforeSenderFinishesMessage(t *testing.T) {
	const readLimit = 1 << 20
	const chunkSize = 48 << 10
	binaryPayload := make([]byte, 2*chunkSize)

	for index := range binaryPayload {
		binaryPayload[index] = byte(index)
	}

	for _, test := range []struct {
		name             string
		messageType      websocket.MessageType
		backendToBrowser bool
		first            []byte
		second           []byte
	}{
		{
			name:        "browser text to backend",
			messageType: websocket.MessageText,
			first:       bytes.Repeat([]byte("a"), chunkSize),
			second:      bytes.Repeat([]byte("b"), chunkSize),
		},
		{
			name:             "backend binary to browser",
			messageType:      websocket.MessageBinary,
			backendToBrowser: true,
			first:            append([]byte(nil), binaryPayload[:chunkSize]...),
			second:           append([]byte(nil), binaryPayload[chunkSize:]...),
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			browser, backend := startWebSocketProxyForTest(t, readLimit)
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

			defer cancel()

			sender, receiver := browser, backend

			if test.backendToBrowser {
				sender, receiver = backend, browser
			}

			writer, err := sender.Writer(ctx, test.messageType)
			if err != nil {
				t.Fatalf("open streaming message writer: %v", err)
			}

			if _, err := writer.Write(test.first); err != nil {
				t.Fatalf("write first message bytes: %v", err)
			}

			if _, err := writer.Write(test.second); err != nil {
				t.Fatalf("write second message bytes: %v", err)
			}

			messageType, reader, err := receiver.Reader(ctx)
			if err != nil {
				t.Fatalf("open forwarded message reader before sender finishes: %v", err)
			}

			const forwardedPrefixSize = 8 << 10
			gotPrefix := make([]byte, forwardedPrefixSize)

			// The 4 KiB writer buffers can hold each non-final frame's tail until a later write.
			if _, err := io.ReadFull(reader, gotPrefix); err != nil {
				t.Fatalf("read forwarded prefix before sender finishes: %v", err)
			}

			wantPayload := append(append([]byte(nil), test.first...), test.second...)

			if messageType != test.messageType || !bytes.Equal(gotPrefix, wantPayload[:forwardedPrefixSize]) {
				t.Fatalf("forwarded prefix type = %v, matches expected bytes = %v; want type %v and exact bytes", messageType, bytes.Equal(gotPrefix, wantPayload[:forwardedPrefixSize]), test.messageType)
			}

			if err := writer.Close(); err != nil {
				t.Fatalf("finish streaming message: %v", err)
			}

			gotRest, err := io.ReadAll(reader)
			if err != nil {
				t.Fatalf("read rest of forwarded message: %v", err)
			}

			if !bytes.Equal(gotRest, wantPayload[forwardedPrefixSize:]) {
				t.Fatalf("remaining forwarded bytes match = %v, want exact remainder", bytes.Equal(gotRest, wantPayload[forwardedPrefixSize:]))
			}
		})
	}
}

func TestGatewayWebSocketRefusalPreservesBackendResponse(t *testing.T) {
	for _, test := range []struct {
		name            string
		backendStatus   int
		retryAfter      string
		wantStatus      int
		wantBody        string
		wantContentType string
		wantRetryAfter  string
		wantClose       bool
	}{
		{name: "Forbidden", backendStatus: http.StatusForbidden, wantStatus: http.StatusForbidden, wantBody: "upstream refused", wantContentType: "text/plain"},
		{name: "TooManyRequests", backendStatus: http.StatusTooManyRequests, retryAfter: "30", wantStatus: http.StatusTooManyRequests, wantBody: "upstream refused", wantContentType: "text/plain", wantRetryAfter: "30"},
		{name: "NonErrorStatus", backendStatus: http.StatusOK, wantClose: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				writer.Header().Set("Content-Type", "text/plain")
				writer.Header().Set("X-Backend-Internal", "private")

				if test.retryAfter != "" {
					writer.Header().Set("Retry-After", test.retryAfter)
				}

				writer.WriteHeader(test.backendStatus)

				_, _ = io.WriteString(writer, "upstream refused")
			}))
			runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

			setSupervisorServiceRecordForTest(runtime.supervisor, "demo", &serviceRecord{
				paths:  RuntimePaths{BackendSocket: socketPath},
				status: RuntimeStatus{State: StateReady},
			})

			gateway := newPreludeGatewayWithConfig(t, authPass(), GatewayConfig{ServiceHTTPTimeout: time.Second}, runtime)
			mux := http.NewServeMux()

			gateway.Register(mux)

			frontDoor := httptest.NewServer(mux)

			t.Cleanup(frontDoor.Close)

			ctx, cancel := context.WithTimeout(context.Background(), time.Second)

			defer cancel()

			connection, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/demo/terminal", &websocket.DialOptions{
				Subprotocols: []string{"tty"},
			})

			if test.wantClose {
				if err != nil {
					t.Fatalf("dial gateway WebSocket: %v (response %v)", err, response)
				}

				defer connection.CloseNow()

				_, _, readErr := connection.Read(ctx)
				var closeErr websocket.CloseError

				if !errors.As(readErr, &closeErr) || closeErr.Code != 4008 || closeErr.Reason != httpx.CodeBadGateway {
					t.Fatalf("close error = %v, want close 4008 %s", readErr, httpx.CodeBadGateway)
				}

				return
			}

			if err == nil {
				t.Fatal("dial refused backend websocket succeeded")
			}

			if response == nil || response.Body == nil {
				t.Fatalf("dial refused backend websocket: %v (no HTTP response body)", err)
			}

			defer response.Body.Close()

			body, err := io.ReadAll(response.Body)
			if err != nil {
				t.Fatalf("read browser-side refusal response: %v", err)
			}

			if response.StatusCode != test.wantStatus || string(body) != test.wantBody {
				t.Fatalf("browser response = %d %q, want %d %q", response.StatusCode, body, test.wantStatus, test.wantBody)
			}

			if got := response.Header.Get("Content-Type"); got != test.wantContentType {
				t.Fatalf("browser Content-Type = %q, want %q", got, test.wantContentType)
			}

			if got := response.Header.Get("Retry-After"); got != test.wantRetryAfter {
				t.Fatalf("browser Retry-After = %q, want %q", got, test.wantRetryAfter)
			}

			if got := response.Header.Get("X-Backend-Internal"); got != "" {
				t.Fatalf("browser received non-allow-listed header X-Backend-Internal = %q", got)
			}
		})
	}
}

func TestGatewayWebSocketFailuresCloseWithApplicationCodes(t *testing.T) {
	for _, test := range []struct {
		name                 string
		plugin               string
		state                ServiceState
		supportedProtocol    []int
		platformMaintenance  bool
		blocked              bool
		pluginTrafficBlocked bool
		missingSocket        bool
		wantCode             websocket.StatusCode
		wantReason           string
	}{
		{name: "not approved", plugin: "pending", state: StateReady, wantCode: websocket.StatusCode(contractprotocol.BackendSocketCloseCodes[httpx.CodeNotApproved]), wantReason: httpx.CodeNotApproved},
		{name: "disabled", plugin: "disabled", state: StateReady, wantCode: websocket.StatusCode(contractprotocol.BackendSocketCloseCodes[httpx.CodeDisabled]), wantReason: httpx.CodeDisabled},
		{name: "starting", plugin: "demo", state: StateStarting, wantCode: websocket.StatusCode(contractprotocol.BackendSocketCloseCodes[httpx.CodeBackendStarting]), wantReason: httpx.CodeBackendStarting},
		{name: "unavailable", plugin: "demo", state: StateStopped, wantCode: websocket.StatusCode(contractprotocol.BackendSocketCloseCodes[httpx.CodeBackendUnavailable]), wantReason: httpx.CodeBackendUnavailable},
		{name: "incompatible", plugin: "demo", state: StateReady, supportedProtocol: []int{2}, wantCode: websocket.StatusCode(contractprotocol.BackendSocketCloseCodes[httpx.CodeBackendIncompatible]), wantReason: httpx.CodeBackendIncompatible},
		{name: "platform maintenance", plugin: "demo", state: StateReady, platformMaintenance: true, wantCode: websocket.StatusCode(contractprotocol.BackendSocketCloseCodes[httpx.CodeBackendMaintenance]), wantReason: httpx.CodeBackendMaintenance},
		{name: "plugin traffic gate", plugin: "demo", state: StateReady, pluginTrafficBlocked: true, wantCode: websocket.StatusCode(contractprotocol.BackendSocketCloseCodes[httpx.CodeBackendMaintenance]), wantReason: httpx.CodeBackendMaintenance},
		{name: "activation blocked", plugin: "gated", state: StateReady, blocked: true, wantCode: websocket.StatusCode(contractprotocol.BackendSocketCloseCodes[httpx.CodeBackendBlocked]), wantReason: httpx.CodeBackendBlocked},
		{name: "upstream dial failure", plugin: "demo", state: StateReady, missingSocket: true, wantCode: websocket.StatusCode(contractprotocol.BackendSocketCloseCodes[httpx.CodeBadGateway]), wantReason: httpx.CodeBadGateway},
	} {
		t.Run(test.name, func(t *testing.T) {
			supportedProtocols := test.supportedProtocol

			if supportedProtocols == nil {
				supportedProtocols = []int{1}
			}

			runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir(), SupportedServiceProtocols: supportedProtocols})
			paths := RuntimePaths{}

			if test.missingSocket {
				paths.BackendSocket = filepath.Join(t.TempDir(), "missing.sock")
			}

			setSupervisorServiceRecordForTest(runtime.supervisor, test.plugin, &serviceRecord{
				paths:  paths,
				status: RuntimeStatus{State: test.state},
			})

			if test.pluginTrafficBlocked {
				setTrafficBlockedForTest(runtime, test.plugin, true)
			}

			gatewayConfig := GatewayConfig{ServiceHTTPTimeout: time.Second}

			if test.blocked {
				gates := NewActivationGateRegistry()

				gates.Register("persistent-rci-session:read", ActivationGate(func(_, capability string) []ActivationBlocker {
					return []ActivationBlocker{{Capability: capability, Reason: "not-granted"}}
				}))

				gatewayConfig.ActivationGates = gates
			}

			gateway := newPreludeGatewayWithConfig(t, authPass(), gatewayConfig, runtime)

			if test.platformMaintenance {
				runtime.supervisor.beginPlatformMaintenance()
			}

			mux := http.NewServeMux()

			gateway.Register(mux)

			frontDoor := httptest.NewServer(mux)

			t.Cleanup(frontDoor.Close)

			ctx, cancel := context.WithTimeout(context.Background(), time.Second)

			defer cancel()

			connection, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/"+test.plugin+"/terminal", &websocket.DialOptions{
				Subprotocols: []string{"tty"},
			})
			if err != nil {
				t.Fatalf("dial gateway WebSocket: %v (response %v)", err, response)
			}

			defer connection.CloseNow()

			if response == nil || response.StatusCode != http.StatusSwitchingProtocols {
				t.Fatalf("browser response = %v, want WebSocket upgrade", response)
			}

			_, _, readErr := connection.Read(ctx)
			var closeErr websocket.CloseError

			if !errors.As(readErr, &closeErr) {
				t.Fatalf("read close frame error = %v, want WebSocket close", readErr)
			}

			if closeErr.Code != test.wantCode || closeErr.Reason != test.wantReason {
				t.Fatalf("close = (%d, %q), want (%d, %q)", closeErr.Code, closeErr.Reason, test.wantCode, test.wantReason)
			}
		})
	}
}

func TestGatewayWebSocketUnauthorizedBodyAndBadSubprotocolStayHTTP(t *testing.T) {
	t.Run("unauthorized", func(t *testing.T) {
		gateway := newPreludeGateway(t, authFail())
		mux := http.NewServeMux()

		gateway.Register(mux)

		frontDoor := httptest.NewServer(mux)

		t.Cleanup(frontDoor.Close)

		ctx, cancel := context.WithTimeout(context.Background(), time.Second)

		defer cancel()

		_, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/demo/terminal", &websocket.DialOptions{
			Subprotocols: []string{"tty"},
		})
		if err == nil || response == nil || response.StatusCode != http.StatusUnauthorized {
			t.Fatalf("unauthorized dial = (%v, %v), want plain HTTP 401", err, response)
		}
	})

	t.Run("body", func(t *testing.T) {
		gateway := newPreludeGateway(t, authPass())
		mux := http.NewServeMux()

		gateway.Register(mux)

		request := httptest.NewRequest(http.MethodGet, "/ws/plugins/demo/terminal", strings.NewReader("x"))

		request.Header.Set("Connection", "Upgrade")
		request.Header.Set("Upgrade", "websocket")
		request.Header.Set("Sec-WebSocket-Version", "13")
		request.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
		request.Header.Set("Sec-WebSocket-Protocol", "tty")

		recorder := httptest.NewRecorder()

		mux.ServeHTTP(recorder, request)

		if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), httpx.CodeBadRequest) {
			t.Fatalf("body request response = %d %q, want plain HTTP 400", recorder.Code, recorder.Body.String())
		}
	})

	t.Run("bad subprotocol", func(t *testing.T) {
		gateway := newPreludeGateway(t, authPass())
		mux := http.NewServeMux()

		gateway.Register(mux)

		frontDoor := httptest.NewServer(mux)

		t.Cleanup(frontDoor.Close)

		ctx, cancel := context.WithTimeout(context.Background(), time.Second)

		defer cancel()

		_, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/disabled/terminal", &websocket.DialOptions{
			Subprotocols: []string{"binary"},
		})
		if err == nil || response == nil || response.StatusCode != http.StatusBadRequest {
			t.Fatalf("bad subprotocol dial = (%v, %v), want plain HTTP 400", err, response)
		}
	})
}

func TestGatewayWebSocketCloseCodesAndReasonsAreForwarded(t *testing.T) {
	for _, test := range []struct {
		name        string
		initiator   string
		inputCode   websocket.StatusCode
		inputReason string
	}{
		{name: "backend 1009", initiator: "backend", inputCode: websocket.StatusMessageTooBig},
		{name: "backend 4001 with reason", initiator: "backend", inputCode: 4001, inputReason: "backend finished"},
		{name: "browser 1001", initiator: "browser", inputCode: websocket.StatusGoingAway},
		{name: "browser 4002", initiator: "browser", inputCode: 4002, inputReason: "browser finished"},
	} {
		t.Run(test.name, func(t *testing.T) {
			type closeObservation struct {
				code   websocket.StatusCode
				reason string
				err    error
			}

			backendObserved := make(chan closeObservation, 1)
			backendReading := make(chan struct{})
			socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{})
				if err != nil {
					if test.initiator == "browser" {
						backendObserved <- closeObservation{err: err}
					}

					return
				}

				if test.initiator == "backend" {
					_ = connection.Close(test.inputCode, test.inputReason)

					return
				}

				ctx, cancel := context.WithTimeout(request.Context(), time.Second)

				defer cancel()

				close(backendReading)

				_, _, readErr := connection.Read(ctx)
				var closeErr websocket.CloseError

				if errors.As(readErr, &closeErr) {
					backendObserved <- closeObservation{code: closeErr.Code, reason: closeErr.Reason}

					return
				}

				backendObserved <- closeObservation{err: readErr}
			}))
			runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

			setSupervisorServiceRecordForTest(runtime.supervisor, "demo", &serviceRecord{
				paths:  RuntimePaths{BackendSocket: socketPath},
				status: RuntimeStatus{State: StateReady},
			})

			gateway := newPreludeGatewayWithConfig(t, authPass(), GatewayConfig{ServiceHTTPTimeout: time.Second}, runtime)
			mux := http.NewServeMux()

			gateway.Register(mux)

			frontDoor := httptest.NewServer(mux)

			t.Cleanup(frontDoor.Close)

			ctx, cancel := context.WithTimeout(context.Background(), time.Second)

			defer cancel()

			connection, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/demo/terminal", &websocket.DialOptions{
				Subprotocols: []string{"tty"},
			})
			if err != nil {
				t.Fatalf("dial gateway websocket: %v (response %v)", err, response)
			}

			defer connection.CloseNow()

			var got closeObservation

			if test.initiator == "backend" {
				_, _, readErr := connection.Read(ctx)
				var closeErr websocket.CloseError

				if errors.As(readErr, &closeErr) {
					got = closeObservation{code: closeErr.Code, reason: closeErr.Reason}
				} else {
					got.err = readErr
				}
			} else {
				select {
				case <-backendReading:
				case <-ctx.Done():
					t.Fatal("backend did not start reading websocket")
				}

				if err := connection.Close(test.inputCode, test.inputReason); err != nil {
					t.Fatalf("close browser websocket: %v", err)
				}
			}

			if test.initiator == "browser" {
				select {
				case got = <-backendObserved:
				case <-ctx.Done():
					t.Fatal("backend did not observe browser close")
				}
			}

			if got.err != nil {
				t.Fatalf("other peer close error = %v, want forwarded close", got.err)
			}

			if got.code != test.inputCode || got.reason != test.inputReason {
				t.Fatalf("other peer close = code %d reason %q, want code %d reason %q", got.code, got.reason, test.inputCode, test.inputReason)
			}
		})
	}
}

func TestGatewayWebSocketCloseWithoutCodeForwardsEmptyClose(t *testing.T) {
	type closeObservation struct {
		code   websocket.StatusCode
		reason string
		err    error
	}

	backendObserved := make(chan closeObservation, 1)
	backendReading := make(chan struct{})
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{})
		if err != nil {
			backendObserved <- closeObservation{err: err}

			return
		}

		close(backendReading)

		_, _, readErr := connection.Read(request.Context())
		var closeErr websocket.CloseError

		if errors.As(readErr, &closeErr) {
			backendObserved <- closeObservation{code: closeErr.Code, reason: closeErr.Reason}

			return
		}

		backendObserved <- closeObservation{err: readErr}
	}))
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	setSupervisorServiceRecordForTest(runtime.supervisor, "demo", &serviceRecord{
		paths:  RuntimePaths{BackendSocket: socketPath},
		status: RuntimeStatus{State: StateReady},
	})

	gateway := newPreludeGatewayWithConfig(t, authPass(), GatewayConfig{ServiceHTTPTimeout: time.Second}, runtime)
	mux := http.NewServeMux()

	gateway.Register(mux)

	frontDoor := httptest.NewServer(mux)

	t.Cleanup(frontDoor.Close)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/demo/terminal", &websocket.DialOptions{
		Subprotocols: []string{"tty"},
	})
	if err != nil {
		t.Fatalf("dial gateway websocket: %v (response %v)", err, response)
	}

	defer connection.CloseNow()

	select {
	case <-backendReading:
	case <-ctx.Done():
		t.Fatal("backend did not start reading websocket")
	}

	if err := connection.Close(websocket.StatusNoStatusRcvd, ""); err != nil {
		t.Fatalf("close browser websocket without code: %v", err)
	}

	select {
	case got := <-backendObserved:
		if got.err != nil {
			t.Fatalf("backend close error = %v, want empty close frame", got.err)
		}

		if got.code != websocket.StatusNoStatusRcvd || got.reason != "" {
			t.Fatalf("backend close = code %d reason %q, want empty close frame (1005)", got.code, got.reason)
		}
	case <-ctx.Done():
		t.Fatal("backend did not observe empty close frame")
	}
}

func TestGatewayWebSocketBrowserDropClosesUpstreamWithoutFrame(t *testing.T) {
	backendObserved := make(chan error, 1)
	backendReading := make(chan struct{})
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{})
		if err != nil {
			backendObserved <- err

			return
		}

		close(backendReading)

		_, _, readErr := connection.Read(request.Context())
		backendObserved <- readErr
	}))
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	setSupervisorServiceRecordForTest(runtime.supervisor, "demo", &serviceRecord{
		paths:  RuntimePaths{BackendSocket: socketPath},
		status: RuntimeStatus{State: StateReady},
	})

	gateway := newPreludeGatewayWithConfig(t, authPass(), GatewayConfig{ServiceHTTPTimeout: time.Second}, runtime)
	mux := http.NewServeMux()

	gateway.Register(mux)

	frontDoor := httptest.NewServer(mux)

	t.Cleanup(frontDoor.Close)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/demo/terminal", &websocket.DialOptions{
		Subprotocols: []string{"tty"},
	})
	if err != nil {
		t.Fatalf("dial gateway websocket: %v (response %v)", err, response)
	}

	select {
	case <-backendReading:
	case <-ctx.Done():
		t.Fatal("backend did not start reading websocket")
	}

	if err := connection.CloseNow(); err != nil {
		t.Fatalf("drop browser websocket: %v", err)
	}

	select {
	case got := <-backendObserved:
		var closeErr websocket.CloseError

		if got == nil || errors.As(got, &closeErr) {
			t.Fatalf("backend read error = %v, want disconnect without a close frame", got)
		}
	case <-ctx.Done():
		t.Fatal("backend did not observe browser drop")
	}
}

// A backend that refuses a message mid-stream closes with 1009 while the browser is still writing. The write toward the
// closed backend fails too, and the browser must still get the backend's code, not 1011. The two copies race, so the
// test repeats the case.
func TestGatewayWebSocketBackendCloseMidMessageReachesBrowser(t *testing.T) {
	for attempt := range 20 {
		browser, backend := startWebSocketProxyForTest(t, 16<<20)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)

		written := make(chan error, 1)

		go func() { written <- browser.Write(ctx, websocket.MessageBinary, make([]byte, 2<<20)) }()

		go func() {
			_, reader, err := backend.Reader(ctx)
			if err != nil {
				return
			}

			_, _ = io.CopyN(io.Discard, reader, 1<<10)
			_ = backend.Close(websocket.StatusMessageTooBig, "too big")
		}()

		code, err := readWebSocketCloseCode(ctx, browser)

		if err != nil || code != websocket.StatusMessageTooBig {
			t.Fatalf("attempt %d: browser close = %d (%v), want 1009", attempt, code, err)
		}

		cancel()

		<-written
	}
}

// failingWriteConn lets a test fail the proxy's writes toward a backend that stays silent: a plain write error does
// not close the websocket, so its reader keeps waiting.
type failingWriteConn struct {
	net.Conn
	failWrites atomic.Bool
}

func (connection *failingWriteConn) Write(buffer []byte) (int, error) {
	if connection.failWrites.Load() {
		return 0, errors.New("test write failure")
	}

	return connection.Conn.Write(buffer)
}

// The fallback of the test above: the write toward the backend fails and the backend never sends a close, so the
// browser gets 1011 once the grace for the backend's close (250 ms) has passed, and not later than a second after. The
// bound is a literal so that a mutant that stretches the grace cannot stretch the test.
func TestGatewayWebSocketWriteFailureWithSilentBackendClosesBrowserWith1011(t *testing.T) {
	backendAccepted := make(chan *websocket.Conn, 1)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		connection, err := websocket.Accept(writer, request, nil)
		if err != nil {
			return
		}

		backendAccepted <- connection
	}))

	t.Cleanup(server.Close)

	var upstreamConn *failingWriteConn

	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			connection, err := (&net.Dialer{}).DialContext(ctx, network, address)
			if err != nil {
				return nil, err
			}

			upstreamConn = &failingWriteConn{Conn: connection}

			return upstreamConn, nil
		},
	}

	t.Cleanup(transport.CloseIdleConnections)

	dialContext, cancelDial := context.WithTimeout(context.Background(), time.Second)

	defer cancelDial()

	upstream, _, err := websocket.Dial(dialContext, "ws"+strings.TrimPrefix(server.URL, "http"), &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: transport},
	})
	if err != nil {
		t.Fatalf("dial upstream: %v", err)
	}

	select {
	case backend := <-backendAccepted:
		t.Cleanup(func() { _ = backend.CloseNow() })
	case <-dialContext.Done():
		t.Fatal("backend did not accept")
	}

	browser := startWebSocketProxyWithUpstreamForTest(t, upstream, 1<<20)

	upstreamConn.failWrites.Store(true)

	ctx, cancel := context.WithTimeout(context.Background(), 1250*time.Millisecond)

	defer cancel()

	if err := browser.Write(ctx, websocket.MessageText, []byte("hello")); err != nil {
		t.Fatalf("browser write: %v", err)
	}

	code, err := readWebSocketCloseCode(ctx, browser)

	if err != nil || code != websocket.StatusInternalError {
		t.Fatalf("browser close = %d (%v), want 1011 within the grace plus a second", code, err)
	}
}

func TestGatewayWebSocketBackendDropClosesBrowserWith1011(t *testing.T) {
	backendAccepted := make(chan struct{})
	dropBackend := make(chan struct{})
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{})
		if err != nil {
			return
		}

		close(backendAccepted)
		<-dropBackend

		_ = connection.CloseNow()
	}))
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	setSupervisorServiceRecordForTest(runtime.supervisor, "demo", &serviceRecord{
		paths:  RuntimePaths{BackendSocket: socketPath},
		status: RuntimeStatus{State: StateReady},
	})

	gateway := newPreludeGatewayWithConfig(t, authPass(), GatewayConfig{ServiceHTTPTimeout: time.Second}, runtime)
	mux := http.NewServeMux()

	gateway.Register(mux)

	frontDoor := httptest.NewServer(mux)

	t.Cleanup(frontDoor.Close)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/demo/terminal", &websocket.DialOptions{
		Subprotocols: []string{"tty"},
	})
	if err != nil {
		t.Fatalf("dial gateway websocket: %v (response %v)", err, response)
	}

	defer connection.CloseNow()

	select {
	case <-backendAccepted:
	case <-ctx.Done():
		t.Fatal("backend did not accept websocket")
	}

	close(dropBackend)

	_, _, readErr := connection.Read(ctx)
	var closeErr websocket.CloseError

	if !errors.As(readErr, &closeErr) {
		t.Fatalf("browser read error = %v, want forwarded 1011 close", readErr)
	}

	if closeErr.Code != websocket.StatusInternalError {
		t.Fatalf("browser close code = %d, want 1011", closeErr.Code)
	}
}

func TestGatewayServiceRequestBodyUsesContentLengthUpstream(t *testing.T) {
	const body = `{"name":"mndw"}`

	type requestObservation struct {
		contentLength       int64
		contentLengthHeader string
		transferEncoding    []string
		body                string
	}

	observed := make(chan requestObservation, 1)
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		data, _ := io.ReadAll(request.Body)
		observed <- requestObservation{
			contentLength:       request.ContentLength,
			contentLengthHeader: request.Header.Get("Content-Length"),
			transferEncoding:    append([]string(nil), request.TransferEncoding...),
			body:                string(data),
		}

		writer.WriteHeader(http.StatusNoContent)
	}))
	runtime := NewRuntime(RuntimeConfig{RuntimeRoot: t.TempDir()})

	setSupervisorServiceRecordForTest(runtime.supervisor, "demo", &serviceRecord{
		paths:  RuntimePaths{BackendSocket: socketPath},
		status: RuntimeStatus{State: StateReady},
	})

	gateway := newPreludeGatewayWithConfig(t, authPass(), GatewayConfig{
		MaxRequestBytes:    1024,
		BodyReadTimeout:    time.Second,
		ServiceHTTPTimeout: time.Second,
	}, runtime)
	plugin, ok := gateway.registry.Resolve("demo")

	if !ok {
		t.Fatal("demo service plugin did not resolve")
	}

	plugin.Manifest.Backend.Routes = append(plugin.Manifest.Backend.Routes, manifest.BackendRoute{
		ID:        "mutate",
		Transport: "http",
		Method:    http.MethodPost,
		Path:      "mutate",
	})
	mux := http.NewServeMux()

	gateway.Register(mux)

	frontDoor := httptest.NewServer(mux)

	t.Cleanup(frontDoor.Close)

	request, err := http.NewRequest(http.MethodPost, frontDoor.URL+"/api/plugins/demo/mutate", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}

	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Mndw-Csrf", "1")

	response, err := frontDoor.Client().Do(request)
	if err != nil {
		t.Fatalf("POST service body: %v", err)
	}

	defer response.Body.Close()

	if response.StatusCode != http.StatusNoContent {
		data, _ := io.ReadAll(response.Body)

		t.Fatalf("gateway response = %d %q, want 204", response.StatusCode, data)
	}

	select {
	case got := <-observed:
		if got.contentLength != int64(len(body)) || len(got.transferEncoding) != 0 || got.body != body {
			t.Fatalf("upstream request = Content-Length field %d, header %q, Transfer-Encoding %v, body %q; want Content-Length %d, no chunked encoding, and %q", got.contentLength, got.contentLengthHeader, got.transferEncoding, got.body, len(body), body)
		}
	case <-time.After(time.Second):
		t.Fatal("service backend did not observe request body")
	}
}
