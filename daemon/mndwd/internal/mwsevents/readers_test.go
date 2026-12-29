package mwsevents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/events"
	"mndwd/internal/rcisession/proxy"
)

type readerTestHandler func(context.Context, proxy.Request) (proxy.Response, error)

type readerTestPublisher struct {
	mu     sync.Mutex
	events []events.Event
}

func (p *readerTestPublisher) Publish(event events.Event) {
	p.mu.Lock()

	defer p.mu.Unlock()

	p.events = append(p.events, event)
}

func (p *readerTestPublisher) snapshot() []events.Event {
	p.mu.Lock()

	defer p.mu.Unlock()

	return append([]events.Event(nil), p.events...)
}

type readerTestHarness struct {
	requestMu   sync.Mutex
	requests    chan proxy.Request
	requestLog  []proxy.Request
	tickers     chan chan time.Time
	intervals   chan time.Duration
	reads       chan LogReadSignal
	unreachable chan LogReadSignal
	backhauls   chan BackhaulSignal
	publisher   *readerTestPublisher
	readers     *Readers
	startSignal LogReadSignal
}

func newReaderTestHarness(t *testing.T, handler readerTestHandler, options ...func(*ReaderConfig)) *readerTestHarness {
	t.Helper()

	harness := &readerTestHarness{
		requests:    make(chan proxy.Request, 64),
		tickers:     make(chan chan time.Time, 8),
		intervals:   make(chan time.Duration, 8),
		reads:       make(chan LogReadSignal, 32),
		unreachable: make(chan LogReadSignal, 8),
		backhauls:   make(chan BackhaulSignal, 8),
		publisher:   &readerTestPublisher{},
	}

	config := ReaderConfig{
		Do: func(ctx context.Context, request proxy.Request) (proxy.Response, error) {
			harness.requestMu.Lock()

			harness.requestLog = append(harness.requestLog, request)

			harness.requestMu.Unlock()

			harness.requests <- request

			return handler(ctx, request)
		},
		Publisher: harness.publisher,
		Logger:    slog.New(slog.DiscardHandler),
		Location:  time.UTC,
		Now:       func() time.Time { return time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC) },
		OnRead: func(signal LogReadSignal) {
			harness.reads <- signal
		},
		OnUnreachable: func(signal LogReadSignal) {
			harness.unreachable <- signal
		},
		OnBackhaul: func(signal BackhaulSignal) {
			harness.backhauls <- signal
		},
		TickerFactory: func(interval time.Duration) (<-chan time.Time, func()) {
			ticker := make(chan time.Time, 8)
			harness.tickers <- ticker
			harness.intervals <- interval

			return ticker, func() {}
		},
		Wait: func(ctx context.Context, _ time.Duration) bool {
			return ctx.Err() == nil
		},
	}

	for _, option := range options {
		option(&config)
	}

	harness.readers = NewReaders(config)

	t.Cleanup(harness.readers.Close)

	return harness
}

func startReader(t *testing.T, harness *readerTestHarness, cid, name string) chan time.Time {
	t.Helper()

	harness.readers.SessionUp(SessionSignal{CID: cid, MAC: "02:00:00:00:00:01", Name: name, To: "live"})
	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), cid, http.MethodGet, "rci/show/interface")

	ticker := <-harness.tickers

	if interval := <-harness.intervals; interval != ExtenderLogReadInterval {
		t.Fatalf("reader interval = %v, want %v", interval, ExtenderLogReadInterval)
	}

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), cid, http.MethodPost, "rci/show/log")

	harness.startSignal = awaitReaderSignal(t, harness.reads)

	return ticker
}

func assertReaderRequest(t *testing.T, request proxy.Request, target, method, path string) {
	t.Helper()

	if request.Target != target || request.Method != method || request.Path != path {
		t.Fatalf("request = %#v; want target=%q method=%q path=%q", request, target, method, path)
	}
}

func awaitReaderSignal(t *testing.T, signals <-chan LogReadSignal) LogReadSignal {
	t.Helper()

	select {
	case signal := <-signals:
		return signal
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for log read signal")

		return LogReadSignal{}
	}
}

func awaitSignal(t *testing.T, signal <-chan struct{}) {
	t.Helper()

	select {
	case <-signal:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for signal")
	}
}

func awaitReaderRequest(t *testing.T, requests <-chan proxy.Request) proxy.Request {
	t.Helper()

	select {
	case request := <-requests:
		return request
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for proxy request")

		return proxy.Request{}
	}
}

func assertNoReaderRequest(t *testing.T, requests <-chan proxy.Request) {
	t.Helper()

	select {
	case request := <-requests:
		t.Fatalf("unexpected proxy request: %#v", request)
	default:
	}
}

func portLabelBody(label string) []byte {
	return []byte(fmt.Sprintf(`{"show":{"GigabitEthernet0":{"id":"GigabitEthernet0","type":"Ethernet","port":[{"id":"GigabitEthernet0/0","type":"Port","label":%q}]}}}`, label))
}

func accessPointBody(iface, mac string) []byte {
	return []byte(fmt.Sprintf(`{"show":{"ap":{"id":%q,"type":"AccessPoint","mac":%q},"port":{"id":"GigabitEthernet0/0","type":"Port","label":"0"}}}`, iface, mac))
}

func logBody(entries ...struct {
	id      string
	message string
}) []byte {
	records := make(map[string]events.RawLogRecord, len(entries))

	for _, entry := range entries {
		records[entry.id] = events.RawLogRecord{
			Ident:   "ndm",
			Message: events.RawLogMessage{Message: entry.message},
		}
	}

	body, _ := json.Marshal(map[string]any{"log": records})

	return body
}

func logEntry(id, message string) struct {
	id      string
	message string
} {
	return struct {
		id      string
		message string
	}{id: id, message: message}
}

func quietLogBody(id string) []byte {
	return logBody(logEntry(id, "ordinary router message"))
}

func portLogBody(id, state string) []byte {
	return logBody(logEntry(id, portLine("GigabitEthernet0/0", state)))
}

func portLine(iface, state string) string {
	return fmt.Sprintf(`Network::Interface::Ethernet: "%s": link %s at port 1 (1000FD/AN).`, iface, state)
}

func defaultReaderHandler(_ context.Context, request proxy.Request) (proxy.Response, error) {
	switch {
	case request.Path == "rci/show/interface":
		return proxy.Response{Status: http.StatusOK, Body: portLabelBody("0")}, nil
	case request.Method == http.MethodPost && request.Path == "rci/show/log":
		return proxy.Response{Status: http.StatusOK, Body: quietLogBody("1")}, nil
	case request.Method == http.MethodGet && request.Path == "rci/show/log":
		return proxy.Response{Status: http.StatusOK, Body: []byte(`{"log":{}}`)}, nil
	case request.Method == http.MethodDelete && request.Path == "rci/show/log":
		return proxy.Response{Status: http.StatusNoContent}, nil
	default:
		return proxy.Response{Status: http.StatusNotFound}, nil
	}
}

func TestExtenderReaderMakesNoRequestWithoutSession(t *testing.T) {
	harness := newReaderTestHarness(t, defaultReaderHandler)

	assertNoReaderRequest(t, harness.requests)
}

func TestExtenderReaderStartsOnSessionUp(t *testing.T) {
	harness := newReaderTestHarness(t, defaultReaderHandler)

	startReader(t, harness, "extender-1", "Buddy")
	assertNoReaderRequest(t, harness.requests)
}

func TestExtenderReaderDefaultTickerStartsWithoutWaitingForTick(t *testing.T) {
	requests := make(chan proxy.Request, 4)
	readers := NewReaders(ReaderConfig{
		Do: func(_ context.Context, request proxy.Request) (proxy.Response, error) {
			requests <- request

			return defaultReaderHandler(context.Background(), request)
		},
	})

	t.Cleanup(readers.Close)

	if readers.cfg.TickerFactory == nil {
		t.Fatal("default ticker factory is nil")
	}

	readers.SessionUp(SessionSignal{CID: "extender-1", To: "live"})
	assertReaderRequest(t, awaitReaderRequest(t, requests), "extender-1", http.MethodGet, "rci/show/interface")
	assertReaderRequest(t, awaitReaderRequest(t, requests), "extender-1", http.MethodPost, "rci/show/log")

	readers.SessionDown("extender-1")
	assertReaderRequest(t, awaitReaderRequest(t, requests), "extender-1", http.MethodDelete, "rci/show/log")
}

func TestExtenderReaderLimitsLogRequestToFiveSeconds(t *testing.T) {
	deadlines := make(chan time.Time, 1)
	handler := func(ctx context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Method == http.MethodPost && request.Path == "rci/show/log" {
			deadline, _ := ctx.Deadline()
			deadlines <- deadline
		}

		return defaultReaderHandler(ctx, request)
	}
	harness := newReaderTestHarness(t, handler)

	startReader(t, harness, "extender-1", "Buddy")

	deadline := <-deadlines
	remaining := time.Until(deadline)

	if deadline.IsZero() || remaining <= 0 || remaining > ExtenderLogRequestTimeout {
		t.Fatalf("log request deadline remaining = %v, want at most %v", remaining, ExtenderLogRequestTimeout)
	}
}

func TestExtenderReaderDeletesProcessOnSessionDown(t *testing.T) {
	harness := newReaderTestHarness(t, defaultReaderHandler)

	startReader(t, harness, "extender-1", "Buddy")
	harness.readers.SessionDown("extender-1")
	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodDelete, "rci/show/log")
	assertNoReaderRequest(t, harness.requests)
}

func TestExtenderReaderSessionDownReturnsFromUnauthorizedDo(t *testing.T) {
	var harness *readerTestHarness
	applyReturned := make(chan struct{})
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Method == http.MethodPost && request.Path == "rci/show/log" {
			harness.readers.ApplySession(SessionSignal{CID: request.Target, From: "live", To: "dead"})
			close(applyReturned)

			return proxy.Response{Status: http.StatusUnauthorized}, nil
		}

		return defaultReaderHandler(context.Background(), request)
	}
	harness = newReaderTestHarness(t, handler)

	startReader(t, harness, "extender-1", "Buddy")

	select {
	case <-applyReturned:
	case <-time.After(time.Second):
		t.Fatal("ApplySession did not return from unauthorized request")
	}
}

func TestExtenderReaderRestartWaitsUntilPreviousDeleteCompletes(t *testing.T) {
	deleteStarted := make(chan struct{})
	releaseDelete := make(chan struct{})
	var deleteOnce sync.Once
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Method == http.MethodDelete && request.Path == "rci/show/log" {
			deleteOnce.Do(func() {
				close(deleteStarted)
				<-releaseDelete
			})

			return proxy.Response{Status: http.StatusNoContent}, nil
		}

		return defaultReaderHandler(context.Background(), request)
	}
	harness := newReaderTestHarness(t, handler)

	startReader(t, harness, "extender-1", "Buddy")
	harness.readers.SessionDown("extender-1")
	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodDelete, "rci/show/log")
	awaitSignal(t, deleteStarted)

	harness.readers.SessionUp(SessionSignal{CID: "extender-1", Name: "Buddy", To: "live"})
	assertNoReaderRequest(t, harness.requests)

	close(releaseDelete)
	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodGet, "rci/show/interface")
	<-harness.tickers

	if interval := <-harness.intervals; interval != ExtenderLogReadInterval {
		t.Fatalf("restarted reader interval = %v, want %v", interval, ExtenderLogReadInterval)
	}

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodPost, "rci/show/log")
	awaitReaderSignal(t, harness.reads)
}

func TestExtenderReadersCloseWaitsForRemovedReader(t *testing.T) {
	deleteStarted := make(chan struct{})
	releaseDelete := make(chan struct{})
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Method == http.MethodDelete && request.Path == "rci/show/log" {
			close(deleteStarted)
			<-releaseDelete

			return proxy.Response{Status: http.StatusNoContent}, nil
		}

		return defaultReaderHandler(context.Background(), request)
	}
	harness := newReaderTestHarness(t, handler)

	startReader(t, harness, "extender-1", "Buddy")
	harness.readers.SessionDown("extender-1")
	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodDelete, "rci/show/log")
	awaitSignal(t, deleteStarted)

	closeStarted := make(chan struct{})
	closeDone := make(chan struct{})

	go func() {
		close(closeStarted)
		harness.readers.Close()
		close(closeDone)
	}()

	awaitSignal(t, closeStarted)

	select {
	case <-closeDone:
		t.Fatal("Close returned before removed reader finished DELETE")
	case <-time.After(25 * time.Millisecond):
	}

	close(releaseDelete)
	awaitSignal(t, closeDone)
}

func TestExtenderReaderKeepsFirstAndResetWindowsSilent(t *testing.T) {
	var mu sync.Mutex
	posts := 0
	gets := 0
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		switch {
		case request.Path == "rci/show/interface":
			return proxy.Response{Status: http.StatusOK, Body: portLabelBody("0")}, nil
		case request.Method == http.MethodPost:
			mu.Lock()

			posts++
			post := posts

			mu.Unlock()

			if post == 1 {
				return proxy.Response{Status: http.StatusOK, Body: portLogBody("10", "up")}, nil
			}

			return proxy.Response{Status: http.StatusOK, Body: portLogBody("1", "up")}, nil
		case request.Method == http.MethodGet:
			mu.Lock()

			gets++
			get := gets

			mu.Unlock()

			if get == 1 {
				return proxy.Response{Status: http.StatusOK, Body: portLogBody("1", "up")}, nil
			}

			return proxy.Response{Status: http.StatusOK, Body: portLogBody("2", "up")}, nil
		default:
			return defaultReaderHandler(context.Background(), request)
		}
	}
	harness := newReaderTestHarness(t, handler)
	ticker := startReader(t, harness, "extender-1", "Buddy")

	if harness.startSignal.HighestID != 10 || harness.startSignal.Reset {
		t.Fatalf("initial log signal = %#v, want high id 10 without reset", harness.startSignal)
	}

	if got := len(harness.publisher.snapshot()); got != 0 {
		t.Fatalf("first window published %d events, want none", got)
	}

	ticker <- time.Now()

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodGet, "rci/show/log")
	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodPost, "rci/show/log")

	resetSignal := awaitReaderSignal(t, harness.reads)

	if resetSignal.HighestID != 1 || !resetSignal.Reset {
		t.Fatalf("reset log signal = %#v, want high id 1 and reset", resetSignal)
	}

	if got := len(harness.publisher.snapshot()); got != 0 {
		t.Fatalf("reset window published %d events, want none", got)
	}

	ticker <- time.Now()

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodGet, "rci/show/log")

	readSignal := awaitReaderSignal(t, harness.reads)

	if readSignal.HighestID != 2 || readSignal.Reset {
		t.Fatalf("post-reset log signal = %#v, want high id 2 without reset", readSignal)
	}

	events := harness.publisher.snapshot()

	if len(events) != 1 {
		t.Fatalf("events after reset = %d, want one", len(events))
	}
}

func TestExtenderReaderRestartsGoneProcessWithoutRepeatingOrDroppingLines(t *testing.T) {
	var mu sync.Mutex
	posts := 0
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		switch {
		case request.Path == "rci/show/interface":
			return proxy.Response{Status: http.StatusOK, Body: portLabelBody("0")}, nil
		case request.Method == http.MethodPost:
			mu.Lock()

			posts++
			post := posts

			mu.Unlock()

			if post == 1 {
				return proxy.Response{Status: http.StatusOK, Body: quietLogBody("1")}, nil
			}

			return proxy.Response{Status: http.StatusOK, Body: logBody(
				logEntry("1", "ordinary router message"),
				logEntry("2", portLine("GigabitEthernet0/0", "up")),
			)}, nil
		case request.Method == http.MethodGet:
			return proxy.Response{Status: http.StatusNotFound}, nil
		default:
			return defaultReaderHandler(context.Background(), request)
		}
	}
	harness := newReaderTestHarness(t, handler)
	ticker := startReader(t, harness, "extender-1", "Buddy")
	ticker <- time.Now()

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodGet, "rci/show/log")
	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodPost, "rci/show/log")
	awaitReaderSignal(t, harness.reads)

	events := harness.publisher.snapshot()

	if len(events) != 1 {
		t.Fatalf("events after process restart = %d, want one new event", len(events))
	}

	if events[0].Topic != contractEvents.TopicPortLinkUp {
		t.Fatalf("event topic = %q, want port link up", events[0].Topic)
	}

	ticker <- time.Now()

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodGet, "rci/show/log")
	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodPost, "rci/show/log")
	awaitReaderSignal(t, harness.reads)

	if got := len(harness.publisher.snapshot()); got != 1 {
		t.Fatalf("events after repeated process restart = %d, want one", got)
	}
}

func TestExtenderReadersStaggerStartsAcrossLiveSessions(t *testing.T) {
	waits := make(chan time.Duration, 2)
	releaseSecond := make(chan struct{})
	harness := newReaderTestHarness(t, defaultReaderHandler, func(config *ReaderConfig) {
		config.Wait = func(ctx context.Context, delay time.Duration) bool {
			waits <- delay

			if delay == 0 {
				return ctx.Err() == nil
			}

			select {
			case <-ctx.Done():
				return false
			case <-releaseSecond:
				return true
			}
		}
	})

	harness.readers.SessionUp(SessionSignal{CID: "extender-1", To: "live"})

	if delay := <-waits; delay != 0 {
		t.Fatalf("first reader delay = %v, want zero", delay)
	}

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodGet, "rci/show/interface")
	<-harness.tickers

	if interval := <-harness.intervals; interval != ExtenderLogReadInterval {
		t.Fatalf("first reader interval = %v, want %v", interval, ExtenderLogReadInterval)
	}

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodPost, "rci/show/log")
	awaitReaderSignal(t, harness.reads)

	harness.readers.SessionUp(SessionSignal{CID: "extender-2", To: "live"})

	if delay := <-waits; delay != ExtenderLogReadInterval/2 {
		t.Fatalf("second reader delay = %v, want %v", delay, ExtenderLogReadInterval/2)
	}

	assertNoReaderRequest(t, harness.requests)

	close(releaseSecond)
	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-2", http.MethodGet, "rci/show/interface")
	<-harness.tickers

	if interval := <-harness.intervals; interval != ExtenderLogReadInterval {
		t.Fatalf("second reader interval = %v, want %v", interval, ExtenderLogReadInterval)
	}

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-2", http.MethodPost, "rci/show/log")
	awaitReaderSignal(t, harness.reads)
}

func TestExtenderReaderReportsOneUnreachableAfterTwoFailures(t *testing.T) {
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Path == "rci/show/interface" {
			return proxy.Response{Status: http.StatusOK, Body: portLabelBody("0")}, nil
		}

		if request.Method == http.MethodPost {
			return proxy.Response{Status: http.StatusInternalServerError}, nil
		}

		return defaultReaderHandler(context.Background(), request)
	}
	harness := newReaderTestHarness(t, handler)
	ticker := startReader(t, harness, "extender-1", "Buddy")
	first := harness.startSignal

	if first.Err == nil {
		t.Fatal("first failed read has no error")
	}

	select {
	case signal := <-harness.unreachable:
		t.Fatalf("unreachable after one failure: %#v", signal)
	default:
	}

	ticker <- time.Now()

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodPost, "rci/show/log")

	second := awaitReaderSignal(t, harness.reads)

	if second.Err == nil {
		t.Fatal("second failed read has no error")
	}

	if signal := awaitReaderSignal(t, harness.unreachable); signal.CID != "extender-1" {
		t.Fatalf("unreachable signal = %#v", signal)
	}

	ticker <- time.Now()

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodPost, "rci/show/log")
	awaitReaderSignal(t, harness.reads)

	select {
	case signal := <-harness.unreachable:
		t.Fatalf("repeated unreachable signal: %#v", signal)
	default:
	}
}

func TestExtenderReaderDoesNotCountUnauthorizedResponseAsFailure(t *testing.T) {
	var mu sync.Mutex
	posts := 0
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Path == "rci/show/interface" {
			return proxy.Response{Status: http.StatusOK, Body: portLabelBody("0")}, nil
		}

		if request.Method == http.MethodPost {
			mu.Lock()

			posts++
			post := posts

			mu.Unlock()

			if post == 2 {
				return proxy.Response{Status: http.StatusUnauthorized}, nil
			}

			return proxy.Response{Status: http.StatusInternalServerError}, nil
		}

		return defaultReaderHandler(context.Background(), request)
	}
	harness := newReaderTestHarness(t, handler)
	ticker := startReader(t, harness, "extender-1", "Buddy")

	if harness.startSignal.Err == nil {
		t.Fatal("first failed response has no error")
	}

	for range 2 {
		ticker <- time.Now()

		assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodPost, "rci/show/log")

		signal := awaitReaderSignal(t, harness.reads)

		if signal.Err == nil {
			t.Fatal("failed response has no error")
		}
	}

	select {
	case signal := <-harness.unreachable:
		t.Fatalf("unreachable signal after a 401 broke the failure run: %#v", signal)
	default:
	}
}

func TestExtenderReaderNetworkFailureClassification(t *testing.T) {
	cases := []struct {
		name    string
		err     error
		failure bool
	}{
		{name: "nil"},
		{name: "target unreachable", err: proxy.ErrTargetUnreachable, failure: true},
		{name: "deadline", err: context.DeadlineExceeded, failure: true},
		{name: "server error", err: &events.LogProcessStatusError{Status: http.StatusServiceUnavailable}, failure: true},
		{name: "unauthorized response", err: &events.LogProcessStatusError{Status: http.StatusUnauthorized}},
		{name: "forbidden response", err: &events.LogProcessStatusError{Status: http.StatusForbidden}},
		{name: "invalid session", err: proxy.ErrSessionInvalid},
		{name: "no session", err: proxy.ErrNoSession},
		{name: "response too large", err: proxy.ErrResponseTooLarge},
		{name: "redirect rejected", err: proxy.ErrRedirectRejected},
		{name: "unsupported", err: proxy.ErrUnsupported},
		{name: "TLS verification", err: proxy.ErrTLSVerificationFailed},
		{name: "log process gone", err: events.ErrLogProcessGone},
		{name: "other error", err: errors.New("decode log JSON")},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			if got := isNetworkFailure(test.err); got != test.failure {
				t.Fatalf("isNetworkFailure(%v) = %t, want %t", test.err, got, test.failure)
			}
		})
	}
}

func TestExtenderReaderAddsNodeIdentityToEveryPortPayload(t *testing.T) {
	var gets int
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Path == "rci/show/interface" {
			return proxy.Response{Status: http.StatusOK, Body: portLabelBody("0")}, nil
		}

		if request.Method == http.MethodPost {
			return proxy.Response{Status: http.StatusOK, Body: quietLogBody("1")}, nil
		}

		gets++

		if gets == 1 {
			return proxy.Response{Status: http.StatusOK, Body: portLogBody("2", "up")}, nil
		}

		return proxy.Response{Status: http.StatusOK, Body: portLogBody("3", "down")}, nil
	}
	harness := newReaderTestHarness(t, handler)
	ticker := startReader(t, harness, "cid-buddy", "Buddy 6")

	for range 2 {
		ticker <- time.Now()

		assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "cid-buddy", http.MethodGet, "rci/show/log")
		awaitReaderSignal(t, harness.reads)
	}

	eventList := harness.publisher.snapshot()

	if len(eventList) != 2 {
		t.Fatalf("port events = %d, want up and down", len(eventList))
	}

	for _, event := range eventList {
		var payload map[string]any

		if err := json.Unmarshal(event.Payload, &payload); err != nil {
			t.Fatal(err)
		}

		if payload["node"] != "cid-buddy" || payload["node_name"] != "Buddy 6" {
			t.Fatalf("payload identity = %#v, want cid and node name", payload)
		}
	}
}

func TestExtenderReaderIgnoresWiFiClientLines(t *testing.T) {
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Path == "rci/show/interface" {
			return proxy.Response{Status: http.StatusOK, Body: portLabelBody("0")}, nil
		}

		if request.Method == http.MethodPost {
			return proxy.Response{Status: http.StatusOK, Body: quietLogBody("1")}, nil
		}

		return proxy.Response{Status: http.StatusOK, Body: logBody(logEntry("2", `Network::Interface::Mtk::WifiMonitor: "WifiMaster0/AccessPoint1": STA(02:00:00:00:00:02) had associated.`))}, nil
	}
	harness := newReaderTestHarness(t, handler)
	ticker := startReader(t, harness, "extender-1", "Buddy")
	ticker <- time.Now()

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodGet, "rci/show/log")
	awaitReaderSignal(t, harness.reads)

	if got := len(harness.publisher.snapshot()); got != 0 {
		t.Fatalf("Wi-Fi client lines published %d events, want none", got)
	}
}

func TestExtenderReaderForwardsBackhaulSignalsWithoutPublishing(t *testing.T) {
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Path == "rci/show/interface" {
			return proxy.Response{Status: http.StatusOK, Body: portLabelBody("0")}, nil
		}

		if request.Method == http.MethodPost {
			return proxy.Response{Status: http.StatusOK, Body: quietLogBody("1")}, nil
		}

		return proxy.Response{Status: http.StatusOK, Body: logBody(
			logEntry("2", `Network::Interface::Mtk::WifiMonitor: "WifiMaster1/Backhaul0": STA(02:00:00:00:00:02) had associated.`),
			logEntry("3", `Network::Interface::Mtk::WifiMonitor: "WifiMaster1/Backhaul0": STA(02:00:00:00:00:02) had disassociated.`),
		)}, nil
	}
	harness := newReaderTestHarness(t, handler)
	ticker := startReader(t, harness, "extender-1", "Buddy")
	ticker <- time.Now()

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodGet, "rci/show/log")

	readSignal := awaitReaderSignal(t, harness.reads)

	for index, connected := range []bool{true, false} {
		select {
		case signal := <-harness.backhauls:
			if signal.MAC != "02:00:00:00:00:02" || signal.Iface != "WifiMaster1/Backhaul0" || signal.Connected != connected {
				t.Fatalf("backhaul signal %d = %#v, want connected=%t", index, signal, connected)
			}

			if signal.Band == nil || *signal.Band != "5GHz" || signal.At.UnixMilli() != readSignal.At.UnixMilli() {
				t.Fatalf("backhaul signal %d band/time = %#v / %v", index, signal.Band, signal.At)
			}
		case <-time.After(time.Second):
			t.Fatalf("missing backhaul signal %d", index)
		}
	}

	if got := len(harness.publisher.snapshot()); got != 0 {
		t.Fatalf("backhaul lines published %d bus events, want none", got)
	}
}

func TestExtenderReadersKeepPortLabelsSeparateBySession(t *testing.T) {
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Path == "rci/show/interface" {
			label := "0"

			if request.Target == "extender-2" {
				label = "2"
			}

			return proxy.Response{Status: http.StatusOK, Body: portLabelBody(label)}, nil
		}

		if request.Method == http.MethodPost {
			return proxy.Response{Status: http.StatusOK, Body: quietLogBody("1")}, nil
		}

		return proxy.Response{Status: http.StatusOK, Body: portLogBody("2", "up")}, nil
	}
	harness := newReaderTestHarness(t, handler)
	firstTicker := startReader(t, harness, "extender-1", "Buddy")
	secondTicker := startReader(t, harness, "extender-2", "Hero")
	firstTicker <- time.Now()
	secondTicker <- time.Now()

	seen := make(map[string]bool, 2)

	for range 2 {
		request := awaitReaderRequest(t, harness.requests)

		if request.Method != http.MethodGet || request.Path != "rci/show/log" {
			t.Fatalf("reader request = %#v, want log GET", request)
		}

		seen[request.Target] = true

		awaitReaderSignal(t, harness.reads)
	}

	if !seen["extender-1"] || !seen["extender-2"] {
		t.Fatalf("GET targets = %#v, want both extenders", seen)
	}

	eventList := harness.publisher.snapshot()

	if len(eventList) != 2 {
		t.Fatalf("port events = %d, want one per extender", len(eventList))
	}

	labels := make(map[string]string, 2)

	for _, event := range eventList {
		var payload struct {
			Node *string `json:"node"`
			Port string  `json:"port"`
		}

		if err := json.Unmarshal(event.Payload, &payload); err != nil {
			t.Fatal(err)
		}

		if payload.Node != nil {
			labels[*payload.Node] = payload.Port
		}
	}

	if labels["extender-1"] != "0" || labels["extender-2"] != "2" {
		t.Fatalf("labels by cid = %#v, want independent 0 and 2", labels)
	}
}

func TestExtenderReaderResolvesSinglePortParentToItsLabel(t *testing.T) {
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Path == "rci/show/interface" {
			return proxy.Response{Status: http.StatusOK, Body: portLabelBody("0")}, nil
		}

		if request.Method == http.MethodPost {
			return proxy.Response{Status: http.StatusOK, Body: quietLogBody("1")}, nil
		}

		return proxy.Response{Status: http.StatusOK, Body: logBody(logEntry("2", `Network::Interface::Ethernet: "GigabitEthernet0": link up at port 1 (1000FD/AN).`))}, nil
	}
	harness := newReaderTestHarness(t, handler)
	ticker := startReader(t, harness, "extender-1", "Buddy")
	ticker <- time.Now()

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodGet, "rci/show/log")
	awaitReaderSignal(t, harness.reads)

	eventList := harness.publisher.snapshot()

	if len(eventList) != 1 {
		t.Fatalf("events = %d, want one port event", len(eventList))
	}

	var payload struct {
		Port string `json:"port"`
	}

	if err := json.Unmarshal(eventList[0].Payload, &payload); err != nil {
		t.Fatal(err)
	}

	if payload.Port != "0" {
		t.Fatalf("port = %q, want label 0", payload.Port)
	}
}

func TestExtenderReaderClampsDistantLogTimeToReadTime(t *testing.T) {
	lineTime := time.Now().Add(time.Minute).Format("Jan _2 15:04:05")
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Path == "rci/show/interface" {
			return proxy.Response{Status: http.StatusOK, Body: portLabelBody("0")}, nil
		}

		if request.Method == http.MethodPost {
			return proxy.Response{Status: http.StatusOK, Body: quietLogBody("1")}, nil
		}

		record := events.RawLogRecord{
			Timestamp: lineTime,
			Ident:     "ndm",
			Message:   events.RawLogMessage{Message: portLine("GigabitEthernet0/0", "up")},
		}
		body, err := json.Marshal(map[string]any{"log": map[string]events.RawLogRecord{"2": record}})
		if err != nil {
			return proxy.Response{}, err
		}

		return proxy.Response{Status: http.StatusOK, Body: body}, nil
	}
	harness := newReaderTestHarness(t, handler)
	ticker := startReader(t, harness, "extender-1", "Buddy")
	ticker <- time.Now()

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodGet, "rci/show/log")

	signal := awaitReaderSignal(t, harness.reads)

	eventList := harness.publisher.snapshot()

	if len(eventList) != 1 || eventList[0].Ts != signal.At.UnixMilli() {
		t.Fatalf("event timestamp = %#v, read timestamp = %v", eventList, signal.At)
	}
}

func TestExtenderReadersExposeAccessPointLookupPerSession(t *testing.T) {
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Path == "rci/show/interface" {
			mac := "02:aa:00:00:00:01"

			if request.Target == "extender-2" {
				mac = "02:aa:00:00:00:02"
			}

			return proxy.Response{Status: http.StatusOK, Body: accessPointBody("WifiMaster1/AccessPoint0", mac)}, nil
		}

		return defaultReaderHandler(context.Background(), request)
	}
	harness := newReaderTestHarness(t, handler)

	startReader(t, harness, "extender-1", "Buddy")
	startReader(t, harness, "extender-2", "Hero")

	first := harness.readers.AccessPointLookup("extender-1")
	second := harness.readers.AccessPointLookup("extender-2")

	if first == nil || second == nil {
		t.Fatalf("access point lookups = %v, %v", first, second)
	}

	if iface, ok := first.AccessPointForMAC("02:AA:00:00:00:01"); !ok || iface != "WifiMaster1/AccessPoint0" {
		t.Fatalf("first lookup = %q, %v", iface, ok)
	}

	if iface, ok := second.AccessPointForMAC("02:aa:00:00:00:02"); !ok || iface != "WifiMaster1/AccessPoint0" {
		t.Fatalf("second lookup = %q, %v", iface, ok)
	}

	if harness.readers.AccessPointLookup("extender-3") != nil {
		t.Fatal("unknown session has an access point lookup")
	}

	harness.readers.SessionDown("extender-1")
	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodDelete, "rci/show/log")

	if harness.readers.AccessPointLookup("extender-1") != nil {
		t.Fatal("removed session still has an access point lookup")
	}
}

func TestExtenderReaderReadsShowInterfaceOncePerSession(t *testing.T) {
	harness := newReaderTestHarness(t, defaultReaderHandler)

	startReader(t, harness, "extender-1", "Buddy")
	harness.readers.SessionDown("extender-1")
	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodDelete, "rci/show/log")
	startReader(t, harness, "extender-1", "Buddy")

	if got := harness.requestCount("rci/show/interface"); got != 2 {
		t.Fatalf("show interface reads = %d, want one per session", got)
	}
}

func (h *readerTestHarness) requestCount(path string) int {
	h.requestMu.Lock()

	defer h.requestMu.Unlock()

	count := 0

	for _, request := range h.requestLog {
		if request.Path == path {
			count++
		}
	}

	return count
}

func TestExtenderReaderLogsSkippedGapsAtDebug(t *testing.T) {
	var output strings.Builder
	logger := slog.New(slog.NewTextHandler(&output, &slog.HandlerOptions{Level: slog.LevelDebug}))
	handler := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		if request.Path == "rci/show/interface" {
			return proxy.Response{Status: http.StatusOK, Body: portLabelBody("0")}, nil
		}

		if request.Method == http.MethodPost && strings.Contains(string(request.Body), `"once":true`) {
			return proxy.Response{Status: http.StatusOK, Body: quietLogBody("4")}, nil
		}

		if request.Method == http.MethodPost {
			return proxy.Response{Status: http.StatusOK, Body: quietLogBody("1")}, nil
		}

		return proxy.Response{Status: http.StatusOK, Body: quietLogBody("4")}, nil
	}
	harness := newReaderTestHarness(t, handler, func(config *ReaderConfig) {
		config.Logger = logger
	})
	ticker := startReader(t, harness, "extender-1", "Buddy")
	ticker <- time.Now()

	assertReaderRequest(t, awaitReaderRequest(t, harness.requests), "extender-1", http.MethodGet, "rci/show/log")

	tailRequest := awaitReaderRequest(t, harness.requests)

	assertReaderRequest(t, tailRequest, "extender-1", http.MethodPost, "rci/show/log")

	if !strings.Contains(string(tailRequest.Body), `"once":true`) || !strings.Contains(string(tailRequest.Body), `"max-lines":100`) {
		t.Fatalf("backfill request body = %s, want once and max-lines 100", tailRequest.Body)
	}

	awaitReaderSignal(t, harness.reads)

	if !strings.Contains(output.String(), "level=DEBUG") || !strings.Contains(output.String(), "device log gap remains") {
		t.Fatalf("gap log = %q, want debug-level skipped-gap message", output.String())
	}
}
