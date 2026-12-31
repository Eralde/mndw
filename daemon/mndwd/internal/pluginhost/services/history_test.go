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

func TestHistoryMapsErrorsFromTheDaemonPluginHandler(t *testing.T) {
	t.Run("validation is bad_request with the daemon message", func(t *testing.T) {
		history, _, _ := startDaemonHistory(t)
		err := history.WriteSamples(context.Background(), "wan", []byte(`[{"values":{"up":1,"rtt":2,"extra":3}}]`))

		if CodeOf(err) != CodeBadRequest || !strings.Contains(err.Error(), "does not match the declaration") {
			t.Fatalf("daemon validation error = %v, want bad_request and daemon message", err)
		}
	})

	t.Run("body too large is limit", func(t *testing.T) {
		history, _, _ := startDaemonHistory(t)
		payload := []byte(`[{"values":{"up":1,"rtt":2,"extra":"` + strings.Repeat("x", 256<<10) + `"}}]`)
		err := history.WriteSamples(context.Background(), "wan", payload)

		if CodeOf(err) != CodeLimit || !strings.Contains(err.Error(), "request body is too large") {
			t.Fatalf("daemon body limit error = %v, want limit and daemon message", err)
		}
	})

	t.Run("rate limit is busy", func(t *testing.T) {
		history, _, _ := startDaemonHistory(t)
		payload := []byte(`[{"values":{"up":1,"rtt":2}}]`)

		for range 10 {
			if err := history.WriteSamples(context.Background(), "wan", payload); err != nil {
				t.Fatalf("write before request limit: %v", err)
			}
		}

		err := history.WriteSamples(context.Background(), "wan", payload)
		if CodeOf(err) != CodeBusy || !strings.Contains(err.Error(), "rate exceeded") {
			t.Fatalf("daemon rate limit error = %v, want busy and daemon message", err)
		}
	})

	t.Run("closed store is busy", func(t *testing.T) {
		history, _, dataStore := startDaemonHistory(t)

		if err := dataStore.Close(context.Background()); err != nil {
			t.Fatal(err)
		}

		_, err := history.Status(context.Background())
		if CodeOf(err) != CodeBusy || !strings.Contains(err.Error(), "history is unavailable") {
			t.Fatalf("daemon unavailable error = %v, want busy and daemon message", err)
		}
	})

	t.Run("store full is limit", func(t *testing.T) {
		history, service, dataStore := startDaemonHistory(t)
		if err := service.SetStore(context.Background(), errorHistoryDataStore{DataStore: dataStore, sampleErr: store.ErrFull}); err != nil {
			t.Fatal(err)
		}

		err := history.WriteSamples(context.Background(), "wan", []byte(`[{"values":{"up":1,"rtt":2}}]`))
		if CodeOf(err) != CodeLimit || !strings.Contains(err.Error(), "history storage is full") {
			t.Fatalf("store full error = %v, want limit and daemon message", err)
		}
	})

	t.Run("telemetry off is not permitted", func(t *testing.T) {
		history, service, _ := startDaemonHistory(t)
		if err := service.SetBackgroundEnabled(false); err != nil {
			t.Fatalf("disable history: %v", err)
		}

		err := history.WriteSamples(context.Background(), "wan", []byte(`[{"values":{"up":1,"rtt":2}}]`))
		if CodeOf(err) != CodeNotPermitted || !strings.Contains(err.Error(), "history is disabled") {
			t.Fatalf("telemetry-off error = %v, want not_permitted and daemon message", err)
		}

		answer, statusErr := history.Status(context.Background())
		if statusErr != nil || !strings.Contains(string(answer), `"enabled":false`) {
			t.Fatalf("status with telemetry off = %s, %v; want enabled false", answer, statusErr)
		}
	})

	t.Run("range too large is limit", func(t *testing.T) {
		history, service, dataStore := startDaemonHistory(t)
		if err := service.SetStore(context.Background(), errorHistoryDataStore{DataStore: dataStore, queryErr: store.ErrRangeTooLarge}); err != nil {
			t.Fatal(err)
		}

		query := []byte(url.Values{"from": {"0"}, "to": {"60000"}, "step": {"1m"}, "fields": {"up"}}.Encode())
		_, err := history.Query(context.Background(), "wan", query)
		if CodeOf(err) != CodeLimit || !strings.Contains(err.Error(), "history query range is too large") {
			t.Fatalf("range error = %v, want limit and daemon message", err)
		}
	})

	t.Run("events limit is checked by the daemon", func(t *testing.T) {
		history, _, _ := startDaemonHistory(t)
		query := []byte(url.Values{"from": {"0"}, "to": {"60000"}, "limit": {"1001"}}.Encode())
		_, err := history.Events(context.Background(), "outages", query)
		if CodeOf(err) != CodeBadRequest || !strings.Contains(err.Error(), "limit must be from 1 to 1000") {
			t.Fatalf("events limit error = %v, want bad_request and daemon message", err)
		}
	})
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
