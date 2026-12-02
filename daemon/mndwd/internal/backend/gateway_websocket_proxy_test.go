package backend

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"mndwd/internal/manifest"
)

func TestGatewayWebSocketRefusalPreservesBackendResponse(t *testing.T) {
	const badGatewayBody = "{\"error\":{\"code\":\"BAD_GATEWAY\",\"message\":\"service websocket is unavailable\",\"detail\":null}}\n"

	for _, test := range []struct {
		name            string
		backendStatus   int
		retryAfter      string
		wantStatus      int
		wantBody        string
		wantContentType string
		wantRetryAfter  string
	}{
		{name: "Forbidden", backendStatus: http.StatusForbidden, wantStatus: http.StatusForbidden, wantBody: "upstream refused", wantContentType: "text/plain"},
		{name: "TooManyRequests", backendStatus: http.StatusTooManyRequests, retryAfter: "30", wantStatus: http.StatusTooManyRequests, wantBody: "upstream refused", wantContentType: "text/plain", wantRetryAfter: "30"},
		{name: "NonErrorStatus", backendStatus: http.StatusOK, wantStatus: http.StatusBadGateway, wantBody: badGatewayBody, wantContentType: "application/json"},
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

			_, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/demo/terminal", &websocket.DialOptions{
				Subprotocols: []string{"tty"},
			})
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

func TestGatewayWebSocketDialFailureWithoutResponseAnswers502(t *testing.T) {
	socketPath := filepath.Join(t.TempDir(), "missing.sock")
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

	_, response, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(frontDoor.URL, "http")+"/ws/plugins/demo/terminal", &websocket.DialOptions{
		Subprotocols: []string{"tty"},
	})
	if err == nil {
		t.Fatal("dial to missing backend websocket succeeded")
	}

	if response == nil || response.StatusCode != http.StatusBadGateway {
		t.Fatalf("browser response = %v, want 502 after response-less dial failure", response)
	}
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
