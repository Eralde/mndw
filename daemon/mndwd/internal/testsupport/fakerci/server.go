// Package fakerci provides a framed fake RCI session server for tests.
package fakerci

import (
	"net"
	"sync"
	"testing"

	"mndw.local/rcisock"
)

// Options controls which protocol events the server captures and how it answers calls.
type Options struct {
	CaptureHellos   bool
	CaptureRequests bool
	HoldRequests    bool
	Respond         func(pluginID string, request rcisock.RequestFrame) rcisock.ResponseFrame
}

// Server accepts framed RCI sessions over a Unix socket.
type Server struct {
	path        string
	listener    net.Listener
	options     Options
	hellos      chan rcisock.ClientHello
	requests    chan rcisock.RequestFrame
	done        chan struct{}
	closeOnce   sync.Once
	mu          sync.Mutex
	helloIDs    []string
	connections []net.Conn
	acceptDone  chan struct{}
	workers     sync.WaitGroup
}

// Start listens on path and registers Close with t.Cleanup.
func Start(t testing.TB, path string, options Options) *Server {
	t.Helper()

	if len(path) > 103 {
		t.Fatalf("RCI socket path is %d bytes, want at most 103", len(path))
	}

	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatalf("listen on fake RCI socket: %v", err)
	}

	server := &Server{
		path: path, listener: listener, options: options,
		hellos: make(chan rcisock.ClientHello, 1), requests: make(chan rcisock.RequestFrame, 4),
		done: make(chan struct{}), acceptDone: make(chan struct{}),
	}

	go server.accept()

	t.Cleanup(server.Close)

	return server
}

// Path is the socket path served by this server.
func (s *Server) Path() string { return s.path }

// Hellos returns captured client hello frames when CaptureHellos is enabled.
func (s *Server) Hellos() <-chan rcisock.ClientHello { return s.hellos }

// Requests returns captured request frames when CaptureRequests is enabled.
func (s *Server) Requests() <-chan rcisock.RequestFrame { return s.requests }

// HelloPlugins returns the plugin IDs seen in client hello frames.
func (s *Server) HelloPlugins() []string {
	s.mu.Lock()

	defer s.mu.Unlock()

	return append([]string(nil), s.helloIDs...)
}

func (s *Server) accept() {
	defer close(s.acceptDone)

	for {
		connection, err := s.listener.Accept()
		if err != nil {
			return
		}

		s.mu.Lock()

		s.connections = append(s.connections, connection)

		s.mu.Unlock()

		s.workers.Add(1)

		go s.serve(connection)
	}
}

func (s *Server) serve(connection net.Conn) {
	defer s.workers.Done()

	defer connection.Close()

	reader := rcisock.NewReader[rcisock.RequestFrame](connection, 64<<10)
	hello, err := reader.Next()
	if err != nil || hello.Hello == nil {
		return
	}

	pluginID := hello.Hello.PluginID

	s.mu.Lock()

	s.helloIDs = append(s.helloIDs, pluginID)

	s.mu.Unlock()

	if s.options.CaptureHellos {
		select {
		case s.hellos <- *hello.Hello:
		case <-s.done:
			return
		}
	}

	if rcisock.WriteFrame(connection, rcisock.ResponseFrame{
		Hello: &rcisock.ServerHello{Proto: rcisock.ProtocolVersion, OK: true},
	}) != nil {
		return
	}

	for {
		request, readErr := reader.Next()

		if readErr != nil {
			return
		}

		if s.options.CaptureRequests {
			select {
			case s.requests <- request:
			case <-s.done:
				return
			}
		}

		if s.options.HoldRequests && request.Op != "targets" {
			<-s.done

			return
		}

		response := defaultResponse(pluginID, request)

		if s.options.Respond != nil {
			response = s.options.Respond(pluginID, request)
		}

		if rcisock.WriteFrame(connection, response) != nil {
			return
		}
	}
}

func defaultResponse(pluginID string, request rcisock.RequestFrame) rcisock.ResponseFrame {
	id := request.ID
	response := rcisock.ResponseFrame{ID: &id}

	if request.Op == "targets" {
		response.Targets = []rcisock.Target{{Identity: "router", Name: "router of " + pluginID, MAC: "aa:bb:cc:dd:ee:ff"}}
	} else {
		response.Status = 200
		response.Body = []byte(`{"servedFor":"` + pluginID + `"}`)
	}

	return response
}

// Close stops accepting connections, closes active sessions, and waits for server goroutines.
func (s *Server) Close() {
	s.closeOnce.Do(func() { close(s.done) })

	_ = s.listener.Close()

	<-s.acceptDone

	s.mu.Lock()

	for _, connection := range s.connections {
		_ = connection.Close()
	}

	s.mu.Unlock()

	s.workers.Wait()
}
