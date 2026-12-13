package core

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type testGuest struct {
	host               *Host
	load               func(*Host) error
	request            func(int, Handle)
	opened             func(int, Handle)
	event              func(Event)
	shutdown           func()
	shutdownWithReason func(ShutdownReason)
	shutdownDone       <-chan struct{}
}

func TestHostListensOnlyAfterScriptLoaded(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	loadStarted := make(chan struct{})
	loadRelease := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(loadRelease) }) }
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	guest := &testGuest{load: func(host *Host) error {
		if err := host.Route(http.MethodGet, "/loaded", 1, RouteOptions{}); err != nil {
			return err
		}

		close(loadStarted)
		<-loadRelease

		return nil
	}}

	go func() { runDone <- Run(ctx, Config{SocketPath: socketPath}, guest) }()

	t.Cleanup(func() {
		release()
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

	select {
	case <-loadStarted:
	case <-time.After(time.Second):
		t.Fatal("guest loading did not start")
	}

	loadDeadline := time.Now().Add(250 * time.Millisecond)

	for time.Now().Before(loadDeadline) {
		if _, err := os.Lstat(socketPath); err == nil {
			t.Fatal("host created its socket before guest loading finished")
		} else if !os.IsNotExist(err) {
			t.Fatalf("stat host socket before guest loading finished: %v", err)
		}

		time.Sleep(time.Millisecond)
	}

	release()
	waitForSocket(t, socketPath)
}

func (guest *testGuest) Load(host *Host) error {
	guest.host = host

	if guest.load != nil {
		return guest.load(host)
	}

	return nil
}

func (guest *testGuest) Request(route int, request Handle) {
	if guest.request != nil {
		guest.request(route, request)
	}
}

func (guest *testGuest) Opened(route int, socket Handle) {
	if guest.opened != nil {
		guest.opened(route, socket)
	}
}

func (guest *testGuest) Event(event Event) {
	if guest.event != nil {
		guest.event(event)
	}
}

func (guest *testGuest) Shutdown(reason ShutdownReason) {
	if guest.shutdownWithReason != nil {
		guest.shutdownWithReason(reason)

		return
	}

	if guest.shutdown != nil {
		guest.shutdown()
	}
}

func (guest *testGuest) ShutdownDone() <-chan struct{} {
	return guest.shutdownDone
}

func TestReadyAndRouteDispatch(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")

	if err := os.MkdirAll(filepath.Dir(socketPath), 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(socketPath, []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}

	loadStarted := make(chan struct{})
	finishLoad := make(chan struct{})
	requestSeen := make(chan Request, 1)
	routeSeen := make(chan int, 1)
	var host *Host
	guest := &testGuest{}
	guest.load = func(loadedHost *Host) error {
		host = loadedHost

		if err := host.Route(http.MethodGet, "/value", 7, RouteOptions{}); err != nil {
			return err
		}

		close(loadStarted)
		<-finishLoad

		return nil
	}
	guest.request = func(route int, handle Handle) {
		routeSeen <- route
		request, ok := hostRequest(t, host, handle)

		if !ok {
			t.Errorf("request handle %d was not available", handle)

			return
		}

		requestSeen <- request

		host.Respond(handle, Response{Status: http.StatusCreated, Headers: http.Header{"X-Test": []string{"yes"}}, Body: []byte("created")})
	}
	ctx, cancel := context.WithCancel(context.Background())

	t.Cleanup(cancel)

	runDone := make(chan error, 1)

	go func() {
		runDone <- Run(ctx, Config{SocketPath: socketPath, PluginID: "sample", ProtocolVersion: 1, RequestTimeout: 40 * time.Millisecond}, guest)
	}()

	<-loadStarted

	client := unixHTTPClient(socketPath)

	if _, err := os.Stat(socketPath); !os.IsNotExist(err) {
		t.Fatalf("socket during Load = %v, want not-exist", err)
	}

	close(finishLoad)

	response := waitForReady(t, client)

	checkSocketMode(t, socketPath)

	var ready map[string]any

	if err := json.NewDecoder(response.Body).Decode(&ready); err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if got := response.StatusCode; got != http.StatusOK {
		t.Fatalf("readiness status = %d, want 200", got)
	}

	if len(ready) != 2 || ready["pluginId"] != "sample" || ready["protocolVersion"] != float64(1) {
		t.Fatalf("readiness body = %#v, want pluginId and protocolVersion only", ready)
	}

	response, err := client.Get("http://unix/value?q=1")
	if err != nil {
		t.Fatal(err)
	}

	body, err := io.ReadAll(response.Body)

	response.Body.Close()

	if err != nil {
		t.Fatal(err)
	}

	if response.StatusCode != http.StatusCreated || response.Header.Get("X-Test") != "yes" || string(body) != "created" {
		t.Fatalf("response = %d, %v, %q", response.StatusCode, response.Header, body)
	}

	request := <-requestSeen

	if route := <-routeSeen; route != 7 {
		t.Fatalf("guest route = %d, want 7", route)
	}

	if request.Method != http.MethodGet || request.Path != "/value" || request.RawQuery != "q=1" {
		t.Fatalf("request = %#v", request)
	}

	cancel()

	if err := <-runDone; err != nil {
		t.Fatalf("Run() error = %v", err)
	}
}

func TestHostCompletePostsOneInternalEvent(t *testing.T) {
	completed := make(chan Event, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		token := host.NewCompletionHandle()

		go host.Complete(token, "result")

		return nil
	}
	guest.event = func(event Event) {
		if event.Kind == EventCompletion {
			completed <- event
		}
	}
	_, stop := startTestHost(t, Config{}, guest)

	defer stop()

	select {
	case event := <-completed:
		if event.Handle == 0 || event.Result != "result" {
			t.Fatalf("completion event = %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("Host.Complete did not post an event")
	}
}

func TestLoadErrorRemovesSocketBeforeRunReturns(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")

	if err := os.MkdirAll(filepath.Dir(socketPath), 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(socketPath, []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}

	loadStarted := make(chan struct{})
	loadRelease := make(chan struct{})
	guest := &testGuest{}
	guest.load = func(*Host) error {
		close(loadStarted)
		<-loadRelease

		return io.ErrUnexpectedEOF
	}
	ctx, cancel := context.WithCancel(context.Background())

	t.Cleanup(cancel)

	runDone := make(chan error, 1)

	go func() { runDone <- Run(ctx, Config{SocketPath: socketPath}, guest) }()

	<-loadStarted

	if _, err := os.Stat(socketPath); !os.IsNotExist(err) {
		t.Fatalf("socket during Load = %v, want stale socket removed", err)
	}

	close(loadRelease)

	if err := <-runDone; err != io.ErrUnexpectedEOF {
		t.Fatalf("Run() error = %v, want load error", err)
	}

	if _, err := os.Stat(socketPath); !os.IsNotExist(err) {
		t.Fatalf("socket after Run returned = %v, want not-exist", err)
	}
}

func TestReadinessProbeRetriesDialFailuresDuringSlowLoad(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	loadStarted := make(chan struct{})
	guest := &testGuest{}
	guest.load = func(*Host) error {
		close(loadStarted)
		time.Sleep(500 * time.Millisecond)

		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

	t.Cleanup(cancel)

	runDone := make(chan error, 1)

	go func() { runDone <- Run(ctx, Config{SocketPath: socketPath}, guest) }()

	<-loadStarted

	if err := probeReadinessWithDialRetries(ctx, socketPath); err != nil {
		t.Fatalf("readiness probe during slow Load: %v", err)
	}

	cancel()

	if err := <-runDone; err != nil {
		t.Fatalf("Run() error = %v", err)
	}
}

func probeReadinessWithDialRetries(ctx context.Context, socketPath string) error {
	dialer := &net.Dialer{}
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return dialer.DialContext(ctx, "unix", socketPath)
	}}
	client := &http.Client{Transport: transport}

	defer transport.CloseIdleConnections()

	for {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix/_mndw/ready", nil)
		if err != nil {
			return err
		}

		response, err := client.Do(request)
		if err == nil {
			response.Body.Close()

			if response.StatusCode != http.StatusOK {
				return fmt.Errorf("readiness status %d", response.StatusCode)
			}

			return nil
		}

		timer := time.NewTimer(25 * time.Millisecond)

		select {
		case <-ctx.Done():
			if !timer.Stop() {
				<-timer.C
			}

			return err
		case <-timer.C:
		}
	}
}

func TestRequestBodyLimitReturns413(t *testing.T) {
	guest := &testGuest{}
	guest.load = func(host *Host) error { return host.Route(http.MethodPost, "/upload", 1, RouteOptions{}) }
	guest.request = func(_ int, handle Handle) {
		guest.host.Respond(handle, Response{Status: http.StatusAccepted})
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	body := bytes.NewReader(make([]byte, (1<<20)+1))
	request, err := http.NewRequest(http.MethodPost, "http://unix/upload", body)
	if err != nil {
		t.Fatal(err)
	}

	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized request status = %d, want 413", response.StatusCode)
	}
}

func TestRouteBodyCapAnswers413(t *testing.T) {
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.Route(http.MethodPost, "/small-upload", 1, RouteOptions{MaxBodyBytes: 4})
	}
	guest.request = func(_ int, handle Handle) {
		guest.host.Respond(handle, Response{Status: http.StatusAccepted})
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	response, err := client.Post("http://unix/small-upload", "application/octet-stream", bytes.NewReader([]byte("12345")))
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("over-cap route body status = %d, want 413", response.StatusCode)
	}

	host := &Host{httpRoutes: make(map[string]map[string]int), socketRoute: make(map[string]socketRoute)}

	if err := host.Route(http.MethodPost, "/too-large-cap", 2, RouteOptions{MaxBodyBytes: maxRequestBodyBytes + 1}); err == nil {
		t.Fatal("Route accepted a cap above the host body maximum")
	}
}

func TestUnknownPathWrongMethodAndHead(t *testing.T) {
	guest := &testGuest{}
	guest.load = func(host *Host) error { return host.Route(http.MethodGet, "/value", 1, RouteOptions{}) }
	guest.request = func(_ int, handle Handle) {
		guest.host.Respond(handle, Response{Status: http.StatusOK, Body: []byte("body")})
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	response, err := client.Get("http://unix/missing")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown path status = %d, want 404", response.StatusCode)
	}

	response, err = client.Post("http://unix/value", "text/plain", nil)
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusMethodNotAllowed || response.Header.Get("Allow") != "GET, HEAD" {
		t.Fatalf("wrong method response = %d, Allow=%q", response.StatusCode, response.Header.Get("Allow"))
	}

	request, err := http.NewRequest(http.MethodHead, "http://unix/value", nil)
	if err != nil {
		t.Fatal(err)
	}

	response, err = client.Do(request)
	if err != nil {
		t.Fatal(err)
	}

	body, err := io.ReadAll(response.Body)

	response.Body.Close()

	if err != nil {
		t.Fatal(err)
	}

	if response.StatusCode != http.StatusOK || len(body) != 0 {
		t.Fatalf("HEAD response = %d, %q", response.StatusCode, body)
	}
}

func TestRouteKindsCannotSharePath(t *testing.T) {
	host := &Host{httpRoutes: make(map[string]map[string]int), socketRoute: make(map[string]socketRoute)}

	if err := host.SocketRoute("/same", 1, SocketRouteOptions{MaxMessageBytes: 128}); err != nil {
		t.Fatal(err)
	}

	if err := host.Route(http.MethodGet, "/same", 2, RouteOptions{}); err == nil {
		t.Fatal("HTTP route reused a registered WebSocket path")
	}
}

// A browser message is held for its length plus 64 bytes of the 4 MiB budget by a native guest, so the
// largest route limit is the budget less that cost, 4 MiB - 64 = 4194240, for every runtime.
func TestSocketRouteCeilingIsTheBudgetLessOneMessageCost(t *testing.T) {
	host := &Host{httpRoutes: make(map[string]map[string]int), socketRoute: make(map[string]socketRoute)}

	if MaxSocketMessageBytes != 4194240 || MessageOverheadBytes != 64 {
		t.Fatalf("ceiling = %d and cost = %d, want 4194240 and 64", MaxSocketMessageBytes, MessageOverheadBytes)
	}

	err := host.SocketRoute("/over", 1, SocketRouteOptions{MaxMessageBytes: 4194304})

	var processError *ProcessError

	if !errors.As(err, &processError) || processError.Code != ErrorLimit {
		t.Fatalf("SocketRoute with a 4 MiB limit = %v, want a limit error", err)
	}

	if err := host.SocketRoute("/at", 2, SocketRouteOptions{MaxMessageBytes: 4194240}); err != nil {
		t.Fatalf("SocketRoute with a limit of 4 MiB - 64 = %v, want it accepted", err)
	}
}

func TestRespondHandleCanBeUsedOnlyOnce(t *testing.T) {
	secondResult := make(chan bool, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error { return host.Route(http.MethodGet, "/value", 1, RouteOptions{}) }
	guest.request = func(_ int, handle Handle) {
		guest.host.Respond(handle, Response{Status: http.StatusOK})

		secondResult <- guest.host.Respond(handle, Response{Status: http.StatusOK})
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	response, err := client.Get("http://unix/value")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if got := <-secondResult; got {
		t.Fatal("second Respond returned true, want false")
	}
}

func TestDrainResponseReleasesQueuedResponse(t *testing.T) {
	requestCtx, cancel := context.WithCancel(context.Background())

	defer cancel()

	response := make(chan Response, 1)
	host := &Host{
		requests: map[Handle]requestState{
			1: {requestCtx: requestCtx, response: response},
		},
	}
	released := false

	if !host.Respond(1, Response{Status: http.StatusOK, Release: func() { released = true }}) {
		t.Fatal("Respond rejected the live request")
	}

	cancel()
	host.expireRequest(1)
	drainResponse(response)

	if !released {
		t.Fatal("queued response reservation was not released after request cancellation")
	}
}

func TestRequestTimeoutAndClientCancellation(t *testing.T) {
	callbackStarted := make(chan struct{})
	releaseCallback := make(chan struct{})
	client, stop := startTestHost(t, Config{RequestTimeout: 35 * time.Millisecond}, &testGuest{
		load: func(host *Host) error {
			return host.Route(http.MethodGet, "/wait", 1, RouteOptions{})
		},
		request: func(_ int, _ Handle) {
			close(callbackStarted)
			<-releaseCallback
		},
	})

	t.Cleanup(func() {
		close(releaseCallback)
		stop()
	})

	ctx, cancelRequest := context.WithCancel(context.Background())
	request, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix/wait", nil)
	firstDone := make(chan error, 1)

	go func() {
		response, err := client.Do(request)

		if response != nil {
			response.Body.Close()
		}

		firstDone <- err
	}()

	<-callbackStarted
	cancelRequest()

	select {
	case <-firstDone:
	case <-time.After(time.Second):
		t.Fatal("client cancellation did not release the handler")
	}

	secondDone := make(chan int, 1)

	go func() {
		response, err := client.Get("http://unix/wait")
		if err != nil {
			secondDone <- 0

			return
		}

		response.Body.Close()

		secondDone <- response.StatusCode
	}()

	select {
	case status := <-secondDone:
		if status != http.StatusGatewayTimeout {
			t.Fatalf("request during stuck callback status = %d, want 504", status)
		}
	case <-time.After(time.Second):
		t.Fatal("request during stuck callback did not time out")
	}
}

func TestGuestThatNeverRespondsTimesOut(t *testing.T) {
	silent := make(chan Handle, 1)
	canceled := make(chan Handle, 2)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		if err := host.Route(http.MethodGet, "/answered", 1, RouteOptions{}); err != nil {
			return err
		}

		return host.Route(http.MethodGet, "/silent", 2, RouteOptions{})
	}
	guest.request = func(route int, handle Handle) {
		if route == 1 {
			guest.host.Respond(handle, Response{Status: http.StatusNoContent})

			return
		}

		silent <- handle
	}
	guest.event = func(event Event) {
		if event.Kind == EventRequestCanceled {
			canceled <- event.Handle
		}
	}
	client, stop := startTestHost(t, Config{RequestTimeout: 100 * time.Millisecond}, guest)

	defer stop()

	response, err := client.Get("http://unix/answered")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	started := time.Now()
	response, err = client.Get("http://unix/silent")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusGatewayTimeout {
		t.Fatalf("silent guest status = %d, want 504", response.StatusCode)
	}

	if elapsed := time.Since(started); elapsed >= 250*time.Millisecond {
		t.Fatalf("request timeout took %s", elapsed)
	}

	var unanswered Handle

	select {
	case unanswered = <-silent:
	case <-time.After(time.Second):
		t.Fatal("the silent route never reached the guest")
	}

	// The answered request ended first, so a cancel for it would arrive before the silent one's.
	select {
	case handle := <-canceled:
		if handle != unanswered {
			t.Fatalf("canceled request = %d, want the unanswered %d", handle, unanswered)
		}
	case <-time.After(time.Second):
		t.Fatal("the guest was not told that its unanswered request ended")
	}

	if guest.host.Respond(unanswered, Response{Status: http.StatusOK}) {
		t.Fatal("a late answer was accepted")
	}
}

func hostRequest(t *testing.T, host *Host, handle Handle) (Request, bool) {
	t.Helper()

	return host.Request(handle)
}

func startTestHost(t *testing.T, config Config, guest *testGuest) (*http.Client, func()) {
	t.Helper()

	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	config.SocketPath = socketPath
	ctx, cancel := context.WithCancel(context.Background())
	started := make(chan error, 1)

	go func() { started <- Run(ctx, config, guest) }()

	waitForSocket(t, socketPath)

	stop := func() {
		cancel()

		select {
		case err := <-started:
			if err != nil {
				t.Errorf("Run() error = %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Error("Run() did not stop")
		}
	}

	return unixHTTPClient(socketPath), stop
}

func unixHTTPClient(socketPath string) *http.Client {
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
	}}

	return &http.Client{Transport: transport, Timeout: time.Second}
}

func shortTempDir(t *testing.T) string {
	t.Helper()

	directory, err := os.MkdirTemp("", "lua-core-")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(directory) })

	return directory
}

func waitForSocket(t *testing.T, socketPath string) {
	t.Helper()

	deadline := time.Now().Add(time.Second)
	var lastError error

	for time.Now().Before(deadline) {
		connection, err := net.DialTimeout("unix", socketPath, 10*time.Millisecond)
		if err == nil {
			_ = connection.Close()

			return
		}

		lastError = err

		runtime.Gosched()
	}

	t.Fatalf("socket %q did not become available: %v", socketPath, lastError)
}

func checkSocketMode(t *testing.T, socketPath string) {
	t.Helper()

	info, err := os.Stat(socketPath)
	if err != nil {
		t.Fatalf("stat %q: %v", socketPath, err)
	}

	if got, want := info.Mode().Perm(), os.FileMode(0o600); got != want {
		t.Errorf("socket mode = %o, want %o", got, want)
	}
}

func waitForReady(t *testing.T, client *http.Client) *http.Response {
	t.Helper()

	deadline := time.Now().Add(time.Second)

	for time.Now().Before(deadline) {
		response, err := client.Get("http://unix/_mndw/ready")
		if err == nil && response.StatusCode == http.StatusOK {
			return response
		}

		if response != nil {
			response.Body.Close()
		}

		runtime.Gosched()
	}

	t.Fatal("readiness did not become 200")

	return nil
}

// A request body counts against the plugin budget while the handler runs, whichever runtime it is,
// and a body that does not fit is refused with 503 before the guest sees it.
func TestRequestBodyCountsAgainstBudgetWhileTheHandlerRuns(t *testing.T) {
	const bodySize = 1 << 20

	var seen atomic.Int64
	var calls atomic.Int32

	guest := &testGuest{}
	guest.load = func(host *Host) error { return host.Route(http.MethodPost, "/upload", 1, RouteOptions{}) }
	guest.request = func(_ int, handle Handle) {
		calls.Add(1)
		seen.Store(guest.host.Budget().Used())
		guest.host.Respond(handle, Response{Status: http.StatusAccepted})
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	post := func() int {
		response, err := client.Post("http://unix/upload", "application/octet-stream", bytes.NewReader(make([]byte, bodySize)))
		if err != nil {
			t.Fatal(err)
		}

		response.Body.Close()

		return response.StatusCode
	}

	if status := post(); status != http.StatusAccepted || seen.Load() != bodySize {
		t.Fatalf("POST with an empty budget = %d with %d bytes held in the handler, want 202 and %d", status, seen.Load(), bodySize)
	}

	if used := guest.host.Budget().Used(); used != 0 {
		t.Fatalf("budget after the answer = %d, want 0", used)
	}

	release, ok := guest.host.Budget().Hold(PluginBudgetBytes - bodySize/2)

	if !ok {
		t.Fatal("could not hold the budget for the test")
	}

	defer release()

	before := calls.Load()

	if status := post(); status != http.StatusServiceUnavailable || calls.Load() != before {
		t.Fatalf("POST that does not fit = %d, handler calls %d -> %d; want 503 and no call", status, before, calls.Load())
	}

	if got := guest.host.counters.snapshot().BudgetRefusedAnswers; got != 1 {
		t.Fatalf("budget_refused_answers = %d, want 1", got)
	}
}

// A guest ends a request body's charge when its answer arrives; the end of the request releases nothing more.
func TestReleaseRequestBodyEndsTheChargeOnce(t *testing.T) {
	const bodySize = 1 << 20

	var during atomic.Int64

	guest := &testGuest{}
	guest.load = func(host *Host) error { return host.Route(http.MethodPost, "/upload", 1, RouteOptions{}) }
	guest.request = func(_ int, handle Handle) {
		guest.host.ReleaseRequestBody(handle)
		guest.host.ReleaseRequestBody(handle)
		during.Store(guest.host.Budget().Used())
		guest.host.Respond(handle, Response{Status: http.StatusAccepted})
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	response, err := client.Post("http://unix/upload", "application/octet-stream", bytes.NewReader(make([]byte, bodySize)))
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusAccepted || during.Load() != 0 {
		t.Fatalf("status %d, budget after the guest released the body = %d; want 202 and 0", response.StatusCode, during.Load())
	}

	if used, mismatches := guest.host.Budget().Used(), guest.host.Budget().Mismatches(); used != 0 || mismatches != 0 {
		t.Fatalf("after the request: used %d, release mismatches %d; want 0 and 0 (a double release must do nothing)", used, mismatches)
	}
}
