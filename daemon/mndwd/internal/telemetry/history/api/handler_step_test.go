package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/telemetry/history/agg"
)

const (
	minuteMs = int64(60_000)
	hourMs   = 60 * minuteMs
	dayMs    = 24 * hourMs
)

func TestFormatStepAutoRespectsLimitAndRetention(t *testing.T) {
	now := int64(1_800_000_000_000)
	gauge := manifest.HistorySeries{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: make([]manifest.HistoryField, 2)}
	counter := manifest.HistorySeries{
		ID: "traffic", Kind: manifest.HistoryKindCounter, Step: "5m", Keyed: true, MaxKeys: 256, Fields: make([]manifest.HistoryField, 2),
	}

	for _, test := range []struct {
		name   string
		series manifest.HistorySeries
		from   int64 // how long ago
		span   int64 // the length of the range
		keys   int
		want   int64
	}{
		{name: "an hour of a 1 minute series is 1m", series: gauge, from: hourMs, span: hourMs, want: agg.Step1m},
		{name: "7 days of a 1 minute series is 5m: 1m rows are kept 2 days", series: gauge, from: 7 * dayMs, span: 7 * dayMs, want: agg.Step5m},
		{name: "60 days of a 5 minute series is 1h: 5m rows are kept 35 days", series: counter, from: 60 * dayMs, span: 5 * dayMs, keys: 1, want: agg.Step1h},
		{name: "a range far in the past, from reaches back, wins over its length", series: gauge, from: 3 * dayMs, span: hourMs, want: agg.Step5m},
		{name: "nothing is kept that long: the longest kept that fits", series: gauge, from: 400 * dayMs, span: 10 * dayMs, want: agg.Step1h},
		{name: "the limit of values still holds: 30 days of 256 keys is not 5m", series: counter, from: 30 * dayMs, span: 30 * dayMs, want: step1d},
		{name: "a 5 minute series never gets 1m", series: counter, from: hourMs, span: hourMs, keys: 1, want: agg.Step5m},
	} {
		t.Run(test.name, func(t *testing.T) {
			fromMs := now - test.from
			toMs := fromMs + test.span

			if got := formatStep("auto", test.series, fromMs, toMs, test.keys, now); got != test.want {
				t.Fatalf("auto step = %d ms, want %d ms", got, test.want)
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

func TestFormatStepAutoKeepsSlackAtTheBorderAndNeverTrustsAClockBehindTheRange(t *testing.T) {
	now := int64(1_800_000_000_000)
	gauge := manifest.HistorySeries{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: make([]manifest.HistoryField, 1)}
	twoDays := 2 * dayMs

	for _, test := range []struct {
		name string
		now  int64
		from int64
		to   int64
		want int64
	}{
		{name: "a page asking for the last 2 days a moment ago", now: now, from: now - twoDays - 5*minuteMs, to: now, want: agg.Step1m},
		{name: "past the slack the rows are gone", now: now, from: now - twoDays - 15*minuteMs, to: now, want: agg.Step5m},
		{name: "a clock in 1970 does not keep everything", now: 0, from: now - 7*dayMs, to: now, want: agg.Step5m},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := formatStep("auto", gauge, test.from, test.to, 0, test.now); got != test.want {
				t.Fatalf("auto step = %d ms, want %d ms", got, test.want)
			}
		})
	}
}
