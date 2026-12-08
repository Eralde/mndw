package backend

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// The plugin host pings a stream that nobody reads, to find out if the gateway has closed it. The host never reads
// the pongs while the stream waits, so a gateway that answered them would fill backend.sock with pongs and, after a
// few hundred pings, block on a pong write and kill the stream. The gateway must take the pings without an answer
// and must not pass them to the browser.
func TestGatewayWebSocketTakesBackendPingsWithoutPong(t *testing.T) {
	const pingCount = 400

	type backendResult struct {
		pongs   int64
		message string
		err     error
	}

	var pongs atomic.Int64
	results := make(chan backendResult, 1)
	pingsDone := make(chan struct{})
	socketPath := startProxyTestService(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{
			OnPongReceived: func(context.Context, []byte) { pongs.Add(1) },
		})
		if err != nil {
			results <- backendResult{err: err}

			return
		}

		defer connection.CloseNow()

		// Like a gated host: many pings while nothing reads this connection. A ping's pong wait always runs out;
		// only a failed write is an error.
		pingContext, pingCancel := context.WithTimeout(request.Context(), 2*time.Second)

		defer pingCancel()

		var wait sync.WaitGroup
		var writeErr atomic.Pointer[error]

		for range pingCount {
			wait.Go(func() {
				ctx, cancel := context.WithTimeout(pingContext, 500*time.Millisecond)

				defer cancel()

				if err := connection.Ping(ctx); err != nil && ctx.Err() == nil {
					writeErr.CompareAndSwap(nil, &err)
				}
			})
		}

		wait.Wait()
		close(pingsDone)

		if failed := writeErr.Load(); failed != nil {
			results <- backendResult{err: *failed}

			return
		}

		// Now read: the browser writes only after the pings, so every pong the gateway sent comes before its message.
		ctx, cancel := context.WithTimeout(request.Context(), 2*time.Second)

		defer cancel()

		_, data, err := connection.Read(ctx)
		if err != nil {
			results <- backendResult{err: err}

			return
		}

		if err := connection.Write(ctx, websocket.MessageText, []byte("backend reply")); err != nil {
			results <- backendResult{err: err}

			return
		}

		results <- backendResult{pongs: pongs.Load(), message: string(data)}

		_, _, _ = connection.Read(ctx)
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

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	var browserPings atomic.Int64
	browser, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/demo/terminal", &websocket.DialOptions{
		Subprotocols: []string{"tty"},
		OnPingReceived: func(context.Context, []byte) bool {
			browserPings.Add(1)

			return true
		},
	})
	if err != nil {
		t.Fatalf("dial gateway websocket: %v (response %v)", err, response)
	}

	defer browser.CloseNow()

	select {
	case <-pingsDone:
	case <-ctx.Done():
		t.Fatal("backend did not finish its pings")
	}

	if err := browser.Write(ctx, websocket.MessageText, []byte("browser hello")); err != nil {
		t.Fatalf("browser write: %v", err)
	}

	var result backendResult

	select {
	case result = <-results:
	case <-ctx.Done():
		t.Fatal("backend did not finish its pings and read")
	}

	if result.err != nil {
		t.Fatalf("backend after %d pings: %v", pingCount, result.err)
	}

	if result.pongs != 0 {
		t.Fatalf("gateway answered %d of %d backend pings with a pong, want 0", result.pongs, pingCount)
	}

	if result.message != "browser hello" {
		t.Fatalf("backend read %q, want the browser's message", result.message)
	}

	_, data, err := browser.Read(ctx)
	if err != nil || string(data) != "backend reply" {
		t.Fatalf("browser read = %q, %v; want the backend reply on an open connection", data, err)
	}

	if pings := browserPings.Load(); pings != 0 {
		t.Fatalf("browser saw %d pings, want 0", pings)
	}

	if err := browser.Close(websocket.StatusNormalClosure, "done"); err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("browser close: %v", err)
	}
}
