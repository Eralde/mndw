package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/telemetry/history/store"
)

func postGaugeSample(t *testing.T, mux *http.ServeMux, values string) *httptest.ResponseRecorder {
	t.Helper()

	response := httptest.NewRecorder()

	mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/v1/samples", strings.NewReader(
		`{"series":"wan","samples":[{"values":`+values+`}]}`,
	)))

	return response
}

func TestGaugeSampleNullIsNoValueAndAMissingFieldIsRefused(t *testing.T) {
	for _, test := range []struct {
		name   string
		values string
		want   int
		reason string
	}{
		{name: "null for one field", values: `{"up":0,"rtt":null}`, want: http.StatusNoContent},
		{name: "a field that is missing", values: `{"up":0}`, want: http.StatusBadRequest},
		{name: "every field null", values: `{"up":null,"rtt":null}`, want: http.StatusBadRequest, reason: "at least one"},
		{name: "above a 32 bit float", values: `{"up":1e39,"rtt":1}`, want: http.StatusBadRequest, reason: "32 bit"},
		{name: "below a 32 bit float", values: `{"up":-1e39,"rtt":1}`, want: http.StatusBadRequest, reason: "32 bit"},
		{name: "the largest 32 bit float", values: `{"up":3.4028234663852886e38,"rtt":1}`, want: http.StatusNoContent},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, socketMux, _, _ := newAPIHarness(t, true)
			response := postGaugeSample(t, socketMux, test.values)

			if response.Code != test.want {
				t.Fatalf("status = %d, want %d; body=%s", response.Code, test.want, response.Body.String())
			}

			if !strings.Contains(response.Body.String(), test.reason) {
				t.Fatalf("body = %s, want the reason %q", response.Body.String(), test.reason)
			}
		})
	}
}

func TestANullFieldReadsBackAsAnEmptyBucketWhileTheOtherFieldKeepsItsValue(t *testing.T) {
	service, socketMux, browserMux, socketPath := newAPIHarness(t, true)
	base := testOffsetMs + testBootMs

	if response := postGaugeSample(t, socketMux, `{"up":0,"rtt":null}`); response.Code != http.StatusNoContent {
		t.Fatalf("write status = %d: %s", response.Code, response.Body.String())
	}

	var answer struct {
		Keys map[string]map[string]struct {
			Avg   []*float64 `json:"avg"`
			Min   []*float64 `json:"min"`
			Max   []*float64 `json:"max"`
			Last  []*float64 `json:"last"`
			Count []*uint64  `json:"count"`
		} `json:"keys"`
	}

	query := fmt.Sprintf(
		"/api/mndw/history/plug/series/wan?from=%d&to=%d&step=1m", base-base%60_000, base-base%60_000+60_000,
	)
	assertNullOnlyBucket := func(stage string) {
		t.Helper()
		response := httptest.NewRecorder()

		browserMux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, query, nil))

		if response.Code != http.StatusOK {
			t.Fatalf("%s query status = %d: %s", stage, response.Code, response.Body.String())
		}

		if err := json.Unmarshal(response.Body.Bytes(), &answer); err != nil {
			t.Fatalf("%s answer %s: %v", stage, response.Body.String(), err)
		}

		up, rtt := answer.Keys[""]["up"], answer.Keys[""]["rtt"]

		if len(up.Avg) != 1 || up.Avg[0] == nil || *up.Avg[0] != 0 || up.Count[0] == nil || *up.Count[0] != 1 {
			t.Fatalf("%s up = %+v; want one sample of 0", stage, up)
		}

		if len(rtt.Avg) != 1 || rtt.Avg[0] != nil || rtt.Min[0] != nil || rtt.Max[0] != nil || rtt.Last[0] != nil ||
			rtt.Count[0] == nil || *rtt.Count[0] != 0 {
			t.Fatalf("%s rtt = %+v; want null stats and zero count", stage, rtt)
		}
	}

	assertNullOnlyBucket("before flush")

	dataStore, ok := service.Store().(*store.Store)
	if !ok {
		t.Fatal("history service store has unexpected type")
	}
	if err := dataStore.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	root := filepath.Dir(filepath.Dir(filepath.Dir(socketPath)))
	reopened, err := store.Open(store.Config{
		Dir: filepath.Join(root, "data"), BootID: [16]byte{1}, BootNowMs: func() int64 { return testBootMs },
		Series: service.Declarations(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := service.SetStore(context.Background(), reopened); err != nil {
		_ = reopened.Close(context.Background())
		t.Fatal(err)
	}
	if err := service.SetClockAnchor(context.Background(), true, testOffsetMs); err != nil {
		t.Fatal(err)
	}

	assertNullOnlyBucket("after flush")
}

func TestAnAnswerThatCannotBeEncodedIsA500NotAnEmptyOK(t *testing.T) {
	response := httptest.NewRecorder()

	writeJSONChecked(response, slog.New(slog.DiscardHandler), false, map[string]any{"value": math.NaN()})

	if response.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500; body=%q", response.Code, response.Body.String())
	}

	if finiteOrNil(math.NaN()) != nil || finiteOrNil(math.Inf(1)) != nil || finiteOrNil(1.5) != 1.5 {
		t.Fatal("finiteOrNil must turn NaN and infinity into null and keep numbers")
	}
}

func TestSeriesHaveALevelOfTheirOwnSoOneMayBeCalledStatus(t *testing.T) {
	service, _, browserMux, _ := newAPIHarness(t, true)
	series := append(testSeries(), manifest.HistorySeries{
		ID: "status", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}},
	})

	if err := service.ConfigurePlugin(t.Context(), "plug", series, true); err != nil {
		t.Fatal(err)
	}

	get := func(path string) *httptest.ResponseRecorder {
		response := httptest.NewRecorder()

		browserMux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))

		return response
	}
	base := testOffsetMs + testBootMs
	query := fmt.Sprintf("?from=%d&to=%d&step=1m", base, base+60_000)

	if response := get("/api/mndw/history/plug/series/status" + query); response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"kind":"gauge"`) {
		t.Fatalf("series status = %d %s; want its buckets", response.Code, response.Body.String())
	}

	if response := get("/api/mndw/history/plug/status"); response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"mainArea"`) {
		t.Fatalf("plugin status = %d %s; want the status of the store", response.Code, response.Body.String())
	}

	if response := get("/api/mndw/history/plug/wan" + query); response.Code != http.StatusNotFound && response.Code != http.StatusBadRequest {
		t.Fatalf("the old address of a series answers %d; want it gone", response.Code)
	}
}

func TestARangeThatIsTooLargeHasACodeOfItsOwn(t *testing.T) {
	_, socketMux, browserMux, _ := newAPIHarness(t, true)
	base := testOffsetMs + testBootMs

	for _, test := range []struct {
		name string
		path string
	}{
		{name: "buckets alone", path: fmt.Sprintf("/api/mndw/history/plug/series/wan?from=%d&to=%d&step=1m&fields=up", base-400*dayMs, base)},
		{name: "buckets times fields", path: fmt.Sprintf("/api/mndw/history/plug/series/wan?from=%d&to=%d&step=1m", base-80*dayMs, base)},
	} {
		t.Run(test.name, func(t *testing.T) {
			response := httptest.NewRecorder()

			browserMux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, test.path, nil))

			if response.Code != http.StatusBadRequest || historyErrorCode(t, response.Result()) != "HISTORY_RANGE_TOO_LARGE" {
				t.Fatalf("answer = %d %s; want 400 HISTORY_RANGE_TOO_LARGE", response.Code, response.Body.String())
			}

			socketPath := strings.TrimPrefix(test.path, "/api/mndw/history/plug/series")
			socketResponse := httptest.NewRecorder()

			socketMux.ServeHTTP(socketResponse, httptest.NewRequest(http.MethodGet, "/v1/series"+socketPath, nil))

			if socketResponse.Code != http.StatusBadRequest || historyErrorCode(t, socketResponse.Result()) != "limit" {
				t.Fatalf("socket answer = %d %s; want 400 limit", socketResponse.Code, socketResponse.Body.String())
			}
		})
	}

	response := httptest.NewRecorder()

	browserMux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/mndw/history/plug/series/wan?from=1&to=2&step=1m&fields=nope", nil))

	if code := historyErrorCode(t, response.Result()); code != "BAD_REQUEST" {
		t.Fatalf("an undeclared field answers %q; want BAD_REQUEST, not the range code", code)
	}
}

func TestKeysTimesBucketsTimesFieldsOverTheLimitIsTheRangeError(t *testing.T) {
	rows := make([]store.ReadRow, 0, 30)

	for index := range 30 {
		rows = append(rows, store.ReadRow{Key: fmt.Sprintf("k%d", index), TimeMs: 0})
	}

	result := store.QueryResult{Kind: "gauge", Fields: []string{"a", "b"}, Rows: rows}

	// 4000 buckets of one minute: within the limit for one key and two fields, not for 30 keys.
	if _, err := formatQueryResponse(result, 0, 4000*60_000, 60_000, nil, true); !errors.Is(err, errRangeTooLarge) {
		t.Fatalf("30 keys of 4000 buckets x 2 fields: err = %v, want the range error", err)
	}

	if _, err := formatQueryResponse(result, 0, 4000*60_000, 60_000, nil, true); queryErrorCode(err) != "HISTORY_RANGE_TOO_LARGE" {
		t.Fatalf("the range error has the code %q", queryErrorCode(err))
	}

	if queryErrorCode(errors.New("query step is invalid")) != "BAD_REQUEST" {
		t.Fatal("any other failure of an answer stays a BAD_REQUEST")
	}

	if _, err := formatQueryResponse(store.QueryResult{Kind: "gauge", Fields: []string{"a", "b"}, Rows: rows[:1]}, 0, 4000*60_000, 60_000, nil, true); err != nil {
		t.Fatalf("one key of the same range: err = %v", err)
	}
}
