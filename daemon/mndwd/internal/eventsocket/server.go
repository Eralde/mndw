// Package eventsocket serves the event bus to approved plugin services over private Unix sockets.
package eventsocket

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/coder/websocket"
	"mndwd/internal/events"
)

const (
	socketProbeTimeout = 100 * time.Millisecond

	// defaultDrainTimeout is how long Close lets the WebSocket handlers send their close frame before it drops the
	// connections. A client that does not read would otherwise hold the handler for the full close handshake.
	defaultDrainTimeout = time.Second
)

type Server struct {
	path       string
	pluginID   string
	topics     []string
	bus        *events.Bus
	logger     *slog.Logger
	sessions   *events.Sessions
	listener   net.Listener
	socketInfo os.FileInfo
	http       *http.Server
	serveDone  chan struct{}
	mu         sync.Mutex
	closeOnce  sync.Once
	closeErr   error

	// handlers counts the WebSocket handlers in flight. closing is guarded by mu so a handler never joins the
	// WaitGroup after Close started waiting on it.
	handlers     sync.WaitGroup
	closing      bool
	drainTimeout time.Duration
	cancelBase   context.CancelFunc
}

func NewServer(path, pluginID string, topics []string, bus *events.Bus, logger *slog.Logger) *Server {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	return &Server{
		path:      path,
		pluginID:  pluginID,
		topics:    slices.Clone(topics),
		bus:       bus,
		logger:    logger,
		sessions:  events.NewSessions(),
		serveDone: make(chan struct{}),

		drainTimeout: defaultDrainTimeout,
	}
}

func (s *Server) Start() error {
	if s.path == "" || !validPluginID(s.pluginID) || s.bus == nil {
		return errors.New("event socket path, plugin ID, and bus are required")
	}

	if _, err := events.ParseTopicFilter(s.topics); err != nil {
		return fmt.Errorf("invalid event socket grant: %w", err)
	}

	s.mu.Lock()

	defer s.mu.Unlock()

	if s.listener != nil {
		return errors.New("event socket is already started")
	}

	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return fmt.Errorf("create event socket directory: %w", err)
	}

	if err := os.Chmod(filepath.Dir(s.path), 0o700); err != nil {
		return fmt.Errorf("secure event socket directory: %w", err)
	}

	if err := recoverSocketPath(s.path); err != nil {
		return err
	}

	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: s.path, Net: "unix"})
	if err != nil {
		return fmt.Errorf("listen on event socket: %w", err)
	}

	listener.SetUnlinkOnClose(false)

	socketInfo, err := os.Lstat(s.path)
	if err != nil {
		_ = listener.Close()

		return fmt.Errorf("inspect bound event socket: %w", err)
	}

	if socketInfo.Mode()&os.ModeSocket == 0 {
		_ = listener.Close()

		return errors.New("event socket path changed while binding")
	}

	if err := os.Chmod(s.path, 0o600); err != nil {
		_ = listener.Close()
		_ = removeOwnedSocketPath(s.path, socketInfo)

		return fmt.Errorf("secure event socket: %w", err)
	}

	mux := http.NewServeMux()

	mux.Handle("/ws/events", s.trackHandlers(events.NewWebSocketHandler(
		s.bus,
		nil,
		events.WithBackendEventGrant(s.pluginID, s.topics),
		events.WithSessions(s.sessions, func(*http.Request) string { return s.pluginID }),
		events.WithSessionEndCloseCode(websocket.StatusGoingAway, "SERVER_SHUTDOWN"),
	)))

	// Every request context derives from baseContext, so canceling it ends the reads of handlers that Close could
	// not drain in time.
	baseContext, cancelBase := context.WithCancel(context.Background())
	httpServer := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return baseContext },
	}
	s.listener = listener
	s.socketInfo = socketInfo
	s.http = httpServer
	s.cancelBase = cancelBase

	go func() {
		defer close(s.serveDone)

		if err := httpServer.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, net.ErrClosed) {
			s.logger.Warn("event socket server stopped", "plugin", s.pluginID, "error", err)
		}
	}()

	s.logger.Info("event socket started", "plugin", s.pluginID)

	return nil
}

// trackHandlers lets Close wait for the handlers it started and refuse the ones that arrive after it began.
func (s *Server) trackHandlers(next http.Handler) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		s.mu.Lock()

		if s.closing {
			s.mu.Unlock()
			http.Error(writer, "event socket is closing", http.StatusServiceUnavailable)

			return
		}

		s.handlers.Add(1)
		s.mu.Unlock()

		defer s.handlers.Done()

		next.ServeHTTP(writer, request)
	})
}

func (s *Server) Close() error {
	s.closeOnce.Do(func() {
		s.mu.Lock()

		listener := s.listener
		httpServer := s.http
		cancelBase := s.cancelBase
		s.listener = nil
		s.http = nil
		s.closing = true

		s.mu.Unlock()

		if listener == nil {
			return
		}

		_ = listener.Close()

		if httpServer != nil {
			_ = httpServer.Close()
		}

		// After the HTTP server is closed, so a connection that upgraded while Close ran is still ended:
		// http.Server.Close does not touch upgraded connections.
		s.sessions.End(s.pluginID)

		if err := removeOwnedSocketPath(s.path, s.socketInfo); err != nil {
			s.closeErr = fmt.Errorf("remove event socket: %w", err)
		}

		<-s.serveDone
		s.drainHandlers(cancelBase)
		s.logger.Info("event socket stopped", "plugin", s.pluginID)
	})

	return s.closeErr
}

func removeOwnedSocketPath(path string, expected os.FileInfo) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return err
	}

	if expected == nil || info.Mode()&os.ModeSocket == 0 || !os.SameFile(info, expected) {
		return nil
	}

	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}

	return nil
}

// drainHandlers waits for the handlers to send their close frame; after the drain time it cancels their context,
// which drops the connections, and waits for the rest.
func (s *Server) drainHandlers(cancelBase context.CancelFunc) {
	drained := make(chan struct{})

	go func() {
		s.handlers.Wait()
		close(drained)
	}()

	select {
	case <-drained:
	case <-time.After(s.drainTimeout):
		s.logger.Warn("event socket drain timed out", "plugin", s.pluginID)
	}

	if cancelBase != nil {
		cancelBase()
	}

	<-drained
}

func recoverSocketPath(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return fmt.Errorf("inspect event socket: %w", err)
	}

	if info.Mode()&os.ModeSocket == 0 {
		return errors.New("event socket path is not a Unix socket")
	}

	probe, err := net.DialTimeout("unix", path, socketProbeTimeout)
	if err == nil {
		_ = probe.Close()

		return errors.New("event socket listener is already alive")
	}

	if err := os.Remove(path); err != nil {
		return fmt.Errorf("remove stale event socket: %w", err)
	}

	return nil
}
