package services

import (
	"bufio"
	"context"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"mndw.local/rcisock"
	"mndwd/internal/rcisession/proxy"
	"mndwd/internal/rcisession/socket"
)

// fakeRCIHandler answers by target name. The target "slow" holds its call until release is closed, after
// signaling started, so a test can keep one call in flight.
type fakeRCIHandler struct {
	started chan struct{}
	release chan struct{}
}

func (h fakeRCIHandler) Do(_ context.Context, request proxy.Request) (proxy.Response, error) {
	switch request.Target {
	case "gone":
		return proxy.Response{}, proxy.ErrNoSession
	case "stale":
		return proxy.Response{}, proxy.ErrSessionInvalid
	case "down":
		return proxy.Response{}, proxy.ErrTargetUnreachable
	case "redirect":
		return proxy.Response{}, proxy.ErrRedirectRejected
	case "resolver":
		return proxy.Response{}, proxy.ErrResolverUnavailable
	case "tls":
		return proxy.Response{}, proxy.ErrTLSVerificationFailed
	case "slow":
		h.started <- struct{}{}

		<-h.release
	}

	return proxy.Response{Status: 200, Body: []byte(`{"path":"` + request.Path + `"}`)}, nil
}

func (fakeRCIHandler) Targets(context.Context) ([]rcisock.Target, error) {
	return []rcisock.Target{{Identity: "node-1", Name: "Node 1", MAC: "aa:bb:cc:dd:ee:ff"}}, nil
}

// rciServer serves the real socket protocol over in-memory pipes, so the tests bind no Unix socket.
type rciServer struct {
	t       *testing.T
	grants  socket.Grants
	handler fakeRCIHandler

	mu    sync.Mutex
	dials int
	ends  []net.Conn
	wait  sync.WaitGroup
}

func newRCIServer(t *testing.T, grants socket.Grants) *rciServer {
	t.Helper()

	server := &rciServer{
		t:       t,
		grants:  grants,
		handler: fakeRCIHandler{started: make(chan struct{}, 1), release: make(chan struct{})},
	}

	t.Cleanup(func() {
		server.dropAll()
		server.wait.Wait()
	})

	return server
}

func (s *rciServer) dial(context.Context) (net.Conn, error) {
	client, serverEnd := net.Pipe()

	s.mu.Lock()

	s.dials++
	s.ends = append(s.ends, serverEnd)

	s.mu.Unlock()

	s.wait.Go(func() {
		_ = socket.ServeConnection(context.Background(), serverEnd, socket.Config{PluginID: "traceroute", Grants: s.grants}, s.handler)
	})

	return client, nil
}

func (s *rciServer) dropAll() {
	s.mu.Lock()

	defer s.mu.Unlock()

	for _, end := range s.ends {
		_ = end.Close()
	}
}

func (s *rciServer) dialCount() int {
	s.mu.Lock()

	defer s.mu.Unlock()

	return s.dials
}

func newTestRCI(server *rciServer) *RCI {
	return NewRCI(RCIConfig{PluginID: "traceroute", Dial: server.dial, Timeout: 2 * time.Second})
}

func TestRCITalksToTheSession(t *testing.T) {
	server := newRCIServer(t, socket.Grants{CanRead: true})
	rci := newTestRCI(server)

	defer rci.Close()

	targets, err := rci.Targets(context.Background())
	if err != nil || len(targets) != 1 || targets[0].Identity != "node-1" {
		t.Fatalf("Targets = %v, %v", targets, err)
	}

	response, err := rci.Request(context.Background(), RCIRequest{Target: "node-1", Method: "GET", Path: "rci/show/version"})
	if err != nil || response.Status != 200 || string(response.Body) != `{"path":"rci/show/version"}` {
		t.Fatalf("Request = %+v, %v", response, err)
	}

	for _, test := range []struct {
		target     string
		wantCode   Code
		wantInText string
	}{
		{target: "down", wantCode: CodeTargetUnreachable},
		{target: "redirect", wantCode: CodeInternal, wantInText: "redirect-rejected"},
		{target: "resolver", wantCode: CodeInternal, wantInText: "resolver-unavailable"},
		{target: "tls", wantCode: CodeInternal, wantInText: "tls-verification-failed"},
		{target: "gone", wantCode: CodeNotFound},
		{target: "stale", wantCode: CodeNotFound},
	} {
		_, err := rci.Request(context.Background(), RCIRequest{Target: test.target, Method: "GET", Path: "rci/show/version"})
		if CodeOf(err) != test.wantCode {
			t.Errorf("target %q error = %v, want %s", test.target, err, test.wantCode)
		}

		if test.wantInText != "" && !strings.Contains(err.Error(), test.wantInText) {
			t.Errorf("target %q error = %v, want socket word %q in message", test.target, err, test.wantInText)
		}
	}

	for name, request := range map[string]RCIRequest{
		"no target":     {Method: "GET", Path: "rci/show/version"},
		"bad body":      {Target: "node-1", Method: "POST", Path: "rci", Body: []byte("{")},
		"long timeout":  {Target: "node-1", Method: "GET", Path: "rci/show/version", Timeout: time.Hour},
		"bad path":      {Target: "node-1", Method: "GET", Path: "../x"},
		"negative wait": {Target: "node-1", Method: "GET", Path: "rci/show/version", Timeout: -time.Second},
	} {
		if _, err := rci.Request(context.Background(), request); CodeOf(err) != CodeBadRequest {
			t.Errorf("%s: %v, want bad_request", name, err)
		}
	}
}

func TestRCIFailsWithoutGrant(t *testing.T) {
	request := RCIRequest{Target: "node-1", Method: "GET", Path: "rci/show/version"}

	// The daemon sets no socket path for a plugin without a grant.
	if _, err := NewRCI(RCIConfig{PluginID: "traceroute"}).Request(context.Background(), request); CodeOf(err) != CodeNotPermitted {
		t.Errorf("no socket path: %v, want not_permitted", err)
	}

	// The socket refuses the hello of a plugin it has no grant for.
	denied := newTestRCI(newRCIServer(t, socket.Grants{}))

	defer denied.Close()

	if _, err := denied.Request(context.Background(), request); CodeOf(err) != CodeNotPermitted {
		t.Errorf("hello refused: %v, want not_permitted", err)
	}

	// A read grant does not allow a write.
	readOnly := newTestRCI(newRCIServer(t, socket.Grants{CanRead: true}))

	defer readOnly.Close()

	if _, err := readOnly.Request(context.Background(), RCIRequest{Target: "node-1", Method: "PUT", Path: "rci/interface"}); CodeOf(err) != CodeNotPermitted {
		t.Errorf("write with a read grant: %v, want not_permitted", err)
	}
}

func TestRCIReconnectsAfterSocketDrop(t *testing.T) {
	server := newRCIServer(t, socket.Grants{CanRead: true})
	rci := newTestRCI(server)

	defer rci.Close()

	request := RCIRequest{Target: "node-1", Method: "GET", Path: "rci/show/version"}

	if _, err := rci.Request(context.Background(), request); err != nil {
		t.Fatal(err)
	}

	server.dropAll()

	// The client may notice the drop before the next call or during it. A call that meets the dead
	// connection fails once with closed and is not repeated; the one after it runs on a fresh connection.
	failures := 0

	for failures < 2 {
		_, err := rci.Request(context.Background(), request)
		if err == nil {
			break
		}

		if CodeOf(err) != CodeClosed {
			t.Fatalf("call after the drop: %v, want closed", err)
		}

		failures++
	}

	if failures > 1 || server.dialCount() != 2 {
		t.Fatalf("failures = %d, dials = %d, want at most 1 and 2", failures, server.dialCount())
	}
}

func TestRCICanceledCallDoesNotKeepConnection(t *testing.T) {
	server := newRCIServer(t, socket.Grants{CanRead: true})
	rci := newTestRCI(server)

	defer rci.Close()

	ctx, cancel := context.WithCancel(context.Background())

	cancel()

	if _, err := rci.Targets(ctx); CodeOf(err) != CodeCanceled {
		t.Fatalf("canceled call = %v, want canceled", err)
	}

	if _, err := rci.Targets(context.Background()); err != nil {
		t.Fatalf("call after a canceled one: %v", err)
	}

	rci.Close()

	if _, err := rci.Targets(context.Background()); CodeOf(err) != CodeClosed {
		t.Fatalf("call after Close = %v, want closed", err)
	}
}

func TestRCICanceledQueuedCallDoesNotFailTheCallInFlight(t *testing.T) {
	server := newRCIServer(t, socket.Grants{CanRead: true})
	rci := newTestRCI(server)

	defer rci.Close()

	active := make(chan error, 1)

	go func() {
		_, err := rci.Request(context.Background(), RCIRequest{Target: "slow", Method: "GET", Path: "rci/show/version"})
		active <- err
	}()

	<-server.handler.started

	queuedCtx, cancel := context.WithCancel(context.Background())
	queued := make(chan error, 1)

	go func() {
		_, err := rci.Request(queuedCtx, RCIRequest{Target: "node-1", Method: "GET", Path: "rci/show/version"})
		queued <- err
	}()

	cancel()

	if err := <-queued; CodeOf(err) != CodeCanceled {
		t.Fatalf("queued call = %v, want canceled", err)
	}

	close(server.handler.release)

	if err := <-active; err != nil {
		t.Fatalf("the call in flight failed because another caller gave up: %v", err)
	}

	if server.dialCount() != 1 {
		t.Fatalf("dials = %d, want the one connection kept", server.dialCount())
	}
}

// helloServer reads the client's hello and then runs after on the server end of a pipe.
func helloDial(after func(net.Conn)) func(context.Context) (net.Conn, error) {
	return func(context.Context) (net.Conn, error) {
		client, server := net.Pipe()

		go func() {
			if _, err := bufio.NewReader(server).ReadBytes('\n'); err == nil {
				after(server)
			}

			_ = server.Close()
		}()

		return client, nil
	}
}

func TestRCIHandshakeFailureNamesItsCause(t *testing.T) {
	request := RCIRequest{Target: "node-1", Method: "GET", Path: "rci/show/version"}

	// The daemon closes the socket during the hello (a restart or a reconcile): transient, not a missing grant.
	closed := NewRCI(RCIConfig{PluginID: "traceroute", Dial: helloDial(func(net.Conn) {}), Timeout: 2 * time.Second})

	defer closed.Close()

	if _, err := closed.Request(context.Background(), request); CodeOf(err) != CodeClosed {
		t.Errorf("hello closed by the server: %v, want closed", err)
	}

	// The server never answers.
	silentDone := make(chan struct{})

	defer close(silentDone)

	silent := NewRCI(RCIConfig{
		PluginID: "traceroute",
		Dial:     helloDial(func(net.Conn) { <-silentDone }),
		Timeout:  50 * time.Millisecond,
	})

	defer silent.Close()

	if _, err := silent.Request(context.Background(), request); CodeOf(err) != CodeTimeout {
		t.Errorf("hello never answered: %v, want timeout", err)
	}
}

func TestRCICloseEndsAHandshakeInProgress(t *testing.T) {
	reading := make(chan struct{})
	release := make(chan struct{})

	defer close(release)

	rci := NewRCI(RCIConfig{
		PluginID: "traceroute",
		Dial:     helloDial(func(net.Conn) { close(reading); <-release }),
		Timeout:  10 * time.Second,
	})

	result := make(chan error, 1)

	go func() {
		_, err := rci.Request(context.Background(), RCIRequest{Target: "node-1", Method: "GET", Path: "rci/show/version"})
		result <- err
	}()

	<-reading

	if err := rci.Close(); err != nil {
		t.Fatal(err)
	}

	// Close ends the handshake at once. Without that the call would wait for the handshake timeout, 10 s here.
	select {
	case err := <-result:
		if CodeOf(err) != CodeClosed {
			t.Fatalf("call whose handshake Close ended = %v, want closed", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Close did not end the handshake in progress")
	}
}
