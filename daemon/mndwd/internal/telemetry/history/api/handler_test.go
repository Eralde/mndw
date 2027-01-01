package api

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/telemetry/history/store"
)

var updateHistoryFixtures = flag.Bool("update", false, "update history API golden fixtures")

func closeAPIResponseBody(t *testing.T, body interface{ Close() error }) {
	t.Helper()

	if err := body.Close(); err != nil {
		t.Errorf("close response body: %v", err)
	}
}

const testOffsetMs = int64(1_800_000_000_000)
const testBootMs = int64(600_000)

func testSeries() []manifest.HistorySeries {
	return []manifest.HistorySeries{
		{
			ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m",
			Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}},
		},
		{
			ID: "traffic", Kind: manifest.HistoryKindCounter, Step: "5m", Keyed: true, MaxKeys: 1,
			Fields: []manifest.HistoryField{{Name: "rx", Unit: "bytes"}, {Name: "tx", Unit: "bytes"}},
		},
		{ID: "outages", Kind: manifest.HistoryKindEvent, Types: []string{"down", "up"}},
	}
}

func newAPIHarness(t *testing.T, background bool) (*Service, *http.ServeMux, *http.ServeMux, string) {
	t.Helper()

	root, rootErr := os.MkdirTemp("", "hapi-")

	if rootErr != nil {
		t.Fatal(rootErr)
	}

	t.Cleanup(func() {
		_ = os.RemoveAll(root)
	})

	service := NewService(filepath.Join(root, "runtime"), background, nil)

	if err := service.ConfigurePlugin(context.Background(), "plug", testSeries(), true); err != nil {
		t.Fatal(err)
	}

	dataStore, openErr := store.Open(store.Config{
		Dir:       filepath.Join(root, "data"),
		BootID:    [16]byte{1},
		BootNowMs: func() int64 { return testBootMs },
		Series:    service.Declarations(),
	})

	if openErr != nil {
		_ = service.Close()

		t.Fatal(openErr)
	}

	if err := service.SetStore(context.Background(), dataStore); err != nil {
		_ = dataStore.Close(context.Background())
		_ = service.Close()

		t.Fatal(err)
	}

	if err := service.SetClockAnchor(context.Background(), true, testOffsetMs); err != nil {
		_ = service.Close()

		t.Fatal(err)
	}

	t.Cleanup(func() {
		_ = service.Close()
	})

	socketMux := http.NewServeMux()

	NewPluginHandler(service, "plug", nil).RegisterSocket(socketMux)

	browserMux := http.NewServeMux()

	service.RegisterBrowser(browserMux, nil)

	return service, socketMux, browserMux, filepath.Join(root, "runtime", "plug", "history.sock")
}

func TestHistoryWriteRejectsUndeclaredSeriesFieldsAndKey(t *testing.T) {
	_, mux, _, _ := newAPIHarness(t, true)
	tests := []struct {
		name string
		body string
	}{
		{name: "series", body: `{"series":"missing","samples":[{"values":{"up":1,"rtt":2}}]}`},
		{name: "field", body: `{"series":"wan","samples":[{"values":{"up":1,"unexpected":2}}]}`},
		{name: "key", body: `{"series":"traffic","samples":[{"key":"bad key","values":{"rx":1,"tx":2}}]}`},
		{name: "counter field", body: `{"series":"traffic","samples":[{"key":"router","counters":{"rx":1,"tx":2}}]}`},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, "/v1/samples", strings.NewReader(test.body))
			response := httptest.NewRecorder()

			mux.ServeHTTP(response, request)

			if response.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body=%s", response.Code, response.Body.String())
			}
		})
	}
}

func TestHistoryWriteCapsReturn413And429(t *testing.T) {
	_, mux, _, _ := newAPIHarness(t, true)
	samples := make([]string, maxSamples+1)

	for index := range samples {
		samples[index] = `{"values":{"up":1,"rtt":2}}`
	}

	request := httptest.NewRequest(http.MethodPost, "/v1/samples", strings.NewReader(fmt.Sprintf(`{"series":"wan","samples":[%s]}`, strings.Join(samples, ","))))
	response := httptest.NewRecorder()

	mux.ServeHTTP(response, request)

	if response.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("sample cap status = %d, want 413", response.Code)
	}

	_, mux, _, _ = newAPIHarness(t, true)

	for index := 0; index < 11; index++ {
		request := httptest.NewRequest(http.MethodGet, "/v1/status", nil)
		response := httptest.NewRecorder()

		mux.ServeHTTP(response, request)

		want := http.StatusOK

		if index == 10 {
			want = http.StatusTooManyRequests
		}

		if response.Code != want {
			t.Fatalf("request %d status = %d, want %d", index+1, response.Code, want)
		}
	}
}

func TestHistoryEventRateCapReturns429(t *testing.T) {
	service, mux, _, _ := newAPIHarness(t, true)
	key := "plug/outages"

	for range 60 {
		service.eventTimes[key] = append(service.eventTimes[key], time.Now())
	}

	request := httptest.NewRequest(http.MethodPost, "/v1/events", strings.NewReader(`{"series":"outages","type":"down","agoMs":0}`))
	response := httptest.NewRecorder()

	mux.ServeHTTP(response, request)

	if response.Code != http.StatusTooManyRequests {
		t.Fatalf("event cap status = %d, want 429", response.Code)
	}
}

func TestHistoryDisabledReturns503(t *testing.T) {
	_, _, _, socketPath := newAPIHarness(t, false)
	client := historySocketClient(t, socketPath)
	response, err := client.Post("http://history/v1/samples", "application/json", strings.NewReader(`{"series":"wan","samples":[{"values":{"up":1,"rtt":2}}]}`))
	if err != nil {
		t.Fatalf("POST over history socket: %v", err)
	}

	if response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", response.StatusCode)
	}

	if got := historyErrorCode(t, response); got != "HISTORY_DISABLED" {
		t.Fatalf("disabled socket error code = %q, want HISTORY_DISABLED", got)
	}
}

func TestHistoryUnavailableUsesSocketSpecificCode(t *testing.T) {
	root, rootErr := os.MkdirTemp("", "hunavail-")

	if rootErr != nil {
		t.Fatal(rootErr)
	}

	t.Cleanup(func() { _ = os.RemoveAll(root) })

	service := NewService(filepath.Join(root, "runtime"), true, nil)

	t.Cleanup(func() { _ = service.Close() })

	if err := service.ConfigurePlugin(context.Background(), "plug", testSeries(), true); err != nil {
		t.Fatalf("configure plugin history: %v", err)
	}

	client := historySocketClient(t, filepath.Join(root, "runtime", "plug", "history.sock"))
	response, err := client.Get("http://history/v1/status")
	if err != nil {
		t.Fatalf("GET over history socket: %v", err)
	}

	if response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", response.StatusCode)
	}

	if got := historyErrorCode(t, response); got != "HISTORY_UNAVAILABLE" {
		t.Fatalf("unavailable socket error code = %q, want HISTORY_UNAVAILABLE", got)
	}

	browserMux := http.NewServeMux()

	service.RegisterBrowser(browserMux, nil)

	browserResponse := httptest.NewRecorder()

	browserMux.ServeHTTP(browserResponse, httptest.NewRequest(http.MethodGet, "/api/mndw/history/plug/status", nil))

	if browserResponse.Code != http.StatusServiceUnavailable {
		t.Fatalf("browser status = %d, want 503", browserResponse.Code)
	}

	var browserBody struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}

	if err := json.NewDecoder(browserResponse.Body).Decode(&browserBody); err != nil {
		t.Fatalf("decode browser unavailable response: %v", err)
	}

	if browserBody.Error.Code != "BACKEND_UNAVAILABLE" {
		t.Fatalf("browser unavailable code = %q, want BACKEND_UNAVAILABLE", browserBody.Error.Code)
	}
}

func TestHistoryUnavailableMessageNamesTheReasonWhenSet(t *testing.T) {
	for _, tc := range []struct{ name, reason, want string }{
		{"no reason keeps the generic message", "", "history is unavailable"},
		{"a reason replaces it", "no boot clock here", "no boot clock here"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, rootErr := os.MkdirTemp("", "hreason-")

			if rootErr != nil {
				t.Fatal(rootErr)
			}

			t.Cleanup(func() { _ = os.RemoveAll(root) })

			service := NewService(filepath.Join(root, "runtime"), true, nil)

			t.Cleanup(func() { _ = service.Close() })
			service.SetUnavailableReason(tc.reason)

			if err := service.ConfigurePlugin(context.Background(), "plug", testSeries(), true); err != nil {
				t.Fatalf("configure plugin history: %v", err)
			}

			mux := http.NewServeMux()

			service.RegisterBrowser(mux, nil)

			response := httptest.NewRecorder()

			mux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/mndw/history/plug/status", nil))

			var body struct {
				Error struct {
					Message string `json:"message"`
				} `json:"error"`
			}

			if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
				t.Fatalf("decode unavailable response: %v", err)
			}

			if response.Code != http.StatusServiceUnavailable || body.Error.Message != tc.want {
				t.Fatalf("answer = %d %q, want 503 %q", response.Code, body.Error.Message, tc.want)
			}
		})
	}
}

// With no store ever (no clock on this computer) nothing was recorded, so deleting a plugin must not claim that its
// history "is still on the device". The delete stays queued: a restart on a computer with a clock still does it.
func TestRemovePluginWithoutAStoreEverKeepsNoHistoryButQueuesTheDelete(t *testing.T) {
	for _, tc := range []struct {
		name   string
		reason string
		want   bool
	}{
		{"a store may still open", "", true},
		{"no store will ever open", "no clock", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, rootErr := os.MkdirTemp("", "hrm-")

			if rootErr != nil {
				t.Fatal(rootErr)
			}

			t.Cleanup(func() { _ = os.RemoveAll(root) })

			service := NewService(filepath.Join(root, "runtime"), true, nil)
			pendingPath := filepath.Join(root, "pending.json")

			t.Cleanup(func() { _ = service.Close() })
			service.SetUnavailableReason(tc.reason)

			if err := service.SetPendingDeletesFile(pendingPath); err != nil {
				t.Fatalf("set pending deletes file: %v", err)
			}

			if err := service.ConfigurePlugin(context.Background(), "plug", testSeries(), true); err != nil {
				t.Fatalf("configure plugin history: %v", err)
			}

			kept, err := service.RemovePlugin(context.Background(), "plug", true)
			if err != nil {
				t.Fatalf("RemovePlugin: %v", err)
			}

			if kept != tc.want {
				t.Errorf("kept = %v, want %v", kept, tc.want)
			}

			queued, readErr := os.ReadFile(pendingPath)

			if readErr != nil || !strings.Contains(string(queued), "plug") {
				t.Errorf("pending deletes = %q (%v), want the plugin queued", queued, readErr)
			}
		})
	}
}

func TestHistoryFullUsesSocketSpecificCode(t *testing.T) {
	service := NewService(filepath.Join(t.TempDir(), "runtime"), true, nil)

	t.Cleanup(func() { _ = service.Close() })

	series := testSeries()[:1]

	if err := service.ConfigurePlugin(context.Background(), "plug", series, true); err != nil {
		t.Fatalf("configure plugin history: %v", err)
	}

	if err := service.SetStore(context.Background(), fullHistoryDataStore{}); err != nil {
		t.Fatalf("attach full history store: %v", err)
	}

	fromMs := testOffsetMs + testBootMs
	toMs := fromMs + 60_000
	socketPath := filepath.Join(service.socketRoot, "plug", "history.sock")
	client := historySocketClient(t, socketPath)
	socketResponse, err := client.Get(fmt.Sprintf("http://history/v1/series/wan?from=%d&to=%d&step=1m", fromMs, toMs))
	if err != nil {
		t.Fatalf("GET over history socket: %v", err)
	}

	if socketResponse.StatusCode != http.StatusInsufficientStorage {
		t.Fatalf("socket status = %d, want 507", socketResponse.StatusCode)
	}

	if got := historyErrorCode(t, socketResponse); got != "HISTORY_FULL" {
		t.Fatalf("socket full error code = %q, want HISTORY_FULL", got)
	}

	browserMux := http.NewServeMux()

	service.RegisterBrowser(browserMux, nil)

	browserResponse := httptest.NewRecorder()

	browserMux.ServeHTTP(browserResponse, httptest.NewRequest(http.MethodGet,
		fmt.Sprintf("/api/mndw/history/plug/series/wan?from=%d&to=%d&step=1m", fromMs, toMs), nil))

	if browserResponse.Code != http.StatusInsufficientStorage {
		t.Fatalf("browser status = %d, want 507", browserResponse.Code)
	}

	var browserBody struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}

	if err := json.NewDecoder(browserResponse.Body).Decode(&browserBody); err != nil {
		t.Fatalf("decode browser full response: %v", err)
	}

	if browserBody.Error.Code != "STORAGE_FULL" {
		t.Fatalf("browser full error code = %q, want STORAGE_FULL", browserBody.Error.Code)
	}
}

type fullHistoryDataStore struct {
	DataStore
}

func (fullHistoryDataStore) SetSeries(context.Context, []store.SeriesDeclaration) error {
	return nil
}

func (fullHistoryDataStore) Query(context.Context, string, string, store.QueryOptions) (store.QueryResult, error) {
	return store.QueryResult{}, store.ErrFull
}

func TestBrowserReadsDoNotConsumePluginRequestLimit(t *testing.T) {
	_, _, browserMux, socketPath := newAPIHarness(t, true)
	base := testOffsetMs + testBootMs
	queryPath := fmt.Sprintf("/api/mndw/history/plug/series/wan?from=%d&to=%d&step=1m", base, base+60_000)

	for index := 0; index < 15; index++ {
		response := httptest.NewRecorder()

		browserMux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, queryPath, nil))

		if response.Code != http.StatusOK {
			t.Fatalf("browser request %d status = %d, want 200", index+1, response.Code)
		}
	}

	unknown := httptest.NewRecorder()

	browserMux.ServeHTTP(unknown, httptest.NewRequest(http.MethodGet, "/api/mndw/history/missing/status", nil))

	if unknown.Code != http.StatusNotFound {
		t.Fatalf("unknown plugin status = %d, want 404", unknown.Code)
	}

	client := historySocketClient(t, socketPath)

	for index := 0; index < 11; index++ {
		response, err := client.Get("http://history/v1/status")
		if err != nil {
			t.Fatalf("GET socket status %d: %v", index+1, err)
		}

		want := http.StatusOK

		if index == 10 {
			want = http.StatusTooManyRequests
		}

		closeAPIResponseBody(t, response.Body)

		if response.StatusCode != want {
			t.Fatalf("socket status request %d = %d, want %d", index+1, response.StatusCode, want)
		}
	}
}

func TestHistoryCounterSamplesUseValuesWireShape(t *testing.T) {
	service, mux, _, _ := newAPIHarness(t, true)
	request := httptest.NewRequest(http.MethodPost, "/v1/samples", strings.NewReader(`{"series":"traffic","samples":[{"key":"router","values":{"rx":10,"tx":20}},{"key":"router","values":{"rx":13,"tx":25}}]}`))
	response := httptest.NewRecorder()

	mux.ServeHTTP(response, request)

	if response.Code != http.StatusNoContent {
		t.Fatalf("counter sample status = %d, want 204: %s", response.Code, response.Body.String())
	}

	base := testOffsetMs + testBootMs
	result, err := service.Store().Query(context.Background(), "plug", "traffic", store.QueryOptions{
		FromMs: base, ToMs: base + 5*60_000, StepMs: 5 * 60_000, Keys: []string{"router"},
	})
	if err != nil || len(result.Rows) != 1 || len(result.Rows[0].CounterSums) != 2 ||
		result.Rows[0].CounterSums[0] != 3 || result.Rows[0].CounterSums[1] != 5 {
		t.Fatalf("counter query result = %+v, %v; want rx=3 tx=5", result.Rows, err)
	}
}

func TestHistoryCounterSamplesRejectUnsafeValues(t *testing.T) {
	_, mux, _, _ := newAPIHarness(t, true)

	for _, value := range []string{"-1", "1.5", "9007199254740993"} {
		request := httptest.NewRequest(http.MethodPost, "/v1/samples", strings.NewReader(
			`{"series":"traffic","samples":[{"key":"router","values":{"rx":`+value+`,"tx":2}}]}`,
		))
		response := httptest.NewRecorder()

		mux.ServeHTTP(response, request)

		if response.Code != http.StatusBadRequest {
			t.Fatalf("counter value %s status = %d, want 400", value, response.Code)
		}
	}
}

func TestBrowserCanReadWhenPluginWritesAreDisabled(t *testing.T) {
	service, socketMux, browserMux, _ := newAPIHarness(t, true)

	if _, err := service.Store().EnqueueSamples(context.Background(), "plug", "wan", []store.Sample{{
		Values: map[string]float64{"up": 1, "rtt": 12},
	}}); err != nil {
		t.Fatal(err)
	}

	if err := service.SetPluginEnabled("plug", false); err != nil {
		t.Fatalf("disable plugin history: %v", err)
	}

	write := httptest.NewRecorder()

	socketMux.ServeHTTP(write, httptest.NewRequest(http.MethodPost, "/v1/samples", strings.NewReader(
		`{"series":"wan","samples":[{"values":{"up":1,"rtt":12}}]}`,
	)))

	if write.Code != http.StatusServiceUnavailable {
		t.Fatalf("socket write status = %d, want 503", write.Code)
	}

	base := testOffsetMs + testBootMs
	path := fmt.Sprintf("/api/mndw/history/plug/series/wan?from=%d&to=%d&step=1m", base, base+60_000)
	read := httptest.NewRecorder()

	browserMux.ServeHTTP(read, httptest.NewRequest(http.MethodGet, path, nil))

	if read.Code != http.StatusOK {
		t.Fatalf("browser read status = %d, want 200: %s", read.Code, read.Body.String())
	}
}

func TestPluginHistorySocketIsPrivateAndServesHTTP(t *testing.T) {
	_, _, _, socketPath := newAPIHarness(t, true)
	info, err := os.Stat(socketPath)
	if err != nil {
		t.Fatalf("stat history socket: %v", err)
	}

	if info.Mode()&os.ModeSocket == 0 || info.Mode().Perm() != 0o600 {
		t.Fatalf("history socket mode = %v, want private socket 0600", info.Mode())
	}

	transport := &http.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) {
		return net.Dial("unix", socketPath)
	}}
	client := &http.Client{Transport: transport}
	response, err := client.Get("http://history/v1/status")
	if err != nil {
		t.Fatalf("GET over history socket: %v", err)
	}

	closeAPIResponseBody(t, response.Body)

	if response.StatusCode != http.StatusOK {
		t.Fatalf("socket status = %d, want 200", response.StatusCode)
	}
}

func TestHistoryLayoutChangeHidesOldSeriesUntilLayoutReturns(t *testing.T) {
	service, _, _, socketPath := newAPIHarness(t, true)
	dataStore := service.Store()
	ctx := context.Background()

	if _, err := dataStore.EnqueueSamples(ctx, "plug", "wan", []store.Sample{{Values: map[string]float64{"up": 1, "rtt": 12}}}); err != nil {
		t.Fatal(err)
	}

	if _, err := dataStore.EnqueueSamples(ctx, "plug", "traffic", []store.Sample{{Key: "router", Counters: map[string]uint64{"rx": 10, "tx": 20}}}); err != nil {
		t.Fatal(err)
	}

	fromMs := testOffsetMs + testBootMs
	toMs := fromMs + 60*60*1000
	before, queryErr := dataStore.Query(ctx, "plug", "wan", store.QueryOptions{FromMs: fromMs, ToMs: toMs, StepMs: 60 * 1000})

	if queryErr != nil || len(before.Rows) != 1 {
		t.Fatalf("wan rows before layout update = %d, %v; want one", len(before.Rows), queryErr)
	}

	updated := testSeries()
	updated[0].Step = "5m"

	if err := service.ConfigurePlugin(ctx, "plug", updated, true); err != nil {
		t.Fatalf("ConfigurePlugin() layout update error = %v", err)
	}

	after, err := dataStore.Query(ctx, "plug", "wan", store.QueryOptions{FromMs: fromMs, ToMs: toMs, StepMs: 5 * 60 * 1000})
	if err != nil || len(after.Rows) != 0 {
		t.Fatalf("wan rows after layout update = %d, %v; want empty new layout", len(after.Rows), err)
	}

	other, err := dataStore.Query(ctx, "plug", "traffic", store.QueryOptions{FromMs: fromMs, ToMs: toMs, StepMs: 5 * 60 * 1000})
	if err != nil || len(other.Rows) != 1 {
		t.Fatalf("traffic rows after wan layout update = %d, %v; want retained row", len(other.Rows), err)
	}

	root := filepath.Dir(filepath.Dir(filepath.Dir(socketPath)))
	dataRoot := filepath.Join(root, "data", "history", "plug")

	wanDirectory := filepath.Join(dataRoot, "wan")

	if _, statErr := os.Stat(wanDirectory); statErr != nil {
		t.Fatalf("wan series directory after layout update: %v, want retained layouts", statErr)
	}

	if _, statErr := os.Stat(filepath.Join(dataRoot, "traffic")); statErr != nil {
		t.Fatalf("traffic series directory after wan layout update: %v", statErr)
	}

	if configureErr := service.ConfigurePlugin(ctx, "plug", testSeries(), true); configureErr != nil {
		t.Fatalf("restore old wan layout: %v", configureErr)
	}

	returned, err := dataStore.Query(ctx, "plug", "wan", store.QueryOptions{FromMs: fromMs, ToMs: toMs, StepMs: 60 * 1000})
	if err != nil || len(returned.Rows) != 1 || returned.Rows[0].Gauge[0].Last != 1 {
		t.Fatalf("wan rows after old layout returns = %+v, %v; want old value", returned.Rows, err)
	}
}

func historySocketClient(t *testing.T, socketPath string) *http.Client {
	t.Helper()

	transport := &http.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) {
		return net.Dial("unix", socketPath)
	}}

	t.Cleanup(transport.CloseIdleConnections)

	return &http.Client{Transport: transport}
}

func historyErrorCode(t *testing.T, response *http.Response) string {
	t.Helper()

	defer closeAPIResponseBody(t, response.Body)

	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}

	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatalf("decode history error response: %v", err)
	}

	return body.Error.Code
}

func TestHistoryHTTPGoldens(t *testing.T) {
	service, _, browserMux, _ := newAPIHarness(t, true)
	base := testOffsetMs + testBootMs

	if _, err := service.Store().EnqueueSamples(context.Background(), "plug", "wan", []store.Sample{{
		Values: map[string]float64{"up": 1, "rtt": 12.5},
	}}); err != nil {
		t.Fatal(err)
	}

	if _, err := service.Store().EnqueueSamples(context.Background(), "plug", "traffic", []store.Sample{
		{Key: "router", Counters: map[string]uint64{"rx": 100, "tx": 200}},
		{Key: "router", Counters: map[string]uint64{"rx": 130, "tx": 260}},
		// rx went down: its counter was reset. The flag is one per key and bucket, so tx carries it as well.
		{Key: "router", Counters: map[string]uint64{"rx": 10, "tx": 270}},
	}); err != nil {
		t.Fatal(err)
	}

	roundTripMs := 12.5

	if err := service.Store().EnqueueEvents(context.Background(), "plug", "outages", []store.Event{
		{Type: "down", Ago: 0},
		{Type: "up", Key: "wan0", Value: &roundTripMs, Ago: 30 * time.Second},
	}); err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name string
		path string
	}{
		{name: "query", path: fmt.Sprintf("/api/mndw/history/plug/series/wan?from=%d&to=%d&step=1m", base-base%60_000, base-base%60_000+120_000)},
		{name: "counter-query", path: fmt.Sprintf("/api/mndw/history/plug/series/traffic?from=%d&to=%d&step=5m&keys=router", base, base+600_000)},
		{name: "events", path: fmt.Sprintf("/api/mndw/history/plug/series/outages/events?from=%d&to=%d", base-60_000, base+60_000)},
		{name: "status", path: "/api/mndw/history/plug/status"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodGet, test.path, nil)
			response := httptest.NewRecorder()

			browserMux.ServeHTTP(response, request)

			if response.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200; body=%s", response.Code, response.Body.String())
			}

			actual := formatGolden(t, response.Body.Bytes())
			fixtureName := "history-" + test.name + ".json"
			contractPath := filepath.Join("..", "..", "..", "..", "..", "..", "contracts", "history", "fixtures", fixtureName)

			if *updateHistoryFixtures {
				if err := os.MkdirAll(filepath.Dir(contractPath), 0o755); err != nil {
					t.Fatal(err)
				}

				if err := os.WriteFile(contractPath, actual, 0o644); err != nil {
					t.Fatal(err)
				}

				return
			}

			generatedPath := filepath.Join("fixtures", fixtureName)
			want, err := os.ReadFile(generatedPath)
			if err != nil {
				t.Fatalf("read generated fixture %s: %v; run pnpm generate-contracts after -update", generatedPath, err)
			}

			if !bytes.Equal(actual, want) {
				t.Fatalf("golden mismatch for %s\n got: %s\nwant: %s", test.name, actual, want)
			}
		})
	}
}

func formatGolden(t *testing.T, data []byte) []byte {
	t.Helper()

	var output bytes.Buffer

	if err := json.Indent(&output, data, "", "  "); err != nil {
		t.Fatal(err)
	}

	output.WriteByte('\n')

	return output.Bytes()
}
