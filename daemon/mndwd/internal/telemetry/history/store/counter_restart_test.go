package store

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/telemetry/history/agg"
)

const counterRestartBaseMs int64 = 1_800_000_000_000

func seedRestartCounter(t *testing.T, keyed bool, key string) (Config, *fakeBootClock) {
	t.Helper()

	clock := &fakeBootClock{}

	clock.Set(counterRestartBaseMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(keyed))
	store := openTestStore(t, config)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{restartCounterSample(key, 100, 100)}); err != nil {
		t.Fatalf("seed first counter: %v", err)
	}

	clock.Set(counterRestartBaseMs + agg.Step5m)

	if err := enqueueSamples(store, "probe", "traffic", []Sample{restartCounterSample(key, 200, 200)}); err != nil {
		t.Fatalf("seed second counter: %v", err)
	}

	if err := store.Close(context.Background()); err != nil {
		t.Fatalf("close seeded store: %v", err)
	}

	config.ClockOffsetMs = nil

	return config, clock
}

func restartCounterSample(key string, rx, tx uint64) Sample {
	return Sample{Key: key, Counters: map[string]uint64{"rx": rx, "tx": tx}}
}

func openUnanchoredRestartStore(t *testing.T, config Config) *Store {
	t.Helper()

	config.ClockOffsetMs = nil

	return openTestStore(t, config)
}

func assertRestartCounterTotal(t *testing.T, dataStore *Store, want uint64) []ReadRow {
	t.Helper()

	result, err := dataStore.Query(context.Background(), "probe", "traffic", QueryOptions{
		FromMs: counterRestartBaseMs,
		ToMs:   counterRestartBaseMs + 48*time.Hour.Milliseconds(),
		StepMs: agg.Step5m,
	})
	if err != nil {
		t.Fatalf("counter Query() error = %v", err)
	}

	if total := sumCounterField(result.Rows); total != want {
		t.Fatalf("counter total = %d, want %d; rows = %+v", total, want, result.Rows)
	}

	return result.Rows
}

func TestCounterRestartAddsStoredBaselineDeltaBeforeAnchor(t *testing.T) {
	for _, test := range []struct {
		name      string
		reboot    bool
		value     uint64
		wantTotal uint64
	}{
		{name: "same boot", value: 250, wantTotal: 150},
		{name: "higher after reboot", reboot: true, value: 250, wantTotal: 150},
	} {
		t.Run(test.name, func(t *testing.T) {
			config, clock := seedRestartCounter(t, false, "")

			if test.reboot {
				config.BootID[0]++

				clock.Set(10_000)
			} else {
				clock.Set(counterRestartBaseMs + 10*agg.Step5m)
			}

			dataStore := openUnanchoredRestartStore(t, config)

			if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", test.value, test.value)}); err != nil {
				t.Fatal(err)
			}

			offset := counterRestartBaseMs + 10*agg.Step5m - clock.Now()

			if err := dataStore.SetClockAnchor(context.Background(), true, offset); err != nil {
				t.Fatalf("SetClockAnchor() error = %v", err)
			}

			assertRestartCounterTotal(t, dataStore, test.wantTotal)
		})
	}
}

func TestCounterRestartAddsStoredBaselineAfterAnchor(t *testing.T) {
	config, clock := seedRestartCounter(t, false, "")

	clock.Set(counterRestartBaseMs + 10*agg.Step5m)

	dataStore := openUnanchoredRestartStore(t, config)

	if err := dataStore.SetClockAnchor(context.Background(), true, 0); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", 250, 250)}); err != nil {
		t.Fatal(err)
	}

	assertRestartCounterTotal(t, dataStore, 150)
}

func TestCounterRestartPreservesLowerRebootResetBeforeAnchor(t *testing.T) {
	config, clock := seedRestartCounter(t, false, "")

	clock.Set(10_000)

	dataStore := openUnanchoredRestartStore(t, config)

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", 25, 30)}); err != nil {
		t.Fatal(err)
	}

	offset := counterRestartBaseMs + 10*agg.Step5m - clock.Now()

	if err := dataStore.SetClockAnchor(context.Background(), true, offset); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	rows := assertRestartCounterTotal(t, dataStore, 125)
	foundReset := false

	for _, row := range rows {
		if row.Reset {
			foundReset = true
		}
	}

	if !foundReset {
		t.Fatalf("counter rows = %+v, want reset flag after a lower reboot total", rows)
	}
}

func TestCounterRestartCountsPreAnchorAndPostAnchorSamplesOnce(t *testing.T) {
	config, clock := seedRestartCounter(t, false, "")

	clock.Set(counterRestartBaseMs + 10*agg.Step5m)

	dataStore := openUnanchoredRestartStore(t, config)

	for _, value := range []uint64{250, 300} {
		if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", value, value)}); err != nil {
			t.Fatal(err)
		}

		clock.Set(clock.Now() + agg.Step5m)
	}

	if err := dataStore.SetClockAnchor(context.Background(), true, 0); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", 350, 350)}); err != nil {
		t.Fatal(err)
	}

	assertRestartCounterTotal(t, dataStore, 250)
}

func TestCounterRestartCountsPersistedDeltaAfterCrashBeforeAnchor(t *testing.T) {
	config, clock := seedRestartCounter(t, false, "")

	clock.Set(counterRestartBaseMs + 10*agg.Step5m)

	first := openUnanchoredRestartStore(t, config)

	if err := enqueueSamples(first, "probe", "traffic", []Sample{restartCounterSample("", 250, 250)}); err != nil {
		t.Fatal(err)
	}

	simulateCrashWithoutFlush(t, first)
	clock.Set(counterRestartBaseMs + 11*agg.Step5m)

	second := openUnanchoredRestartStore(t, config)

	if err := enqueueSamples(second, "probe", "traffic", []Sample{restartCounterSample("", 300, 300)}); err != nil {
		t.Fatal(err)
	}

	if err := second.SetClockAnchor(context.Background(), true, 0); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	assertRestartCounterTotal(t, second, 200)
}

func TestCounterRestartIgnoresExpiredBaselineBeforeAnchor(t *testing.T) {
	config, clock := seedRestartCounter(t, true, "wan0")

	clock.Set(10_000)

	dataStore := openUnanchoredRestartStore(t, config)
	offset := counterRestartBaseMs + agg.Step5m + keyActiveFor.Milliseconds() + 10*agg.Step5m - clock.Now()

	for _, value := range []uint64{300, 350} {
		if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("wan0", value, value)}); err != nil {
			t.Fatal(err)
		}

		clock.Set(clock.Now() + agg.Step5m)
	}

	if err := dataStore.SetClockAnchor(context.Background(), true, offset); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	assertRestartCounterTotal(t, dataStore, 150)
}

func TestCounterRestartSkipsDamagedBaselineFile(t *testing.T) {
	config, clock := seedRestartCounter(t, false, "")
	var segmentPath string

	if err := filepath.WalkDir(filepath.Join(config.Dir, "history", "probe", "traffic"), func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}

		if !entry.IsDir() && filepath.Ext(path) == ".seg" {
			segmentPath = path
		}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	if segmentPath == "" {
		t.Fatal("seeded counter segment not found")
	}

	if err := os.WriteFile(segmentPath, []byte("damaged history segment"), 0o600); err != nil {
		t.Fatal(err)
	}

	clock.Set(counterRestartBaseMs + 10*agg.Step5m)

	dataStore := openUnanchoredRestartStore(t, config)

	status, err := dataStore.Status(context.Background())
	if err != nil || status.Down {
		t.Fatalf("unanchored status after damaged baseline = %+v, %v; want available", status, err)
	}

	if err := dataStore.SetClockAnchor(context.Background(), true, 0); err != nil {
		t.Fatalf("SetClockAnchor() error = %v", err)
	}

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", 250, 250)}); err != nil {
		t.Fatalf("sample after damaged baseline error = %v", err)
	}
}

func TestCounterRestartReturnsUnavailableAfterUnskippableBaselineReadError(t *testing.T) {
	config, clock := seedRestartCounter(t, false, "")

	clock.Set(counterRestartBaseMs + 10*agg.Step5m)

	factory := &failNthBaselineOpenFactory{inner: osSegmentFactory{}, match: ".seg", failOn: 2}

	config.segments = factory

	_, err := Open(config)
	if !errors.Is(err, syscall.EIO) {
		t.Fatalf("Open() error = %v, want baseline read I/O error", err)
	}

	if factory.failedPath == "" || factory.openCount(factory.failedPath) != 2 {
		t.Fatalf("baseline read failed at %q after %d opens, want the second read of one recovered segment", factory.failedPath,
			factory.openCount(factory.failedPath))
	}
}
