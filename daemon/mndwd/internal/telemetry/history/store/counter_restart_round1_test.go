package store

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/telemetry/history/agg"
	"mndwd/internal/telemetry/history/segment"
)

func counterRestartTotalAtStep(t *testing.T, dataStore *Store, stepMs int64) (uint64, []ReadRow) {
	t.Helper()

	result, err := dataStore.Query(context.Background(), "probe", "traffic", QueryOptions{
		FromMs: counterRestartBaseMs,
		ToMs:   counterRestartBaseMs + 48*time.Hour.Milliseconds(),
		StepMs: stepMs,
	})
	if err != nil {
		t.Fatalf("counter Query() at step %d error = %v", stepMs, err)
	}

	return sumCounterField(result.Rows), result.Rows
}

func TestCounterRestartClampsPreAnchorSamplesToOpeningBucket(t *testing.T) {
	minuteMs := time.Minute.Milliseconds()
	hourMs := time.Hour.Milliseconds()
	hour := counterRestartBaseMs/hourMs*hourMs + hourMs
	offset := hour - 124*minuteMs
	gauge := gaugeDeclaration("probe")
	gauge.Series.Step = "5m"
	gaugeSample := func(value float64) Sample {
		return Sample{Values: map[string]float64{"up": value, "rtt": value}}
	}

	for _, test := range []struct {
		name       string
		reboot     bool
		first      uint64
		second     uint64
		wantTotal  uint64
		wantResets int
	}{
		{name: "same boot", first: 250, second: 300, wantTotal: 200},
		{name: "lower total after reboot", reboot: true, first: 50, second: 60, wantTotal: 160, wantResets: 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			clock := &fakeBootClock{}
			at := func(minute int64) { clock.Set(hour + minute*minuteMs - offset) }
			config := testConfig(t, clock, nil, counterDeclaration(false), gauge)

			at(-20)

			dataStore := openTestStore(t, config)

			if err := dataStore.SetClockAnchor(context.Background(), true, offset); err != nil {
				t.Fatal(err)
			}

			if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", 100, 100)}); err != nil {
				t.Fatal(err)
			}

			if err := enqueueSamples(dataStore, "probe", "health", []Sample{gaugeSample(1)}); err != nil {
				t.Fatal(err)
			}

			at(-10)

			if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", 200, 200)}); err != nil {
				t.Fatal(err)
			}

			if err := enqueueSamples(dataStore, "probe", "health", []Sample{gaugeSample(2)}); err != nil {
				t.Fatal(err)
			}

			if err := dataStore.Close(context.Background()); err != nil {
				t.Fatal(err)
			}

			restartUTC := hour + 20_000
			restartBoot := restartUTC - offset
			restartOffset := offset

			if test.reboot {
				config.BootID[0]++
				restartBoot = 10_000
				restartOffset = restartUTC - restartBoot
			}

			clock.Set(restartBoot)

			dataStore = openUnanchoredRestartStore(t, config)

			if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", test.first, test.first)}); err != nil {
				t.Fatal(err)
			}

			if err := enqueueSamples(dataStore, "probe", "health", []Sample{gaugeSample(3)}); err != nil {
				t.Fatal(err)
			}

			if err := dataStore.SetClockAnchor(context.Background(), true, restartOffset); err != nil {
				t.Fatal(err)
			}

			if err := dataStore.Close(context.Background()); err != nil {
				t.Fatal(err)
			}

			clock.Set(restartBoot + 20_000)

			dataStore = openUnanchoredRestartStore(t, config)

			if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", test.second, test.second)}); err != nil {
				t.Fatal(err)
			}

			if err := enqueueSamples(dataStore, "probe", "health", []Sample{gaugeSample(4)}); err != nil {
				t.Fatal(err)
			}

			if err := dataStore.SetClockAnchor(context.Background(), true, restartOffset); err != nil {
				t.Fatal(err)
			}

			for _, step := range []int64{agg.Step5m, agg.Step1h} {
				total, rows := counterRestartTotalAtStep(t, dataStore, step)

				if total != test.wantTotal {
					t.Fatalf("counter total at step %d = %d, want %d; rows = %+v", step, total, test.wantTotal, rows)
				}

				resets := 0

				for _, row := range rows {
					if row.Reset {
						resets++
					}
				}

				if resets != test.wantResets {
					t.Fatalf("counter reset rows at step %d = %d, want %d; rows = %+v", step, resets, test.wantResets, rows)
				}
			}

			gaugeResult, err := dataStore.Query(context.Background(), "probe", "health", QueryOptions{
				FromMs: hour - 2*hourMs,
				ToMs:   hour + 2*hourMs,
				StepMs: agg.Step1h,
				Fields: []string{"up"},
			})
			if err != nil {
				t.Fatal(err)
			}

			for _, row := range gaugeResult.Rows {
				if row.TimeMs == hour && row.Gauge[0].Count == 2 && row.Gauge[0].Average == 3.5 {
					return
				}
			}

			t.Fatalf("gauge rows = %+v, want the two post-open samples in UTC hour %d", gaugeResult.Rows, hour)
		})
	}
}

type failNthBaselineOpenFactory struct {
	inner      segmentFactory
	match      string
	failOn     int
	opens      map[string]int
	failedPath string
}

func (f *failNthBaselineOpenFactory) Create(path string, header segment.Header) (segmentHandle, error) {
	return f.inner.Create(path, header)
}

func (f *failNthBaselineOpenFactory) Open(path string) (segmentHandle, error) {
	if strings.Contains(path, f.match) {
		if f.opens == nil {
			f.opens = make(map[string]int)
		}

		f.opens[path]++

		if f.opens[path] == f.failOn {
			f.failedPath = path

			return nil, syscall.EIO
		}
	}

	return f.inner.Open(path)
}

func (f *failNthBaselineOpenFactory) OpenReadOnly(path string) (segmentHandle, error) {
	return f.inner.OpenReadOnly(path)
}

func (f *failNthBaselineOpenFactory) openCount(path string) int {
	return f.opens[path]
}

func TestCounterRestartSkipsOldBaselineReadError(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(counterRestartBaseMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(false))
	dataStore := openTestStore(t, config)

	for day := int64(0); day <= 5; day++ {
		clock.Set(counterRestartBaseMs + day*int64(24*time.Hour/time.Millisecond))

		value := uint64(100 + day*100)

		if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", value, value)}); err != nil {
			t.Fatal(err)
		}
	}

	if err := dataStore.Close(context.Background()); err != nil {
		t.Fatal(err)
	}

	config.ClockOffsetMs = nil
	oldDate := time.UnixMilli(counterRestartBaseMs + int64(24*time.Hour/time.Millisecond)).UTC().Format("20060102")
	oldPath := filepath.Join(config.Dir, "history", "probe", "traffic", declarationLayoutID(t, counterDeclaration(false)), "t1", oldDate+".seg")

	if _, err := os.Stat(oldPath); err != nil {
		t.Fatalf("old baseline file %q: %v", oldPath, err)
	}

	factory := &failNthBaselineOpenFactory{inner: osSegmentFactory{}, match: oldDate, failOn: 1}
	config.segments = factory

	clock.Set(counterRestartBaseMs + 6*int64(24*time.Hour/time.Millisecond))

	dataStore, err := Open(config)
	if err != nil {
		t.Fatalf("Open() with an unreadable old baseline file = %v, want available", err)
	}

	defer func() { _ = dataStore.Close(context.Background()) }()

	if got := factory.openCount(oldPath); got != 0 {
		t.Fatalf("expired old baseline file opened %d times, want 0", got)
	}
}

func TestCounterRestartUsesFirstSampleTimeForBaselineAge(t *testing.T) {
	config, clock := seedRestartCounter(t, false, "")

	clock.Set(10_000)

	dataStore := openUnanchoredRestartStore(t, config)

	firstSampleUTC := counterRestartBaseMs + agg.Step5m + 14*time.Hour.Milliseconds() + 6*time.Minute.Milliseconds()
	offset := firstSampleUTC - clock.Now()

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", 3759, 3759)}); err != nil {
		t.Fatal(err)
	}

	clock.Set(clock.Now() + 13*time.Hour.Milliseconds() + 24*time.Minute.Milliseconds())

	if err := dataStore.SetClockAnchor(context.Background(), true, offset); err != nil {
		t.Fatal(err)
	}

	assertRestartCounterTotal(t, dataStore, 3659)
}

type countingSegmentFactory struct {
	inner   segmentFactory
	appends int
}

type countingSegmentHandle struct {
	segmentHandle
	factory *countingSegmentFactory
}

func (h *countingSegmentHandle) Append(block segment.Block) error {
	h.factory.appends++

	return h.segmentHandle.Append(block)
}

func (f *countingSegmentFactory) wrap(handle segmentHandle) segmentHandle {
	return &countingSegmentHandle{segmentHandle: handle, factory: f}
}

func (f *countingSegmentFactory) Create(path string, header segment.Header) (segmentHandle, error) {
	handle, err := f.inner.Create(path, header)
	if err != nil {
		return nil, err
	}

	return f.wrap(handle), nil
}

func (f *countingSegmentFactory) Open(path string) (segmentHandle, error) {
	handle, err := f.inner.Open(path)
	if err != nil {
		return nil, err
	}

	return f.wrap(handle), nil
}

func (f *countingSegmentFactory) OpenReadOnly(path string) (segmentHandle, error) {
	handle, err := f.inner.OpenReadOnly(path)
	if err != nil {
		return nil, err
	}

	return f.wrap(handle), nil
}

func TestCounterRestartDoesNotRewriteIdleBaselines(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(counterRestartBaseMs)

	declaration := counterDeclaration(true)
	declaration.Series.MaxKeys = 64
	offset := int64(0)
	config := testConfig(t, clock, &offset, declaration)
	factory := &countingSegmentFactory{inner: osSegmentFactory{}}
	config.segments = factory

	dataStore := openTestStore(t, config)

	if err := dataStore.SetClockAnchor(context.Background(), true, offset); err != nil {
		t.Fatal(err)
	}

	for key := 0; key < 64; key++ {
		name := fmt.Sprintf("client-%02d", key)

		if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample(name, 100, 100)}); err != nil {
			t.Fatal(err)
		}
	}

	if err := dataStore.Close(context.Background()); err != nil {
		t.Fatal(err)
	}

	factory.appends = 0
	config.ClockOffsetMs = nil

	for restart := 0; restart < 10; restart++ {
		clock.Set(clock.Now() + time.Minute.Milliseconds())

		dataStore = openUnanchoredRestartStore(t, config)

		if err := dataStore.SetClockAnchor(context.Background(), true, 0); err != nil {
			t.Fatal(err)
		}

		if err := dataStore.Close(context.Background()); err != nil {
			t.Fatal(err)
		}
	}

	if factory.appends != 0 {
		t.Fatalf("10 idle restarts appended %d segment blocks, want 0", factory.appends)
	}
}

func TestCounterRestartRestoresBaselineForSeriesDeclaredBeforeAnchor(t *testing.T) {
	config, clock := seedRestartCounter(t, false, "")

	clock.Set(counterRestartBaseMs + 10*agg.Step5m)

	config.Series = nil

	dataStore := openUnanchoredRestartStore(t, config)

	if err := dataStore.SetSeries(context.Background(), []SeriesDeclaration{counterDeclaration(false)}); err != nil {
		t.Fatal(err)
	}

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("", 250, 250)}); err != nil {
		t.Fatal(err)
	}

	if err := dataStore.SetClockAnchor(context.Background(), true, 0); err != nil {
		t.Fatal(err)
	}

	assertRestartCounterTotal(t, dataStore, 150)
}

func TestCounterRestartKeepsMaxKeysAfterAnchor(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(counterRestartBaseMs)

	offset := int64(0)
	config := testConfig(t, clock, &offset, counterDeclaration(true))
	dataStore := openTestStore(t, config)

	if err := dataStore.SetClockAnchor(context.Background(), true, offset); err != nil {
		t.Fatal(err)
	}

	for _, key := range []string{"a", "b", "c"} {
		if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample(key, 100, 100)}); err != nil {
			t.Fatal(err)
		}
	}

	if err := dataStore.Close(context.Background()); err != nil {
		t.Fatal(err)
	}

	config.ClockOffsetMs = nil

	clock.Set(counterRestartBaseMs + 20*agg.Step5m)

	dataStore = openUnanchoredRestartStore(t, config)

	for _, key := range []string{"d", "e", "f"} {
		if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample(key, 100, 100)}); err != nil {
			t.Fatal(err)
		}
	}

	if err := dataStore.SetClockAnchor(context.Background(), true, 0); err != nil {
		t.Fatal(err)
	}

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("a", 250, 250)}); err != nil {
		t.Fatal(err)
	}

	status, err := dataStore.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	if status.Dropped.Keys != 1 {
		t.Fatalf("dropped keys = %d, want the old key refused after three pre-anchor keys filled maxKeys", status.Dropped.Keys)
	}
}

func TestCounterRestartExpiresSilentKeyBeforeApplyingMaxKeys(t *testing.T) {
	clock := &fakeBootClock{}

	clock.Set(counterRestartBaseMs)

	offset := int64(0)
	declaration := counterDeclaration(true)
	declaration.Series.MaxKeys = 1
	config := testConfig(t, clock, &offset, declaration)
	dataStore := openTestStore(t, config)

	if err := dataStore.SetClockAnchor(context.Background(), true, offset); err != nil {
		t.Fatal(err)
	}

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("silent", 100, 100)}); err != nil {
		t.Fatal(err)
	}

	clock.Set(counterRestartBaseMs + agg.Step5m)

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("silent", 200, 200)}); err != nil {
		t.Fatal(err)
	}

	if err := dataStore.Close(context.Background()); err != nil {
		t.Fatal(err)
	}

	config.ClockOffsetMs = nil

	clock.Set(10_000)

	dataStore = openUnanchoredRestartStore(t, config)
	offset = counterRestartBaseMs + agg.Step5m + 12*time.Hour.Milliseconds() - clock.Now()

	if err := dataStore.SetClockAnchor(context.Background(), true, offset); err != nil {
		t.Fatal(err)
	}

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("new", 1000, 1000)}); err != nil {
		t.Fatal(err)
	}

	clock.Set(clock.Now() + 13*time.Hour.Milliseconds())

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("new", 1000, 1000)}); err != nil {
		t.Fatal(err)
	}

	clock.Set(clock.Now() + agg.Step5m)

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("new", 1010, 1010)}); err != nil {
		t.Fatal(err)
	}

	status, err := dataStore.Status(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	if status.Dropped.Keys != 1 {
		t.Fatalf("dropped keys = %d, want new refused before silent key expires only", status.Dropped.Keys)
	}

	start := agg.BucketStart(clock.Now()+offset, agg.Step5m)
	result, err := dataStore.Query(context.Background(), "probe", "traffic", QueryOptions{
		FromMs: start,
		ToMs:   start + agg.Step5m,
		StepMs: agg.Step5m,
		Keys:   []string{"new"},
	})
	if err != nil {
		t.Fatal(err)
	}

	if len(result.Rows) != 1 || result.Rows[0].TimeMs != start || result.Rows[0].CounterSums[0] != 10 {
		t.Fatalf("new key query rows = %+v, want delta 10 after silent key expires in UTC bucket %d", result.Rows, start)
	}
}

func TestCounterRestartStartsSilentKeyFreshAfterAnchor(t *testing.T) {
	config, clock := seedRestartCounter(t, true, "silent")

	clock.Set(10_000)

	dataStore := openUnanchoredRestartStore(t, config)
	offset := counterRestartBaseMs + agg.Step5m + keyActiveFor.Milliseconds() + 10*agg.Step5m - clock.Now()

	if err := dataStore.SetClockAnchor(context.Background(), true, offset); err != nil {
		t.Fatal(err)
	}

	clock.Set(clock.Now() + agg.Step5m)

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("silent", 1000, 1000)}); err != nil {
		t.Fatal(err)
	}

	clock.Set(clock.Now() + agg.Step5m)

	if err := enqueueSamples(dataStore, "probe", "traffic", []Sample{restartCounterSample("silent", 1010, 1010)}); err != nil {
		t.Fatal(err)
	}

	assertRestartCounterTotal(t, dataStore, 110)

	start := agg.BucketStart(clock.Now()+offset, agg.Step5m)
	result, err := dataStore.Query(context.Background(), "probe", "traffic", QueryOptions{
		FromMs: start,
		ToMs:   start + agg.Step5m,
		StepMs: agg.Step5m,
		Keys:   []string{"silent"},
	})
	if err != nil {
		t.Fatal(err)
	}

	if len(result.Rows) != 1 || result.Rows[0].TimeMs != start || result.Rows[0].CounterSums[0] != 10 {
		t.Fatalf("silent key rows = %+v, want fresh total plus 10 in UTC bucket %d", result.Rows, start)
	}
}
