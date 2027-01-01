package services

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	historyapi "mndwd/internal/telemetry/history/api"
	"mndwd/internal/telemetry/history/store"
)

func startHistoryHTTP(t *testing.T, handler http.Handler) string {
	t.Helper()

	directory, err := os.MkdirTemp("", "hsvc")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(directory) })

	path := filepath.Join(directory, "h")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}

	server := &http.Server{Handler: handler}

	t.Cleanup(func() { _ = server.Close() })

	go func() { _ = server.Serve(listener) }()

	return path
}

func TestHistoryUsesThePluginSocketAPI(t *testing.T) {
	var mu sync.Mutex
	var gotSamples, gotEvent bool
	path := startHistoryHTTP(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/v1/samples":
			var body struct {
				Series  string `json:"series"`
				Samples []struct {
					Values map[string]json.RawMessage `json:"values"`
				} `json:"samples"`
			}

			if err := json.NewDecoder(request.Body).Decode(&body); err != nil || body.Series != "wan" || len(body.Samples) != 1 || string(body.Samples[0].Values["rtt"]) != "null" {
				t.Errorf("sample socket body = %+v, %v", body, err)
			}

			mu.Lock()

			gotSamples = true

			mu.Unlock()
			writer.WriteHeader(http.StatusNoContent)
		case "/v1/events":
			var body map[string]json.RawMessage

			if err := json.NewDecoder(request.Body).Decode(&body); err != nil || string(body["series"]) != `"outages"` || string(body["type"]) != `"down"` {
				t.Errorf("event socket body = %s, %v", body, err)
			}

			mu.Lock()

			gotEvent = true

			mu.Unlock()
			writer.WriteHeader(http.StatusNoContent)
		case "/v1/series/traffic":
			if request.URL.Query().Get("fields") != "rx,tx" || request.URL.Query().Get("from") != "1" {
				t.Errorf("query parameters = %q", request.URL.RawQuery)
			}

			_, _ = io.WriteString(writer, `{"series":"traffic"}`)
		case "/v1/series/outages/events":
			if request.URL.Query().Get("types") != "down,up" {
				t.Errorf("event query parameters = %q", request.URL.RawQuery)
			}

			_, _ = io.WriteString(writer, `{"events":[]}`)
		case "/v1/status":
			body, err := io.ReadAll(request.Body)
			if err != nil || len(body) != 0 {
				t.Errorf("status request body = %q, %v; want empty", body, err)
			}

			_, _ = io.WriteString(writer, `{"enabled":true}`)
		default:
			t.Errorf("unexpected history socket request %s %s", request.Method, request.URL)
			http.NotFound(writer, request)
		}
	}))

	history := NewHistory(HistoryConfig{SocketPath: path})

	defer func() { _ = history.Close() }()

	ctx := context.Background()

	if err := history.WriteSamples(ctx, "wan", []byte(`[{"values":{"rtt":null}}]`)); err != nil {
		t.Fatal(err)
	}

	if err := history.WriteEvent(ctx, "outages", []byte(`{"type":"down","agoMs":10}`)); err != nil {
		t.Fatal(err)
	}

	query := []byte(url.Values{"fields": {"rx,tx"}, "from": {"1"}}.Encode())

	if answer, err := history.Query(ctx, "traffic", query); err != nil || string(answer) != `{"series":"traffic"}` {
		t.Errorf("Query = %s, %v", answer, err)
	}

	eventQuery := []byte(url.Values{"types": {"down,up"}}.Encode())

	if answer, err := history.Events(ctx, "outages", eventQuery); err != nil || string(answer) != `{"events":[]}` {
		t.Errorf("Events = %s, %v", answer, err)
	}

	if answer, err := history.Status(ctx); err != nil || string(answer) != `{"enabled":true}` {
		t.Errorf("Status = %s, %v", answer, err)
	}

	mu.Lock()

	samplesSeen, eventSeen := gotSamples, gotEvent

	mu.Unlock()

	if !samplesSeen || !eventSeen {
		t.Errorf("socket writes: samples=%v event=%v", samplesSeen, eventSeen)
	}
}

func startDaemonHistory(t *testing.T) (*History, *historyapi.Service, *store.Store) {
	t.Helper()

	directory, err := os.MkdirTemp("", "hapi")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(directory) })

	service := historyapi.NewService(filepath.Join(directory, "sockets"), true, nil)

	service.SetNow(func() time.Time { return time.UnixMilli(1_800_000_000_000) })
	t.Cleanup(func() { _ = service.Close() })

	dataStore, err := store.Open(store.Config{
		Dir: filepath.Join(directory, "data"), BootID: [16]byte{1}, BootNowMs: func() int64 { return 1_800_000_000_000 },
	})
	if err != nil {
		t.Fatal(err)
	}

	if err := service.SetStore(context.Background(), dataStore); err != nil {
		_ = dataStore.Close(context.Background())

		t.Fatal(err)
	}

	series := []manifest.HistorySeries{
		{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up"}, {Name: "rtt"}}},
		{ID: "outages", Kind: manifest.HistoryKindEvent, Types: []string{"down"}},
	}

	if err := service.ConfigurePlugin(context.Background(), "plugin", series, true); err != nil {
		t.Fatal(err)
	}

	client := NewHistory(HistoryConfig{SocketPath: filepath.Join(directory, "sockets", "plugin", "history.sock")})

	t.Cleanup(func() { _ = client.Close() })

	return client, service, dataStore
}

func startHistoryWithoutStore(t *testing.T) (*History, *historyapi.Service) {
	t.Helper()

	directory, err := os.MkdirTemp("", "hnst")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(directory) })

	service := historyapi.NewService(filepath.Join(directory, "sockets"), true, nil)

	service.SetUnavailableReason("this computer cannot record history")
	service.SetNow(func() time.Time { return time.UnixMilli(1_800_000_000_000) })
	t.Cleanup(func() { _ = service.Close() })

	series := []manifest.HistorySeries{
		{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up"}, {Name: "rtt"}}},
		{ID: "outages", Kind: manifest.HistoryKindEvent, Types: []string{"down"}},
	}

	if err := service.ConfigurePlugin(context.Background(), "plugin", series, true); err != nil {
		t.Fatal(err)
	}

	client := NewHistory(HistoryConfig{SocketPath: filepath.Join(directory, "sockets", "plugin", "history.sock")})

	t.Cleanup(func() { _ = client.Close() })

	return client, service
}

func assertHistorySocketCodeMatches(
	t *testing.T,
	history *History,
	method, path, body string,
	wantStatus int,
	wantCode Code,
	hostedErr error,
) {
	t.Helper()

	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", history.config.SocketPath)
	}}
	client := &http.Client{Transport: transport, Timeout: time.Second}

	defer transport.CloseIdleConnections()

	request, err := http.NewRequest(method, "http://history"+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}

	if method == http.MethodPost {
		request.Header.Set("Content-Type", "application/json")
	}

	response, err := client.Do(request)
	if err != nil {
		t.Fatalf("request over history socket: %v", err)
	}

	var answer struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}

	if err := json.NewDecoder(response.Body).Decode(&answer); err != nil {
		_ = response.Body.Close()

		t.Fatalf("decode history socket error: %v", err)
	}

	if err := response.Body.Close(); err != nil {
		t.Errorf("close history socket response: %v", err)
	}

	if response.StatusCode != wantStatus {
		t.Fatalf("socket status = %d, want %d", response.StatusCode, wantStatus)
	}

	if answer.Error.Code != string(wantCode) {
		t.Fatalf("socket code = %q, want %q", answer.Error.Code, wantCode)
	}

	if hostCode := CodeOf(hostedErr); hostCode != wantCode {
		t.Fatalf("socket code %q and hosted code %q differ: %v", answer.Error.Code, hostCode, hostedErr)
	}
}

type historySocketParityState struct {
	history   *History
	service   *historyapi.Service
	dataStore *store.Store
}

func startHistorySocketParity(t *testing.T) historySocketParityState {
	t.Helper()

	history, service, dataStore := startDaemonHistory(t)

	return historySocketParityState{history: history, service: service, dataStore: dataStore}
}

func TestHistorySocketCodesMatchHostedBackendCodes(t *testing.T) {
	samplePayload := `[{"values":{"up":1,"rtt":2}}]`
	sampleRequest := `{"series":"wan","samples":` + samplePayload + `}`
	invalidPayload := `[{"values":{"up":1,"rtt":2,"extra":3}}]`
	oversizedPayload := `[{"values":{"up":1,"rtt":2,"extra":"` + strings.Repeat("x", 256<<10) + `"}}]`
	items := strings.TrimSuffix(strings.Repeat(`{"values":{"up":1,"rtt":2}},`, 1025), ",")
	countPayload := "[" + items + "]"
	eventPayload := `{"type":"down"}`
	rangeQuery := url.Values{"from": {"0"}, "to": {"60000"}, "step": {"1m"}, "fields": {"up"}}.Encode()
	eventLimitQuery := url.Values{"from": {"0"}, "to": {"60000"}, "limit": {"1001"}}.Encode()

	tests := []struct {
		name         string
		setup        func(*testing.T) historySocketParityState
		hostedCall   func(*History) error
		method       string
		path         string
		body         string
		status       int
		code         Code
		message      string
		verifyStatus func(*testing.T, *History)
	}{
		{
			name: "validation",
			hostedCall: func(history *History) error {
				return history.WriteSamples(context.Background(), "wan", []byte(invalidPayload))
			},
			method: http.MethodPost, path: "/v1/samples", body: `{"series":"wan","samples":` + invalidPayload + `}`,
			status: http.StatusBadRequest, code: CodeBadRequest, message: "does not match the declaration",
		},
		{
			name: "malformed JSON",
			hostedCall: func(history *History) error {
				return history.WriteSamples(context.Background(), "wan", []byte("["))
			},
			method: http.MethodPost, path: "/v1/samples", body: `{"series":"wan","samples":[`,
			status: http.StatusBadRequest, code: CodeBadRequest,
		},
		{
			name: "body too large",
			hostedCall: func(history *History) error {
				return history.WriteSamples(context.Background(), "wan", []byte(oversizedPayload))
			},
			method: http.MethodPost, path: "/v1/samples", body: `{"series":"wan","samples":` + oversizedPayload + `}`,
			status: http.StatusRequestEntityTooLarge, code: CodeLimit, message: "request body is too large",
		},
		{
			name: "sample count limit",
			hostedCall: func(history *History) error {
				return history.WriteSamples(context.Background(), "wan", []byte(countPayload))
			},
			method: http.MethodPost, path: "/v1/samples", body: `{"series":"wan","samples":` + countPayload + `}`,
			status: http.StatusRequestEntityTooLarge, code: CodeLimit,
		},
		{
			name: "sample rate limit",
			setup: func(t *testing.T) historySocketParityState {
				state := startHistorySocketParity(t)

				for range 10 {
					if err := state.history.WriteSamples(context.Background(), "wan", []byte(samplePayload)); err != nil {
						t.Fatalf("sample before rate limit: %v", err)
					}
				}

				return state
			},
			hostedCall: func(history *History) error {
				return history.WriteSamples(context.Background(), "wan", []byte(samplePayload))
			},
			method: http.MethodPost, path: "/v1/samples", body: sampleRequest,
			status: http.StatusTooManyRequests, code: CodeBusy, message: "rate exceeded",
		},
		{
			name: "event rate limit",
			setup: func(t *testing.T) historySocketParityState {
				state := startHistorySocketParity(t)
				now := time.UnixMilli(1_800_000_000_000)

				state.service.SetNow(func() time.Time {
					now = now.Add(200 * time.Millisecond)

					return now
				})

				for range 60 {
					if err := state.history.WriteEvent(context.Background(), "outages", []byte(eventPayload)); err != nil {
						t.Fatalf("event before rate limit: %v", err)
					}
				}

				return state
			},
			hostedCall: func(history *History) error {
				return history.WriteEvent(context.Background(), "outages", []byte(eventPayload))
			},
			method: http.MethodPost, path: "/v1/events", body: `{"series":"outages","type":"down"}`,
			status: http.StatusTooManyRequests, code: CodeBusy,
		},
		{
			name: "closed store",
			setup: func(t *testing.T) historySocketParityState {
				state := startHistorySocketParity(t)

				if err := state.dataStore.Close(context.Background()); err != nil {
					t.Fatal(err)
				}

				return state
			},
			hostedCall: func(history *History) error {
				_, err := history.Status(context.Background())

				return err
			},
			method: http.MethodGet, path: "/v1/status", status: http.StatusServiceUnavailable,
			code: CodeBusy, message: "history is unavailable",
		},
		{
			name: "store unavailable at startup",
			setup: func(t *testing.T) historySocketParityState {
				history, service := startHistoryWithoutStore(t)

				return historySocketParityState{history: history, service: service}
			},
			hostedCall: func(history *History) error {
				_, err := history.Status(context.Background())

				return err
			},
			method: http.MethodGet, path: "/v1/status", status: http.StatusServiceUnavailable,
			code: CodeBusy, message: "cannot record history",
		},
		{
			name: "store full",
			setup: func(t *testing.T) historySocketParityState {
				state := startHistorySocketParity(t)

				if err := state.service.SetStore(context.Background(), errorHistoryDataStore{DataStore: state.dataStore, sampleErr: store.ErrFull}); err != nil {
					t.Fatal(err)
				}

				return state
			},
			hostedCall: func(history *History) error {
				return history.WriteSamples(context.Background(), "wan", []byte(samplePayload))
			},
			method: http.MethodPost, path: "/v1/samples", body: sampleRequest,
			status: http.StatusInsufficientStorage, code: CodeLimit, message: "history storage is full",
		},
		{
			name: "telemetry off",
			setup: func(t *testing.T) historySocketParityState {
				state := startHistorySocketParity(t)

				if err := state.service.SetBackgroundEnabled(false); err != nil {
					t.Fatalf("disable history: %v", err)
				}

				return state
			},
			hostedCall: func(history *History) error {
				return history.WriteSamples(context.Background(), "wan", []byte(samplePayload))
			},
			method: http.MethodPost, path: "/v1/samples", body: sampleRequest,
			status: http.StatusServiceUnavailable, code: CodeNotPermitted, message: "history is disabled",
			verifyStatus: func(t *testing.T, history *History) {
				answer, err := history.Status(context.Background())
				if err != nil || !strings.Contains(string(answer), `"enabled":false`) {
					t.Fatalf("status with telemetry off = %s, %v; want enabled false", answer, err)
				}
			},
		},
		{
			name: "pending deletion",
			setup: func(t *testing.T) historySocketParityState {
				directory, err := os.MkdirTemp("", "hdel")
				if err != nil {
					t.Fatal(err)
				}

				t.Cleanup(func() { _ = os.RemoveAll(directory) })

				pendingPath := filepath.Join(directory, "pending.json")

				if err := os.WriteFile(pendingPath, []byte(`["plugin"]`), 0o600); err != nil {
					t.Fatal(err)
				}

				service := historyapi.NewService(filepath.Join(directory, "sockets"), true, nil)

				t.Cleanup(func() { _ = service.Close() })

				if err := service.SetPendingDeletesFile(pendingPath); err != nil {
					t.Fatal(err)
				}

				series := []manifest.HistorySeries{
					{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up"}, {Name: "rtt"}}},
					{ID: "outages", Kind: manifest.HistoryKindEvent, Types: []string{"down"}},
				}

				if err := service.ConfigurePlugin(context.Background(), "plugin", series, true); err != nil {
					t.Fatal(err)
				}

				history := NewHistory(HistoryConfig{SocketPath: filepath.Join(directory, "sockets", "plugin", "history.sock")})

				t.Cleanup(func() { _ = history.Close() })

				return historySocketParityState{history: history, service: service}
			},
			hostedCall: func(history *History) error {
				return history.WriteSamples(context.Background(), "wan", []byte(samplePayload))
			},
			method: http.MethodPost, path: "/v1/samples", body: sampleRequest,
			status: http.StatusServiceUnavailable, code: CodeNotPermitted,
		},
		{
			name: "range too large",
			setup: func(t *testing.T) historySocketParityState {
				state := startHistorySocketParity(t)

				if err := state.service.SetStore(context.Background(), errorHistoryDataStore{DataStore: state.dataStore, queryErr: store.ErrRangeTooLarge}); err != nil {
					t.Fatal(err)
				}

				return state
			},
			hostedCall: func(history *History) error {
				_, err := history.Query(context.Background(), "wan", []byte(rangeQuery))

				return err
			},
			method: http.MethodGet, path: "/v1/series/wan?" + rangeQuery,
			status: http.StatusBadRequest, code: CodeLimit, message: "history query range is too large",
		},
		{
			name: "event limit",
			hostedCall: func(history *History) error {
				_, err := history.Events(context.Background(), "outages", []byte(eventLimitQuery))

				return err
			},
			method: http.MethodGet, path: "/v1/series/outages/events?" + eventLimitQuery,
			status: http.StatusBadRequest, code: CodeBadRequest, message: "limit must be from 1 to 1000",
		},
		{
			name: "other store failure",
			setup: func(t *testing.T) historySocketParityState {
				state := startHistorySocketParity(t)

				if err := state.service.SetStore(context.Background(), errorHistoryDataStore{DataStore: state.dataStore, sampleErr: fmt.Errorf("store failed")}); err != nil {
					t.Fatal(err)
				}

				return state
			},
			hostedCall: func(history *History) error {
				return history.WriteSamples(context.Background(), "wan", []byte(samplePayload))
			},
			method: http.MethodPost, path: "/v1/samples", body: sampleRequest,
			status: http.StatusInternalServerError, code: CodeInternal,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			setup := test.setup

			if setup == nil {
				setup = startHistorySocketParity
			}

			state := setup(t)
			hostedErr := test.hostedCall(state.history)

			if test.message != "" && (hostedErr == nil || !strings.Contains(hostedErr.Error(), test.message)) {
				t.Fatalf("hosted error = %v, want message containing %q", hostedErr, test.message)
			}

			assertHistorySocketCodeMatches(t, state.history, test.method, test.path, test.body,
				test.status, test.code, hostedErr)

			if test.verifyStatus != nil {
				test.verifyStatus(t, state.history)
			}
		})
	}
}

type errorHistoryDataStore struct {
	historyapi.DataStore
	sampleErr error
	queryErr  error
}

func (dataStore errorHistoryDataStore) SetSeries(context.Context, []store.SeriesDeclaration) error {
	return nil
}

func (dataStore errorHistoryDataStore) EnqueueSamples(
	ctx context.Context,
	pluginID, seriesID string,
	samples []store.Sample,
) (store.SampleEnqueueResult, error) {
	if dataStore.sampleErr != nil {
		return store.SampleEnqueueResult{}, dataStore.sampleErr
	}

	return dataStore.DataStore.EnqueueSamples(ctx, pluginID, seriesID, samples)
}

func (dataStore errorHistoryDataStore) Query(
	ctx context.Context,
	pluginID, seriesID string,
	options store.QueryOptions,
) (store.QueryResult, error) {
	if dataStore.queryErr != nil {
		return store.QueryResult{}, dataStore.queryErr
	}

	return dataStore.DataStore.Query(ctx, pluginID, seriesID, options)
}

func TestHistoryCapsOversizedAnswers(t *testing.T) {
	var mu sync.Mutex
	responseBody := `{"enabled":true}`
	path := startHistoryHTTP(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		mu.Lock()

		body := responseBody

		mu.Unlock()
		writer.WriteHeader(http.StatusOK)

		_, _ = io.WriteString(writer, body)
	}))
	history := NewHistory(HistoryConfig{SocketPath: path})

	defer func() { _ = history.Close() }()

	mu.Lock()

	responseBody = strings.Repeat("x", MaxHistoryAnswerBytes+1)

	mu.Unlock()

	_, err := history.Status(context.Background())
	if CodeOf(err) != CodeLimit || !strings.Contains(err.Error(), fmt.Sprint(MaxHistoryAnswerBytes)) ||
		!strings.Contains(err.Error(), "coarser step, fewer keys or fields, or a shorter range") {
		t.Errorf("oversized answer error = %v, want limit with %d-byte cap", err, MaxHistoryAnswerBytes)
	}
}

func TestHistoryUnknownOrMissingSocketCodeUsesInternal(t *testing.T) {
	for _, test := range []struct {
		name string
		body string
	}{
		{name: "unknown code", body: `{"error":{"code":"unexpected","message":"unrecognized"}}`},
		{name: "missing code", body: `{"error":{"message":"missing"}}`},
	} {
		t.Run(test.name, func(t *testing.T) {
			path := startHistoryHTTP(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				writer.WriteHeader(http.StatusBadRequest)

				_, _ = io.WriteString(writer, test.body)
			}))
			history := NewHistory(HistoryConfig{SocketPath: path})

			t.Cleanup(func() { _ = history.Close() })

			_, err := history.Status(context.Background())
			if CodeOf(err) != CodeInternal {
				t.Fatalf("socket error = %v, want internal for an untrusted code", err)
			}
		})
	}
}

func TestHistoryCallHasAConfigurableDeadline(t *testing.T) {
	clientSide, serverSide := net.Pipe()

	t.Cleanup(func() { _ = serverSide.Close() })

	requestRead := make(chan struct{})

	go func() {
		_, _ = http.ReadRequest(bufio.NewReader(serverSide))

		close(requestRead)
	}()

	history := NewHistory(HistoryConfig{
		Timeout: 20 * time.Millisecond,
		Dial:    func(context.Context) (net.Conn, error) { return clientSide, nil },
	})

	t.Cleanup(func() { _ = history.Close() })

	_, err := history.Status(context.Background())
	if CodeOf(err) != CodeTimeout {
		t.Fatalf("history call error = %v, want timeout", err)
	}

	select {
	case <-requestRead:
	case <-time.After(time.Second):
		t.Fatal("history request never reached the socket")
	}
}

func TestHistoryPartialResponseReadErrorsUseRequestContext(t *testing.T) {
	tests := []struct {
		name       string
		status     int
		cancelCall bool
		want       Code
	}{
		{name: "success body timeout", status: http.StatusOK, want: CodeTimeout},
		{name: "error body timeout", status: http.StatusBadRequest, want: CodeTimeout},
		{name: "success body canceled", status: http.StatusOK, cancelCall: true, want: CodeCanceled},
		{name: "error body canceled", status: http.StatusBadRequest, cancelCall: true, want: CodeCanceled},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			started := make(chan struct{})
			path := startHistoryHTTP(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				writer.Header().Set("Content-Length", "100")
				writer.WriteHeader(test.status)

				_, _ = io.WriteString(writer, `{"partial":`)

				writer.(http.Flusher).Flush()
				close(started)
				<-request.Context().Done()
			}))
			timeout := 20 * time.Millisecond

			if test.cancelCall {
				timeout = time.Second
			}

			history := NewHistory(HistoryConfig{SocketPath: path, Timeout: timeout})

			t.Cleanup(func() { _ = history.Close() })

			ctx, cancel := context.WithCancel(context.Background())

			defer cancel()

			result := make(chan error, 1)

			go func() {
				_, err := history.Status(ctx)
				result <- err
			}()

			select {
			case <-started:
			case <-time.After(time.Second):
				t.Fatal("server did not send partial response")
			}

			if test.cancelCall {
				cancel()
			}

			select {
			case err := <-result:
				if got := CodeOf(err); got != test.want {
					t.Fatalf("partial response error = %v, want %s", err, test.want)
				}
			case <-time.After(time.Second):
				t.Fatal("partial response did not end after request deadline/cancel")
			}
		})
	}
}

func TestHistoryRejectsInvalidSeriesAndRawQuerySpaceBeforeDial(t *testing.T) {
	var dialCalls atomic.Int32
	history := NewHistory(HistoryConfig{Dial: func(context.Context) (net.Conn, error) {
		dialCalls.Add(1)

		return nil, fmt.Errorf("unexpected dial")
	}})
	tests := []struct {
		name   string
		series string
		query  string
	}{
		{name: "empty series"},
		{name: "dot series", series: "."},
		{name: "dot dot series", series: ".."},
		{name: "raw query space", series: "wan", query: "fields=up rtt"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := history.Query(context.Background(), test.series, []byte(test.query))
			if CodeOf(err) != CodeBadRequest {
				t.Fatalf("Query() error = %v, want bad_request", err)
			}
		})
	}

	if got := dialCalls.Load(); got != 0 {
		t.Fatalf("dial calls = %d, want no request for invalid input", got)
	}
}
