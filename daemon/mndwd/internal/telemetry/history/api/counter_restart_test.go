package api

import (
	"context"
	"testing"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/telemetry/history/agg"
	"mndwd/internal/telemetry/history/store"
)

func TestServiceRestartCountsCounterSampleBeforeAnchor(t *testing.T) {
	ctx := context.Background()
	const baseMs int64 = 1_800_000_000_000
	bootNowMs := baseMs
	series := manifest.HistorySeries{
		ID: "traffic", Kind: manifest.HistoryKindCounter, Step: "5m",
		Fields: []manifest.HistoryField{{Name: "rx", Unit: "bytes"}},
	}
	declaration := store.SeriesDeclaration{PluginID: "plug", Series: series}
	offset := int64(0)
	config := store.Config{
		Dir: t.TempDir(), BootID: [16]byte{1}, BootNowMs: func() int64 { return bootNowMs },
		Series: []store.SeriesDeclaration{declaration}, ClockOffsetMs: &offset,
	}
	seed, openErr := store.Open(config)

	if openErr != nil {
		t.Fatalf("open seeded store: %v", openErr)
	}

	for _, value := range []uint64{100, 200} {
		if _, err := seed.EnqueueSamples(ctx, "plug", "traffic", []store.Sample{{Counters: map[string]uint64{"rx": value}}}); err != nil {
			_ = seed.Close(ctx)

			t.Fatalf("seed counter %d: %v", value, err)
		}

		bootNowMs += agg.Step5m
	}

	if err := seed.Close(ctx); err != nil {
		t.Fatalf("close seeded store: %v", err)
	}

	config.ClockOffsetMs = nil
	bootNowMs += agg.Step5m
	dataStore, openErr := store.Open(config)

	if openErr != nil {
		t.Fatalf("open daemon-style unanchored store: %v", openErr)
	}

	service := NewService(t.TempDir(), true, nil)

	if err := service.ConfigurePlugin(ctx, "plug", []manifest.HistorySeries{series}, true); err != nil {
		_ = dataStore.Close(ctx)

		t.Fatalf("configure history service: %v", err)
	}

	if err := service.SetStore(ctx, dataStore); err != nil {
		_ = service.Close()

		t.Fatalf("attach history store: %v", err)
	}

	if _, err := service.Store().EnqueueSamples(ctx, "plug", "traffic", []store.Sample{{Counters: map[string]uint64{"rx": 250}}}); err != nil {
		_ = service.Close()

		t.Fatalf("enqueue pre-anchor counter: %v", err)
	}

	if err := service.SetClockAnchor(ctx, true, 0); err != nil {
		_ = service.Close()

		t.Fatalf("anchor history service: %v", err)
	}

	result, queryErr := service.Store().Query(ctx, "plug", "traffic", store.QueryOptions{
		FromMs: baseMs, ToMs: baseMs + time.Hour.Milliseconds(), StepMs: agg.Step5m,
	})

	if queryErr != nil {
		_ = service.Close()

		t.Fatalf("query through history service: %v", queryErr)
	}

	var total uint64

	for _, row := range result.Rows {
		total += row.CounterSums[0]
	}

	if total != 150 {
		t.Fatalf("history service counter total = %d, want 150; rows = %+v", total, result.Rows)
	}

	if closeErr := service.Close(); closeErr != nil {
		t.Fatalf("close history service: %v", closeErr)
	}
}
