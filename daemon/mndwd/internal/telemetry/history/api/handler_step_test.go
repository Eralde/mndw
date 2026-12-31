package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/telemetry/history/agg"
	"mndwd/internal/telemetry/history/store"
)

const (
	minuteMs = int64(60_000)
	hourMs   = 60 * minuteMs
	dayMs    = 24 * hourMs
)

func TestFormatStepAutoMatchesSharedCases(t *testing.T) {
	data, err := os.ReadFile("fixtures/auto-step-cases.json")
	if err != nil {
		t.Fatalf("read shared auto-step cases: %v", err)
	}

	var fixture struct {
		Cases []struct {
			Name               string `json:"name"`
			SeriesStep         string `json:"seriesStep"`
			Keyed              bool   `json:"keyed"`
			MaxKeys            int    `json:"maxKeys"`
			FieldCount         int    `json:"fieldCount"`
			SelectedFieldCount int    `json:"selectedFieldCount"`
			SelectedKeyCount   int    `json:"selectedKeyCount"`
			NowMs              int64  `json:"nowMs"`
			FromMs             int64  `json:"fromMs"`
			ToMs               int64  `json:"toMs"`
			ExpectedStep       string `json:"expectedStep"`
			TooLarge           bool   `json:"tooLarge"`
		} `json:"cases"`
	}

	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatalf("decode shared auto-step cases: %v", err)
	}

	for _, test := range fixture.Cases {
		t.Run(test.Name, func(t *testing.T) {
			series := manifest.HistorySeries{
				ID: "series", Kind: manifest.HistoryKindGauge, Step: test.SeriesStep,
				Keyed: test.Keyed, MaxKeys: test.MaxKeys, Fields: make([]manifest.HistoryField, test.FieldCount),
			}
			fieldNames := make([]string, test.FieldCount)

			for index := range series.Fields {
				fieldNames[index] = fmt.Sprintf("field-%d", index)
				series.Fields[index].Name = fieldNames[index]
			}

			values := url.Values{
				"from": {strconv.FormatInt(test.FromMs, 10)},
				"to":   {strconv.FormatInt(test.ToMs, 10)},
				"step": {"auto"},
			}

			if test.SelectedFieldCount > 0 {
				values.Set("fields", strings.Join(fieldNames[:test.SelectedFieldCount], ","))
			}

			keys := make([]string, test.SelectedKeyCount)

			for index := range keys {
				keys[index] = fmt.Sprintf("key-%d", index)
			}

			if len(keys) > 0 {
				values.Set("keys", strings.Join(keys, ","))
			}

			options, _, _, step, parseErr := parseQuery(values, series, false, test.NowMs)

			if parseErr != nil {
				t.Fatalf("parse shared query: %v", parseErr)
			}

			got := stepName(step)

			if got != test.ExpectedStep {
				t.Fatalf("auto step = %s, want %s", got, test.ExpectedStep)
			}

			if test.SelectedFieldCount > 0 && len(options.Fields) != test.SelectedFieldCount {
				t.Fatalf("selected fields = %d, want %d", len(options.Fields), test.SelectedFieldCount)
			}

			dataStore, openErr := store.Open(store.Config{
				Dir: t.TempDir(), BootID: [16]byte{1}, BootNowMs: func() int64 { return test.NowMs },
				Series: []store.SeriesDeclaration{{PluginID: "plug", Series: series}},
			})

			if openErr != nil {
				t.Fatalf("open history store: %v", openErr)
			}

			defer func() { _ = dataStore.Close(context.Background()) }()

			result, queryErr := dataStore.Query(context.Background(), "plug", "series", options)

			if test.TooLarge {
				if !errors.Is(queryErr, store.ErrRangeTooLarge) {
					t.Fatalf("store Query() error = %v, want %v", queryErr, store.ErrRangeTooLarge)
				}

				return
			}

			if queryErr != nil {
				t.Fatalf("store Query() error = %v, want success", queryErr)
			}

			response, formatErr := formatQueryResponse(result, test.FromMs, test.ToMs, step, keys, series.Keyed)

			if formatErr != nil {
				t.Fatalf("format query response: %v", formatErr)
			}

			if response.Step != test.ExpectedStep {
				t.Fatalf("response step = %s, want %s", response.Step, test.ExpectedStep)
			}
		})
	}
}

func TestFormatStepExplicitStepIsNotChanged(t *testing.T) {
	series := manifest.HistorySeries{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: make([]manifest.HistoryField, 1)}

	if got := formatStep("1m", series, 0, 7*dayMs, 0, 7*dayMs); got != agg.Step1m {
		t.Fatalf("explicit 1m = %d ms; the retention rule is for auto only", got)
	}
}

func TestStoreAndResponseSizeChecksMatchKeyedQueryCases(t *testing.T) {
	nowMs := int64(1_800_000_600_000)
	wide := manifest.HistorySeries{
		ID: "wide", Kind: manifest.HistoryKindGauge, Step: "1m", Keyed: true, MaxKeys: 64,
		Fields: make([]manifest.HistoryField, 8),
	}
	traffic := manifest.HistorySeries{
		ID: "traffic", Kind: manifest.HistoryKindCounter, Step: "5m", Keyed: true, MaxKeys: 256,
		Fields: []manifest.HistoryField{{Name: "rx", Unit: "bytes"}, {Name: "tx", Unit: "bytes"}},
	}

	for index := range wide.Fields {
		wide.Fields[index] = manifest.HistoryField{Name: fmt.Sprintf("f%d", index)}
	}

	tests := []struct {
		name      string
		series    manifest.HistorySeries
		fromMs    int64
		toMs      int64
		step      string
		keys      []string
		activeKey bool
		tooLarge  bool
		wantKey   string
	}{
		{name: "wide 1m 12 hours", series: wide, fromMs: nowMs - 12*hourMs, toMs: nowMs, step: "1m", tooLarge: true},
		{name: "traffic 1h 100 days", series: traffic, fromMs: nowMs - 100*dayMs, toMs: nowMs, step: "1h", tooLarge: true},
		{name: "traffic 5m 7 days", series: traffic, fromMs: nowMs - 7*dayMs, toMs: nowMs, step: "5m", tooLarge: true},
		{name: "traffic 1h 100 days with one active key", series: traffic,
			fromMs: nowMs - 100*dayMs, toMs: nowMs, step: "1h", activeKey: true},
		{name: "unknown key returns empty buckets", series: traffic,
			fromMs: nowMs - dayMs, toMs: nowMs, step: "1h", keys: []string{"unknown"}, wantKey: "unknown"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			clockMs := nowMs
			offsetMs := int64(0)
			dataStore, openErr := store.Open(store.Config{
				Dir: t.TempDir(), BootID: [16]byte{1}, BootNowMs: func() int64 { return clockMs },
				ClockOffsetMs: &offsetMs, Series: []store.SeriesDeclaration{{PluginID: "plug", Series: test.series}},
			})

			if openErr != nil {
				t.Fatalf("open history store: %v", openErr)
			}

			defer func() { _ = dataStore.Close(context.Background()) }()

			if err := dataStore.SetClockAnchor(context.Background(), true, 0); err != nil {
				t.Fatalf("anchor history clock: %v", err)
			}

			if test.activeKey {
				clockMs = test.toMs - hourMs

				if _, err := dataStore.EnqueueSamples(context.Background(), "plug", test.series.ID, []store.Sample{{
					Key: "router", Counters: map[string]uint64{"rx": 1, "tx": 2},
				}}); err != nil {
					t.Fatalf("enqueue active key: %v", err)
				}

				clockMs = test.toMs
			}

			values := url.Values{
				"from": {strconv.FormatInt(test.fromMs, 10)},
				"to":   {strconv.FormatInt(test.toMs, 10)},
				"step": {test.step},
			}

			if len(test.keys) > 0 {
				values.Set("keys", strings.Join(test.keys, ","))
			}

			options, fromMs, toMs, step, parseErr := parseQuery(values, test.series, false, nowMs)

			if parseErr != nil {
				t.Fatalf("parse query: %v", parseErr)
			}

			result, queryErr := dataStore.Query(context.Background(), "plug", test.series.ID, options)

			if test.tooLarge {
				if !errors.Is(queryErr, store.ErrRangeTooLarge) {
					t.Fatalf("store Query() error = %v, want %v", queryErr, store.ErrRangeTooLarge)
				}

				return
			}

			if queryErr != nil {
				t.Fatalf("store Query() error = %v, want success", queryErr)
			}

			response, formatErr := formatQueryResponse(result, fromMs, toMs, step, options.Keys, test.series.Keyed)

			if formatErr != nil {
				t.Fatalf("format query response: %v", formatErr)
			}

			if response.Step != test.step {
				t.Fatalf("response step = %s, want %s", response.Step, test.step)
			}

			if test.wantKey != "" {
				if _, exists := response.Keys[test.wantKey]; !exists {
					t.Fatalf("response does not contain selected empty key %q", test.wantKey)
				}
			}
		})
	}
}

func TestStoreAndResponseExcludeRowsAtOrAfterTo(t *testing.T) {
	toMs := int64(1_800_000_600_000)
	clockMs := toMs
	offsetMs := int64(0)
	series := manifest.HistorySeries{
		ID: "wide", Kind: manifest.HistoryKindGauge, Step: "1m", Keyed: true, MaxKeys: 2,
		Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}},
	}
	dataStore, openErr := store.Open(store.Config{
		Dir: t.TempDir(), BootID: [16]byte{1}, BootNowMs: func() int64 { return clockMs },
		ClockOffsetMs: &offsetMs, Series: []store.SeriesDeclaration{{PluginID: "plug", Series: series}},
	})

	if openErr != nil {
		t.Fatalf("open history store: %v", openErr)
	}

	defer func() { _ = dataStore.Close(context.Background()) }()

	if err := dataStore.SetClockAnchor(context.Background(), true, 0); err != nil {
		t.Fatalf("anchor history clock: %v", err)
	}

	if _, err := dataStore.EnqueueSamples(context.Background(), "plug", "wide", []store.Sample{{
		Key: "future", Values: map[string]float64{"up": 1},
	}}); err != nil {
		t.Fatalf("enqueue row at to: %v", err)
	}

	values := url.Values{
		"from": {strconv.FormatInt(toMs-hourMs, 10)},
		"to":   {strconv.FormatInt(toMs, 10)},
		"step": {"1m"},
	}
	options, fromMs, parsedToMs, step, parseErr := parseQuery(values, series, false, toMs)

	if parseErr != nil {
		t.Fatalf("parse query: %v", parseErr)
	}

	result, queryErr := dataStore.Query(context.Background(), "plug", "wide", options)

	if queryErr != nil {
		t.Fatalf("store Query() error = %v", queryErr)
	}

	response, formatErr := formatQueryResponse(result, fromMs, parsedToMs, step, options.Keys, series.Keyed)

	if formatErr != nil {
		t.Fatalf("format query response: %v", formatErr)
	}

	if len(response.Keys) != 0 {
		t.Fatalf("response keys = %v, want none for a row at to", response.Keys)
	}
}

func TestBrowserQueryWithoutStepFollowsTheRetentionOfNow(t *testing.T) {
	service, _, browserMux, _ := newAPIHarness(t, true)
	now := testOffsetMs + testBootMs

	service.now = func() time.Time { return time.UnixMilli(now) }

	path := fmt.Sprintf("/api/mndw/history/plug/series/wan?from=%d&to=%d", now-7*dayMs, now)
	response := httptest.NewRecorder()

	browserMux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))

	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body.String())
	}

	var answer struct {
		Step string `json:"step"`
	}

	if err := json.Unmarshal(response.Body.Bytes(), &answer); err != nil || answer.Step != "5m" {
		t.Fatalf("step of 7 days of a 1 minute series = %q, %v; want 5m", answer.Step, err)
	}
}
