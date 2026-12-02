//go:build hostproto

package hostproto

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

const (
	maxFrameHeader = 16 << 10
	maxFrameBody   = 64 << 10
	protocolV1     = 1
)

type protocolHeader struct {
	Type            string            `json:"t"`
	ID              string            `json:"id,omitempty"`
	Op              string            `json:"op,omitempty"`
	Method          string            `json:"method,omitempty"`
	Path            string            `json:"path,omitempty"`
	SID             string            `json:"sid,omitempty"`
	Status          int               `json:"status,omitempty"`
	Headers         map[string]string `json:"headers,omitempty"`
	Binary          bool              `json:"binary,omitempty"`
	ProtocolVersion int               `json:"protocolVersion,omitempty"`
	Types           any               `json:"types,omitempty"`
}

type hostConfig struct {
	guestPath        string
	socketPaths      []string
	pluginID         string
	pluginDir        string
	pluginDataDir    string
	pluginRuntimeDir string
	protocolVersion  int
}

type prototypeHost struct {
	listener    *net.UnixListener
	server      *http.Server
	guest       *guestConnection
	command     *exec.Cmd
	socketPath  string
	failure     chan error
	processDone chan struct{}
	closed      chan struct{}
	closeOnce   sync.Once
}

type guestConnection struct {
	conn     net.Conn
	mu       sync.Mutex
	idMu     sync.Mutex
	nextID   uint64
	onFatal  func(error)
	failOnce sync.Once
}

func Main(args []string) int {
	cfg, err := parseHostConfig(args)
	if err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)

		return 2
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)

	defer stop()

	if err := runHosts(ctx, cfg); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "mndwd backend host: %v\n", err)

		return 1
	}

	return 0
}

func parseHostConfig(args []string) (hostConfig, error) {
	flags := flag.NewFlagSet("mndwd backend host", flag.ContinueOnError)

	flags.SetOutput(os.Stderr)

	guestPath := flags.String("guest", "", "path to the native guest executable")
	guests := flags.Int("guests", 1, "number of guests to start")
	socketDir := flags.String("socket-dir", "", "directory for guest backend sockets")

	if err := flags.Parse(args); err != nil {
		return hostConfig{}, err
	}

	if flags.NArg() != 0 {
		return hostConfig{}, fmt.Errorf("unexpected arguments: %s", strings.Join(flags.Args(), " "))
	}

	if *guestPath == "" {
		return hostConfig{}, errors.New("--guest is required")
	}

	if *guests < 1 {
		return hostConfig{}, errors.New("--guests must be at least 1")
	}

	socketPaths := make([]string, 0, *guests)

	if *socketDir == "" {
		if *guests != 1 {
			return hostConfig{}, errors.New("--socket-dir is required when --guests is greater than 1")
		}

		socketPath := os.Getenv("MNDW_BACKEND_SOCKET")

		if socketPath == "" {
			return hostConfig{}, errors.New("MNDW_BACKEND_SOCKET is required without --socket-dir")
		}

		socketPaths = append(socketPaths, socketPath)
	} else {
		if err := os.MkdirAll(*socketDir, 0o700); err != nil {
			return hostConfig{}, fmt.Errorf("create socket directory: %w", err)
		}

		for index := 1; index <= *guests; index++ {
			socketPaths = append(socketPaths, filepath.Join(*socketDir, fmt.Sprintf("guest-%d.sock", index)))
		}
	}

	protocolVersion := protocolV1

	if value := os.Getenv("MNDW_BACKEND_PROTOCOL"); value != "" {
		parsed, err := strconv.Atoi(value)
		if err != nil || parsed <= 0 {
			return hostConfig{}, fmt.Errorf("invalid MNDW_BACKEND_PROTOCOL %q", value)
		}

		protocolVersion = parsed
	}

	return hostConfig{
		guestPath:        *guestPath,
		socketPaths:      socketPaths,
		pluginID:         os.Getenv("MNDW_PLUGIN_ID"),
		pluginDir:        os.Getenv("MNDW_PLUGIN_DIR"),
		pluginDataDir:    os.Getenv("MNDW_PLUGIN_DATA_DIR"),
		pluginRuntimeDir: os.Getenv("MNDW_PLUGIN_RUNTIME_DIR"),
		protocolVersion:  protocolVersion,
	}, nil
}

func runHosts(ctx context.Context, cfg hostConfig) error {
	hosts, err := startHosts(ctx, cfg)
	if err != nil {
		return err
	}

	defer closeHosts(hosts)

	if len(hosts) == 0 {
		return errors.New("no guest sockets configured")
	}

	select {
	case <-ctx.Done():
		return nil
	case err := <-hosts[0].failure:
		if ctx.Err() != nil {
			return nil
		}

		return err
	}
}

func startHosts(ctx context.Context, cfg hostConfig) ([]*prototypeHost, error) {
	if cfg.guestPath == "" || len(cfg.socketPaths) == 0 {
		return nil, errors.New("guest executable and socket paths are required")
	}

	if cfg.protocolVersion <= 0 {
		cfg.protocolVersion = protocolV1
	}

	failure := make(chan error, 1)
	hosts := make([]*prototypeHost, 0, len(cfg.socketPaths))

	for _, socketPath := range cfg.socketPaths {
		host, err := startHost(ctx, cfg, socketPath, failure)
		if err != nil {
			closeHosts(hosts)

			return nil, err
		}

		hosts = append(hosts, host)
	}

	return hosts, nil
}

func startHost(ctx context.Context, cfg hostConfig, socketPath string, failure chan error) (*prototypeHost, error) {
	if err := os.MkdirAll(filepath.Dir(socketPath), 0o700); err != nil {
		return nil, fmt.Errorf("create socket parent: %w", err)
	}

	if info, err := os.Lstat(socketPath); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("socket path already exists and is not a socket: %s", socketPath)
		}

		if err := os.Remove(socketPath); err != nil {
			return nil, fmt.Errorf("remove stale socket: %w", err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("inspect socket path: %w", err)
	}

	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socketPath, Net: "unix"})
	if err != nil {
		return nil, fmt.Errorf("listen on %s: %w", socketPath, err)
	}

	listener.SetUnlinkOnClose(true)

	if err := os.Chmod(socketPath, 0o600); err != nil {
		_ = listener.Close()

		return nil, fmt.Errorf("secure socket: %w", err)
	}

	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		_ = listener.Close()

		return nil, fmt.Errorf("create guest socket pair: %w", err)
	}

	syscall.CloseOnExec(pair[0])

	parentFile := os.NewFile(uintptr(pair[0]), "host-proto-parent")
	child := os.NewFile(uintptr(pair[1]), "host-proto-child")
	parent, err := net.FileConn(parentFile)
	_ = parentFile.Close()

	if err != nil {
		_ = child.Close()
		_ = listener.Close()

		return nil, fmt.Errorf("open guest socket connection: %w", err)
	}

	command := exec.Command(cfg.guestPath)
	command.ExtraFiles = []*os.File{child}
	command.Env = append(os.Environ(), "MNDW_HOST_FD=3", "MNDW_HOST_PROTOCOL=1")
	command.Stdout = os.Stdout
	command.Stderr = os.Stderr

	if err := command.Start(); err != nil {
		_ = parent.Close()
		_ = child.Close()
		_ = listener.Close()

		return nil, fmt.Errorf("start guest: %w", err)
	}

	_ = child.Close()

	host := &prototypeHost{
		listener:    listener,
		command:     command,
		socketPath:  socketPath,
		failure:     failure,
		processDone: make(chan struct{}),
		closed:      make(chan struct{}),
		guest:       &guestConnection{conn: parent},
	}
	host.guest.onFatal = host.failGuestConnection

	go host.waitForGuest()

	if err := host.handshake(ctx, cfg); err != nil {
		host.close()

		return nil, fmt.Errorf("guest handshake: %w", err)
	}

	mux := http.NewServeMux()

	mux.HandleFunc("GET /_mndw/ready", func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Type", "application/json")

		_ = json.NewEncoder(writer).Encode(map[string]any{
			"pluginId":        cfg.pluginID,
			"protocolVersion": cfg.protocolVersion,
		})
	})
	mux.HandleFunc("GET /state", host.serveState)
	mux.HandleFunc("GET /trace", host.serveTrace)

	host.server = &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}

	go func() {
		if err := host.server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			host.reportFailure(fmt.Errorf("serve %s: %w", socketPath, err))
		}
	}()

	go func() {
		select {
		case <-ctx.Done():
			host.close()
		case <-host.closed:
		}
	}()

	return host, nil
}

func (h *prototypeHost) handshake(ctx context.Context, cfg hostConfig) error {
	deadline := time.Now().Add(5 * time.Second)

	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}

	if err := h.guest.conn.SetDeadline(deadline); err != nil {
		return err
	}

	defer h.guest.conn.SetDeadline(time.Time{})

	hello := map[string]any{
		"t":                "hello",
		"protocolVersion":  protocolV1,
		"pluginId":         cfg.pluginID,
		"pluginDir":        cfg.pluginDir,
		"pluginDataDir":    cfg.pluginDataDir,
		"pluginRuntimeDir": cfg.pluginRuntimeDir,
		"args":             []string{},
		"limits":           map[string]int{},
		"hostServices":     []string{},
		"capabilities":     []string{},
		"clock":            "real",
		"types":            []string{},
	}

	if err := writeFrame(h.guest.conn, hello, nil); err != nil {
		return err
	}

	ready, _, err := readFrame(h.guest.conn)
	if err != nil {
		return err
	}

	if ready.Type != "ready" {
		return fmt.Errorf("received %q, want ready", ready.Type)
	}

	return nil
}

func (h *prototypeHost) waitForGuest() {
	err := h.command.Wait()

	close(h.processDone)

	if err == nil {
		err = errors.New("guest exited")
	}

	h.reportFailure(fmt.Errorf("guest for %s: %w", h.socketPath, err))
}

func (h *prototypeHost) reportFailure(err error) {
	select {
	case h.failure <- err:
	default:
	}
}

func (h *prototypeHost) failGuestConnection(err error) {
	h.guest.failOnce.Do(func() {
		h.reportFailure(fmt.Errorf("guest protocol for %s: %w", h.socketPath, err))

		_ = h.guest.conn.Close()
	})
}

func (h *prototypeHost) close() {
	h.closeOnce.Do(func() {
		close(h.closed)

		if h.server != nil {
			_ = h.server.Close()
		}

		if h.listener != nil {
			_ = h.listener.Close()
		}

		if h.guest != nil && h.guest.conn != nil {
			_ = h.guest.conn.Close()
		}

		if h.command != nil && h.command.Process != nil {
			select {
			case <-h.processDone:
			case <-time.After(500 * time.Millisecond):
				_ = h.command.Process.Kill()

				<-h.processDone
			}
		}
	})
}

func closeHosts(hosts []*prototypeHost) {
	for index := len(hosts) - 1; index >= 0; index-- {
		hosts[index].close()
	}
}

func (g *guestConnection) exchange(request protocolHeader, payload []byte) (protocolHeader, []byte, error) {
	g.mu.Lock()

	defer g.mu.Unlock()

	if request.Type != "call" && request.Type != "data" {
		return protocolHeader{}, nil, fmt.Errorf("unsupported guest exchange type %q", request.Type)
	}

	frame, err := encodeFrame(request, payload)
	if err != nil {
		return protocolHeader{}, nil, err
	}

	if err := g.conn.SetDeadline(time.Now().Add(30 * time.Second)); err != nil {
		return protocolHeader{}, nil, err
	}

	defer func() {
		_ = g.conn.SetDeadline(time.Time{})
	}()

	if err := writeEncodedFrame(g.conn, frame); err != nil {
		return protocolHeader{}, nil, g.fail(err)
	}

	response, responsePayload, err := readFrame(g.conn)
	if err != nil {
		return protocolHeader{}, nil, g.fail(err)
	}

	switch request.Type {
	case "call":
		if response.Type != "ok" && response.Type != "err" {
			return protocolHeader{}, nil, g.fail(fmt.Errorf("guest response type %q is invalid for call", response.Type))
		}

		if response.ID != request.ID {
			return protocolHeader{}, nil, g.fail(fmt.Errorf("guest response id %q does not match call id %q", response.ID, request.ID))
		}

		if request.Op == "ws.open" && response.Type == "ok" && response.SID == "" {
			return protocolHeader{}, nil, g.fail(errors.New("guest websocket response has no stream id"))
		}
	case "data":
		if response.Type != "data" {
			return protocolHeader{}, nil, g.fail(fmt.Errorf("guest response type %q is invalid for stream data", response.Type))
		}

		if response.SID != request.SID {
			return protocolHeader{}, nil, g.fail(fmt.Errorf("guest response stream %q does not match stream %q", response.SID, request.SID))
		}
	default:
		return protocolHeader{}, nil, g.fail(fmt.Errorf("unsupported guest exchange type %q", request.Type))
	}

	return response, responsePayload, nil
}

func (g *guestConnection) fail(err error) error {
	if g.onFatal != nil {
		g.onFatal(err)
	}

	return err
}

func (h *prototypeHost) serveState(writer http.ResponseWriter, request *http.Request) {
	response, body, err := h.guest.exchange(protocolHeader{
		Type:   "call",
		ID:     h.guest.callID(),
		Op:     "http.request",
		Method: request.Method,
		Path:   request.URL.Path,
	}, nil)
	if err != nil || response.Type != "ok" {
		http.Error(writer, "guest request failed", http.StatusBadGateway)

		return
	}

	for name, value := range response.Headers {
		writer.Header().Set(name, value)
	}

	status := response.Status

	if status < 100 || status > 599 {
		status = http.StatusOK
	}

	writer.WriteHeader(status)

	_, _ = writer.Write(body)
}

func (h *prototypeHost) serveTrace(writer http.ResponseWriter, request *http.Request) {
	connection, err := websocket.Accept(writer, request, nil)
	if err != nil {
		return
	}

	defer connection.CloseNow()

	opened, _, err := h.guest.exchange(protocolHeader{
		Type: "call",
		ID:   h.guest.callID(),
		Op:   "ws.open",
		Path: request.URL.Path,
	}, nil)
	if err != nil || opened.Type != "ok" || opened.SID == "" {
		_ = connection.Close(websocket.StatusInternalError, "guest refused websocket")

		return
	}

	for {
		messageType, message, err := connection.Read(request.Context())
		if err != nil {
			return
		}

		response, payload, err := h.guest.exchange(protocolHeader{
			Type:   "data",
			SID:    opened.SID,
			Binary: messageType == websocket.MessageBinary,
		}, message)
		if err != nil || response.Type != "data" || response.SID != opened.SID {
			_ = connection.Close(websocket.StatusInternalError, "guest websocket failed")

			return
		}

		if err := connection.Write(request.Context(), websocket.MessageText, payload); err != nil {
			return
		}
	}
}

func (g *guestConnection) callID() string {
	g.idMu.Lock()

	defer g.idMu.Unlock()

	g.nextID++

	return strconv.FormatUint(g.nextID, 10)
}

func writeFrame(writer io.Writer, header any, payload []byte) error {
	frame, err := encodeFrame(header, payload)
	if err != nil {
		return err
	}

	return writeEncodedFrame(writer, frame)
}

func encodeFrame(header any, payload []byte) ([]byte, error) {
	if len(payload) > maxFrameBody {
		return nil, fmt.Errorf("frame payload exceeds %d bytes", maxFrameBody)
	}

	headerBytes, err := json.Marshal(header)
	if err != nil {
		return nil, fmt.Errorf("encode frame header: %w", err)
	}

	if len(headerBytes) > maxFrameHeader || strings.ContainsRune(string(headerBytes), '\n') {
		return nil, fmt.Errorf("invalid frame header")
	}

	frame := make([]byte, 4+len(headerBytes)+1+len(payload))

	binary.BigEndian.PutUint32(frame[:4], uint32(len(headerBytes)+1+len(payload)))
	copy(frame[4:], headerBytes)

	frame[4+len(headerBytes)] = '\n'

	copy(frame[5+len(headerBytes):], payload)

	return frame, nil
}

func writeEncodedFrame(writer io.Writer, frame []byte) error {
	written, err := writer.Write(frame)
	if err != nil {
		return err
	}

	if written != len(frame) {
		return io.ErrShortWrite
	}

	return nil
}

func readFrame(reader io.Reader) (protocolHeader, []byte, error) {
	var lengthBytes [4]byte

	if _, err := io.ReadFull(reader, lengthBytes[:]); err != nil {
		return protocolHeader{}, nil, err
	}

	length := binary.BigEndian.Uint32(lengthBytes[:])

	if length == 0 || length > maxFrameHeader+1+maxFrameBody {
		return protocolHeader{}, nil, fmt.Errorf("invalid frame length %d", length)
	}

	frameBytes := make([]byte, int(length))

	if _, err := io.ReadFull(reader, frameBytes); err != nil {
		return protocolHeader{}, nil, err
	}

	separator := -1

	for index, value := range frameBytes {
		if value == '\n' {
			separator = index

			break
		}
	}

	if separator < 0 || separator > maxFrameHeader {
		return protocolHeader{}, nil, errors.New("invalid frame header separator")
	}

	if len(frameBytes)-separator-1 > maxFrameBody {
		return protocolHeader{}, nil, fmt.Errorf("frame payload exceeds %d bytes", maxFrameBody)
	}

	var header protocolHeader

	if err := json.Unmarshal(frameBytes[:separator], &header); err != nil {
		return protocolHeader{}, nil, fmt.Errorf("decode frame header: %w", err)
	}

	if header.Type == "" {
		return protocolHeader{}, nil, errors.New("frame header has no type")
	}

	if !knownFrameType(header.Type) {
		return protocolHeader{}, nil, fmt.Errorf("unknown frame type %q", header.Type)
	}

	return header, frameBytes[separator+1:], nil
}

func knownFrameType(frameType string) bool {
	switch frameType {
	case "hello", "ready", "call", "ok", "err", "data":
		return true
	default:
		return false
	}
}
