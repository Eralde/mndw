package store

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/telemetry/history/agg"
	"mndwd/internal/telemetry/history/segment"
)

type fakeTicker struct {
	channel chan time.Time
}

func (t *fakeTicker) C() <-chan time.Time {
	return t.channel
}

func (t *fakeTicker) Stop() {}

type fakeBootClock struct {
	ms atomic.Int64
}

func (c *fakeBootClock) Now() int64 {
	return c.ms.Load()
}

func (c *fakeBootClock) Set(ms int64) {
	c.ms.Store(ms)
}

func gaugeDeclaration(pluginID string) SeriesDeclaration {
	return SeriesDeclaration{
		PluginID: pluginID,
		Series: manifest.HistorySeries{
			ID:   "health",
			Kind: manifest.HistoryKindGauge,
			Step: "1m",
			Fields: []manifest.HistoryField{
				{Name: "up", Unit: "ratio"},
				{Name: "rtt", Unit: "ms"},
			},
		},
	}
}

func noUnitGaugeDeclaration(pluginID string) SeriesDeclaration {
	return SeriesDeclaration{
		PluginID: pluginID,
		Series: manifest.HistorySeries{
			ID: "health", Kind: manifest.HistoryKindGauge, Step: "1m",
			Fields: []manifest.HistoryField{{Name: "up"}},
		},
	}
}

func counterDeclaration(keyed bool) SeriesDeclaration {
	maxKeys := 0

	if keyed {
		maxKeys = 3
	}

	return SeriesDeclaration{
		PluginID: "probe",
		Series: manifest.HistorySeries{
			ID:      "traffic",
			Kind:    manifest.HistoryKindCounter,
			Step:    "5m",
			Keyed:   keyed,
			MaxKeys: maxKeys,
			Fields: []manifest.HistoryField{
				{Name: "rx", Unit: "bytes"},
				{Name: "tx", Unit: "bytes"},
			},
		},
	}
}

func eventDeclaration(pluginID string) SeriesDeclaration {
	return SeriesDeclaration{
		PluginID: pluginID,
		Series: manifest.HistorySeries{
			ID:    "outages",
			Kind:  manifest.HistoryKindEvent,
			Types: []string{"down", "up"},
		},
	}
}

func testConfig(t *testing.T, clock *fakeBootClock, offset *int64, declarations ...SeriesDeclaration) Config {
	t.Helper()

	return Config{
		Dir:           t.TempDir(),
		BootID:        [16]byte{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16},
		BootNowMs:     clock.Now,
		Series:        declarations,
		ClockOffsetMs: offset,
		StatFreeBytes: func(string) (uint64, error) {
			return 1 << 30, nil
		},
		NewTicker: func(time.Duration) Ticker {
			return &fakeTicker{channel: make(chan time.Time)}
		},
	}
}

func declarationLayoutID(t testing.TB, declaration SeriesDeclaration) string {
	t.Helper()

	series, err := newSeriesState(declaration, UnanchoredCellBudget)
	if err != nil {
		t.Fatalf("create test series state: %v", err)
	}

	return series.layoutID
}

func testGaugeLayoutID(t testing.TB, pluginID, seriesID string, keyed bool) string {
	t.Helper()

	declaration := gaugeDeclaration(pluginID)
	declaration.Series.ID = seriesID
	declaration.Series.Keyed = keyed
	declaration.Series.MaxKeys = 3

	return declarationLayoutID(t, declaration)
}

func TestHistoryLayoutIDUsesOrderedLayoutAndIgnoresMaxKeys(t *testing.T) {
	base := gaugeDeclaration("probe")
	baseID := declarationLayoutID(t, base)
	changedMaxKeys := base
	changedMaxKeys.Series.MaxKeys = 128

	if declarationLayoutID(t, changedMaxKeys) != baseID {
		t.Fatal("maxKeys changed the layout ID")
	}

	variants := []SeriesDeclaration{
		func() SeriesDeclaration {
			value := base
			value.Series.Keyed = true

			return value
		}(),
		func() SeriesDeclaration {
			value := base
			value.Series.Step = "5m"

			return value
		}(),
		func() SeriesDeclaration {
			value := base
			value.Series.Fields = []manifest.HistoryField{base.Series.Fields[1], base.Series.Fields[0]}

			return value
		}(),
		func() SeriesDeclaration {
			value := base
			value.Series.Fields = append([]manifest.HistoryField(nil), base.Series.Fields...)
			value.Series.Fields[0].Unit = "bytes"

			return value
		}(),
	}

	for index, variant := range variants {
		if variantID := declarationLayoutID(t, variant); variantID == baseID {
			t.Errorf("layout variant %d kept ID %q", index, variantID)
		}
	}

	events := eventDeclaration("probe")
	reversedEvents := events
	reversedEvents.Series.Types = []string{"up", "down"}

	if declarationLayoutID(t, reversedEvents) == declarationLayoutID(t, events) {
		t.Fatal("event type order did not change the layout ID")
	}
}

func openTestStore(t *testing.T, config Config) *Store {
	t.Helper()

	store, err := Open(config)
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}

	t.Cleanup(func() {
		_ = store.Close(context.Background())
	})

	return store
}

func enqueueSamples(store *Store, pluginID, seriesID string, samples []Sample) error {
	_, err := store.EnqueueSamples(context.Background(), pluginID, seriesID, samples)

	return err
}

func TestFlushBatchingAndEventDeadline(t *testing.T) {
	const nowMs int64 = 1_800_000_000_000
	clock := &fakeBootClock{}

	clock.Set(nowMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, gaugeDeclaration("probe"), eventDeclaration("probe"))
	store := openTestStore(t, config)

	sampleErr := enqueueSamples(store, "probe", "health", []Sample{
		{Values: map[string]float64{"up": 1, "rtt": 10}},
		{Values: map[string]float64{"up": 1, "rtt": 20}},
	})

	if sampleErr != nil {
		t.Fatalf("EnqueueSamples() error = %v", sampleErr)
	}

	if err := store.EnqueueEvents(context.Background(), "probe", "outages", []Event{{Type: "down"}}); err != nil {
		t.Fatalf("EnqueueEvents() error = %v", err)
	}

	clock.Set(nowMs + 9_000)

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("Status() before sample flush error = %v", err)
	}

	eventPath := filepath.Join(config.Dir, "history", "probe", "outages", declarationLayoutID(t, eventDeclaration("probe")), "ev", "202701.seg")

	if _, err := os.Stat(eventPath); err != nil {
		t.Fatalf("event segment missing at 9 seconds: %v", err)
	}

	if _, err := os.Stat(filepath.Join(config.Dir, "history", "probe", "health", testGaugeLayoutID(t, "probe", "health", false), "t0")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("sample tier directory exists before 15-minute flush: %v", err)
	}

	clock.Set(nowMs + 15*60*1000)

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("Status() at sample flush error = %v", err)
	}

	result, err := store.Query(context.Background(), "probe", "health", QueryOptions{FromMs: nowMs, ToMs: nowMs + agg.Step1m, StepMs: agg.Step1m})
	if err != nil {
		t.Fatalf("Query() error = %v", err)
	}

	if len(result.Rows) != 1 || result.Rows[0].Gauge[1].Average != 15 || result.Rows[0].Gauge[1].Count != 2 {
		t.Fatalf("flushed gauge rows = %+v, want one two-sample average row", result.Rows)
	}

	events, err := store.Query(context.Background(), "probe", "outages", QueryOptions{FromMs: nowMs - 1, ToMs: nowMs + agg.Step1m})
	if err != nil {
		t.Fatalf("event Query() error = %v", err)
	}

	if len(events.Events) != 1 || events.Events[0].Type != "down" {
		t.Fatalf("events = %+v, want the queued down event", events.Events)
	}
}

func TestEmptyUnitRoundTripsAndUnwritableSeriesDoesNotTakeStoreDown(t *testing.T) {
	const baseMs int64 = 1_800_000_000_000
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, noUnitGaugeDeclaration("bad"), noUnitGaugeDeclaration("good"))
	config.segments = rejectSeriesFactory{inner: osSegmentFactory{}, pluginID: "bad"}
	store := openTestStore(t, config)

	for _, pluginID := range []string{"bad", "good"} {
		if err := enqueueSamples(store, pluginID, "health", []Sample{{Values: map[string]float64{"up": 1}}}); err != nil {
			t.Fatalf("EnqueueSamples(%s) error = %v", pluginID, err)
		}
	}

	if _, err := store.call(context.Background(), func(state *storeState) (any, error) {
		return nil, state.flushSamples()
	}); err != nil {
		t.Fatalf("flushSamples() error = %v", err)
	}

	status, err := store.Status(context.Background())
	if err != nil {
		t.Fatalf("Status() error = %v", err)
	}

	if status.Down || status.Dropped.Samples != 1 {
		t.Fatalf("status after unwritable series = %+v, want available with one dropped sample", status)
	}

	if err := store.Close(context.Background()); err != nil {
		t.Fatalf("Close() error = %v", err)
	}

	store = openTestStore(t, config)
	result, err := store.Query(context.Background(), "good", "health", QueryOptions{
		FromMs: baseMs, ToMs: baseMs + agg.Step1m, StepMs: agg.Step1m,
	})
	if err != nil {
		t.Fatalf("Query(good) after reopen error = %v", err)
	}

	if len(result.Rows) != 1 || result.Rows[0].Gauge[0].Average != 1 {
		t.Fatalf("rows after reopen = %+v, want the good plugin's sample", result.Rows)
	}
}

func TestClockAnchorMovesBufferedSamplesAndPendingEvents(t *testing.T) {
	const bootMs int64 = 123_456
	const offsetMs int64 = 1_700_000_000_000
	clock := &fakeBootClock{}

	clock.Set(bootMs)

	config := testConfig(t, clock, nil, gaugeDeclaration("probe"), eventDeclaration("probe"))
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 42}}}); err != nil {
		t.Fatalf("EnqueueSamples() error = %v", err)
	}

	if err := store.EnqueueEvents(context.Background(), "probe", "outages", []Event{{Type: "down", Ago: 15 * time.Second}}); err != nil {
		t.Fatalf("EnqueueEvents() error = %v", err)
	}

	clock.Set(bootMs + 9_000)

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("Status() event queue error = %v", err)
	}

	pendingDirectory := filepath.Join(config.Dir, "history", "probe", "outages", "pending-events")

	if _, err := os.Stat(pendingDirectory); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("pre-anchor event queue created pending-event files: %v", err)
	}

	if err := store.SetClockAnchor(context.Background(), true, offsetMs); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	sampleStart := agg.BucketStart(bootMs+offsetMs, agg.Step1m)
	result, err := store.Query(context.Background(), "probe", "health", QueryOptions{FromMs: sampleStart, ToMs: sampleStart + agg.Step1m, StepMs: agg.Step1m})
	if err != nil {
		t.Fatalf("sample Query() error = %v", err)
	}

	if len(result.Rows) != 1 || result.Rows[0].Gauge[1].Average != 42 {
		t.Fatalf("anchored sample rows = %+v", result.Rows)
	}

	eventTime := bootMs - 15_000 + offsetMs
	events, err := store.Query(context.Background(), "probe", "outages", QueryOptions{FromMs: eventTime - 1, ToMs: eventTime + 1})
	if err != nil {
		t.Fatalf("event Query() error = %v", err)
	}

	if len(events.Events) != 1 || events.Events[0].TimeMs != eventTime {
		t.Fatalf("anchored events = %+v, want event time %d", events.Events, eventTime)
	}
}

func TestOpenDeletesLegacyPendingEventFilesWithoutReading(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(100_000)

	config := testConfig(t, clock, nil, eventDeclaration("probe"))
	factory := &faultFactory{inner: osSegmentFactory{}, failOpenMatch: "pending-events"}

	factory.failOpenOnce.Store(true)

	config.segments = factory

	legacyPath := filepath.Join(config.Dir, "history", "probe", "outages", "pending-events", "old-boot.seg")

	if err := os.MkdirAll(filepath.Dir(legacyPath), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(legacyPath, []byte("not a segment"), 0o600); err != nil {
		t.Fatal(err)
	}

	store := openTestStore(t, config)
	status, err := store.Status(context.Background())
	if err != nil {
		t.Fatalf("Status() error = %v", err)
	}

	if status.Dropped.Unplaced != 1 {
		t.Fatalf("Dropped.Unplaced = %d, want one deleted legacy file", status.Dropped.Unplaced)
	}

	if !factory.failOpenOnce.Load() {
		t.Fatal("Open read a legacy pending-event file")
	}

	if _, err := os.Stat(legacyPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("legacy pending-event file remains: %v", err)
	}

	if _, err := os.Stat(filepath.Dir(legacyPath)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("empty pending-event directory remains: %v", err)
	}
}

func TestPreAnchorEventsShareStoreWideBudget(t *testing.T) {
	const bootMs int64 = 100_000
	clock := &fakeBootClock{}

	clock.Set(bootMs)

	config := testConfig(t, clock, nil, eventDeclaration("probe"), eventDeclaration("other"))
	store := openTestStore(t, config)

	firstSeriesEvents := make([]Event, MaxEventsPerSeries-1)

	for index := range firstSeriesEvents {
		firstSeriesEvents[index] = Event{Type: "down"}
	}

	if err := store.EnqueueEvents(context.Background(), "probe", "outages", firstSeriesEvents); err != nil {
		t.Fatalf("EnqueueEvents(probe) error = %v", err)
	}

	if err := store.EnqueueEvents(context.Background(), "other", "outages", []Event{{Type: "down"}, {Type: "up"}}); err != nil {
		t.Fatalf("EnqueueEvents(other) error = %v", err)
	}

	status, err := store.Status(context.Background())
	if err != nil {
		t.Fatalf("Status() error = %v", err)
	}

	if status.Dropped.Events != 1 {
		t.Fatalf("Dropped.Events = %d, want one event refused by the shared budget", status.Dropped.Events)
	}

	value, err := store.call(context.Background(), func(state *storeState) (any, error) {
		queuedBySeries := make(map[string]int)

		for _, event := range state.pendingEvents {
			key := seriesKey(event.series.pluginID, event.series.id)
			queuedBySeries[key]++
		}

		return queuedBySeries, nil
	})
	if err != nil {
		t.Fatalf("pending event count error = %v", err)
	}

	queuedBySeries, ok := value.(map[string]int)

	if !ok {
		t.Fatalf("pending event counts type = %T, want map[string]int", value)
	}

	if queuedBySeries[seriesKey("probe", "outages")] != MaxEventsPerSeries-1 || queuedBySeries[seriesKey("other", "outages")] != 1 {
		t.Fatalf("pending events by series = %v, want %d + 1 from shared budget", queuedBySeries, MaxEventsPerSeries-1)
	}
}

func TestProbeRevPreAnchorFreeSpacePressure(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(100_000)

	config := testConfig(t, clock, nil, gaugeDeclaration("probe"))
	old := seedGaugeSegment(t, config.Dir, "probe", "health", agg.Tier1, time.Date(2027, time.January, 1, 0, 0, 0, 0, time.UTC).UnixMilli())
	config.StatFreeBytes = func(string) (uint64, error) {
		if _, err := os.Stat(old); err == nil {
			return 1 << 20, nil
		}

		return 1 << 30, nil
	}
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 1}}}); err != nil {
		t.Fatalf("pre-anchor sample under free-space pressure error = %v", err)
	}

	status, err := store.Status(context.Background())
	if err != nil {
		t.Fatalf("Status() error = %v", err)
	}

	if status.Full || status.Dropped.Samples != 0 {
		t.Fatalf("pre-anchor pressure status = full %v, dropped %+v", status.Full, status.Dropped)
	}
}

func TestQueryUnflushedEventsAreSeriesScoped(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(100_000)

	other := SeriesDeclaration{
		PluginID: "other",
		Series: manifest.HistorySeries{
			ID:    "events",
			Kind:  manifest.HistoryKindEvent,
			Types: []string{"a", "b", "c"},
		},
	}
	offset := int64(0)
	store := openTestStore(t, testConfig(t, clock, &offset, eventDeclaration("probe"), other))

	if err := store.EnqueueEvents(context.Background(), "other", "events", []Event{{Type: "c", Key: "secret"}}); err != nil {
		t.Fatalf("EnqueueEvents(other) error = %v", err)
	}

	result, err := store.Query(context.Background(), "probe", "outages", QueryOptions{FromMs: 0, ToMs: 200_000})
	if err != nil {
		t.Fatalf("Query(probe) error = %v", err)
	}

	if len(result.Events) != 0 {
		t.Fatalf("probe events = %+v, want no events from other series", result.Events)
	}

	result, err = store.Query(context.Background(), "other", "events", QueryOptions{FromMs: 0, ToMs: 200_000})
	if err != nil {
		t.Fatalf("Query(other) error = %v", err)
	}

	if len(result.Events) != 1 || result.Events[0].Type != "c" || result.Events[0].Key != "secret" {
		t.Fatalf("other events = %+v, want its unflushed event", result.Events)
	}
}

func TestQueryRejectsOverCapBeforeReadingSegments(t *testing.T) {
	const nowMs int64 = 1_800_000_000_000
	clock := &fakeBootClock{}

	clock.Set(nowMs)

	offset := int64(0)
	declaration := gaugeDeclaration("probe")
	declaration.Series.Keyed = true
	declaration.Series.MaxKeys = 100
	config := testConfig(t, clock, &offset, declaration)
	factory := &faultFactory{inner: osSegmentFactory{}}
	config.segments = factory
	store := openTestStore(t, config)

	seedKeyedGaugeSegment(t, config.Dir, "probe", "health", nowMs, "client-000")

	openedBefore := factory.openCount.Load()

	keys := make([]string, 10)

	for index := range keys {
		keys[index] = fmt.Sprintf("client-%03d", index)
	}

	_, err := store.Query(context.Background(), "probe", "health", QueryOptions{
		FromMs: nowMs - int64(35*24*time.Hour/time.Millisecond),
		ToMs:   nowMs,
		StepMs: agg.Step5m,
		Keys:   keys,
	})
	if !errors.Is(err, ErrRangeTooLarge) {
		t.Fatalf("Query() error = %v, want ErrRangeTooLarge", err)
	}

	if openedAfter := factory.openCount.Load(); openedAfter != openedBefore {
		t.Fatalf("query opened %d segments before rejecting over-cap range", openedAfter-openedBefore)
	}
}

func TestLastUsesNewestBucketBeforeAndAfterFlush(t *testing.T) {
	clock := &fakeBootClock{}
	baseMs := agg.BucketStart(1_800_000_000_000, agg.Step5m)

	clock.Set(baseMs)

	offset := int64(0)
	store := openTestStore(t, testConfig(t, clock, &offset, gaugeDeclaration("probe")))

	for minute := int64(0); minute < 5; minute++ {
		clock.Set(baseMs + minute*agg.Step1m)

		if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": float64(minute + 1), "rtt": 0}}}); err != nil {
			t.Fatalf("EnqueueSamples(minute %d) error = %v", minute, err)
		}
	}

	clock.Set(baseMs + agg.Step5m)

	query := func(stage string) {
		t.Helper()

		for attempt := 0; attempt < 80; attempt++ {
			result, err := store.Query(context.Background(), "probe", "health", QueryOptions{
				FromMs: baseMs, ToMs: baseMs + agg.Step5m, StepMs: agg.Step5m, Fields: []string{"up"},
			})
			if err != nil || len(result.Rows) != 1 || result.Rows[0].Gauge[0].Last != 5 {
				t.Fatalf("%s query %d = %+v, %v; want latest value 5", stage, attempt+1, result.Rows, err)
			}
		}
	}

	query("before flush")

	if _, err := store.call(context.Background(), func(state *storeState) (any, error) {
		return nil, state.flushSamples()
	}); err != nil {
		t.Fatalf("flushSamples() error = %v", err)
	}

	query("after flush")
}

func TestLastUsesNewestSegmentTimeWithOutOfOrderRowsAndNull(t *testing.T) {
	baseMs := agg.BucketStart(1_800_000_000_000, agg.Step5m)
	clock := &fakeBootClock{}

	clock.Set(baseMs + agg.Step5m)

	offset := int64(0)
	config := testConfig(t, clock, &offset, gaugeDeclaration("probe"))
	segmentStartMs := segmentStart(agg.Tier0, baseMs)
	rows := []segment.Row{
		{
			Seconds: uint32((baseMs + 2*agg.Step1m - segmentStartMs) / 1000),
			Gauge:   []segment.GaugeValue{{Average: 3, Minimum: 3, Maximum: 3, Last: 3, Count: 1}, {Average: 2, Minimum: 2, Maximum: 2, Last: 2, Count: 1}},
		},
		{
			Seconds: uint32((baseMs - segmentStartMs) / 1000),
			Gauge:   []segment.GaugeValue{{Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}, {Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}},
		},
		{
			Seconds: uint32((baseMs + 3*agg.Step1m - segmentStartMs) / 1000),
			Gauge:   []segment.GaugeValue{{}, {Average: 3, Minimum: 3, Maximum: 3, Last: 3, Count: 1}},
		},
	}

	writeGaugeTestSegment(t, config.Dir, "probe", "health", declarationLayoutID(t, gaugeDeclaration("probe")), agg.Tier0, segmentStartMs,
		[]segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}},
		segment.Block{Rows: rows},
	)

	store := openTestStore(t, config)

	result, err := store.Query(context.Background(), "probe", "health", QueryOptions{
		FromMs: baseMs, ToMs: baseMs + agg.Step5m, StepMs: agg.Step5m, Fields: []string{"up", "rtt"},
	})
	if err != nil {
		t.Fatalf("Query() error = %v", err)
	}

	if len(result.Rows) != 1 || result.Rows[0].Gauge[0].Last != 3 || result.Rows[0].Gauge[0].Count != 2 ||
		result.Rows[0].Gauge[1].Last != 3 || result.Rows[0].Gauge[1].Count != 3 {
		t.Fatalf("Query() rows = %+v, want up last 3/count 2 and rtt last 3/count 3", result.Rows)
	}
}

func TestLastSameBucketLaterSegmentAndPendingPartsWin(t *testing.T) {
	baseMs := agg.BucketStart(1_800_000_000_000, agg.Step1m)
	clock := &fakeBootClock{}

	clock.Set(baseMs + 30_000)

	offset := int64(0)
	config := testConfig(t, clock, &offset, gaugeDeclaration("probe"))
	segmentStartMs := segmentStart(agg.Tier0, baseMs)

	writeGaugeTestSegment(t, config.Dir, "probe", "health", declarationLayoutID(t, gaugeDeclaration("probe")), agg.Tier0, segmentStartMs,
		[]segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}},
		segment.Block{Rows: []segment.Row{{
			Seconds: uint32((baseMs - segmentStartMs) / 1000),
			Gauge:   []segment.GaugeValue{{Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}, {Average: 0, Minimum: 0, Maximum: 0, Last: 0, Count: 1}},
		}}},
		segment.Block{Rows: []segment.Row{{
			Seconds: uint32((baseMs - segmentStartMs) / 1000),
			Gauge:   []segment.GaugeValue{{Average: 2, Minimum: 2, Maximum: 2, Last: 2, Count: 1}, {Average: 0, Minimum: 0, Maximum: 0, Last: 0, Count: 1}},
		}}},
	)

	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 3, "rtt": 0}}}); err != nil {
		t.Fatalf("EnqueueSamples() error = %v", err)
	}

	result, err := store.Query(context.Background(), "probe", "health", QueryOptions{
		FromMs: baseMs, ToMs: baseMs + agg.Step1m, StepMs: agg.Step1m, Fields: []string{"up"},
	})
	if err != nil {
		t.Fatalf("Query() error = %v", err)
	}

	if len(result.Rows) != 1 || result.Rows[0].Gauge[0].Last != 3 || result.Rows[0].Gauge[0].Count != 3 {
		t.Fatalf("Query() rows = %+v, want later pending part last 3 and count 3", result.Rows)
	}
}

func TestQueryStreamsOnlySelectedKeyRows(t *testing.T) {
	const rowCount = 50_000
	series := &seriesState{kind: agg.KindGauge}
	selected := 0
	merged := make(map[readRowKey]*ReadRow)
	sharedGauge := []segment.GaugeValue{{Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}}
	walk := func(visit func(diskRow) error) error {
		for index := 0; index < rowCount; index++ {
			key := fmt.Sprintf("other-%d", index%64)

			if index == rowCount/2 {
				key = "wanted"
				sharedGauge[0] = segment.GaugeValue{Average: 73, Minimum: 73, Maximum: 73, Last: 73, Count: 1}
			}

			if err := visit(diskRow{
				timeMs: int64(index) * agg.Step1m,
				key:    key,
				row:    segment.Row{Gauge: sharedGauge},
			}); err != nil {
				return err
			}

			sharedGauge[0] = segment.GaugeValue{}
		}

		return nil
	}
	err := mergeSelectedRows(series, agg.Step1m, []string{"wanted"}, []int{0}, walk, func(row ReadRow) error {
		selected++

		mergeReadRow(merged, row, agg.KindGauge)

		return nil
	})
	if err != nil {
		t.Fatalf("mergeSelectedRows() error = %v", err)
	}

	if selected != 1 || len(merged) != 1 {
		t.Fatalf("merged %d selected rows into %d buckets, want one", selected, len(merged))
	}

	for _, row := range merged {
		if row.Gauge[0].Last != 73 {
			t.Fatalf("selected key row = %+v, want the streamed value 73", row.Gauge[0])
		}
	}
}

func TestTierAlignmentGuardRejectsMisalignedRows(t *testing.T) {
	start := segmentStart(agg.Tier0, 1_800_000_000_000)

	if _, err := rowSeconds(agg.Tier0, start, start+30_000); err == nil {
		t.Fatal("rowSeconds accepted a half-minute row")
	}

	if _, err := rowSeconds(agg.Tier0, start, start+agg.Step1m); err != nil {
		t.Fatalf("rowSeconds rejected an aligned row: %v", err)
	}

	monthStart := time.Date(2027, time.January, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	if err := (&storeState{}).validateEventRows(monthStart, []segment.Row{{Event: &segment.Event{TimeMS: nextMonth(monthStart)}}}); err == nil {
		t.Fatal("validateEventRows accepted an event outside its month segment")
	}
}

func TestMaxKeysCountsKeysBeforeClockAnchor(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(100_000)

	config := testConfig(t, clock, nil, counterDeclaration(true))
	store := openTestStore(t, config)

	result, enqueueErr := store.EnqueueSamples(context.Background(), "probe", "traffic", []Sample{
		{Key: "a", Counters: map[string]uint64{"rx": 10, "tx": 20}},
		{Key: "b", Counters: map[string]uint64{"rx": 10, "tx": 20}},
	})

	if enqueueErr != nil || result.DroppedKeys != 0 {
		t.Fatalf("EnqueueSamples(first keys) = %+v, %v, want no refused keys", result, enqueueErr)
	}

	result, enqueueErr = store.EnqueueSamples(context.Background(), "probe", "traffic", []Sample{
		{Key: "a", Counters: map[string]uint64{"rx": 20, "tx": 40}},
		{Key: "b", Counters: map[string]uint64{"rx": 20, "tx": 40}},
		{Key: "c", Counters: map[string]uint64{"rx": 10, "tx": 20}},
		{Key: "d", Counters: map[string]uint64{"rx": 10, "tx": 20}},
	})

	if enqueueErr != nil || result.DroppedKeys != 1 {
		t.Fatalf("EnqueueSamples(mixed keys) = %+v, %v, want one refused key and no error", result, enqueueErr)
	}

	status, statusErr := store.Status(context.Background())

	if statusErr != nil {
		t.Fatalf("Status() error = %v", statusErr)
	}

	if status.Dropped.Keys != 1 || status.Dropped.Samples != 0 {
		t.Fatalf("dropped = %+v, want one dropped key and no sample drop", status.Dropped)
	}

	clock.Set(100_000 + keyActiveFor.Milliseconds()*20)

	result, enqueueErr = store.EnqueueSamples(context.Background(), "probe", "traffic", []Sample{
		{Key: "a", Counters: map[string]uint64{"rx": 30, "tx": 60}},
		{Key: "e", Counters: map[string]uint64{"rx": 10, "tx": 20}},
	})

	if enqueueErr != nil || result.DroppedKeys != 1 {
		t.Fatalf("EnqueueSamples(after boot-buffer age) = %+v, %v, want idle key retained before anchor", result, enqueueErr)
	}

	if anchorErr := store.SetClockAnchor(context.Background(), true, 0); anchorErr != nil {
		t.Fatalf("SetClockAnchor() error = %v", anchorErr)
	}

	rows, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{FromMs: 0, ToMs: clock.Now() + agg.Step1h, StepMs: agg.Step5m})
	if err != nil {
		t.Fatalf("Query() error = %v", err)
	}

	keys := make(map[string]struct{})

	for _, row := range rows.Rows {
		keys[row.Key] = struct{}{}
	}

	if len(keys) != 3 {
		t.Fatalf("queried keys = %v, want only a, b, and c", keys)
	}
}

func TestStoreRejectsUnknownFieldsAndNonFiniteGauges(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(1_800_000_000_000)

	offset := int64(0)
	store := openTestStore(t, testConfig(t, clock, &offset, gaugeDeclaration("probe")))

	for _, sample := range []Sample{
		{Values: map[string]float64{"up": 1, "rtt": 2, "extra": 3}},
		{Values: map[string]float64{"up": 1, "rtt": math.Inf(1)}},
	} {
		if err := enqueueSamples(store, "probe", "health", []Sample{sample}); !errors.Is(err, ErrInvalidSample) {
			t.Fatalf("EnqueueSamples(%+v) error = %v, want ErrInvalidSample", sample, err)
		}
	}
}

func TestTemporarySegmentFilesAreRemovedAtOpen(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(1_800_000_000_000)

	offset := int64(0)
	config := testConfig(t, clock, &offset, gaugeDeclaration("probe"))
	tmp := filepath.Join(config.Dir, "history", "probe", "health", testGaugeLayoutID(t, "probe", "health", false), "t0", "20270101T00.seg.tmp")

	if err := os.MkdirAll(filepath.Dir(tmp), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(tmp, []byte("unfinished"), 0o600); err != nil {
		t.Fatal(err)
	}

	_ = openTestStore(t, config)

	if _, err := os.Stat(tmp); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temporary file remains after recovery: %v", err)
	}
}

func TestDamagedHeaderMovesAsideAndStaysCounted(t *testing.T) {
	nowMs := time.Now().UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(nowMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, gaugeDeclaration("probe"))
	start := segmentStart(agg.Tier0, nowMs)
	name := time.UnixMilli(start).UTC().Format("20060102T15") + ".seg"
	path := filepath.Join(config.Dir, "history", "probe", "health", testGaugeLayoutID(t, "probe", "health", false), "t0", name)

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(path, []byte("bad header"), 0o600); err != nil {
		t.Fatal(err)
	}

	_ = openTestStore(t, config)

	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("bad segment remains at original path: %v", err)
	}

	if _, err := os.Stat(path + ".damaged"); err != nil {
		t.Fatalf("damaged segment missing: %v", err)
	}
}

func TestUpperWatermarkResetsAfterRetention(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(time.Date(2027, time.January, 5, 12, 0, 0, 0, time.UTC).UnixMilli())

	offset := int64(0)
	config := testConfig(t, clock, &offset, gaugeDeclaration("probe"))
	store := openTestStore(t, config)

	retainedPath := filepath.Join(config.Dir, "history", "probe", "health", declarationLayoutID(t, gaugeDeclaration("probe")), "t1", "20270104.seg")

	writeSizedFile(t, retainedPath, 1)

	value, err := store.call(context.Background(), func(state *storeState) (any, error) {
		series := state.series[seriesKey("probe", "health")]
		series.upperWatermarks[agg.Tier2] = 1
		candidate := fileCandidate{path: retainedPath, pluginID: "probe", seriesID: "health", tier: agg.Tier1}

		if err := state.deleteCandidate(candidate); err != nil {
			return nil, err
		}

		_, loaded := series.upperWatermarks[agg.Tier2]

		return loaded, nil
	})
	if err != nil {
		t.Fatalf("delete retained segment error = %v", err)
	}

	if initialized, ok := value.(bool); !ok || initialized {
		t.Fatalf("watermark after retention = %v, want reset", value)
	}
}

func TestCatchUpKeepsRAMFallbackAfterDamagedSourceRead(t *testing.T) {
	nowMs := time.Date(2027, time.January, 5, 12, 5, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(nowMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(false))
	store := openTestStore(t, config)
	sourceStart := agg.BucketStart(nowMs-10*time.Minute.Milliseconds(), agg.Step5m)

	type result struct {
		fallback  map[agg.Tier][]diskRow
		watermark int64
	}

	value, err := store.call(context.Background(), func(state *storeState) (any, error) {
		series := state.series[seriesKey("probe", "traffic")]
		pair := newBucketPair(sourceStart)
		pair.counterDelta.Keys = make(map[string]agg.CounterValue)
		pair.counterDelta.Keys[""] = agg.CounterValue{Sums: []uint64{20, 40}, Count: 1}
		series.buckets[agg.Tier1] = map[int64]*bucketPair{sourceStart: pair}
		series.upperWatermarks[agg.Tier2] = agg.BucketStart(nowMs, agg.Step1h) - 2*agg.Step1h

		damagedPath, _ := state.segmentPath(series, agg.Tier1, sourceStart)

		if err := os.MkdirAll(filepath.Dir(damagedPath), 0o755); err != nil {
			return nil, err
		}

		if err := os.WriteFile(damagedPath, []byte("damaged header"), 0o600); err != nil {
			return nil, err
		}

		fallback, err := state.catchUpSeries(series, nowMs, true)

		return result{fallback: fallback, watermark: series.upperWatermarks[agg.Tier2]}, err
	})
	if err != nil {
		t.Fatalf("catch up after damaged source error = %v", err)
	}

	got, ok := value.(result)

	if !ok {
		t.Fatalf("catch up result type = %T", value)
	}

	if len(got.fallback[agg.Tier2]) != 1 || got.fallback[agg.Tier2][0].row.CounterSums[0] != 20 {
		t.Fatalf("T2 fallback = %+v, want RAM counter row with sum 20", got.fallback[agg.Tier2])
	}

	wantThrough := agg.BucketStart(nowMs, agg.Step1h) - 2*agg.Step1h

	if got.watermark != wantThrough {
		t.Fatalf("T2 watermark after damaged source read = %+v, want through %d", got.watermark, wantThrough)
	}
}

func TestNewerFormatSegmentsRemainCountedAndRefuseCurrentPeriodWrites(t *testing.T) {
	nowMs := time.Date(2027, time.January, 5, 12, 5, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(nowMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, gaugeDeclaration("probe"), eventDeclaration("probe"))
	currentSamplePath := seedGaugeSegment(t, config.Dir, "probe", "health", agg.Tier0, nowMs)
	oldUpperPath := seedGaugeSegment(t, config.Dir, "probe", "health", agg.Tier2, nowMs-30*24*time.Hour.Milliseconds())
	currentEventPath := seedEventSegment(t, config.Dir, nowMs)
	expiredNewerPath := seedGaugeSegment(t, config.Dir, "probe", "health", agg.Tier0, nowMs-3*24*time.Hour.Milliseconds())

	for _, path := range []string{currentSamplePath, oldUpperPath, currentEventPath} {
		markNewerSegmentVersion(t, path)
	}

	markNewerSegmentVersion(t, expiredNewerPath)
	touchFile(t, expiredNewerPath, nowMs)

	touchFile(t, oldUpperPath, nowMs-20*24*time.Hour.Milliseconds())

	expectedUsed := int64(0)

	for _, path := range []string{currentSamplePath, oldUpperPath, currentEventPath} {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}

		expectedUsed += info.Size()
	}

	store := openTestStore(t, config)
	status, statusErr := store.Status(context.Background())

	if statusErr != nil || status.Down || status.UsedBytes != expectedUsed {
		t.Fatalf("Open status = %+v, %v, want healthy and %d retained bytes", status, statusErr, expectedUsed)
	}

	pluginStatus, pluginErr := store.PluginStatus(context.Background(), "probe")

	if pluginErr != nil || pluginStatus.UsedBytes != expectedUsed {
		t.Fatalf("PluginStatus() = %+v, %v, want %d retained bytes", pluginStatus, pluginErr, expectedUsed)
	}

	if _, err := os.Stat(expiredNewerPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expired newer-version segment stat error = %v, want removed by filename age", err)
	}

	if _, err := os.Stat(expiredNewerPath + ".damaged"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expired newer-version damaged aside stat error = %v, want not-exist", err)
	}

	result, queryErr := store.Query(context.Background(), "probe", "health", QueryOptions{
		FromMs: nowMs - 5*time.Minute.Milliseconds(),
		ToMs:   nowMs + 5*time.Minute.Milliseconds(),
		StepMs: agg.Step1m,
	})

	if queryErr != nil || len(result.Rows) != 0 {
		t.Fatalf("query across newer-version file = %+v, %v, want skipped row and healthy store", result.Rows, queryErr)
	}

	if err := store.EnqueueEvents(context.Background(), "probe", "outages", []Event{{Type: "down"}}); err != nil {
		t.Fatalf("EnqueueEvents() error = %v", err)
	}

	clock.Set(nowMs + eventFlushEvery.Milliseconds())

	status, statusErr = store.Status(context.Background())

	if statusErr != nil || status.Down || status.Dropped.Events != 1 {
		t.Fatalf("status after newer event file = %+v, %v, want one event drop without store down", status, statusErr)
	}

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 42}}}); err != nil {
		t.Fatalf("EnqueueSamples() error = %v", err)
	}

	clock.Set(nowMs + 15*time.Minute.Milliseconds())

	status, statusErr = store.Status(context.Background())

	if statusErr != nil || status.Down || status.Dropped.Samples != 1 {
		t.Fatalf("status after newer sample file = %+v, %v, want one sample drop without store down", status, statusErr)
	}

	newSegmentStart := segmentStart(agg.Tier0, nowMs) + segmentSpanMs(agg.Tier0)

	clock.Set(newSegmentStart + 5*time.Minute.Milliseconds())

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 84}}}); err != nil {
		t.Fatalf("EnqueueSamples() after segment ended error = %v", err)
	}

	clock.Set(newSegmentStart + 20*time.Minute.Milliseconds())

	status, statusErr = store.Status(context.Background())

	if statusErr != nil || status.Down || status.Dropped.Samples != 1 {
		t.Fatalf("status after segment ended = %+v, %v, want store healthy and drop count unchanged", status, statusErr)
	}

	result, queryErr = store.Query(context.Background(), "probe", "health", QueryOptions{
		FromMs: newSegmentStart,
		ToMs:   newSegmentStart + time.Hour.Milliseconds(),
		StepMs: agg.Step1m,
	})

	if queryErr != nil || len(result.Rows) != 1 || result.Rows[0].Gauge[1].Last != 84 {
		t.Fatalf("rows after newer segment period ended = %+v, %v, want one stored row", result.Rows, queryErr)
	}
}

func TestRetentionByTier(t *testing.T) {
	const nowMs int64 = 1_800_000_000_000
	clock := &fakeBootClock{}

	clock.Set(nowMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset)

	kept := make([]string, 0, 3)

	for _, tier := range []agg.Tier{agg.Tier0, agg.Tier1, agg.Tier2} {
		retention := map[agg.Tier]int64{
			agg.Tier0: (2 * 24 * time.Hour).Milliseconds(),
			agg.Tier1: (35 * 24 * time.Hour).Milliseconds(),
			agg.Tier2: (100 * 24 * time.Hour).Milliseconds(),
		}[tier]
		span := segmentSpanMs(tier)
		expired := segmentStart(tier, nowMs-retention-span)
		young := segmentStart(tier, nowMs-retention)

		seedGaugeSegment(t, config.Dir, "probe", "expired", tier, expired)

		kept = append(kept, seedGaugeSegment(t, config.Dir, "probe", "kept", tier, young))
	}

	oldMonth := time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	newMonth := time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	seedEventSegment(t, config.Dir, oldMonth)

	kept = append(kept, seedEventSegment(t, config.Dir, newMonth))

	_ = openTestStore(t, config)
	paths, err := filepath.Glob(filepath.Join(config.Dir, "history", "probe", "*", "*", "*", "*.seg"))
	if err != nil {
		t.Fatal(err)
	}

	if len(paths) != len(kept) {
		t.Fatalf("segment files = %v, want only %v", paths, kept)
	}

	for _, path := range kept {
		if _, err := os.Stat(path); err != nil {
			t.Errorf("segment inside retention is missing (%s): %v", path, err)
		}
	}
}

func TestUnanchoredOpenDoesNotExpireInsideRetention(t *testing.T) {
	for _, withEvents := range []bool{false, true} {
		name := "without event month"

		if withEvents {
			name = "with event month"
		}

		t.Run(name, func(t *testing.T) {
			nowMs := time.Date(2027, time.January, 5, 12, 0, 0, 0, time.UTC).UnixMilli()
			hour := time.Hour.Milliseconds()
			day := 24 * hour
			clock := &fakeBootClock{}

			clock.Set(10_000)

			declarations := []SeriesDeclaration{gaugeDeclaration("probe")}

			if withEvents {
				declarations = append(declarations, eventDeclaration("probe"))
			}

			config := testConfig(t, clock, nil, declarations...)

			seedGaugeSegment(t, config.Dir, "probe", "health", agg.Tier0, nowMs-hour)
			seedGaugeSegment(t, config.Dir, "probe", "health", agg.Tier0, nowMs-7*hour)
			seedGaugeSegment(t, config.Dir, "probe", "health", agg.Tier0, nowMs-30*hour)
			seedGaugeSegment(t, config.Dir, "probe", "health", agg.Tier1, nowMs-hour)
			seedGaugeSegment(t, config.Dir, "probe", "health", agg.Tier1, nowMs-10*day)
			seedGaugeSegment(t, config.Dir, "probe", "health", agg.Tier1, nowMs-30*day)
			seedGaugeSegment(t, config.Dir, "probe", "health", agg.Tier2, nowMs-hour)
			seedGaugeSegment(t, config.Dir, "probe", "health", agg.Tier2, nowMs-80*day)

			if withEvents {
				seedEventSegment(t, config.Dir, nowMs-hour)
				seedEventSegment(t, config.Dir, nowMs-75*day)
			}

			before, err := filepath.Glob(filepath.Join(config.Dir, "history", "probe", "*", "*", "*", "*.seg"))
			if err != nil {
				t.Fatal(err)
			}

			_ = openTestStore(t, config)

			for _, path := range before {
				if _, err := os.Stat(path); err != nil {
					t.Errorf("unanchored Open removed segment inside retention %s: %v", path, err)
				}
			}
		})
	}
}

func TestEventRetentionCapsKeptRowsPerSeries(t *testing.T) {
	now := time.Date(2027, time.January, 15, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(now)

	offset := int64(0)
	config := testConfig(t, clock, &offset, eventDeclaration("probe"))
	oldStart := time.Date(2026, time.October, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	newStart := time.Date(2027, time.January, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	oldPath := seedEventSegmentRows(t, config.Dir, "probe", oldStart, 6_000)
	newPath := seedEventSegmentRows(t, config.Dir, "probe", newStart, 10_001)

	store := openTestStore(t, config)

	if _, err := os.Stat(oldPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old event segment remains after 10,000-row cap: %v", err)
	}

	if _, err := os.Stat(newPath); err != nil {
		t.Fatalf("current-month event segment was removed: %v", err)
	}

	status, err := store.Status(context.Background())
	if err != nil {
		t.Fatalf("Status() error = %v", err)
	}

	if status.Dropped.Events != 6_000 {
		t.Fatalf("Dropped.Events = %d, want 6000 closed-month rows", status.Dropped.Events)
	}

	result, err := store.Query(context.Background(), "probe", "outages", QueryOptions{
		FromMs: newStart,
		ToMs:   now,
	})
	if err != nil {
		t.Fatalf("Query() error = %v", err)
	}

	if len(result.Events) != 1000 {
		t.Fatalf("current-month events = %d, want 1000 newest", len(result.Events))
	}

	if result.Events[0].TimeMs != newStart+10_000 {
		t.Fatalf("newest current-month event = %d, want %d", result.Events[0].TimeMs, newStart+10_000)
	}

	if result.Events[len(result.Events)-1].TimeMs != newStart+9_001 {
		t.Fatalf("oldest returned current-month event = %d, want newest-1000 boundary %d", result.Events[len(result.Events)-1].TimeMs, newStart+9_001)
	}
}

func TestEventLimitIsScopedToLayout(t *testing.T) {
	base := time.Date(2027, time.January, 20, 12, 0, 0, 0, time.UTC)

	t.Run("failed update preserves both prior months", func(t *testing.T) {
		clock := &fakeBootClock{}

		clock.Set(base.UnixMilli())

		offset := int64(0)
		old := eventDeclaration("probe")
		next := old
		next.Series.Types = []string{"down", "up", "kick"}
		config := testConfig(t, clock, &offset, old)
		november := seedEventLayoutSegmentRows(t, config.Dir, old, base.AddDate(0, -2, 0).UnixMilli(), 5_000)
		december := seedEventLayoutSegmentRows(t, config.Dir, old, base.AddDate(0, -1, 0).UnixMilli(), 5_000)
		dataStore := openTestStore(t, config)
		ctx := context.Background()

		if err := dataStore.SetSeries(ctx, []SeriesDeclaration{next}); err != nil {
			t.Fatalf("declare new event layout: %v", err)
		}

		if err := dataStore.EnqueueEvents(ctx, "probe", "outages", []Event{{Type: "kick"}}); err != nil {
			t.Fatalf("enqueue new-layout event: %v", err)
		}

		clock.Set(clock.Now() + 10_000)

		if _, err := dataStore.Status(ctx); err != nil {
			t.Fatalf("flush new-layout event: %v", err)
		}

		if err := dataStore.SetSeries(ctx, []SeriesDeclaration{old}); err != nil {
			t.Fatalf("restore prior event layout: %v", err)
		}

		for _, path := range []string{november, december} {
			if _, err := os.Stat(path); err != nil {
				t.Errorf("prior event segment %s after rollback: %v", path, err)
			}
		}
	})

	t.Run("hidden layout does not evict the declared layout", func(t *testing.T) {
		clock := &fakeBootClock{}

		clock.Set(base.UnixMilli())

		offset := int64(0)
		declared := eventDeclaration("probe")
		hidden := declared
		hidden.Series.Types = []string{"down", "up", "kick"}
		config := testConfig(t, clock, &offset, declared)
		declaredPath := seedEventLayoutSegmentRows(t, config.Dir, declared, base.AddDate(0, -2, 0).UnixMilli(), 6_000)
		hiddenPath := seedEventLayoutSegmentRows(t, config.Dir, hidden, base.AddDate(0, -1, 0).UnixMilli(), 6_000)
		_ = openTestStore(t, config)

		for _, path := range []string{declaredPath, hiddenPath} {
			if _, err := os.Stat(path); err != nil {
				t.Errorf("layout event segment %s after open: %v", path, err)
			}
		}
	})
}

func TestCurrentEventMonthCapProtectsQuietPluginHistory(t *testing.T) {
	now := time.Date(2027, time.January, 15, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(now)

	offset := int64(0)
	config := testConfig(t, clock, &offset, eventDeclaration("spam"), gaugeDeclaration("quiet"))
	monthStart := time.Date(2027, time.January, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	seedEventSegmentRows(t, config.Dir, "spam", monthStart, MaxEventsPerSeries)

	quietTime := now - 24*time.Hour.Milliseconds()
	quietPath := seedGaugeSegment(t, config.Dir, "quiet", "health", agg.Tier1, quietTime)
	store := openTestStore(t, config)

	if err := store.EnqueueEvents(context.Background(), "spam", "outages", []Event{{Type: "down"}, {Type: "up"}}); err != nil {
		t.Fatalf("EnqueueEvents() at cap error = %v", err)
	}

	status, statusErr := store.Status(context.Background())

	if statusErr != nil || status.Dropped.Events != 2 {
		t.Fatalf("store status = %+v, %v, want two refused events", status, statusErr)
	}

	spamStatus, spamErr := store.PluginStatus(context.Background(), "spam")

	if spamErr != nil || spamStatus.Dropped.Events != 2 {
		t.Fatalf("spam status = %+v, %v, want two plugin drops", spamStatus, spamErr)
	}

	quietStatus, quietErr := store.PluginStatus(context.Background(), "quiet")

	if quietErr != nil || quietStatus.UsedBytes == 0 || quietStatus.Dropped.Events != 0 {
		t.Fatalf("quiet status = %+v, %v, want retained bytes and no spam drops", quietStatus, quietErr)
	}

	if _, err := os.Stat(quietPath); err != nil {
		t.Fatalf("quiet plugin segment was removed: %v", err)
	}

	quietRows, queryErr := store.Query(context.Background(), "quiet", "health", QueryOptions{FromMs: quietTime - agg.Step1h, ToMs: now, StepMs: agg.Step5m})

	if queryErr != nil || len(quietRows.Rows) != 1 {
		t.Fatalf("quiet plugin rows = %+v, %v, want retained history", quietRows.Rows, queryErr)
	}
}

func TestEvictionPriorityAndFairShare(t *testing.T) {
	t.Run("each age floor precedes the next tier", func(t *testing.T) {
		nowMs := time.Date(2027, time.January, 15, 12, 0, 0, 0, time.UTC).UnixMilli()
		state := &storeState{limitBytes: DefaultLimitBytes}

		t0Aged := nowMs - int64(12*time.Hour/time.Millisecond) - segmentSpanMs(agg.Tier0)
		t1Aged := nowMs - int64(10*24*time.Hour/time.Millisecond) - segmentSpanMs(agg.Tier1)
		t2Aged := nowMs - int64(40*24*time.Hour/time.Millisecond) - segmentSpanMs(agg.Tier2)
		t0Recent := nowMs - segmentSpanMs(agg.Tier0)
		t1Recent := nowMs - segmentSpanMs(agg.Tier1)
		t2Recent := nowMs - segmentSpanMs(agg.Tier2)
		monthStart := time.Date(2026, time.December, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
		candidates := []fileCandidate{
			{path: "damaged", pluginID: "probe", damaged: true, tier: agg.Tier1, startMs: nowMs - 24*60*60*1000, sizeBytes: 1},
			{path: "t0-aged", pluginID: "probe", tier: agg.Tier0, startMs: t0Aged, sizeBytes: 1},
			{path: "t1-aged", pluginID: "probe", tier: agg.Tier1, startMs: t1Aged, sizeBytes: 1},
			{path: "t2-aged", pluginID: "probe", tier: agg.Tier2, startMs: t2Aged, sizeBytes: 1},
			{path: "t0-recent", pluginID: "probe", tier: agg.Tier0, startMs: t0Recent, sizeBytes: 1},
			{path: "t1-recent", pluginID: "probe", tier: agg.Tier1, startMs: t1Recent, sizeBytes: 1},
			{path: "t2-recent", pluginID: "probe", tier: agg.Tier2, startMs: t2Recent, sizeBytes: 1},
			{path: "events", pluginID: "probe", events: true, startMs: monthStart, sizeBytes: 1},
		}
		want := []string{"damaged", "t0-aged", "t1-aged", "t2-aged", "t0-recent", "t1-recent", "t2-recent"}

		for index, expected := range want {
			selected, ok := state.nextEviction(candidates[index:], nowMs)

			if !ok || selected.path != expected {
				t.Fatalf("next eviction at priority %d = %+v, %v, want %s", index, selected, ok, expected)
			}
		}

		selected, ok := state.nextEviction(candidates, nowMs)

		if !ok || selected.path != "damaged" {
			t.Fatalf("first eviction = %+v, %v, want damaged file", selected, ok)
		}

		live := fileCandidate{path: "live", pluginID: "probe", tier: agg.Tier0, startMs: nowMs, sizeBytes: 1}

		if _, eligible := state.nextEviction([]fileCandidate{live}, nowMs); eligible {
			t.Fatal("free-space eviction selected a live segment")
		}

		damagedLive := live
		damagedLive.path = "damaged-live"
		damagedLive.damaged = true
		selected, ok = state.nextEviction([]fileCandidate{live, damagedLive}, nowMs)

		if !ok || selected.path != "damaged-live" {
			t.Fatalf("eviction with live damaged file = %+v, %v, want damaged file", selected, ok)
		}
	})

	t.Run("oldest segment wins equal rank and share score", func(t *testing.T) {
		nowMs := time.Date(2027, time.January, 15, 12, 0, 0, 0, time.UTC).UnixMilli()
		state := &storeState{limitBytes: DefaultLimitBytes}
		candidates := []fileCandidate{
			{path: "newer", pluginID: "probe", tier: agg.Tier1, startMs: nowMs - segmentSpanMs(agg.Tier1), sizeBytes: 1},
			{path: "older", pluginID: "probe", tier: agg.Tier1, startMs: nowMs - segmentSpanMs(agg.Tier1) - time.Hour.Milliseconds(), sizeBytes: 1},
		}

		selected, ok := state.nextEviction(candidates, nowMs)

		if !ok || selected.path != "older" {
			t.Fatalf("equal-rank eviction = %+v, %v, want older segment", selected, ok)
		}
	})

	t.Run("undeclared layout waits an hour before priority eviction", func(t *testing.T) {
		nowMs := time.Date(2027, time.January, 15, 12, 0, 0, 0, time.UTC).UnixMilli()
		bootNowMs := int64(10 * time.Hour / time.Millisecond)
		state := &storeState{limitBytes: DefaultLimitBytes, cfg: Config{BootNowMs: func() int64 { return bootNowMs }}}
		oldEventStart := time.Date(2027, time.January, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
		oldLayout := fileCandidate{
			path: "old-layout-events", pluginID: "probe", seriesID: "outages", layoutID: "old", events: true,
			oldLayout: true, replaced: true, undeclaredAtBootMs: bootNowMs, startMs: oldEventStart, sizeBytes: 1,
		}
		ordinary := fileCandidate{
			path: "ordinary-tier-zero", pluginID: "probe", seriesID: "health", tier: agg.Tier0,
			startMs: nowMs - int64(8*time.Hour/time.Millisecond) - segmentSpanMs(agg.Tier0), sizeBytes: 1,
		}

		selected, ok := state.nextEviction([]fileCandidate{oldLayout, ordinary}, nowMs)

		if !ok || selected.path != ordinary.path {
			t.Fatalf("eviction before grace = %+v, %v; want ordinary file", selected, ok)
		}

		bootNowMs += int64(time.Hour / time.Millisecond)
		selected, ok = state.nextEviction([]fileCandidate{ordinary, oldLayout}, nowMs)

		if !ok || selected.path != oldLayout.path {
			t.Fatalf("eviction after grace = %+v, %v; want old layout", selected, ok)
		}
	})

	t.Run("damaged files are dropped before detailed rows", func(t *testing.T) {
		clock := &fakeBootClock{}

		clock.Set(1_800_000_000_000)

		offset := int64(0)
		config := testConfig(t, clock, &offset)
		store := openTestStore(t, config)

		damaged := filepath.Join(config.Dir, "history", "probe", "large", "k0-0123456789abcdef0123456789abcdef", "t1", "20260101.seg.damaged")
		fineStart := segmentStart(agg.Tier0, clock.Now())
		fineName := time.UnixMilli(fineStart).UTC().Format("20060102T15") + ".seg"
		fine := filepath.Join(config.Dir, "history", "probe", "small", "k0-0123456789abcdef0123456789abcdef", "t0", fineName)

		writeSizedFile(t, damaged, 1536<<10)
		writeSizedFile(t, fine, 3<<20)
		touchFile(t, damaged, clock.Now())

		if err := store.SetLimit(context.Background(), MinLimitBytes); err != nil {
			t.Fatalf("SetLimit() error = %v", err)
		}

		if _, err := os.Stat(damaged); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("damaged file remains: %v", err)
		}

		if _, err := os.Stat(fine); err != nil {
			t.Fatalf("fine tier was removed before damaged data: %v", err)
		}
	})

	t.Run("plugin over its fair share loses data first", func(t *testing.T) {
		clock := &fakeBootClock{}

		clock.Set(1_800_000_000_000)

		offset := int64(0)
		config := testConfig(t, clock, &offset)
		store := openTestStore(t, config)

		large := filepath.Join(config.Dir, "history", "plugin-z", "series", "k0-0123456789abcdef0123456789abcdef", "t1", "20260201.seg.damaged")
		small := filepath.Join(config.Dir, "history", "plugin-a", "series", "k0-0123456789abcdef0123456789abcdef", "t1", "20260101.seg.damaged")

		writeSizedFile(t, large, 3<<20)
		writeSizedFile(t, small, 1536<<10)
		touchFile(t, large, clock.Now())
		touchFile(t, small, clock.Now())

		if err := store.SetLimit(context.Background(), MinLimitBytes); err != nil {
			t.Fatalf("SetLimit() error = %v", err)
		}

		if _, err := os.Stat(large); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("over-share plugin file remains: %v", err)
		}

		if _, err := os.Stat(small); err != nil {
			t.Fatalf("under-share plugin file was removed first: %v", err)
		}
	})
}

func TestParseCandidateRequiresPluginSeriesLayoutTierAndFile(t *testing.T) {
	root := t.TempDir()
	valid := filepath.Join(root, "probe", "health", "k0-0123456789abcdef0123456789abcdef", "t0", "20270104T12.seg")

	if candidate, ok := parseCandidate(root, valid, 123); !ok || candidate.layoutID != "k0-0123456789abcdef0123456789abcdef" {
		t.Fatalf("parse valid layout path = %+v, %v; want candidate", candidate, ok)
	}

	for _, invalid := range []string{
		filepath.Join(root, "probe", "health", "t0", "20270104T12.seg"),
		filepath.Join(root, "probe", "health", "k0-0123456789abcdef0123456789abcdef", "t0", "nested", "20270104T12.seg"),
	} {
		if candidate, ok := parseCandidate(root, invalid, 123); ok {
			t.Errorf("parse invalid layout path %s = %+v, true; want ignored", invalid, candidate)
		}
	}
}

func TestFreeSpaceGuard(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(1_800_000_000_000)

	offset := int64(0)
	free := atomic.Uint64{}

	free.Store(1 << 20)

	config := testConfig(t, clock, &offset)
	config.StatFreeBytes = func(string) (uint64, error) {
		return free.Load(), nil
	}
	store := openTestStore(t, config)

	status, statusErr := store.Status(context.Background())

	if statusErr != nil {
		t.Fatalf("Status() error = %v", statusErr)
	}

	if !status.Full {
		t.Fatalf("Full = false with only %d free bytes", free.Load())
	}

	free.Store(1 << 30)

	if err := store.SetLimit(context.Background(), DefaultLimitBytes); err != nil {
		t.Fatalf("SetLimit() after space recovery error = %v", err)
	}

	status, statusErr = store.Status(context.Background())

	if statusErr != nil {
		t.Fatalf("Status() after space recovery error = %v", statusErr)
	}

	if status.Full {
		t.Fatal("Full remained set after free space recovered")
	}
}

type failAppendFactory struct {
	inner segmentFactory
	fail  atomic.Bool
}

type rejectSeriesFactory struct {
	inner    segmentFactory
	pluginID string
}

func (f rejectSeriesFactory) Create(path string, header segment.Header) (segmentHandle, error) {
	if header.PluginID == f.pluginID {
		return nil, segment.ErrInvalidHeader
	}

	return f.inner.Create(path, header)
}

func (f rejectSeriesFactory) Open(path string) (segmentHandle, error) {
	return f.inner.Open(path)
}

func (f rejectSeriesFactory) OpenReadOnly(path string) (segmentHandle, error) {
	return f.inner.OpenReadOnly(path)
}

type countingTierFactory struct {
	inner        segmentFactory
	tierOneReads atomic.Int64
}

func (f *countingTierFactory) Create(path string, header segment.Header) (segmentHandle, error) {
	return f.inner.Create(path, header)
}

func (f *countingTierFactory) Open(path string) (segmentHandle, error) {
	if filepath.Base(filepath.Dir(path)) == "t1" {
		f.tierOneReads.Add(1)
	}

	return f.inner.Open(path)
}

func (f *countingTierFactory) OpenReadOnly(path string) (segmentHandle, error) {
	if filepath.Base(filepath.Dir(path)) == "t1" {
		f.tierOneReads.Add(1)
	}

	return f.inner.OpenReadOnly(path)
}

func (f *failAppendFactory) Create(path string, header segment.Header) (segmentHandle, error) {
	handle, err := f.inner.Create(path, header)
	if err != nil {
		return nil, err
	}

	return failAppendHandle{segmentHandle: handle, fail: &f.fail}, nil
}

func (f *failAppendFactory) Open(path string) (segmentHandle, error) {
	handle, err := f.inner.Open(path)
	if err != nil {
		return nil, err
	}

	return failAppendHandle{segmentHandle: handle, fail: &f.fail}, nil
}

func (f *failAppendFactory) OpenReadOnly(path string) (segmentHandle, error) {
	return f.inner.OpenReadOnly(path)
}

type failAppendHandle struct {
	segmentHandle
	fail *atomic.Bool
}

func (h failAppendHandle) Append(block segment.Block) error {
	if h.fail.CompareAndSwap(true, false) {
		return syscall.EIO
	}

	return h.segmentHandle.Append(block)
}

type faultFactory struct {
	inner           segmentFactory
	failAppendMatch string
	failAppendOnce  atomic.Bool
	failSyncMatch   string
	failSyncOnce    atomic.Bool
	failOpenMatch   string
	failOpenOnce    atomic.Bool
	openCount       atomic.Int64
}

func (f *faultFactory) Create(path string, header segment.Header) (segmentHandle, error) {
	handle, err := f.inner.Create(path, header)
	if err != nil {
		return nil, err
	}

	return faultHandle{segmentHandle: handle, path: path, factory: f}, nil
}

func (f *faultFactory) Open(path string) (segmentHandle, error) {
	f.openCount.Add(1)

	if f.failOpenMatch != "" && strings.Contains(path, f.failOpenMatch) && f.failOpenOnce.CompareAndSwap(true, false) {
		return nil, syscall.EIO
	}

	handle, err := f.inner.Open(path)
	if err != nil {
		return nil, err
	}

	return faultHandle{segmentHandle: handle, path: path, factory: f}, nil
}

func (f *faultFactory) OpenReadOnly(path string) (segmentHandle, error) {
	f.openCount.Add(1)

	return f.inner.OpenReadOnly(path)
}

type faultHandle struct {
	segmentHandle
	path    string
	factory *faultFactory
}

func (h faultHandle) Append(block segment.Block) error {
	if h.factory.failAppendMatch != "" && strings.Contains(h.path, h.factory.failAppendMatch) &&
		h.factory.failAppendOnce.CompareAndSwap(true, false) {
		return syscall.EIO
	}

	return h.segmentHandle.Append(block)
}

func (h faultHandle) Sync() error {
	if h.factory.failSyncMatch != "" && strings.Contains(h.path, h.factory.failSyncMatch) &&
		h.factory.failSyncOnce.CompareAndSwap(true, false) {
		return syscall.EIO
	}

	return h.segmentHandle.Sync()
}

func TestIOErrorDropsSamplesAndReopens(t *testing.T) {
	const baseMs int64 = 1_800_000_000_000
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, gaugeDeclaration("probe"))
	config.RetryInterval = time.Second
	factory := &failAppendFactory{inner: osSegmentFactory{}}

	factory.fail.Store(true)

	config.segments = factory
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 10}}}); err != nil {
		t.Fatalf("first EnqueueSamples() error = %v", err)
	}

	clock.Set(baseMs + 15*60*1000)

	status, statusErr := store.Status(context.Background())

	if statusErr != nil {
		t.Fatalf("Status() after failed append error = %v", statusErr)
	}

	if !status.Down || status.Dropped.Samples != 1 {
		t.Fatalf("status after I/O error = %+v, want down with one dropped sample", status)
	}

	if err := store.SetLimit(context.Background(), MinLimitBytes); err != nil {
		t.Fatalf("SetLimit() while down error = %v", err)
	}

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 0, "rtt": 30}}}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("EnqueueSamples() while down error = %v, want ErrUnavailable", err)
	}

	clock.Set(baseMs + 16*60*1000)

	status, statusErr = store.Status(context.Background())

	if statusErr != nil {
		t.Fatalf("Status() after retry error = %v", statusErr)
	}

	if status.Down || status.Dropped.Samples != 2 || status.LimitBytes != MinLimitBytes {
		t.Fatalf("status after retry = %+v, want recovered with two dropped samples and updated limit", status)
	}

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 40}}}); err != nil {
		t.Fatalf("EnqueueSamples() after retry error = %v", err)
	}

	if err := store.Close(context.Background()); err != nil {
		t.Fatalf("Close() error = %v", err)
	}

	store = openTestStore(t, config)
	result, err := store.Query(context.Background(), "probe", "health", QueryOptions{FromMs: baseMs, ToMs: baseMs + 20*agg.Step1m, StepMs: agg.Step1m})
	if err != nil {
		t.Fatalf("Query() after reopen error = %v", err)
	}

	if len(result.Rows) != 1 || result.Rows[0].Gauge[1].Average != 40 {
		t.Fatalf("rows after retry = %+v, want only the post-recovery sample", result.Rows)
	}
}

func TestCounterUpperTierRepairsAfterBaseTierSync(t *testing.T) {
	baseMs := time.Date(2027, time.January, 4, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(false))
	factory := &faultFactory{inner: osSegmentFactory{}, failAppendMatch: string(os.PathSeparator) + "t2" + string(os.PathSeparator)}

	factory.failAppendOnce.Store(true)

	config.segments = factory
	config.RetryInterval = time.Second
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 100, "tx": 200}}}); err != nil {
		t.Fatalf("initial counter sample error = %v", err)
	}

	clock.Set(baseMs + 15*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("base-tier flush error = %v", err)
	}

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 150, "tx": 260}}}); err != nil {
		t.Fatalf("second counter sample error = %v", err)
	}

	clock.Set(baseMs + time.Hour.Milliseconds())

	status, statusErr := store.Status(context.Background())

	if statusErr != nil || !status.Down {
		t.Fatalf("status after T2 append fault = %+v, %v, want down", status, statusErr)
	}

	clock.Set(baseMs + time.Hour.Milliseconds() + time.Second.Milliseconds())

	status, statusErr = store.Status(context.Background())

	if statusErr != nil || status.Down {
		t.Fatalf("status after recovery = %+v, %v, want recovered", status, statusErr)
	}

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 200, "tx": 300}}}); err != nil {
		t.Fatalf("post-recovery counter sample error = %v", err)
	}

	if err := store.Close(context.Background()); err != nil {
		t.Fatalf("Close() error = %v", err)
	}

	store = openTestStore(t, config)
	baseResult, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{
		FromMs: baseMs,
		ToMs:   baseMs + 2*time.Hour.Milliseconds(),
		StepMs: agg.Step5m,
	})
	if err != nil {
		t.Fatalf("base-tier Query() error = %v", err)
	}

	upperResult, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{
		FromMs: baseMs,
		ToMs:   baseMs + 2*time.Hour.Milliseconds(),
		StepMs: agg.Step1h,
	})
	if err != nil {
		t.Fatalf("upper-tier Query() error = %v", err)
	}

	if sumCounterField(baseResult.Rows) != 100 || sumCounterField(upperResult.Rows) != 100 {
		t.Fatalf("T1 totals = %d, T2 totals = %d, want both exact 100", sumCounterField(baseResult.Rows), sumCounterField(upperResult.Rows))
	}
}

func TestCounterBaselineRestoresAfterBaseTierIOError(t *testing.T) {
	baseMs := time.Date(2027, time.January, 4, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(false))
	factory := &failAppendFactory{inner: osSegmentFactory{}}
	config.segments = factory
	config.RetryInterval = time.Second
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 100, "tx": 200}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(baseMs + 15*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatal(err)
	}

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 150, "tx": 260}}}); err != nil {
		t.Fatal(err)
	}

	factory.fail.Store(true)
	clock.Set(baseMs + 30*time.Minute.Milliseconds())

	status, statusErr := store.Status(context.Background())

	if statusErr != nil || !status.Down || status.Dropped.Samples != 1 {
		t.Fatalf("status after base-tier I/O error = %+v, %v, want one dropped sample and down", status, statusErr)
	}

	clock.Set(baseMs + 31*time.Minute.Milliseconds())

	status, statusErr = store.Status(context.Background())

	if statusErr != nil || status.Down {
		t.Fatalf("status after retry = %+v, %v, want recovered", status, statusErr)
	}

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 200, "tx": 300}}}); err != nil {
		t.Fatal(err)
	}

	if err := store.Close(context.Background()); err != nil {
		t.Fatal(err)
	}

	store = openTestStore(t, config)
	baseResult, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{FromMs: baseMs, ToMs: baseMs + time.Hour.Milliseconds(), StepMs: agg.Step5m})
	if err != nil {
		t.Fatal(err)
	}

	upperResult, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{FromMs: baseMs, ToMs: baseMs + time.Hour.Milliseconds(), StepMs: agg.Step1h})
	if err != nil {
		t.Fatal(err)
	}

	if sumCounterField(baseResult.Rows) != 100 || sumCounterField(upperResult.Rows) != 100 {
		t.Fatalf("restored counter totals = T1 %d, T2 %d, want both 100", sumCounterField(baseResult.Rows), sumCounterField(upperResult.Rows))
	}
}

func TestSyncFailuresDropSamplesAndRetryEvents(t *testing.T) {
	t.Run("sample block sync failure counts buffered sample", func(t *testing.T) {
		baseMs := time.Date(2027, time.January, 4, 12, 0, 0, 0, time.UTC).UnixMilli()
		clock := &fakeBootClock{}

		clock.Set(baseMs)

		offset := int64(0)
		config := testConfig(t, clock, &offset, gaugeDeclaration("probe"))
		factory := &faultFactory{inner: osSegmentFactory{}, failSyncMatch: string(os.PathSeparator) + "t0" + string(os.PathSeparator)}
		config.segments = factory
		store := openTestStore(t, config)

		if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 10}}}); err != nil {
			t.Fatal(err)
		}

		factory.failSyncOnce.Store(true)
		clock.Set(baseMs + 15*time.Minute.Milliseconds())

		status, err := store.Status(context.Background())
		if err != nil || !status.Down || status.Dropped.Samples != 1 {
			t.Fatalf("status after sample Sync failure = %+v, %v, want down and one dropped sample", status, err)
		}
	})

	t.Run("event block sync failure survives reopen", func(t *testing.T) {
		const bootMs int64 = 120_000
		const offsetMs int64 = 1_800_000_000_000
		clock := &fakeBootClock{}

		clock.Set(bootMs)

		offset := offsetMs
		config := testConfig(t, clock, &offset, eventDeclaration("probe"))
		factory := &faultFactory{inner: osSegmentFactory{}, failSyncMatch: string(os.PathSeparator) + "ev" + string(os.PathSeparator)}
		config.segments = factory
		config.RetryInterval = time.Second
		store := openTestStore(t, config)

		if err := store.EnqueueEvents(context.Background(), "probe", "outages", []Event{{Type: "down", Key: "wan"}}); err != nil {
			t.Fatal(err)
		}

		factory.failSyncOnce.Store(true)
		clock.Set(bootMs + eventFlushEvery.Milliseconds())

		status, err := store.Status(context.Background())
		if err != nil || !status.Down {
			t.Fatalf("status after event Sync failure = %+v, %v, want down", status, err)
		}

		clock.Set(clock.Now() + time.Second.Milliseconds())

		status, err = store.Status(context.Background())
		if err != nil || status.Down {
			t.Fatalf("status after event retry = %+v, %v, want recovered", status, err)
		}

		result, err := store.Query(context.Background(), "probe", "outages", QueryOptions{FromMs: offsetMs + bootMs, ToMs: offsetMs + bootMs + 20_000})
		if err != nil || len(result.Events) != 1 {
			t.Fatalf("events after event retry = %+v, %v, want one event", result.Events, err)
		}
	})
}

func TestAnchorCrashRestoresCounterBaselineAcrossUTCMidnight(t *testing.T) {
	const bootMs int64 = 310_000
	baseDay := time.Date(2027, time.January, 5, 0, 0, 0, 0, time.UTC).UnixMilli()
	offsetMs := baseDay - 3*time.Minute.Milliseconds() - 5*time.Minute.Milliseconds()
	clock := &fakeBootClock{}

	clock.Set(bootMs + 10*time.Second.Milliseconds())

	config := testConfig(t, clock, nil, counterDeclaration(false))
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 100, "tx": 200}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(bootMs + 4*time.Minute.Milliseconds())

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 150, "tx": 260}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(bootMs + 250*time.Second.Milliseconds())

	if err := store.SetClockAnchor(context.Background(), true, offsetMs); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	simulateCrashWithoutFlush(t, store)

	clock.Set(bootMs + 5*time.Minute.Milliseconds())

	config.ClockOffsetMs = &offsetMs
	store = openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 200, "tx": 300}}}); err != nil {
		t.Fatalf("post-crash counter sample error = %v", err)
	}

	if err := store.Close(context.Background()); err != nil {
		t.Fatalf("Close() error = %v", err)
	}

	store = openTestStore(t, config)
	baseResult, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{FromMs: baseDay - time.Hour.Milliseconds(), ToMs: baseDay + time.Hour.Milliseconds(), StepMs: agg.Step5m})
	if err != nil {
		t.Fatal(err)
	}

	upperResult, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{FromMs: baseDay - time.Hour.Milliseconds(), ToMs: baseDay + time.Hour.Milliseconds(), StepMs: agg.Step1h})
	if err != nil {
		t.Fatal(err)
	}

	if sumCounterField(baseResult.Rows) != 100 || sumCounterField(upperResult.Rows) != 100 {
		t.Fatalf("midnight counter totals = T1 %d, T2 %d, want both 100", sumCounterField(baseResult.Rows), sumCounterField(upperResult.Rows))
	}
}

func TestClockAnchorRepairsPriorBootHour(t *testing.T) {
	baseMs := time.Date(2027, time.January, 5, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs + 5*time.Minute.Milliseconds())

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(false))
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 100, "tx": 200}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(baseMs + 15*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("first flush error = %v", err)
	}

	clock.Set(baseMs + 20*time.Minute.Milliseconds())

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 150, "tx": 260}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(baseMs + 25*time.Minute.Milliseconds())

	if err := store.Close(context.Background()); err != nil {
		t.Fatalf("pre-reboot Close() error = %v", err)
	}

	clock.Set(10_000)

	config.ClockOffsetMs = nil
	config.BootID = [16]byte{9, 9, 9}
	store = openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 10, "tx": 10}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(30_000)

	newOffset := baseMs + 90*time.Minute.Milliseconds() - clock.Now()

	if err := store.SetClockAnchor(context.Background(), true, newOffset); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	baseTotal, upperTotal := counterTierTotals(t, store, baseMs, baseMs+time.Hour.Milliseconds(), agg.Step5m, agg.Step1h)

	if baseTotal != 50 || upperTotal != 50 {
		t.Fatalf("hour 12 immediately after anchor = T1 %d, T2 %d, want both 50 before reboot reset time", baseTotal, upperTotal)
	}

	clock.Set(baseMs + 95*time.Minute.Milliseconds() - newOffset)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 30, "tx": 30}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(baseMs + 125*time.Minute.Milliseconds() - newOffset)

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("post-anchor flush error = %v", err)
	}

	assertCounterTierTotals(t, store, baseMs, 80)

	if err := store.Close(context.Background()); err != nil {
		t.Fatalf("post-reboot Close() error = %v", err)
	}

	config.ClockOffsetMs = &newOffset
	store = openTestStore(t, config)

	assertCounterTierTotals(t, store, baseMs, 80)
}

func TestClockAnchorDoesNotDoubleCountPendingSameHour(t *testing.T) {
	baseMs := time.Date(2027, time.January, 5, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs + 5*time.Minute.Milliseconds())

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(false))
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 100, "tx": 200}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(baseMs + 15*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatal(err)
	}

	clock.Set(baseMs + 20*time.Minute.Milliseconds())

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 150, "tx": 260}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(baseMs + 25*time.Minute.Milliseconds())

	if err := store.Close(context.Background()); err != nil {
		t.Fatal(err)
	}

	clock.Set(10_000)

	config.ClockOffsetMs = nil
	config.BootID = [16]byte{8, 8, 8}
	store = openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 10, "tx": 10}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(50_000)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 40, "tx": 40}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(100_000)

	newOffset := baseMs + time.Hour.Milliseconds() + 40_000 - clock.Now()

	if err := store.SetClockAnchor(context.Background(), true, newOffset); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	assertCounterTierTotals(t, store, baseMs, 90)
}

func TestClockAnchorRepairsMinuteToFiveMinuteBucket(t *testing.T) {
	baseMs := time.Date(2027, time.January, 5, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs + time.Minute.Milliseconds())

	declaration := counterDeclaration(false)
	declaration.Series.Step = "1m"
	offset := int64(0)
	config := testConfig(t, clock, &offset, declaration)
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 100, "tx": 200}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(baseMs + 2*time.Minute.Milliseconds())

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 150, "tx": 260}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(baseMs + 3*time.Minute.Milliseconds())

	if err := store.Close(context.Background()); err != nil {
		t.Fatal(err)
	}

	clock.Set(10_000)

	config.ClockOffsetMs = nil
	config.BootID = [16]byte{7, 7, 7}
	store = openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 10, "tx": 10}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(50_000)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 40, "tx": 40}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(100_000)

	newOffset := baseMs + 5*time.Minute.Milliseconds() + 40_000 - clock.Now()

	if err := store.SetClockAnchor(context.Background(), true, newOffset); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	baseTotal, upperTotal := counterTierTotals(t, store, baseMs, baseMs+5*time.Minute.Milliseconds(), agg.Step1m, agg.Step5m)

	if baseTotal != 90 || upperTotal != 90 {
		t.Fatalf("first 5-minute bucket after anchor = T0 %d, T1 %d, want both 90 including reboot reset", baseTotal, upperTotal)
	}
}

func TestSetSeriesAdditionDoesNotResetOtherCounter(t *testing.T) {
	baseMs := time.Date(2027, time.January, 5, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs + 5*time.Minute.Milliseconds())

	offset := int64(0)
	traffic := counterDeclaration(false)
	config := testConfig(t, clock, &offset, traffic)
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 100, "tx": 100}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(baseMs + 20*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("baseline flush error = %v", err)
	}

	clock.Set(baseMs + 21*time.Minute.Milliseconds())

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 150, "tx": 150}}}); err != nil {
		t.Fatal(err)
	}

	if err := store.SetSeries(context.Background(), []SeriesDeclaration{traffic, gaugeDeclaration("other")}); err != nil {
		t.Fatalf("SetSeries(add) error = %v", err)
	}

	clock.Set(baseMs + 22*time.Minute.Milliseconds())

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 160, "tx": 160}}}); err != nil {
		t.Fatal(err)
	}

	baseTotal, upperTotal := counterTierTotals(t, store, baseMs, baseMs+time.Hour.Milliseconds(), agg.Step5m, agg.Step1h)

	if baseTotal != 60 || upperTotal != 60 {
		t.Fatalf("counter 100→160 after adding series = T1 %d, T2 %d, want both 60", baseTotal, upperTotal)
	}
}

func TestOpenUpperBucketClosesOnceAfterRestart(t *testing.T) {
	baseMs := time.Date(2027, time.January, 5, 12, 0, 0, 0, time.UTC).UnixMilli()

	t.Run("close then sample", func(t *testing.T) {
		clock := &fakeBootClock{}

		clock.Set(baseMs + 5*time.Minute.Milliseconds())

		offset := int64(0)
		config := testConfig(t, clock, &offset, counterDeclaration(false))
		store := openTestStore(t, config)

		if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 100, "tx": 200}}}); err != nil {
			t.Fatal(err)
		}

		clock.Set(baseMs + 15*time.Minute.Milliseconds())

		if _, err := store.Status(context.Background()); err != nil {
			t.Fatal(err)
		}

		clock.Set(baseMs + 20*time.Minute.Milliseconds())

		if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 150, "tx": 260}}}); err != nil {
			t.Fatal(err)
		}

		clock.Set(baseMs + 25*time.Minute.Milliseconds())

		if err := store.Close(context.Background()); err != nil {
			t.Fatalf("Close() inside open hour error = %v", err)
		}

		clock.Set(baseMs + 30*time.Minute.Milliseconds())

		store = openTestStore(t, config)

		clock.Set(baseMs + 35*time.Minute.Milliseconds())

		if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 200, "tx": 300}}}); err != nil {
			t.Fatalf("post-restart sample error = %v", err)
		}

		clock.Set(baseMs + time.Hour.Milliseconds())

		if _, err := store.Status(context.Background()); err != nil {
			t.Fatalf("hour-close flush error = %v", err)
		}

		assertCounterTierTotals(t, store, baseMs, 100)
	})

	t.Run("no sample after restart", func(t *testing.T) {
		clock := &fakeBootClock{}

		clock.Set(baseMs + 5*time.Minute.Milliseconds())

		offset := int64(0)
		config := testConfig(t, clock, &offset, counterDeclaration(false))
		store := openTestStore(t, config)

		if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 100, "tx": 200}}}); err != nil {
			t.Fatal(err)
		}

		clock.Set(baseMs + 15*time.Minute.Milliseconds())

		if _, err := store.Status(context.Background()); err != nil {
			t.Fatal(err)
		}

		clock.Set(baseMs + 20*time.Minute.Milliseconds())

		if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 150, "tx": 260}}}); err != nil {
			t.Fatal(err)
		}

		clock.Set(baseMs + 25*time.Minute.Milliseconds())

		if err := store.Close(context.Background()); err != nil {
			t.Fatalf("Close() inside open hour error = %v", err)
		}

		clock.Set(baseMs + 30*time.Minute.Milliseconds())

		store = openTestStore(t, config)

		simulateCrashWithoutFlush(t, store)

		clock.Set(baseMs + 40*time.Minute.Milliseconds())

		store = openTestStore(t, config)

		clock.Set(baseMs + time.Hour.Milliseconds())

		if _, err := store.Status(context.Background()); err != nil {
			t.Fatalf("hour-close flush without a new sample error = %v", err)
		}

		assertCounterTierTotals(t, store, baseMs, 50)
	})
}

func TestQueryBuildsClosedUpperBucketBeforeNextFlush(t *testing.T) {
	baseMs := time.Date(2027, time.January, 5, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs + 5*time.Minute.Milliseconds())

	offset := int64(0)
	store := openTestStore(t, testConfig(t, clock, &offset, counterDeclaration(false)))

	for minute, value := range []uint64{100, 120, 140, 160} {
		clock.Set(baseMs + int64(5+minute*15)*time.Minute.Milliseconds())

		if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": value, "tx": value * 2}}}); err != nil {
			t.Fatalf("sample %d error = %v", minute, err)
		}
	}

	clock.Set(baseMs + 62*time.Minute.Milliseconds())

	baseResult, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{
		FromMs: baseMs,
		ToMs:   baseMs + 62*time.Minute.Milliseconds(),
		StepMs: agg.Step5m,
	})
	if err != nil {
		t.Fatalf("5m Query() error = %v", err)
	}

	for _, step := range []int64{agg.Step1h, 24 * time.Hour.Milliseconds()} {
		result, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{
			FromMs: baseMs,
			ToMs:   baseMs + 62*time.Minute.Milliseconds(),
			StepMs: step,
		})
		if err != nil {
			t.Fatalf("Query(step=%d) error = %v", step, err)
		}

		if gotBase, gotUpper := sumCounterField(baseResult.Rows), sumCounterField(result.Rows); gotUpper != gotBase || gotBase != 60 {
			t.Fatalf("counter totals at step %d = base %d, upper %d, want both exact 60", step, gotBase, gotUpper)
		}
	}
}

func TestUpperQueryDoesNotPersistRAMRowsAcrossCrash(t *testing.T) {
	assertUpperCatchUpCrashSafe(t, func(t *testing.T, store *Store, _ Config, baseMs int64) {
		result, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{
			FromMs: baseMs,
			ToMs:   baseMs + 62*time.Minute.Milliseconds(),
			StepMs: agg.Step1h,
		})
		if err != nil {
			t.Fatalf("hourly Query() error = %v", err)
		}

		if got := sumCounterField(result.Rows); got != 60 {
			t.Fatalf("hourly counter total before crash = %d, want 60", got)
		}
	})
}

func TestSetSeriesDoesNotPersistRAMRowsAcrossCrash(t *testing.T) {
	assertUpperCatchUpCrashSafe(t, func(t *testing.T, store *Store, config Config, _ int64) {
		declarations := append(append([]SeriesDeclaration(nil), config.Series...), gaugeDeclaration("other"))

		if err := store.SetSeries(context.Background(), declarations); err != nil {
			t.Fatalf("SetSeries() error = %v", err)
		}
	})
}

func TestSetSeriesCatchesUpOnlyRestoredSeries(t *testing.T) {
	baseMs := time.Date(2027, time.January, 5, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs + 5*time.Minute.Milliseconds())

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(false))
	factory := &faultFactory{inner: osSegmentFactory{}}
	config.segments = factory
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 100, "tx": 200}}}); err != nil {
		t.Fatalf("initial sample error = %v", err)
	}

	clock.Set(baseMs + 15*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("base-tier flush error = %v", err)
	}

	if _, err := store.call(context.Background(), func(state *storeState) (any, error) {
		state.lastSampleFlush = baseMs + 65*time.Minute.Milliseconds()

		return nil, nil
	}); err != nil {
		t.Fatalf("defer sample flush error = %v", err)
	}

	clock.Set(baseMs + 65*time.Minute.Milliseconds())

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 120, "tx": 240}}}); err != nil {
		t.Fatalf("unflushed sample error = %v", err)
	}

	openedBefore := factory.openCount.Load()
	declarations := append(append([]SeriesDeclaration(nil), config.Series...), gaugeDeclaration("other"))

	if err := store.SetSeries(context.Background(), declarations); err != nil {
		t.Fatalf("SetSeries() error = %v", err)
	}

	if openedAfter := factory.openCount.Load(); openedAfter != openedBefore {
		t.Fatalf("SetSeries opened %d segments for an unchanged series", openedAfter-openedBefore)
	}
}

func TestProbeRevBlockedWeekThenNextWeek(t *testing.T) {
	baseMs := time.Date(2027, time.January, 10, 22, 0, 0, 0, time.UTC).UnixMilli()
	nextWeek := time.Date(2027, time.January, 11, 0, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs + 5*time.Minute.Milliseconds())

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(false))
	weekStart := segmentStart(agg.Tier2, baseMs)
	path, _ := (&storeState{dir: filepath.Join(config.Dir, "history")}).segmentPath(
		&seriesState{pluginID: "probe", id: "traffic", layoutID: declarationLayoutID(t, counterDeclaration(false))}, agg.Tier2, weekStart,
	)

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}

	file, err := segment.Create(path, segment.Header{
		Kind: segment.KindCounter, StepSeconds: 3600, SegmentStartMS: weekStart, PluginID: "probe", SeriesID: "traffic",
		Fields: []segment.Field{{Name: "rx", Unit: "bytes"}, {Name: "tx", Unit: "bytes"}},
	})
	if err != nil {
		t.Fatal(err)
	}

	if err := file.Close(); err != nil {
		t.Fatal(err)
	}

	markNewerSegmentVersion(t, path)
	touchFile(t, path, baseMs)

	store := openTestStore(t, config)
	value := uint64(100)

	for step := 0; step < 24; step++ {
		clock.Set(baseMs + int64(5+step*15)*time.Minute.Milliseconds())

		value += 10

		if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": value, "tx": value * 2}}}); err != nil {
			t.Fatalf("sample %d error = %v", step, err)
		}
	}

	clock.Set(baseMs + 400*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("Status() error = %v", err)
	}

	base, upper := counterTierTotals(t, store, nextWeek, nextWeek+4*time.Hour.Milliseconds(), agg.Step5m, agg.Step1h)

	if base != 160 || upper != 160 {
		t.Fatalf("next week 00:00-04:00 totals = T1 %d, T2 %d, want both 160", base, upper)
	}
}

func TestProbeRevSyncCatchUpRetry(t *testing.T) {
	baseMs := time.Date(2027, time.January, 5, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs + 5*time.Minute.Milliseconds())

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(false))
	config.RetryInterval = time.Second
	factory := &faultFactory{inner: osSegmentFactory{}, failSyncMatch: "/t2/"}
	config.segments = factory
	store := openTestStore(t, config)

	for minute, value := range []uint64{100, 120, 140, 160} {
		clock.Set(baseMs + int64(5+minute*15)*time.Minute.Milliseconds())

		if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": value, "tx": value * 2}}}); err != nil {
			t.Fatalf("sample %d error = %v", minute, err)
		}
	}

	factory.failSyncOnce.Store(true)
	clock.Set(baseMs + 66*time.Minute.Milliseconds())

	status, _ := store.Status(context.Background())

	if !status.Down {
		t.Fatal("store did not enter recovery after T2 Sync failure")
	}

	clock.Set(baseMs + 67*time.Minute.Milliseconds())

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 170, "tx": 340}}}); err != nil {
		t.Fatalf("post-recovery sample error = %v", err)
	}

	clock.Set(baseMs + 125*time.Minute.Milliseconds())

	if err := store.Close(context.Background()); err != nil {
		t.Fatalf("Close() error = %v", err)
	}

	store = openTestStore(t, config)
	base, upper := counterTierTotals(t, store, baseMs, baseMs+2*time.Hour.Milliseconds(), agg.Step5m, agg.Step1h)

	if base != 70 || upper != 70 {
		t.Fatalf("counter totals after catch-up retry = T1 %d, T2 %d, want both 70", base, upper)
	}
}

func assertUpperCatchUpCrashSafe(t *testing.T, trigger func(*testing.T, *Store, Config, int64)) {
	t.Helper()

	baseMs := time.Date(2027, time.January, 5, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs + 5*time.Minute.Milliseconds())

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(false))
	store := openTestStore(t, config)

	for minute, value := range []uint64{100, 120, 140, 160} {
		clock.Set(baseMs + int64(5+minute*15)*time.Minute.Milliseconds())

		if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": value, "tx": value * 2}}}); err != nil {
			t.Fatalf("sample %d error = %v", minute, err)
		}
	}

	clock.Set(baseMs + 62*time.Minute.Milliseconds())
	trigger(t, store, config, baseMs)
	simulateCrashWithoutFlush(t, store)

	clock.Set(baseMs + 63*time.Minute.Milliseconds())

	store = openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 170, "tx": 340}}}); err != nil {
		t.Fatalf("post-crash sample error = %v", err)
	}

	clock.Set(baseMs + 125*time.Minute.Milliseconds())

	if err := store.Close(context.Background()); err != nil {
		t.Fatalf("Close() after crash recovery error = %v", err)
	}

	store = openTestStore(t, config)
	baseTotal, upperTotal := counterTierTotals(t, store, baseMs, baseMs+2*time.Hour.Milliseconds(), agg.Step5m, agg.Step1h)

	if baseTotal != 70 || upperTotal != 70 {
		t.Fatalf("counter totals after crash = T1 %d, T2 %d, want both 70", baseTotal, upperTotal)
	}
}

func TestOpenRepairReadsOnlyLowerTierAfterNewestUpperRow(t *testing.T) {
	now := time.Date(2027, time.January, 15, 12, 15, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(now)

	offset := int64(0)
	declaration := gaugeDeclaration("probe")
	declaration.Series.Step = "5m"
	config := testConfig(t, clock, &offset, declaration)
	factory := &countingTierFactory{inner: osSegmentFactory{}}
	config.segments = factory

	for age := 34; age >= 0; age-- {
		dayStart := time.Date(2027, time.January, 15, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -age).UnixMilli()
		path := filepath.Join(config.Dir, "history", "probe", "health", declarationLayoutID(t, declaration), "t1", time.UnixMilli(dayStart).UTC().Format("20060102")+".seg")

		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}

		file, err := segment.Create(path, segment.Header{
			Kind:           segment.KindGauge,
			StepSeconds:    uint32(agg.Step5m / 1000),
			SegmentStartMS: dayStart,
			PluginID:       "probe",
			SeriesID:       "health",
			Fields:         []segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}},
		})
		if err != nil {
			t.Fatal(err)
		}

		rows := make([]segment.Row, 24)

		for hour := range rows {
			bucketStart := dayStart + int64(hour)*time.Hour.Milliseconds()
			rows[hour] = segment.Row{
				Seconds: uint32((bucketStart - dayStart) / 1000),
				Gauge:   []segment.GaugeValue{{Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}, {Average: 2, Minimum: 2, Maximum: 2, Last: 2, Count: 1}},
			}
		}

		if err := file.Append(segment.Block{Rows: rows}); err != nil {
			t.Fatal(err)
		}

		if err := file.Sync(); err != nil {
			t.Fatal(err)
		}

		if err := file.Close(); err != nil {
			t.Fatal(err)
		}
	}

	upperStart := segmentStart(agg.Tier2, now-2*time.Hour.Milliseconds())

	writeGaugeTestSegment(t, config.Dir, "probe", "health", declarationLayoutID(t, declaration), agg.Tier2, upperStart,
		[]segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}}, segment.Block{Rows: []segment.Row{{
			Seconds: uint32((agg.BucketStart(now-2*time.Hour.Milliseconds(), agg.Tier2.StepMs()) - upperStart) / 1000),
			Gauge:   []segment.GaugeValue{{Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}, {Average: 2, Minimum: 2, Maximum: 2, Last: 2, Count: 1}},
		}}})

	store := openTestStore(t, config)

	if got := factory.tierOneReads.Load(); got > 4 {
		t.Fatalf("T1 read-only opens during Open = %d, want at most 4 recent opens", got)
	}

	result, err := store.Query(context.Background(), "probe", "health", QueryOptions{
		FromMs: now - 75*time.Minute.Milliseconds(),
		ToMs:   now,
		StepMs: agg.Step1h,
	})
	if err != nil || len(result.Rows) != 2 {
		t.Fatalf("repaired hourly rows = %+v, %v, want closed bucket and open bucket", result.Rows, err)
	}
}

func TestCloseDerivesClosedUpperBucketsWithOneTierWalk(t *testing.T) {
	baseMs := time.Date(2027, time.January, 15, 10, 5, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	declaration := gaugeDeclaration("probe")
	declaration.Series.Step = "5m"
	config := testConfig(t, clock, &offset, declaration)
	factory := &countingTierFactory{inner: osSegmentFactory{}}
	config.segments = factory
	store := openTestStore(t, config)

	if _, err := store.call(context.Background(), func(state *storeState) (any, error) {
		state.lastSampleFlush = baseMs + 2*time.Hour.Milliseconds()

		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 10}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(baseMs + time.Hour.Milliseconds())

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 20}}}); err != nil {
		t.Fatal(err)
	}

	before := factory.tierOneReads.Load()

	clock.Set(baseMs + 3*time.Hour.Milliseconds() + 5*time.Minute.Milliseconds())

	_, err := store.Status(context.Background())
	if err != nil {
		t.Fatalf("sample flush error = %v", err)
	}

	if got := factory.tierOneReads.Load() - before; got != 1 {
		t.Fatalf("T1 read-only opens for two closed buckets = %d, want one tier walk", got)
	}
}

func assertCounterTierTotals(t *testing.T, store *Store, fromMs int64, want uint64) {
	t.Helper()

	baseResult, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{FromMs: fromMs, ToMs: fromMs + 2*time.Hour.Milliseconds(), StepMs: agg.Step5m})
	if err != nil {
		t.Fatal(err)
	}

	upperResult, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{FromMs: fromMs, ToMs: fromMs + 2*time.Hour.Milliseconds(), StepMs: agg.Step1h})
	if err != nil {
		t.Fatal(err)
	}

	if gotBase, gotUpper := sumCounterField(baseResult.Rows), sumCounterField(upperResult.Rows); gotBase != want || gotUpper != want {
		t.Fatalf("counter totals = T1 %d, T2 %d, want both %d", gotBase, gotUpper, want)
	}
}

func counterTierTotals(t *testing.T, store *Store, fromMs, toMs, baseStepMs, upperStepMs int64) (uint64, uint64) {
	t.Helper()

	base, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{FromMs: fromMs, ToMs: toMs, StepMs: baseStepMs})
	if err != nil {
		t.Fatal(err)
	}

	upper, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{FromMs: fromMs, ToMs: toMs, StepMs: upperStepMs})
	if err != nil {
		t.Fatal(err)
	}

	return sumCounterField(base.Rows), sumCounterField(upper.Rows)
}

func TestUpperTierWritesOneRowPerKeyPerHour(t *testing.T) {
	baseMs := time.Date(2027, time.January, 4, 0, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	declaration := SeriesDeclaration{
		PluginID: "traffic",
		Series: manifest.HistorySeries{
			ID:      "clients",
			Kind:    manifest.HistoryKindGauge,
			Step:    "1m",
			Keyed:   true,
			MaxKeys: 100,
			Fields:  []manifest.HistoryField{{Name: "rate", Unit: "count"}},
		},
	}
	config := testConfig(t, clock, &offset, declaration)
	store := openTestStore(t, config)

	for quarter := 0; quarter < 96; quarter++ {
		samples := make([]Sample, 100)

		for client := range samples {
			samples[client] = Sample{
				Key:    fmt.Sprintf("client-%03d", client),
				Values: map[string]float64{"rate": float64(quarter + client)},
			}
		}

		if result, err := store.EnqueueSamples(context.Background(), "traffic", "clients", samples); err != nil || result.DroppedKeys != 0 {
			t.Fatalf("EnqueueSamples(quarter %d) = %+v, %v", quarter, result, err)
		}

		clock.Set(baseMs + int64(quarter+1)*15*time.Minute.Milliseconds())

		if _, err := store.Status(context.Background()); err != nil {
			t.Fatalf("Status(quarter %d) error = %v", quarter, err)
		}
	}

	paths, globErr := filepath.Glob(filepath.Join(config.Dir, "history", "traffic", "clients", declarationLayoutID(t, declaration), "t2", "*.seg"))

	if globErr != nil || len(paths) != 1 {
		t.Fatalf("T2 segment paths = %v, %v, want one", paths, globErr)
	}

	file, openErr := segment.OpenReadOnly(paths[0])

	if openErr != nil {
		t.Fatal(openErr)
	}

	var rows int

	if err := file.ForEachBlock(func(_ int64, block segment.Block) error {
		rows += len(block.Rows)

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	if err := file.Close(); err != nil {
		t.Fatal(err)
	}

	info, err := os.Stat(paths[0])
	if err != nil {
		t.Fatal(err)
	}

	if rows != 2_400 {
		t.Fatalf("T2 rows = %d (%d bytes), want one hourly row for each of 100 clients", rows, info.Size())
	}

	t.Logf("one day T2 segment: %d bytes for %d rows (100 clients × 24 hours)", info.Size(), rows)
}

func TestEndedWritersCloseAcrossSegmentBoundaries(t *testing.T) {
	baseMs := time.Date(2027, time.January, 4, 0, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, gaugeDeclaration("probe"))
	store := openTestStore(t, config)

	for interval := 0; interval < 4*24*4; interval++ {
		if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": float64(interval)}}}); err != nil {
			t.Fatal(err)
		}

		clock.Set(baseMs + int64(interval+1)*15*time.Minute.Milliseconds())

		if _, err := store.Status(context.Background()); err != nil {
			t.Fatal(err)
		}
	}

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 10_000}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(clock.Now() + 15*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatal(err)
	}

	value, err := store.call(context.Background(), func(state *storeState) (any, error) {
		return len(state.writers), nil
	})
	if err != nil {
		t.Fatal(err)
	}

	if value.(int) != 3 {
		t.Fatalf("open writer count = %d, want one live T0, T1, and T2 segment", value.(int))
	}
}

func TestSetSeriesPreservesKeptUnanchoredBuffer(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(123_456)

	config := testConfig(t, clock, nil, gaugeDeclaration("probe"))
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 42}}}); err != nil {
		t.Fatal(err)
	}

	if err := store.SetSeries(context.Background(), []SeriesDeclaration{gaugeDeclaration("probe")}); err != nil {
		t.Fatalf("SetSeries() error = %v", err)
	}

	if err := store.SetClockAnchor(context.Background(), true, 0); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	result, err := store.Query(context.Background(), "probe", "health", QueryOptions{FromMs: 0, ToMs: 200_000, StepMs: agg.Step1m})
	if err != nil || len(result.Rows) != 1 || result.Rows[0].Gauge[1].Last != 42 {
		t.Fatalf("rows after SetSeries() = %+v, %v, want preserved boot sample", result.Rows, err)
	}
}

func TestSetSeriesDisableEnablePreservesBufferedRows(t *testing.T) {
	baseMs := time.Date(2027, time.January, 4, 12, 5, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	declaration := gaugeDeclaration("probe")
	config := testConfig(t, clock, &offset, declaration)
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 42}}}); err != nil {
		t.Fatalf("initial EnqueueSamples() error = %v", err)
	}

	if err := store.SetSeries(context.Background(), nil); err != nil {
		t.Fatalf("SetSeries(disabled) error = %v", err)
	}

	if err := store.SetSeries(context.Background(), []SeriesDeclaration{declaration}); err != nil {
		t.Fatalf("SetSeries(enabled) error = %v", err)
	}

	result, err := store.Query(context.Background(), "probe", "health", QueryOptions{
		FromMs: baseMs - 5*time.Minute.Milliseconds(),
		ToMs:   baseMs + time.Hour.Milliseconds(),
		StepMs: agg.Step1h,
	})
	if err != nil || len(result.Rows) != 1 || result.Rows[0].Gauge[1].Last != 42 {
		t.Fatalf("rows after disable-enable = %+v, %v, want preserved buffered row", result.Rows, err)
	}
}

func TestSetSeriesMaxKeysUpdatePreservesUnanchoredRows(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(123_456)

	declaration := gaugeDeclaration("probe")
	declaration.Series.Keyed = true
	declaration.Series.MaxKeys = 3
	updated := declaration
	updated.Series.MaxKeys = 2
	config := testConfig(t, clock, nil, declaration)
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "health", []Sample{{Key: "client-a", Values: map[string]float64{"up": 1, "rtt": 42}}}); err != nil {
		t.Fatalf("initial EnqueueSamples() error = %v", err)
	}

	if err := store.SetSeries(context.Background(), []SeriesDeclaration{updated}); err != nil {
		t.Fatalf("SetSeries(maxKeys) error = %v", err)
	}

	if err := store.SetClockAnchor(context.Background(), true, 0); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	result, err := store.Query(context.Background(), "probe", "health", QueryOptions{
		FromMs: 0,
		ToMs:   200_000,
		StepMs: agg.Step1m,
		Keys:   []string{"client-a"},
	})
	if err != nil || len(result.Rows) != 1 || result.Rows[0].Gauge[1].Last != 42 {
		t.Fatalf("rows after maxKeys update = %+v, %v, want preserved unanchored row", result.Rows, err)
	}
}

func TestLayoutChangeUsesSeparateFoldersAndOtherSeriesKeepsRunning(t *testing.T) {
	baseMs := time.Date(2027, time.January, 4, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	oldProbe := gaugeDeclaration("probe")
	other := gaugeDeclaration("other")
	config := testConfig(t, clock, &offset, oldProbe, other)
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 10}}}); err != nil {
		t.Fatal(err)
	}

	if err := enqueueSamples(store, "other", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 20}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(baseMs + 15*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatal(err)
	}

	oldPaths, globErr := filepath.Glob(filepath.Join(config.Dir, "history", "probe", "health", declarationLayoutID(t, oldProbe), "t0", "*.seg"))

	if globErr != nil || len(oldPaths) != 1 {
		t.Fatalf("old layout files = %v, %v, want one", oldPaths, globErr)
	}

	newProbe := oldProbe
	newProbe.Series.Fields = append(newProbe.Series.Fields, manifest.HistoryField{Name: "loss", Unit: "ratio"})
	newLayoutID := declarationLayoutID(t, newProbe)

	if err := store.SetSeries(context.Background(), []SeriesDeclaration{newProbe, other}); err != nil {
		t.Fatalf("SetSeries() layout update error = %v", err)
	}

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 0.5, "rtt": 30, "loss": 0.25}}}); err != nil {
		t.Fatalf("updated probe sample error = %v", err)
	}

	if err := enqueueSamples(store, "other", "health", []Sample{{Values: map[string]float64{"up": 0, "rtt": 40}}}); err != nil {
		t.Fatalf("other sample after layout update error = %v", err)
	}

	clock.Set(baseMs + 30*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("flush after layout update error = %v", err)
	}

	newPaths, err := filepath.Glob(filepath.Join(config.Dir, "history", "probe", "health", newLayoutID, "t0", "*.seg"))
	if err != nil || len(newPaths) != 1 {
		t.Fatalf("new layout files = %v, %v, want one separate file", newPaths, err)
	}

	if _, statErr := os.Stat(oldPaths[0]); statErr != nil {
		t.Fatalf("old layout file moved during update: %v", statErr)
	}

	probeRows, err := store.Query(context.Background(), "probe", "health", QueryOptions{FromMs: baseMs, ToMs: baseMs + agg.Step1h, StepMs: agg.Step1m})
	if err != nil || len(probeRows.Rows) != 1 || len(probeRows.Rows[0].Gauge) != 3 || probeRows.Rows[0].Gauge[2].Last != 0.25 {
		t.Fatalf("updated probe rows = %+v, %v, want only new layout row", probeRows.Rows, err)
	}

	otherRows, err := store.Query(context.Background(), "other", "health", QueryOptions{FromMs: baseMs, ToMs: baseMs + agg.Step1h, StepMs: agg.Step1m})
	if err != nil || len(otherRows.Rows) != 2 {
		t.Fatalf("other rows = %+v, %v, want both rows", otherRows.Rows, err)
	}

	if setErr := store.SetSeries(context.Background(), []SeriesDeclaration{oldProbe, other}); setErr != nil {
		t.Fatalf("SetSeries() rollback layout error = %v", setErr)
	}

	rolledBackRows, err := store.Query(context.Background(), "probe", "health", QueryOptions{FromMs: baseMs, ToMs: baseMs + agg.Step1h, StepMs: agg.Step1m})
	if err != nil || len(rolledBackRows.Rows) != 1 || rolledBackRows.Rows[0].Gauge[0].Last != 1 {
		t.Fatalf("rolled-back probe rows = %+v, %v, want old layout row", rolledBackRows.Rows, err)
	}

	status, err := store.PluginStatus(context.Background(), "probe")
	var expectedUsed int64
	pluginRoot := filepath.Join(config.Dir, "history", "probe")

	if walkErr := filepath.Walk(pluginRoot, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}

		if !info.IsDir() {
			expectedUsed += info.Size()
		}

		return nil
	}); walkErr != nil {
		t.Fatalf("walk retained probe history: %v", walkErr)
	}

	if err != nil || status.UsedBytes != expectedUsed || expectedUsed == 0 {
		t.Fatalf("PluginStatus(probe) = %+v, %v, want all retained layout bytes %d", status, err, expectedUsed)
	}
}

func TestRollbackRetainsOldLayoutUnderSpacePressureBeforeGrace(t *testing.T) {
	baseMs := time.Date(2027, time.January, 4, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	oldProbe := gaugeDeclaration("probe")
	other := gaugeDeclaration("other")
	config := testConfig(t, clock, &offset, oldProbe, other)
	freeChecks := 0
	forcePressure := false
	config.StatFreeBytes = func(string) (uint64, error) {
		if !forcePressure {
			return 1 << 30, nil
		}

		freeChecks++

		if freeChecks == 1 {
			return 0, nil
		}

		return 1 << 30, nil
	}

	oldTime := baseMs - 8*time.Hour.Milliseconds()
	oldStart := segmentStart(agg.Tier0, oldTime)
	oldRowTime := agg.BucketStart(oldTime, agg.Step1m)
	fields := []segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}}
	oldPath := writeGaugeTestSegment(t, config.Dir, "probe", "health", declarationLayoutID(t, oldProbe), agg.Tier0, oldStart,
		fields, segment.Block{Rows: []segment.Row{{
			Seconds: uint32((oldRowTime - oldStart) / 1000),
			Gauge:   []segment.GaugeValue{{Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}, {Average: 10, Minimum: 10, Maximum: 10, Last: 10, Count: 1}},
		}}})
	ordinaryTime := baseMs - 16*time.Hour.Milliseconds()
	ordinaryStart := segmentStart(agg.Tier0, ordinaryTime)
	ordinaryRowTime := agg.BucketStart(ordinaryTime, agg.Step1m)
	ordinaryPath := writeGaugeTestSegment(t, config.Dir, "other", "health", declarationLayoutID(t, other), agg.Tier0, ordinaryStart,
		fields, segment.Block{Rows: []segment.Row{{
			Seconds: uint32((ordinaryRowTime - ordinaryStart) / 1000),
			Gauge:   []segment.GaugeValue{{Average: 2, Minimum: 2, Maximum: 2, Last: 2, Count: 1}, {Average: 20, Minimum: 20, Maximum: 20, Last: 20, Count: 1}},
		}}})

	dataStore := openTestStore(t, config)
	newProbe := oldProbe
	newProbe.Series.Step = "5m"

	if err := dataStore.SetSeries(context.Background(), []SeriesDeclaration{newProbe, other}); err != nil {
		t.Fatalf("declare candidate layout: %v", err)
	}

	clock.Set(baseMs + 5*time.Minute.Milliseconds())

	forcePressure = true
	freeChecks = 0

	if err := dataStore.SetLimit(context.Background(), DefaultLimitBytes); err != nil {
		t.Fatalf("apply full-history free-space pressure: %v", err)
	}

	if _, err := os.Stat(ordinaryPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ordinary older segment after pressure = %v, want evicted first", err)
	}

	if _, err := os.Stat(oldPath); err != nil {
		t.Fatalf("undeclared layout after five minutes of pressure = %v, want retained", err)
	}

	if err := dataStore.SetSeries(context.Background(), []SeriesDeclaration{oldProbe, other}); err != nil {
		t.Fatalf("restore old layout after failed update: %v", err)
	}

	result, err := dataStore.Query(context.Background(), "probe", "health", QueryOptions{
		FromMs: oldTime - agg.Step1m, ToMs: oldTime + agg.Step1h, StepMs: agg.Step1m,
	})
	if err != nil || len(result.Rows) != 1 || result.Rows[0].Gauge[0].Last != 1 {
		t.Fatalf("old layout rows after short failed update = %+v, %v; want original record", result.Rows, err)
	}
}

func TestLayoutChangeWriteFailureDoesNotAgeOldLayout(t *testing.T) {
	baseMs := time.Date(2027, time.January, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs - 10*24*time.Hour.Milliseconds())

	offset := int64(0)
	old := gaugeDeclaration("probe")
	other := gaugeDeclaration("other")
	config := testConfig(t, clock, &offset, old, other)
	factory := &failAppendFactory{inner: osSegmentFactory{}}
	config.segments = factory
	pressure := 0
	config.StatFreeBytes = func(string) (uint64, error) {
		if pressure > 0 {
			pressure--

			return 0, nil
		}

		return 1 << 30, nil
	}
	dataStore := openTestStore(t, config)
	fields := []segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}}
	oldPath := writeGaugeTestSegment(t, config.Dir, "probe", "health", declarationLayoutID(t, old), agg.Tier0,
		segmentStart(agg.Tier0, baseMs-8*time.Hour.Milliseconds()), fields)
	otherPath := writeGaugeTestSegment(t, config.Dir, "other", "health", declarationLayoutID(t, other), agg.Tier0,
		segmentStart(agg.Tier0, baseMs-16*time.Hour.Milliseconds()), fields)
	next := old
	next.Series.Step = "5m"
	ctx := context.Background()

	clock.Set(baseMs)

	if err := dataStore.SetSeries(ctx, []SeriesDeclaration{next, other}); err != nil {
		t.Fatalf("declare candidate layout: %v", err)
	}

	if err := enqueueSamples(dataStore, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 1}}}); err != nil {
		t.Fatalf("enqueue candidate sample: %v", err)
	}

	clock.Set(baseMs + time.Minute.Milliseconds())
	factory.fail.Store(true)

	if err := dataStore.SetSeries(ctx, []SeriesDeclaration{old, other}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("rollback with failed flush = %v, want unavailable", err)
	}

	factory.fail.Store(false)

	pressure = 1

	clock.Set(baseMs + 3*time.Minute.Milliseconds())

	if _, err := dataStore.Status(ctx); err != nil {
		t.Fatalf("status after store retry: %v", err)
	}

	if _, err := os.Stat(otherPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ordinary older segment after pressure = %v, want evicted first", err)
	}

	if _, err := os.Stat(oldPath); err != nil {
		t.Fatalf("old layout after failed flush and rollback window = %v, want retained", err)
	}
}

func TestUndeclaredSeriesUsesOrdinaryEvictionRank(t *testing.T) {
	baseMs := time.Date(2027, time.January, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	other := gaugeDeclaration("other")
	config := testConfig(t, clock, &offset, other)
	pressure := 0
	config.StatFreeBytes = func(string) (uint64, error) {
		if pressure > 0 {
			pressure--

			return 0, nil
		}

		return 1 << 30, nil
	}
	fields := []segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}}
	undeclared := gaugeDeclaration("probe")
	undeclaredPath := writeGaugeTestSegment(t, config.Dir, "probe", "health", declarationLayoutID(t, undeclared), agg.Tier2,
		segmentStart(agg.Tier2, baseMs), fields)
	ordinaryPath := writeGaugeTestSegment(t, config.Dir, "other", "health", declarationLayoutID(t, other), agg.Tier0,
		segmentStart(agg.Tier0, baseMs-20*time.Hour.Milliseconds()), fields)
	dataStore := openTestStore(t, config)

	clock.Set(baseMs + 61*time.Minute.Milliseconds())

	pressure = 1

	if err := dataStore.SetLimit(context.Background(), DefaultLimitBytes); err != nil {
		t.Fatalf("apply free-space pressure: %v", err)
	}

	if _, err := os.Stat(ordinaryPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ordinary older segment after pressure = %v, want evicted first", err)
	}

	if _, err := os.Stat(undeclaredPath); err != nil {
		t.Fatalf("undeclared plugin segment after pressure = %v, want ordinary rank", err)
	}
}

func TestHiddenLayoutOnOpenEvictsBeforeDeclaredLayout(t *testing.T) {
	baseMs := time.Date(2027, time.January, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	declared := gaugeDeclaration("probe")
	hidden := declared
	hidden.Series.Fields = []manifest.HistoryField{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "s"}}
	config := testConfig(t, clock, &offset, declared)
	pressure := 0
	config.StatFreeBytes = func(string) (uint64, error) {
		if pressure > 0 {
			pressure--

			return 0, nil
		}

		return 1 << 30, nil
	}

	type layoutFile struct {
		path   string
		hidden bool
	}

	files := make([]layoutFile, 0, 10)

	for _, declaration := range []struct {
		value  SeriesDeclaration
		hidden bool
	}{{declared, false}, {hidden, true}} {
		fields := []segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: declaration.value.Series.Fields[1].Unit}}

		for _, segmentCase := range []struct {
			tier agg.Tier
			back time.Duration
		}{{agg.Tier0, 0}, {agg.Tier0, 8 * time.Hour}, {agg.Tier1, 48 * time.Hour}, {agg.Tier2, 21 * 24 * time.Hour}, {agg.Tier2, 0}} {
			path := writeGaugeTestSegment(t, config.Dir, "probe", "health", declarationLayoutID(t, declaration.value),
				segmentCase.tier, segmentStart(segmentCase.tier, baseMs-segmentCase.back.Milliseconds()), fields)
			files = append(files, layoutFile{path: path, hidden: declaration.hidden})
		}
	}

	dataStore := openTestStore(t, config)
	ctx := context.Background()

	for range len(files) / 2 {
		pressure = 1

		if err := dataStore.SetLimit(ctx, DefaultLimitBytes); err != nil {
			t.Fatalf("apply full-history pressure: %v", err)
		}
	}

	var hiddenGone int
	var declaredGone int

	for _, file := range files {
		if _, err := os.Stat(file.path); errors.Is(err, os.ErrNotExist) {
			if file.hidden {
				hiddenGone++
			} else {
				declaredGone++
			}
		}
	}

	if hiddenGone != 5 || declaredGone != 0 {
		t.Fatalf("evicted after restart: hidden=%d declared=%d; want all 5 hidden files before any declared file", hiddenGone, declaredGone)
	}
}

func TestExpiredHiddenLayoutFoldersAreRemoved(t *testing.T) {
	baseMs := time.Date(2027, time.January, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	old := gaugeDeclaration("probe")
	config := testConfig(t, clock, &offset, old)
	oldID := declarationLayoutID(t, old)
	fields := []segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}}

	writeGaugeTestSegment(t, config.Dir, "probe", "health", oldID, agg.Tier0,
		segmentStart(agg.Tier0, baseMs-47*time.Hour.Milliseconds()), fields)
	writeGaugeTestSegment(t, config.Dir, "probe", "health", oldID, agg.Tier1,
		segmentStart(agg.Tier1, baseMs-24*time.Hour.Milliseconds()), fields)

	dataStore := openTestStore(t, config)
	next := old
	next.Series.Fields = []manifest.HistoryField{{Name: "up", Unit: "ratio"}}

	if err := dataStore.SetSeries(context.Background(), []SeriesDeclaration{next}); err != nil {
		t.Fatalf("change layout: %v", err)
	}

	clock.Set(baseMs + 200*24*time.Hour.Milliseconds())

	if err := dataStore.SetLimit(context.Background(), DefaultLimitBytes); err != nil {
		t.Fatalf("apply expired-history retention: %v", err)
	}

	oldDirectory := filepath.Join(config.Dir, "history", "probe", "health", oldID)

	if _, err := os.Stat(oldDirectory); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expired empty layout directory = %v, want removed", err)
	}
}

func TestHistoryLayoutIDValuesAreStable(t *testing.T) {
	if got := declarationLayoutID(t, gaugeDeclaration("probe")); got != "k0-3279afecaf8e08830ac05f9fb68de5f6" {
		t.Fatalf("gauge layout ID = %q, want stable folder name", got)
	}

	if got := declarationLayoutID(t, eventDeclaration("probe")); got != "k0-5d9649540e9ff8e8b84d47aea58226f3" {
		t.Fatalf("event layout ID = %q, want stable folder name", got)
	}
}

func TestReturningCounterLayoutRestoresItsOwnBaseline(t *testing.T) {
	baseMs := time.Date(2027, time.January, 4, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs + 5*time.Minute.Milliseconds())

	offset := int64(0)
	oldLayout := counterDeclaration(false)
	config := testConfig(t, clock, &offset, oldLayout)
	dataStore := openTestStore(t, config)

	for _, totals := range []struct{ rx, tx uint64 }{{100, 200}, {120, 240}} {
		if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": totals.rx, "tx": totals.tx}}}); err != nil {
			t.Fatalf("enqueue old-layout counters %+v: %v", totals, err)
		}

		clock.Set(clock.Now() + 5*time.Minute.Milliseconds())
	}

	newLayout := oldLayout
	newLayout.Series.Fields = append([]manifest.HistoryField(nil), oldLayout.Series.Fields...)
	newLayout.Series.Fields[0].Unit = "packets"

	if err := dataStore.SetSeries(context.Background(), []SeriesDeclaration{newLayout}); err != nil {
		t.Fatalf("change counter layout: %v", err)
	}

	clock.Set(baseMs + 30*time.Minute.Milliseconds())

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 500, "tx": 900}}}); err != nil {
		t.Fatalf("enqueue new-layout counter: %v", err)
	}

	clock.Set(baseMs + 3*time.Hour.Milliseconds())

	if err := dataStore.SetSeries(context.Background(), []SeriesDeclaration{oldLayout}); err != nil {
		t.Fatalf("return to old counter layout: %v", err)
	}

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 170, "tx": 340}}}); err != nil {
		t.Fatalf("enqueue returned-layout counter: %v", err)
	}

	clock.Set(baseMs + 3*time.Hour.Milliseconds() + 15*time.Minute.Milliseconds())

	if _, err := dataStore.Status(context.Background()); err != nil {
		t.Fatalf("flush returned-layout counter: %v", err)
	}

	base, upper := counterTierTotals(t, dataStore, baseMs, baseMs+4*time.Hour.Milliseconds(), agg.Step5m, agg.Step1h)

	if base != 70 || upper != 70 {
		t.Fatalf("returned counter layout totals = T1 %d, T2 %d; want old-layout delta 70", base, upper)
	}
}

func TestWriterRefusesHeaderMismatchInsideLayoutFolder(t *testing.T) {
	baseMs := time.Date(2027, time.January, 4, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	declaration := gaugeDeclaration("probe")
	config := testConfig(t, clock, &offset, declaration)
	dataStore := openTestStore(t, config)
	path := writeGaugeTestSegment(t, config.Dir, "probe", "health", declarationLayoutID(t, declaration), agg.Tier0,
		segmentStart(agg.Tier0, baseMs), []segment.Field{{Name: "up", Unit: "ratio"}})

	_, err := dataStore.call(context.Background(), func(state *storeState) (any, error) {
		return nil, func() error {
			_, writerErr := state.writer(path, segment.Header{
				Kind: segment.KindGauge, StepSeconds: uint32(agg.Step1m / 1000), SegmentStartMS: segmentStart(agg.Tier0, baseMs),
				PluginID: "probe", SeriesID: "health", Fields: []segment.Field{{Name: "up", Unit: "bytes"}},
			})

			return writerErr
		}()
	})
	if !errors.Is(err, segment.ErrInvalidHeader) {
		t.Fatalf("writer with colliding layout ID error = %v, want invalid header", err)
	}

	if _, err := os.Stat(path); err != nil {
		t.Fatalf("original segment after header mismatch = %v", err)
	}

	if archived, globErr := filepath.Glob(path + ".layout-old*"); globErr != nil || len(archived) != 0 {
		t.Fatalf("same-folder archived files = %v, %v; want none", archived, globErr)
	}
}

func TestUnanchoredLayoutChangeCountsDroppedSamples(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(600_000)

	oldProbe := gaugeDeclaration("probe")
	config := testConfig(t, clock, nil, oldProbe)
	dataStore := openTestStore(t, config)

	if err := enqueueSamples(dataStore, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 10}}}); err != nil {
		t.Fatal(err)
	}

	newProbe := oldProbe
	newProbe.Series.Fields = append(newProbe.Series.Fields, manifest.HistoryField{Name: "loss", Unit: "ratio"})

	if err := dataStore.SetSeries(context.Background(), []SeriesDeclaration{newProbe}); err != nil {
		t.Fatalf("SetSeries() unanchored layout update error = %v", err)
	}

	if err := enqueueSamples(dataStore, "probe", "health", []Sample{{Values: map[string]float64{"up": 0.5, "rtt": 30, "loss": 0.25}}}); err != nil {
		t.Fatalf("updated unanchored sample error = %v", err)
	}

	if err := dataStore.SetClockAnchor(context.Background(), true, 1_800_000_000_000-600_000); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	result, err := dataStore.Query(context.Background(), "probe", "health", QueryOptions{
		FromMs: 1_800_000_000_000, ToMs: 1_800_000_060_000, StepMs: agg.Step1m,
	})
	if err != nil || len(result.Rows) != 1 || len(result.Rows[0].Gauge) != 3 || result.Rows[0].Gauge[2].Last != 0.25 {
		t.Fatalf("anchored rows after layout change = %+v, %v; want only new layout row", result.Rows, err)
	}

	status, err := dataStore.Status(context.Background())
	if err != nil || status.Dropped.Samples != 1 {
		t.Fatalf("unanchored samples dropped = %+v, %v; want one old-layout sample", status.Dropped, err)
	}
}

func TestQueuedEventsFlushIntoTheirDeclaredLayout(t *testing.T) {
	baseMs := time.Date(2027, time.January, 4, 12, 0, 0, 0, time.UTC).UnixMilli()
	clock := &fakeBootClock{}

	clock.Set(600_000)

	offset := baseMs - 600_000
	oldEvents := eventDeclaration("probe")
	config := testConfig(t, clock, &offset, oldEvents)
	dataStore := openTestStore(t, config)

	if err := dataStore.EnqueueEvents(context.Background(), "probe", "outages", []Event{{Type: "down"}}); err != nil {
		t.Fatalf("enqueue old-layout event: %v", err)
	}

	newEvents := oldEvents
	newEvents.Series.Types = append(newEvents.Series.Types, "kick")

	if err := dataStore.SetSeries(context.Background(), []SeriesDeclaration{newEvents}); err != nil {
		t.Fatalf("SetSeries() event layout update error = %v", err)
	}

	if err := dataStore.EnqueueEvents(context.Background(), "probe", "outages", []Event{{Type: "kick"}}); err != nil {
		t.Fatalf("enqueue new-layout event: %v", err)
	}

	if err := dataStore.SetSeries(context.Background(), []SeriesDeclaration{oldEvents}); err != nil {
		t.Fatalf("SetSeries() event layout rollback error = %v", err)
	}

	oldResult, err := dataStore.Query(context.Background(), "probe", "outages", QueryOptions{
		FromMs: baseMs, ToMs: baseMs + time.Hour.Milliseconds(), EventLimit: 10,
	})
	if err != nil || len(oldResult.Events) != 1 || oldResult.Events[0].Type != "down" {
		t.Fatalf("old-layout events after return = %+v, %v; want only down", oldResult.Events, err)
	}
}

func TestDeletePluginRemovesFilesAndQueuedEvents(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(100_000)

	offset := int64(0)
	config := testConfig(t, clock, &offset, gaugeDeclaration("probe"), eventDeclaration("probe"), gaugeDeclaration("other"))
	store := openTestStore(t, config)

	if err := store.EnqueueEvents(context.Background(), "probe", "outages", []Event{{Type: "down"}}); err != nil {
		t.Fatal(err)
	}

	if err := enqueueSamples(store, "probe", "health", []Sample{{Values: map[string]float64{"up": 1, "rtt": 10}}}); err != nil {
		t.Fatal(err)
	}

	clock.Set(100_000 + 15*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("flush first layout before plugin delete: %v", err)
	}

	oldLayout := gaugeDeclaration("probe")
	newLayout := oldLayout
	newLayout.Series.Fields = append(newLayout.Series.Fields, manifest.HistoryField{Name: "loss", Unit: "ratio"})

	if err := store.SetSeries(context.Background(), []SeriesDeclaration{newLayout, eventDeclaration("probe"), gaugeDeclaration("other")}); err != nil {
		t.Fatalf("declare second layout before plugin delete: %v", err)
	}

	if _, err := store.EnqueueSamples(context.Background(), "probe", "health", []Sample{{
		Values: map[string]float64{"up": 0.5, "rtt": 20, "loss": 0.25},
	}}); err != nil {
		t.Fatalf("enqueue second-layout sample: %v", err)
	}

	clock.Set(100_000 + 30*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("flush second layout before plugin delete: %v", err)
	}

	if err := store.EnqueueEvents(context.Background(), "probe", "outages", []Event{{Type: "up"}}); err != nil {
		t.Fatalf("enqueue event before plugin delete: %v", err)
	}

	for _, declaration := range []SeriesDeclaration{oldLayout, newLayout} {
		path := filepath.Join(config.Dir, "history", "probe", "health", declarationLayoutID(t, declaration), "t0")
		entries, readErr := os.ReadDir(path)

		if readErr != nil || len(entries) == 0 {
			t.Fatalf("layout folder %s before delete = %v, %v; want retained file", path, entries, readErr)
		}
	}

	if err := store.DeletePlugin(context.Background(), "probe"); err != nil {
		t.Fatalf("DeletePlugin() error = %v", err)
	}

	if _, err := os.Stat(filepath.Join(config.Dir, "history", "probe")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("plugin history directory remains: %v", err)
	}

	if _, err := store.Query(context.Background(), "probe", "health", QueryOptions{FromMs: 0, ToMs: 200_000, StepMs: agg.Step1m}); !errors.Is(err, ErrUnknownSeries) {
		t.Fatalf("Query(deleted plugin) error = %v, want ErrUnknownSeries", err)
	}

	status, err := store.Status(context.Background())
	if err != nil || status.Dropped.Events != 1 {
		t.Fatalf("Status() after delete = %+v, %v, want dropped queued event", status, err)
	}

	if _, err := store.PluginStatus(context.Background(), "probe"); !errors.Is(err, ErrUnknownSeries) {
		t.Fatalf("PluginStatus(deleted plugin) error = %v, want ErrUnknownSeries", err)
	}

	if _, err := store.PluginStatus(context.Background(), "other"); err != nil {
		t.Fatalf("PluginStatus(other) error = %v", err)
	}
}

func TestPluginStatusReportsRetainedUndeclaredDirectory(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(100_000)

	offset := int64(0)
	config := testConfig(t, clock, &offset)
	store := openTestStore(t, config)
	retainedFile := filepath.Join(config.Dir, "history", "retired", "health", "k0-0123456789abcdef0123456789abcdef", "t0", "record.seg")

	writeSizedFile(t, retainedFile, 1234)

	status, err := store.PluginStatus(context.Background(), "retired")
	if err != nil || status.UsedBytes != 1234 {
		t.Fatalf("PluginStatus(retired) = %+v, %v, want retained directory usage", status, err)
	}
}

func sumCounterField(rows []ReadRow) uint64 {
	var total uint64

	for _, row := range rows {
		total += row.CounterSums[0]
	}

	return total
}

func TestRestartRestoresCounterBaselineWithoutDoubleCount(t *testing.T) {
	const baseMs int64 = 1_800_000_000_000
	clock := &fakeBootClock{}

	clock.Set(baseMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(false))
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 100, "tx": 200}}}); err != nil {
		t.Fatalf("first counter sample error = %v", err)
	}

	clock.Set(baseMs + 15*time.Minute.Milliseconds())

	if _, err := store.Status(context.Background()); err != nil {
		t.Fatalf("first flush error = %v", err)
	}

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 150, "tx": 260}}}); err != nil {
		t.Fatalf("unflushed counter sample error = %v", err)
	}

	simulateCrashWithoutFlush(t, store)

	clock.Set(baseMs + 16*time.Minute.Milliseconds())

	store = openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{{Counters: map[string]uint64{"rx": 180, "tx": 300}}}); err != nil {
		t.Fatalf("second counter sample error = %v", err)
	}

	if err := store.Close(context.Background()); err != nil {
		t.Fatalf("second Close() error = %v", err)
	}

	clock.Set(baseMs + 17*time.Minute.Milliseconds())

	store = openTestStore(t, config)
	result, err := store.Query(context.Background(), "probe", "traffic", QueryOptions{FromMs: baseMs, ToMs: baseMs + agg.Step1h, StepMs: agg.Step1h})
	if err != nil {
		t.Fatalf("Query() error = %v", err)
	}

	if len(result.Rows) != 1 || result.Rows[0].CounterSums[0] != 80 || result.Rows[0].CounterSums[1] != 100 {
		t.Fatalf("counter rows = %+v, want exact recovered deltas 80 and 100", result.Rows)
	}
}

func simulateCrashWithoutFlush(t *testing.T, store *Store) {
	t.Helper()

	_, err := store.call(context.Background(), func(state *storeState) (any, error) {
		state.stopping = true
		closeErr := state.closeFiles()
		unlockErr := state.unlock()

		return nil, errors.Join(closeErr, unlockErr)
	})
	if err != nil {
		t.Fatalf("simulate crash cleanup error = %v", err)
	}

	store.ticks.Stop()
}

func writeSizedFile(t *testing.T, path string, size int) {
	t.Helper()

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(path, make([]byte, size), 0o600); err != nil {
		t.Fatal(err)
	}
}

func touchFile(t *testing.T, path string, timeMs int64) {
	t.Helper()

	stamp := time.UnixMilli(timeMs)

	if err := os.Chtimes(path, stamp, stamp); err != nil {
		t.Fatal(err)
	}
}

func markNewerSegmentVersion(t testing.TB, path string) {
	t.Helper()

	file, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := file.WriteAt([]byte{2, 0}, 8); err != nil {
		_ = file.Close()

		t.Fatal(err)
	}

	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
}

func seedGaugeSegment(t testing.TB, root, pluginID, seriesID string, tier agg.Tier, timeMs int64) string {
	t.Helper()

	start := segmentStart(tier, timeMs)
	stamp := time.UnixMilli(start).UTC()
	var name string

	switch tier {
	case agg.Tier0:
		name = stamp.Format("20060102T15") + ".seg"
	case agg.Tier1:
		name = stamp.Format("20060102") + ".seg"
	case agg.Tier2:
		year, week := stamp.ISOWeek()
		name = fmt.Sprintf("%04d%02d.seg", year, week)
	}

	path := filepath.Join(root, "history", pluginID, seriesID, testGaugeLayoutID(t, pluginID, seriesID, false), tierName(tier), name)

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}

	header := segment.Header{
		Kind:           segment.KindGauge,
		StepSeconds:    uint32(tier.StepMs() / 1000),
		SegmentStartMS: start,
		PluginID:       pluginID,
		SeriesID:       seriesID,
		Fields:         []segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}},
	}
	file, err := segment.Create(path, header)
	if err != nil {
		t.Fatal(err)
	}

	seconds := uint32((agg.BucketStart(timeMs, tier.StepMs()) - start) / 1000)

	if err := file.Append(segment.Block{Rows: []segment.Row{{
		Seconds: seconds,
		Gauge: []segment.GaugeValue{
			{Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1},
			{Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1},
		},
	}}}); err != nil {
		t.Fatal(err)
	}

	if err := file.Sync(); err != nil {
		t.Fatal(err)
	}

	if err := file.Close(); err != nil {
		t.Fatal(err)
	}

	return path
}

func writeGaugeTestSegment(
	t testing.TB,
	root, pluginID, seriesID string,
	layoutID string,
	tier agg.Tier,
	segmentStartMs int64,
	fields []segment.Field,
	blocks ...segment.Block,
) string {
	t.Helper()

	stamp := time.UnixMilli(segmentStartMs).UTC()
	var name string

	switch tier {
	case agg.Tier0:
		name = stamp.Format("20060102T15") + ".seg"
	case agg.Tier1:
		name = stamp.Format("20060102") + ".seg"
	case agg.Tier2:
		year, week := stamp.ISOWeek()
		name = fmt.Sprintf("%04d%02d.seg", year, week)
	}

	path := filepath.Join(root, "history", pluginID, seriesID, layoutID, tierName(tier), name)

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}

	file, err := segment.Create(path, segment.Header{
		Kind:           segment.KindGauge,
		StepSeconds:    uint32(tier.StepMs() / 1000),
		SegmentStartMS: segmentStartMs,
		PluginID:       pluginID,
		SeriesID:       seriesID,
		Fields:         fields,
	})
	if err != nil {
		t.Fatal(err)
	}

	for _, block := range blocks {
		if err := file.Append(block); err != nil {
			_ = file.Close()

			t.Fatalf("append gauge test block: %v", err)
		}
	}

	if err := file.Sync(); err != nil {
		_ = file.Close()

		t.Fatalf("sync gauge test segment: %v", err)
	}

	if err := file.Close(); err != nil {
		t.Fatalf("close gauge test segment: %v", err)
	}

	return path
}

func seedKeyedGaugeSegment(t testing.TB, root, pluginID, seriesID string, timeMs int64, key string) string {
	t.Helper()

	tier := agg.Tier0
	start := segmentStart(tier, timeMs)
	stamp := time.UnixMilli(start).UTC()
	path := filepath.Join(root, "history", pluginID, seriesID, testGaugeLayoutID(t, pluginID, seriesID, true), tierName(tier), stamp.Format("20060102T15")+".seg")

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}

	file, err := segment.Create(path, segment.Header{
		Kind:           segment.KindGauge,
		StepSeconds:    uint32(tier.StepMs() / 1000),
		SegmentStartMS: start,
		PluginID:       pluginID,
		SeriesID:       seriesID,
		Fields:         []segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}},
	})
	if err != nil {
		t.Fatal(err)
	}

	bucketStart := agg.BucketStart(timeMs, tier.StepMs())

	if err := file.Append(segment.Block{
		Keys: []segment.DictionaryEntry{{Index: 1, Key: key}},
		Rows: []segment.Row{{
			Seconds:  uint32((bucketStart - start) / 1000),
			KeyIndex: 1,
			Gauge:    []segment.GaugeValue{{Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}, {Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}},
		}},
	}); err != nil {
		t.Fatal(err)
	}

	if err := file.Sync(); err != nil {
		t.Fatal(err)
	}

	if err := file.Close(); err != nil {
		t.Fatal(err)
	}

	return path
}

func BenchmarkQuery35DayRange100ClientsOneKey(b *testing.B) {
	nowMs := time.Date(2027, time.January, 15, 12, 0, 0, 0, time.UTC).UnixMilli()
	root := b.TempDir()
	var diskBytes int64
	declaration := gaugeDeclaration("probe")
	declaration.Series.Keyed = true
	declaration.Series.MaxKeys = 100

	fromMs := nowMs - int64(35*24*time.Hour/time.Millisecond)
	stepMs := agg.Step5m
	firstDay := time.UnixMilli(fromMs).UTC()
	dayStart := time.Date(firstDay.Year(), firstDay.Month(), firstDay.Day(), 0, 0, 0, 0, time.UTC).UnixMilli()

	for dayStart < nowMs {
		path := filepath.Join(root, "history", "probe", "health", declarationLayoutID(b, declaration), "t1", time.UnixMilli(dayStart).UTC().Format("20060102")+".seg")

		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			b.Fatal(err)
		}

		file, createErr := segment.Create(path, segment.Header{
			Kind:           segment.KindGauge,
			StepSeconds:    uint32(stepMs / 1000),
			SegmentStartMS: dayStart,
			PluginID:       "probe",
			SeriesID:       "health",
			Fields:         []segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}},
		})

		if createErr != nil {
			b.Fatal(createErr)
		}

		segmentFrom := max(fromMs, dayStart)
		segmentTo := min(nowMs, dayStart+segmentSpanMs(agg.Tier1))
		firstBucket := agg.BucketStart(segmentFrom, stepMs)
		bucketCount := int((segmentTo - firstBucket) / stepMs)

		for flushStart := 0; flushStart < bucketCount; flushStart += 3 {
			block := segment.Block{}

			if flushStart == 0 {
				block.Keys = make([]segment.DictionaryEntry, 100)

				for keyIndex := range block.Keys {
					block.Keys[keyIndex] = segment.DictionaryEntry{Index: uint16(keyIndex + 1), Key: fmt.Sprintf("client-%03d", keyIndex)}
				}
			}

			for bucketIndex := flushStart; bucketIndex < min(flushStart+3, bucketCount); bucketIndex++ {
				bucketStart := firstBucket + int64(bucketIndex)*stepMs

				for keyIndex := 0; keyIndex < 100; keyIndex++ {
					block.Rows = append(block.Rows, segment.Row{
						Seconds:  uint32((bucketStart - dayStart) / 1000),
						KeyIndex: uint16(keyIndex + 1),
						Gauge:    []segment.GaugeValue{{Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}, {Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}},
					})
				}
			}

			if err := file.Append(block); err != nil {
				b.Fatal(err)
			}

			if err := file.Sync(); err != nil {
				b.Fatal(err)
			}
		}

		if err := file.Close(); err != nil {
			b.Fatal(err)
		}

		info, err := os.Stat(path)
		if err != nil {
			b.Fatal(err)
		}

		diskBytes += info.Size()
		dayStart += segmentSpanMs(agg.Tier1)
	}

	clock := &fakeBootClock{}

	clock.Set(nowMs)

	offset := int64(0)
	config := Config{
		Dir:           root,
		BootID:        [16]byte{1},
		BootNowMs:     clock.Now,
		Series:        []SeriesDeclaration{declaration},
		ClockOffsetMs: &offset,
		StatFreeBytes: func(string) (uint64, error) { return 1 << 30, nil },
		NewTicker: func(time.Duration) Ticker {
			return &fakeTicker{channel: make(chan time.Time)}
		},
	}
	store, err := Open(config)
	if err != nil {
		b.Fatal(err)
	}

	b.Cleanup(func() { _ = store.Close(context.Background()) })
	b.ReportAllocs()
	b.ResetTimer()

	for range b.N {
		_, err := store.Query(context.Background(), "probe", "health", QueryOptions{
			FromMs: fromMs,
			ToMs:   nowMs,
			StepMs: stepMs,
			Keys:   []string{"client-000"},
		})
		if err != nil {
			b.Fatal(err)
		}
	}

	b.ReportMetric(float64(diskBytes), "fixture-B")
	b.ReportMetric(100, "clients")
	b.ReportMetric(35, "days")
}

func BenchmarkOpenRepair35DayT1100Clients(b *testing.B) {
	nowMs := time.Date(2027, time.January, 15, 12, 0, 0, 0, time.UTC).UnixMilli()
	fromMs := nowMs - int64(35*24*time.Hour/time.Millisecond)

	for _, warm := range []bool{false, true} {
		name := "cold"

		if warm {
			name = "warm"
		}

		b.Run(name, func(b *testing.B) {
			root := b.TempDir()
			diskBytes := seedOpenReviewFixture(b, root, nowMs)
			clock := &fakeBootClock{}

			clock.Set(nowMs)

			declaration := gaugeDeclaration("probe")
			declaration.Series.Step = "5m"
			declaration.Series.Keyed = true
			declaration.Series.MaxKeys = 100
			offset := int64(0)
			config := Config{
				Dir:           root,
				BootNowMs:     clock.Now,
				Series:        []SeriesDeclaration{declaration},
				ClockOffsetMs: &offset,
				LimitBytes:    MaxLimitBytes,
				StatFreeBytes: func(string) (uint64, error) { return 1 << 30, nil },
				NewTicker: func(time.Duration) Ticker {
					return &fakeTicker{channel: make(chan time.Time)}
				},
			}

			if warm {
				store, err := Open(config)
				if err != nil {
					b.Fatal(err)
				}

				if err := store.Close(context.Background()); err != nil {
					b.Fatal(err)
				}
			}

			runtime.GC()

			var before runtime.MemStats

			runtime.ReadMemStats(&before)

			stopPeak := startHeapPeakSampler()

			b.ReportAllocs()
			b.ResetTimer()

			for range b.N {
				store, err := Open(config)
				if err != nil {
					b.Fatal(err)
				}

				if err := store.Close(context.Background()); err != nil {
					b.Fatal(err)
				}
			}

			b.StopTimer()

			peak := stopPeak()

			if peak < before.HeapAlloc {
				peak = before.HeapAlloc
			}

			b.ReportMetric(float64(peak-before.HeapAlloc), "peak-open-heap-B")
			b.ReportMetric(float64(diskBytes), "fixture-B")
			b.ReportMetric(1_008_000, "source-rows")
			b.ReportMetric(100, "clients")
			b.ReportMetric(35, "days")
			b.ReportMetric(float64(fromMs), "fixture-from-ms")
		})
	}
}

func seedOpenReviewFixture(b *testing.B, root string, nowMs int64) int64 {
	var diskBytes int64
	fromMs := nowMs - int64(35*24*time.Hour/time.Millisecond)
	stepMs := agg.Step5m
	firstDay := time.UnixMilli(fromMs).UTC()
	dayStart := time.Date(firstDay.Year(), firstDay.Month(), firstDay.Day(), 0, 0, 0, 0, time.UTC).UnixMilli()

	for dayStart < nowMs {
		path := filepath.Join(root, "history", "probe", "health", testGaugeLayoutID(b, "probe", "health", false), "t1", time.UnixMilli(dayStart).UTC().Format("20060102")+".seg")

		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			b.Fatal(err)
		}

		file, createErr := segment.Create(path, segment.Header{
			Kind:           segment.KindGauge,
			StepSeconds:    uint32(stepMs / 1000),
			SegmentStartMS: dayStart,
			PluginID:       "probe",
			SeriesID:       "health",
			Fields:         []segment.Field{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}},
		})

		if createErr != nil {
			b.Fatal(createErr)
		}

		segmentFrom := max(fromMs, dayStart)
		segmentTo := min(nowMs, dayStart+segmentSpanMs(agg.Tier1))
		firstBucket := agg.BucketStart(segmentFrom, stepMs)
		bucketCount := int((segmentTo - firstBucket) / stepMs)

		for flushStart := 0; flushStart < bucketCount; flushStart += 3 {
			block := segment.Block{}

			if flushStart == 0 {
				block.Keys = make([]segment.DictionaryEntry, 100)

				for keyIndex := range block.Keys {
					block.Keys[keyIndex] = segment.DictionaryEntry{Index: uint16(keyIndex + 1), Key: fmt.Sprintf("client-%03d", keyIndex)}
				}
			}

			for bucketIndex := flushStart; bucketIndex < min(flushStart+3, bucketCount); bucketIndex++ {
				bucketStart := firstBucket + int64(bucketIndex)*stepMs

				for keyIndex := 0; keyIndex < 100; keyIndex++ {
					block.Rows = append(block.Rows, segment.Row{
						Seconds:  uint32((bucketStart - dayStart) / 1000),
						KeyIndex: uint16(keyIndex + 1),
						Gauge:    []segment.GaugeValue{{Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}, {Average: 1, Minimum: 1, Maximum: 1, Last: 1, Count: 1}},
					})
				}
			}

			if err := file.Append(block); err != nil {
				b.Fatal(err)
			}

			if err := file.Sync(); err != nil {
				b.Fatal(err)
			}
		}

		if err := file.Close(); err != nil {
			b.Fatal(err)
		}

		info, err := os.Stat(path)
		if err != nil {
			b.Fatal(err)
		}

		diskBytes += info.Size()
		dayStart += segmentSpanMs(agg.Tier1)
	}

	return diskBytes
}

func startHeapPeakSampler() func() uint64 {
	var peak atomic.Uint64
	stop := make(chan struct{})
	done := make(chan struct{})
	update := func() {
		var stats runtime.MemStats

		runtime.ReadMemStats(&stats)

		value := peak.Load()

		for stats.HeapAlloc > value && !peak.CompareAndSwap(value, stats.HeapAlloc) {
			value = peak.Load()
		}
	}

	update()

	go func() {
		ticker := time.NewTicker(100 * time.Microsecond)

		defer ticker.Stop()

		defer close(done)

		for {
			select {
			case <-ticker.C:
				update()
			case <-stop:
				update()

				return
			}
		}
	}()

	return func() uint64 {
		close(stop)
		<-done

		return peak.Load()
	}
}

func BenchmarkUnanchoredSharedCellBudget(b *testing.B) {
	const seriesCount = 16
	const keysPerSeries = 1024
	root := b.TempDir()
	clock := &fakeBootClock{}

	clock.Set(123_456)

	declarations := make([]SeriesDeclaration, 0, seriesCount)

	for seriesIndex := 0; seriesIndex < seriesCount; seriesIndex++ {
		declarations = append(declarations, SeriesDeclaration{
			PluginID: fmt.Sprintf("plugin-%02d", seriesIndex),
			Series: manifest.HistorySeries{
				ID:      "values",
				Kind:    manifest.HistoryKindGauge,
				Step:    "1m",
				Keyed:   true,
				MaxKeys: keysPerSeries,
				Fields:  []manifest.HistoryField{{Name: "value", Unit: "count"}},
			},
		})
	}

	config := Config{
		Dir:       root,
		BootNowMs: clock.Now,
		Series:    declarations,
		StatFreeBytes: func(string) (uint64, error) {
			return 1 << 30, nil
		},
		NewTicker: func(time.Duration) Ticker {
			return &fakeTicker{channel: make(chan time.Time)}
		},
	}
	store, err := Open(config)
	if err != nil {
		b.Fatal(err)
	}

	b.Cleanup(func() { _ = store.Close(context.Background()) })

	runtime.GC()

	var before runtime.MemStats

	runtime.ReadMemStats(&before)

	for seriesIndex := 0; seriesIndex < seriesCount; seriesIndex++ {
		samples := make([]Sample, 0, keysPerSeries)

		for keyIndex := 0; keyIndex < keysPerSeries; keyIndex++ {
			samples = append(samples, Sample{
				Key:    fmt.Sprintf("key-%04d", keyIndex),
				Values: map[string]float64{"value": 1},
			})
		}

		if err := enqueueSamples(store, fmt.Sprintf("plugin-%02d", seriesIndex), "values", samples); err != nil {
			b.Fatal(err)
		}
	}

	runtime.GC()

	var after runtime.MemStats

	runtime.ReadMemStats(&after)

	retained := int64(after.HeapAlloc) - int64(before.HeapAlloc)

	b.ResetTimer()

	for range b.N {
		if _, err := store.Status(context.Background()); err != nil {
			b.Fatal(err)
		}
	}

	b.ReportMetric(float64(retained), "retained-B")
	b.ReportMetric(float64(UnanchoredCellBudget), "cell-budget")
}

func seedEventSegment(t *testing.T, root string, timeMs int64) string {
	t.Helper()

	return seedEventSegmentRows(t, root, "probe", timeMs, 1)
}

func seedEventSegmentRows(t testing.TB, root, pluginID string, timeMs int64, count int) string {
	t.Helper()

	return seedEventLayoutSegmentRows(t, root, eventDeclaration(pluginID), timeMs, count)
}

func seedEventLayoutSegmentRows(t testing.TB, root string, declaration SeriesDeclaration, timeMs int64, count int) string {
	t.Helper()

	stamp := time.UnixMilli(timeMs).UTC()
	start := time.Date(stamp.Year(), stamp.Month(), 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	layoutID := declarationLayoutID(t, declaration)
	path := filepath.Join(root, "history", declaration.PluginID, declaration.Series.ID, layoutID, "ev", time.UnixMilli(start).UTC().Format("200601")+".seg")

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}

	file, err := segment.Create(path, segment.Header{
		Kind:           segment.KindEvent,
		SegmentStartMS: start,
		PluginID:       declaration.PluginID,
		SeriesID:       declaration.Series.ID,
		EventTypes:     append([]string(nil), declaration.Series.Types...),
	})
	if err != nil {
		t.Fatal(err)
	}

	rows := make([]segment.Row, count)

	for index := range rows {
		rows[index] = segment.Row{Event: &segment.Event{TimeMS: timeMs + int64(index), Type: 0}}
	}

	for len(rows) > 0 {
		batch := min(1_000, len(rows))

		if err := file.Append(segment.Block{Rows: rows[:batch]}); err != nil {
			t.Fatal(err)
		}

		rows = rows[batch:]
	}

	if err := file.Sync(); err != nil {
		t.Fatal(err)
	}

	if err := file.Close(); err != nil {
		t.Fatal(err)
	}

	return path
}
