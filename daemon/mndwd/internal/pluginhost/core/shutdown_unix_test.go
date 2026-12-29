//go:build !windows

package core

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestContextShutdownClosesSocketsWith1012AndStartsHookWithoutWaiting(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	hookStarted := make(chan struct{})
	hookDone := make(chan struct{})
	guest := &testGuest{shutdownDone: hookDone}
	var shutdownReason ShutdownReason
	guest.load = func(host *Host) error {
		return host.SocketRoute("/updates", 1, SocketRouteOptions{MaxMessageBytes: 128})
	}
	guest.shutdownWithReason = func(reason ShutdownReason) {
		shutdownReason = reason

		close(hookStarted)
		close(hookDone)
	}
	// Every socket has a read pending, as a guest's open stream does; stopping the host ends that read.
	guest.opened = func(_ int, socket Handle) { guest.host.Receive(socket) }
	// The hook ends at once and every close frame is written late: the 1012 still reaches the browser only
	// because the host waits for the sockets before it stops.
	config := Config{
		SocketPath:         socketPath,
		ReadShutdownReason: func() ShutdownReason { return ShutdownReasonUpgrade },
		beforeSocketCloseWrite: func() {
			time.Sleep(50 * time.Millisecond)
		},
	}

	go func() { runDone <- Run(ctx, config, guest) }()

	t.Cleanup(func() {
		cancel()

		select {
		case err := <-runDone:
			if err != nil {
				t.Errorf("Run() error = %v", err)
			}
		case <-time.After(4 * time.Second):
			t.Error("Run() did not stop")
		}
	})

	waitForSocket(t, socketPath)

	reading := dialUnixWebSocket(t, unixHTTPClient(socketPath), "/updates")
	// A browser that never reads does not answer the close, so its socket stays open from the host's side.
	stalled := dialUnixWebSocket(t, unixHTTPClient(socketPath), "/updates")

	defer reading.CloseNow()

	defer stalled.CloseNow()

	readDone := make(chan error, 1)

	go func() {
		_, _, err := reading.Read(context.Background())
		readDone <- err
	}()

	cancel()

	select {
	case <-hookStarted:
		if shutdownReason != ShutdownReasonUpgrade {
			t.Fatalf("shutdown reason = %q, want %q", shutdownReason, ShutdownReasonUpgrade)
		}
	case <-time.After(shutdownLoopTimeout / 3):
		t.Fatal("shutdown hook waited for the WebSocket closes")
	}

	select {
	case err := <-readDone:
		if websocket.CloseStatus(err) != 1012 {
			t.Fatalf("WebSocket close error = %v, status %d; want 1012", err, websocket.CloseStatus(err))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("WebSocket did not receive the 1012 service restart close")
	}
}

func TestContextShutdownRefusesWebSocketOpenedWhileStopping(t *testing.T) {
	for _, acceptHook := range []bool{true, false} {
		t.Run(map[bool]string{true: "pending opening", false: "accepted socket"}[acceptHook], func(t *testing.T) {
			socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
			ctx, cancel := context.WithCancel(context.Background())
			runDone := make(chan error, 1)
			requestEntered := make(chan struct{})
			requestRelease := make(chan struct{})
			opened := make(chan Handle, 1)
			hookDone := make(chan struct{})
			guest := &testGuest{shutdownDone: hookDone}
			guest.load = func(host *Host) error {
				if err := host.Route(http.MethodGet, "/block", 1, RouteOptions{}); err != nil {
					return err
				}

				return host.SocketRoute("/updates", 2, SocketRouteOptions{MaxMessageBytes: 128, AcceptHook: acceptHook})
			}
			// The blocked request holds the event loop, so the socket's opening is dispatched only after the host
			// has begun to stop.
			guest.request = func(_ int, request Handle) {
				close(requestEntered)
				<-requestRelease
			}
			guest.opened = func(_ int, socket Handle) { opened <- socket }
			guest.shutdown = func() { close(hookDone) }

			go func() { runDone <- Run(ctx, Config{SocketPath: socketPath}, guest) }()

			t.Cleanup(func() {
				cancel()

				select {
				case err := <-runDone:
					if err != nil {
						t.Errorf("Run() error = %v", err)
					}
				case <-time.After(4 * time.Second):
					t.Error("Run() did not stop")
				}
			})

			waitForSocket(t, socketPath)

			client := unixHTTPClient(socketPath)

			go func() {
				if response, err := client.Get("http://unix/block"); err == nil {
					response.Body.Close()
				}
			}()

			<-requestEntered

			type dialResult struct {
				status int
				err    error
			}

			dialDone := make(chan dialResult, 1)

			go func() {
				connection, response, err := websocket.Dial(context.Background(), "ws://unix/updates", &websocket.DialOptions{HTTPClient: client})
				result := dialResult{err: err}

				if response != nil {
					result.status = response.StatusCode
				}

				if err == nil {
					_, _, result.err = connection.Read(context.Background())

					connection.CloseNow()
				}

				dialDone <- result
			}()

			waitForHostSockets(t, guest.host, 1)
			cancel()

			deadline := time.Now().Add(time.Second)

			for !guest.host.Stopping() {
				if time.Now().After(deadline) {
					t.Fatal("host did not begin to stop")
				}

				runtime.Gosched()
			}

			close(requestRelease)

			select {
			case result := <-dialDone:
				// A pending opening is refused with HTTP 503; a socket already accepted gets the 1012 close.
				if acceptHook && result.status != http.StatusServiceUnavailable {
					t.Fatalf("pending opening during shutdown: status %d, error %v; want HTTP 503", result.status, result.err)
				}

				if !acceptHook && websocket.CloseStatus(result.err) != websocket.StatusServiceRestart {
					t.Fatalf("accepted socket during shutdown: close %d, error %v; want 1012", websocket.CloseStatus(result.err), result.err)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("WebSocket opened during shutdown was not refused")
			}

			select {
			case handle := <-opened:
				t.Fatalf("guest got Opened(%d) after the host began to stop", handle)
			default:
			}
		})
	}
}

func TestRemovalShutdownHookUsesConfiguredShortLimit(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	ctx, cancel := context.WithCancel(context.Background())
	shutdownResult := make(chan error, 1)
	runDone := make(chan error, 1)
	guest := &testGuest{shutdownDone: make(chan struct{})}
	runFinished := false

	go func() {
		runDone <- Run(ctx, Config{
			SocketPath:                 socketPath,
			ReadShutdownReason:         func() ShutdownReason { return ShutdownReasonRemove },
			RemovalShutdownHookTimeout: 25 * time.Millisecond,
			ShutdownResult:             shutdownResult,
		}, guest)
	}()

	t.Cleanup(func() {
		cancel()

		if runFinished {
			return
		}

		select {
		case err := <-runDone:
			runFinished = true

			if err != nil {
				t.Errorf("Run() error = %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Error("Run() did not stop")
		}
	})

	waitForSocket(t, socketPath)
	cancel()

	select {
	case err := <-runDone:
		runFinished = true

		if err != nil {
			t.Fatalf("Run() error = %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Run() did not stop after the removal hook limit")
	}

	select {
	case err := <-shutdownResult:
		if !errors.Is(err, ErrShutdownTimeout) {
			t.Fatalf("shutdown result = %v, want removal timeout", err)
		}
	case <-time.After(time.Second):
		t.Fatal("shutdown result did not report the removal timeout")
	}
}

func waitForHostSockets(t *testing.T, host *Host, count int) {
	t.Helper()

	deadline := time.Now().Add(time.Second)

	for time.Now().Before(deadline) {
		host.socketMu.Lock()

		registered := len(host.sockets)

		host.socketMu.Unlock()

		if registered >= count {
			return
		}

		runtime.Gosched()
	}

	t.Fatalf("host did not register %d WebSocket(s)", count)
}

func TestContextShutdownRefusesNewWorkWith503(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	hookStarted := make(chan struct{})
	hookRelease := make(chan struct{})
	hookDone := make(chan struct{})
	guest := &testGuest{shutdownDone: hookDone}
	guest.load = func(host *Host) error {
		return host.Route(http.MethodGet, "/work", 1, RouteOptions{})
	}
	guest.request = func(_ int, request Handle) {
		guest.host.Respond(request, Response{Status: http.StatusOK})
	}
	guest.shutdown = func() {
		close(hookStarted)
		<-hookRelease
		close(hookDone)
	}

	go func() { runDone <- Run(ctx, Config{SocketPath: socketPath}, guest) }()

	t.Cleanup(func() {
		cancel()

		select {
		case err := <-runDone:
			if err != nil {
				t.Errorf("Run() error = %v", err)
			}
		case <-time.After(4 * time.Second):
			t.Error("Run() did not stop")
		}
	})

	waitForSocket(t, socketPath)
	cancel()

	select {
	case <-hookStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown hook did not start")
	}

	response, err := unixHTTPClient(socketPath).Get("http://unix/work")
	if err != nil {
		t.Fatalf("GET during shutdown: %v", err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("GET during shutdown status = %d, want 503", response.StatusCode)
	}

	close(hookRelease)
}

func TestContextShutdownRefusesInflightRequestBeforeHookFinishes(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	requestDispatched := make(chan struct{})
	hookStarted := make(chan struct{})
	hookRelease := make(chan struct{})
	hookDone := make(chan struct{})
	guest := &testGuest{shutdownDone: hookDone}
	guest.load = func(host *Host) error {
		return host.Route(http.MethodGet, "/pending", 1, RouteOptions{})
	}
	guest.request = func(_ int, _ Handle) { close(requestDispatched) }
	guest.shutdown = func() {
		close(hookStarted)
		<-hookRelease
		close(hookDone)
	}

	go func() { runDone <- Run(ctx, Config{SocketPath: socketPath, RequestTimeout: 10 * time.Second}, guest) }()

	t.Cleanup(func() {
		cancel()

		select {
		case <-hookRelease:
		default:
			close(hookRelease)
		}

		select {
		case err := <-runDone:
			if err != nil {
				t.Errorf("Run() error = %v", err)
			}
		case <-time.After(4 * time.Second):
			t.Error("Run() did not stop")
		}
	})

	waitForSocket(t, socketPath)

	responseDone := make(chan *http.Response, 1)
	requestErr := make(chan error, 1)

	go func() {
		response, err := unixHTTPClient(socketPath).Get("http://unix/pending")
		if err != nil {
			requestErr <- err

			return
		}

		responseDone <- response
	}()

	select {
	case <-requestDispatched:
	case <-time.After(time.Second):
		t.Fatal("in-flight request was not dispatched")
	}

	cancel()

	select {
	case <-hookStarted:
	case <-time.After(time.Second):
		t.Fatal("shutdown hook did not start")
	}

	select {
	case err := <-requestErr:
		t.Fatalf("in-flight request: %v", err)
	case response := <-responseDone:
		response.Body.Close()

		if response.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("in-flight request status = %d, want 503", response.StatusCode)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("in-flight request did not receive 503 before the shutdown hook finished")
	}

	select {
	case <-runDone:
		t.Fatal("Run returned while the shutdown hook was still blocked")
	default:
	}

	close(hookRelease)
}

func TestServeHTTPReturns503WhenHostStopsWithQueuedRequest(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	host := &Host{
		ctx:         ctx,
		config:      Config{Limiter: NewLimiter(0, 2), RequestTimeout: time.Second},
		budget:      NewBudget(PluginBudgetBytes),
		events:      make(chan internalEvent),
		httpRoutes:  make(map[string]map[string]int),
		socketRoute: make(map[string]socketRoute),
		requests:    make(map[Handle]requestState),
	}

	if err := host.Route(http.MethodGet, "/queued", 1, RouteOptions{}); err != nil {
		t.Fatal(err)
	}

	host.loaded.Store(true)

	writer := httptest.NewRecorder()
	done := make(chan struct{})

	go func() {
		host.serveHTTP(writer, httptest.NewRequest(http.MethodGet, "http://unix/queued", nil))
		close(done)
	}()

	cancel()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("queued request did not finish after host cancellation")
	}

	if writer.Code != http.StatusServiceUnavailable {
		t.Fatalf("queued request status = %d, want 503", writer.Code)
	}
}

func TestServeHTTPReturns503WhenHostStopsAfterDispatch(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	host := &Host{
		ctx:         ctx,
		config:      Config{Limiter: NewLimiter(0, 2), RequestTimeout: time.Second},
		budget:      NewBudget(PluginBudgetBytes),
		events:      make(chan internalEvent),
		httpRoutes:  make(map[string]map[string]int),
		socketRoute: make(map[string]socketRoute),
	}

	if err := host.Route(http.MethodGet, "/pending", 1, RouteOptions{}); err != nil {
		t.Fatal(err)
	}

	host.loaded.Store(true)

	dispatched := make(chan struct{})
	releaseDispatch := make(chan struct{})

	go func() {
		<-host.events
		close(dispatched)
		<-releaseDispatch
	}()

	writer := httptest.NewRecorder()
	done := make(chan struct{})

	go func() {
		host.serveHTTP(writer, httptest.NewRequest(http.MethodGet, "http://unix/pending", nil))
		close(done)
	}()

	select {
	case <-dispatched:
	case <-time.After(time.Second):
		t.Fatal("in-flight request was not dispatched")
	}

	cancel()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("in-flight request did not finish after host cancellation")
	}

	close(releaseDispatch)

	if writer.Code != http.StatusServiceUnavailable {
		t.Fatalf("in-flight request status = %d, want 503", writer.Code)
	}
}

func TestServeDiagnosticsReturns503WhenHostStopsDuringResponse(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	host := &Host{ctx: ctx, events: make(chan internalEvent)}
	diagnosticsStarted := make(chan struct{})
	releaseDiagnostics := make(chan struct{})

	go func() {
		<-host.events
		close(diagnosticsStarted)
		<-releaseDiagnostics
	}()

	writer := httptest.NewRecorder()
	done := make(chan struct{})

	go func() {
		host.serveDiagnostics(writer, httptest.NewRequest(http.MethodGet, "http://unix/_mndw/diagnostics", nil))
		close(done)
	}()

	select {
	case <-diagnosticsStarted:
	case <-time.After(time.Second):
		t.Fatal("diagnostics request was not dispatched")
	}

	cancel()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("diagnostics request did not finish after host cancellation")
	}

	close(releaseDiagnostics)

	if writer.Code != http.StatusServiceUnavailable {
		t.Fatalf("diagnostics status = %d, want 503", writer.Code)
	}
}

func TestServeWebSocketRefusesUpgradeWhenHostStops(t *testing.T) {
	host := &Host{
		ctx:         context.Background(),
		config:      Config{Limiter: NewLimiter(0, 1)},
		socketRoute: make(map[string]socketRoute),
		sockets:     make(map[Handle]*socketConn),
	}

	host.stopping.Store(true)

	writer := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "http://unix/updates", nil)

	host.serveWebSocket(writer, request, routeMatch{socket: true, id: 1})

	if writer.Code != http.StatusServiceUnavailable {
		t.Fatalf("WebSocket upgrade status = %d, want 503", writer.Code)
	}
}

func TestContextShutdownClosesIdleKeepAliveConnection(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.Route(http.MethodGet, "/idle", 1, RouteOptions{})
	}
	guest.request = func(_ int, request Handle) {
		guest.host.Respond(request, Response{Status: http.StatusOK, Body: []byte("idle")})
	}

	go func() { runDone <- Run(ctx, Config{SocketPath: socketPath}, guest) }()

	transport := unixHTTPClient(socketPath).Transport.(*http.Transport)
	client := &http.Client{Transport: transport}

	t.Cleanup(func() {
		cancel()
		transport.CloseIdleConnections()

		select {
		case err := <-runDone:
			if err != nil {
				t.Errorf("Run() error = %v", err)
			}
		case <-time.After(12 * time.Second):
			t.Error("Run() did not stop after idle test connection was closed")
		}
	})

	waitForSocket(t, socketPath)

	readyResponse, err := client.Get("http://unix/_mndw/ready")
	if err != nil {
		t.Fatalf("GET readiness before idle test: %v", err)
	}

	readyResponse.Body.Close()

	if readyResponse.StatusCode != http.StatusOK {
		t.Fatalf("readiness status = %d, want 200", readyResponse.StatusCode)
	}

	for index := 0; index < 2; index++ {
		reused := false
		request, err := http.NewRequest(http.MethodGet, "http://unix/idle", nil)
		if err != nil {
			t.Fatal(err)
		}

		trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) { reused = info.Reused }}
		response, err := client.Do(request.WithContext(httptrace.WithClientTrace(request.Context(), trace)))
		if err != nil {
			t.Fatalf("GET idle route %d: %v", index, err)
		}

		body, readErr := io.ReadAll(response.Body)
		_ = response.Body.Close()

		if readErr != nil || response.StatusCode != http.StatusOK || string(body) != "idle" {
			t.Fatalf("GET idle route %d = %d %q err=%v", index, response.StatusCode, body, readErr)
		}

		if index == 1 && !reused {
			t.Fatal("second request did not reuse the keep-alive connection")
		}
	}

	shutdownStarted := time.Now()

	cancel()

	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("Run() error = %v", err)
		}

		runDone <- err
	case <-time.After(2 * time.Second):
		t.Fatal("Run() waited for the idle keep-alive connection")
	}

	if elapsed := time.Since(shutdownStarted); elapsed >= 2*time.Second {
		t.Fatalf("Run() returned after %s with an idle keep-alive connection; want under 2 seconds", elapsed)
	}

	if _, err := os.Stat(socketPath); !os.IsNotExist(err) {
		t.Fatalf("socket exists after Run() returned: stat error %v", err)
	}
}

func TestContextShutdownClosesUnstartedConnectionQuickly(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.Route(http.MethodGet, "/ready", 1, RouteOptions{})
	}
	guest.request = func(_ int, request Handle) {
		guest.host.Respond(request, Response{Status: http.StatusOK})
	}

	go func() { runDone <- Run(ctx, Config{SocketPath: socketPath}, guest) }()

	t.Cleanup(func() {
		cancel()

		select {
		case err := <-runDone:
			if err != nil {
				t.Errorf("Run() error = %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Error("Run() did not stop")
		}
	})

	waitForSocket(t, socketPath)

	connection, err := net.Dial("unix", socketPath)
	if err != nil {
		t.Fatalf("dial without sending an HTTP request: %v", err)
	}

	defer connection.Close()

	// This response proves the accept loop has accepted the earlier connection.
	transport := unixHTTPClient(socketPath).Transport.(*http.Transport)
	transport.DisableKeepAlives = true
	client := &http.Client{Transport: transport, Timeout: time.Second}
	response, err := client.Get("http://unix/ready")
	if err != nil {
		t.Fatalf("GET readiness after opening unstarted connection: %v", err)
	}

	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	transport.CloseIdleConnections()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("readiness status = %d, want 200", response.StatusCode)
	}

	canceledAt := time.Now()

	cancel()

	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("Run() error = %v", err)
		}

		runDone <- err
	case <-time.After(500 * time.Millisecond):
		t.Fatal("Run() waited for an unstarted HTTP connection during shutdown")
	}

	if elapsed := time.Since(canceledAt); elapsed >= 500*time.Millisecond {
		t.Fatalf("Run() returned after %s with an unstarted connection; want under 500 ms", elapsed)
	}

	if _, err := os.Stat(socketPath); !os.IsNotExist(err) {
		t.Fatalf("socket exists after Run() returned: stat error %v", err)
	}

	if err := connection.SetReadDeadline(time.Now().Add(250 * time.Millisecond)); err != nil {
		t.Fatalf("set read deadline on unstarted connection: %v", err)
	}

	var buffer [1]byte

	if _, err := connection.Read(buffer[:]); err == nil {
		t.Fatal("unstarted connection remained open after Run() returned")
	} else if networkError, ok := err.(net.Error); ok && networkError.Timeout() {
		t.Fatal("unstarted connection remained open after Run() returned")
	}
}

func TestContextShutdownWaitsForSocketRemoval(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	guest := &testGuest{}

	go func() { runDone <- Run(ctx, Config{SocketPath: socketPath}, guest) }()

	t.Cleanup(func() {
		cancel()

		select {
		case err := <-runDone:
			if err != nil {
				t.Errorf("Run() error = %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Error("Run() did not stop")
		}
	})

	waitForSocket(t, socketPath)
	cancel()

	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("Run() error = %v", err)
		}

		runDone <- err
	case <-time.After(2 * time.Second):
		t.Fatal("Run() did not stop")
	}

	if _, err := os.Stat(socketPath); !os.IsNotExist(err) {
		t.Fatalf("socket exists after Run() returned: stat error %v", err)
	}
}

func TestContextShutdownWaitsForShutdownHookLogFlush(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	ctx, cancel := context.WithCancel(context.Background())
	shutdownDone := make(chan struct{})
	hookDone := make(chan struct{})
	runDone := make(chan error, 1)
	writer := &blockingShutdownLogWriter{
		started: make(chan struct{}, 1),
		release: make(chan struct{}),
		written: make(chan string, 1),
	}
	guest := &testGuest{shutdownDone: hookDone}
	guest.shutdown = func() {
		guest.host.Log("shutdown-hook-log")
		close(hookDone)
	}

	go func() {
		runDone <- Run(ctx, Config{SocketPath: socketPath, LogWriter: writer, ShutdownDone: shutdownDone}, guest)
	}()

	t.Cleanup(func() {
		cancel()

		select {
		case <-writer.release:
		default:
			close(writer.release)
		}

		select {
		case err := <-runDone:
			if err != nil {
				t.Errorf("Run() error = %v", err)
			}
		case <-time.After(time.Second):
			t.Error("Run() did not stop")
		}
	})

	waitForSocket(t, socketPath)
	cancel()

	select {
	case <-writer.started:
	case <-time.After(time.Second):
		t.Fatal("shutdown hook log did not reach the writer")
	}

	select {
	case <-shutdownDone:
		t.Fatal("ShutdownDone closed before the shutdown hook log was written")
	case <-time.After(100 * time.Millisecond):
	}

	close(writer.release)

	select {
	case line := <-writer.written:
		if line != "shutdown-hook-log\n" {
			t.Fatalf("shutdown log line = %q, want %q", line, "shutdown-hook-log\n")
		}
	case <-time.After(time.Second):
		t.Fatal("shutdown hook log did not finish writing")
	}

	select {
	case <-shutdownDone:
	case <-time.After(time.Second):
		t.Fatal("ShutdownDone did not close after the log was written")
	}

	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("Run() error = %v", err)
		}

		runDone <- err
	case <-time.After(time.Second):
		t.Fatal("Run() did not return after ShutdownDone closed")
	}
}

type blockingShutdownLogWriter struct {
	started chan struct{}
	release chan struct{}
	written chan string
}

func (writer *blockingShutdownLogWriter) Write(data []byte) (int, error) {
	writer.started <- struct{}{}

	<-writer.release

	writer.written <- string(data)

	return len(data), nil
}

func TestShutdownKillsChildAndClosesListener(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	pidPath := filepath.Join(filepath.Dir(socketPath), "child.pid")
	descendantPIDPath := filepath.Join(filepath.Dir(socketPath), "descendant.pid")

	ctx, cancel := context.WithCancel(context.Background())
	callbackEntered := make(chan struct{})
	callbackRelease := make(chan struct{})
	releaseCallback := func() {
		select {
		case <-callbackRelease:
		default:
			close(callbackRelease)
		}
	}

	t.Cleanup(cancel)
	t.Cleanup(releaseCallback)

	guest := &testGuest{}
	guest.load = func(host *Host) error {
		if err := host.Route(http.MethodGet, "/start", 1, RouteOptions{}); err != nil {
			return err
		}

		return host.Route(http.MethodGet, "/block", 2, RouteOptions{})
	}
	guest.request = func(route int, request Handle) {
		if route == 2 {
			close(callbackEntered)
			<-callbackRelease
			guest.host.Respond(request, Response{Status: http.StatusOK})

			return
		}

		command := "sh -c 'trap \"\" TERM; echo $$ > \"$CORE_DESCENDANT_PID_FILE\"; exec sleep 10' 1>/dev/null & echo $$ > \"$CORE_PID_FILE\"; exec sleep 3600"

		if _, err := guest.host.StartProcess(ProcessSpec{Path: "sh", Args: []string{"-c", command}, Env: []string{"CORE_PID_FILE=" + pidPath, "CORE_DESCENDANT_PID_FILE=" + descendantPIDPath}}); err != nil {
			t.Errorf("StartProcess: %v", err)
		}

		guest.host.Respond(request, Response{Status: http.StatusAccepted})
	}
	runDone := make(chan error, 1)

	go func() {
		runDone <- Run(ctx, Config{SocketPath: socketPath, RequestTimeout: 75 * time.Millisecond}, guest)
	}()

	waitForSocket(t, socketPath)

	client := unixHTTPClient(socketPath)
	response, err := client.Get("http://unix/start")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("start response = %d", response.StatusCode)
	}

	childPID := waitForPIDFile(t, pidPath)
	descendantPID := waitForPIDFile(t, descendantPIDPath)

	t.Cleanup(func() { _ = syscall.Kill(descendantPID, syscall.SIGKILL) })

	blockResponse := make(chan struct{}, 1)

	go func() {
		response, requestErr := client.Get("http://unix/block")

		if response != nil {
			response.Body.Close()
		}

		if requestErr != nil {
			blockResponse <- struct{}{}

			return
		}

		blockResponse <- struct{}{}
	}()

	<-callbackEntered

	shutdownStarted := time.Now()

	cancel()

	deadline := time.Now().Add(2 * time.Second)
	listenerClosed := false

	for time.Now().Before(deadline) {
		connection, dialErr := net.DialTimeout("unix", socketPath, 20*time.Millisecond)

		if dialErr != nil {
			listenerClosed = true

			break
		}

		_ = connection.Close()

		runtime.Gosched()
	}

	if !listenerClosed {
		t.Fatal("listener remained open after shutdown started")
	}

	// This helper deliberately leaves the guest event loop stuck, so core uses
	// its bounded loop handoff before it starts stopping plugin-scoped processes.
	assertProcessGoneWithin(t, childPID, 2*time.Second)
	releaseCallback()

	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("Run() error = %v", err)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("Run did not stop within the bounded shutdown cleanup window")
	}

	<-blockResponse

	assertProcessGoneImmediately(t, childPID)

	elapsed := time.Since(shutdownStarted)

	if elapsed < shutdownLoopTimeout+400*time.Millisecond || elapsed >= shutdownLoopTimeout+time.Second {
		t.Fatalf("Run returned after %s, want the stuck-loop handoff plus the 500 ms pipe-idle bound", elapsed)
	}

	if err := syscall.Kill(descendantPID, 0); err != nil {
		t.Fatalf("descendant was killed before Run returned: %v", err)
	}

	if connection, err := net.DialTimeout("unix", socketPath, 20*time.Millisecond); err == nil {
		connection.Close()
		t.Fatal("listener accepted a connection after shutdown")
	}
}

func TestShutdownSignalHelperProcess(t *testing.T) {
	if os.Getenv("CORE_SHUTDOWN_HELPER") != "1" {
		return
	}

	time.AfterFunc(15*time.Second, func() { os.Exit(3) })

	ctx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)

	defer stopSignals()

	guest := &testGuest{}
	guest.load = func(host *Host) error { return host.Route(http.MethodGet, "/stuck", 1, RouteOptions{}) }
	guest.request = func(_ int, request Handle) {
		if _, err := guest.host.StartProcess(ProcessSpec{Path: "sh", Args: []string{"-c", "echo $$ > \"$CORE_PID_FILE\"; exec sleep 30"}, Env: []string{"CORE_PID_FILE=" + os.Getenv("CORE_PID_FILE")}}); err != nil {
			t.Errorf("StartProcess: %v", err)
		}

		<-make(chan struct{})
	}

	if err := Run(ctx, Config{SocketPath: os.Getenv("CORE_SOCKET_PATH"), RequestTimeout: 75 * time.Millisecond}, guest); err != nil {
		t.Errorf("Run() error = %v", err)
	}

	t.Fatal("Run returned while the guest callback was stuck")
}

func TestShutdownWithStuckLoopCleansChildWithoutExitingProcess(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	runtimeDir := shortTempDir(t)
	socketPath := filepath.Join(runtimeDir, "backend.sock")
	pidPath := filepath.Join(runtimeDir, "child.pid")
	var output bytes.Buffer
	command := exec.Command(os.Args[0], "-test.run=^TestShutdownSignalHelperProcess$")
	command.Env = append(os.Environ(), "CORE_SHUTDOWN_HELPER=1", "CORE_SOCKET_PATH="+socketPath, "CORE_PID_FILE="+pidPath)
	command.Stdout = &output
	command.Stderr = &output

	if err := command.Start(); err != nil {
		t.Fatal(err)
	}

	waitDone := make(chan struct{})
	var waitErr error

	go func() {
		waitErr = command.Wait()

		close(waitDone)
	}()

	defer func() {
		if data, err := os.ReadFile(pidPath); err == nil {
			if pid, parseErr := strconv.Atoi(strings.TrimSpace(string(data))); parseErr == nil {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}

		select {
		case <-waitDone:
		default:
			_ = command.Process.Kill()

			<-waitDone
		}
	}()

	waitForSocket(t, socketPath)

	response, err := unixHTTPClient(socketPath).Get("http://unix/stuck")
	if err == nil {
		response.Body.Close()
	}

	childPID := waitForPIDFile(t, pidPath)

	if err := command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal helper: %v", err)
	}

	select {
	case <-waitDone:
		t.Fatalf("host process exited while a guest callback was stuck (wait error %v): %s", waitErr, output.String())
	case <-time.After(100 * time.Millisecond):
	}

	assertProcessGoneWithin(t, childPID, 2*time.Second)

	if connection, err := net.DialTimeout("unix", socketPath, 20*time.Millisecond); err == nil {
		connection.Close()
		t.Fatal("stuck-loop helper left the listener open")
	}
}

func waitForPIDFile(t *testing.T, path string) int {
	t.Helper()

	deadline := time.Now().Add(time.Second)

	for time.Now().Before(deadline) {
		data, err := os.ReadFile(path)
		if err == nil {
			pid, parseErr := strconv.Atoi(strings.TrimSpace(string(data)))

			if parseErr == nil {
				return pid
			}
		}

		runtime.Gosched()
	}

	t.Fatalf("child pid file %q was not written", path)

	return 0
}

func assertProcessGone(t *testing.T, pid int) {
	assertProcessGoneWithin(t, pid, time.Second)
}

func assertProcessGoneWithin(t *testing.T, pid int, timeout time.Duration) {
	t.Helper()

	deadline := time.Now().Add(timeout)

	for time.Now().Before(deadline) {
		err := syscall.Kill(pid, 0)
		if err == syscall.ESRCH {
			return
		}

		runtime.Gosched()
	}

	t.Fatalf("process %d still exists after shutdown", pid)
}

func assertProcessGoneImmediately(t *testing.T, pid int) {
	t.Helper()

	if err := syscall.Kill(pid, 0); err != syscall.ESRCH {
		t.Fatalf("process %d still exists immediately after Run returned: %v", pid, err)
	}
}
