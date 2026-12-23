package agg

import (
	"errors"
	"math"
	"slices"
	"testing"
)

func TestSpecValidationAndTiers(t *testing.T) {
	valid := []Spec{
		{Kind: KindGauge, StepMs: Step1m, Fields: []string{"rtt"}},
		{Kind: KindCounter, StepMs: Step5m, Fields: []string{"rx", "tx"}, Keyed: true},
		{Kind: KindEvent, EventTypes: []string{"down", "up"}},
	}

	for _, spec := range valid {
		if err := spec.Validate(); err != nil {
			t.Errorf("Validate(%+v) = %v, want nil", spec, err)
		}
	}

	invalid := []Spec{
		{Kind: KindGauge, StepMs: Step1h, Fields: []string{"rtt"}},
		{Kind: KindCounter, StepMs: Step1m},
		{Kind: KindCounter, StepMs: Step1m, Fields: make([]string, MaxFields+1)},
		{Kind: KindGauge, StepMs: Step1m, Fields: []string{"rtt"}, EventTypes: []string{"up"}},
		{Kind: KindEvent},
		{Kind: KindEvent, StepMs: Step1m, EventTypes: []string{"up"}},
		{Kind: KindEvent, Fields: []string{"up"}, EventTypes: []string{"up"}},
		{Kind: KindEvent, Keyed: true, EventTypes: []string{"up"}},
		{Kind: 99},
	}

	for _, spec := range invalid {
		if err := spec.Validate(); !errors.Is(err, ErrInvalidSpec) {
			t.Errorf("Validate(%+v) = %v, want ErrInvalidSpec", spec, err)
		}
	}

	if got := Tier0.StepMs(); got != Step1m {
		t.Errorf("Tier0.StepMs() = %d, want %d", got, Step1m)
	}

	if got := Tier1.StepMs(); got != Step5m {
		t.Errorf("Tier1.StepMs() = %d, want %d", got, Step5m)
	}

	if got := Tier2.StepMs(); got != Step1h {
		t.Errorf("Tier2.StepMs() = %d, want %d", got, Step1h)
	}

	tierTests := []struct {
		spec Spec
		want []Tier
	}{
		{spec: Spec{Kind: KindGauge, StepMs: Step1m, Fields: []string{"rtt"}}, want: []Tier{Tier0, Tier1, Tier2}},
		{spec: Spec{Kind: KindCounter, StepMs: Step5m, Fields: []string{"rx"}}, want: []Tier{Tier1, Tier2}},
		{spec: Spec{Kind: KindEvent, EventTypes: []string{"up"}}, want: nil},
	}

	for _, test := range tierTests {
		if got := test.spec.Tiers(); !slices.Equal(got, test.want) {
			t.Errorf("Tiers(%+v) = %v, want %v", test.spec, got, test.want)
		}
	}
}

func TestGaugeRollupExactAcrossTiers(t *testing.T) {
	base := BucketStart(1_700_000_000_000, Step1h)

	type sample struct {
		minute int64
		key    string
		values []float64
	}

	samples := []sample{
		{minute: 0, key: "a", values: []float64{1, 10}},
		{minute: 0, key: "a", values: []float64{math.NaN(), 20}},
		{minute: 0, key: "a", values: []float64{3, 30}},
		{minute: 0, key: "nan", values: []float64{math.NaN(), math.NaN()}},
		{minute: 1, key: "a", values: []float64{5, 40}},
		{minute: 4, key: "a", values: []float64{2, 50}},
		{minute: 0, key: "b", values: []float64{8, 80}},
		{minute: 5, key: "a", values: []float64{10, 60}},
		{minute: 5, key: "a", values: []float64{20, 70}},
		{minute: 5, key: "a", values: []float64{30, 80}},
		{minute: 59, key: "a", values: []float64{100, 90}},
	}

	t0 := make(map[int64]*GaugeBucket)

	for _, entry := range samples {
		startMs := base + entry.minute*Step1m
		bucket := t0[startMs]

		if bucket == nil {
			created := NewGaugeBucket(startMs)
			bucket = &created
			t0[startMs] = bucket
		}

		bucket.AddSample(entry.key, entry.values)
	}

	t1 := make(map[int64]*GaugeBucket)
	t1Starts := []int64{base, base + 5*Step1m, base + 55*Step1m}

	for _, minute := range []int64{0, 1, 4, 5, 59} {
		source := t0[base+minute*Step1m]
		startMs := BucketStart(source.StartMs, Tier1.StepMs())
		destination := t1[startMs]

		if destination == nil {
			created := NewGaugeBucket(startMs)
			destination = &created
			t1[startMs] = destination
		}

		destination.Merge(*source)
	}

	t2 := NewGaugeBucket(base)

	for _, startMs := range t1Starts {
		t2.Merge(*t1[startMs])
	}

	first := t1[base].Keys["a"]
	wantFirst := []GaugeValue{
		{Sum: 11, Min: 1, Max: 5, Last: 2, Count: 4},
		{Sum: 150, Min: 10, Max: 50, Last: 50, Count: 5},
	}

	checkGaugeFields(t, "T1 first bucket key a", first, wantFirst)

	wantA := []GaugeValue{
		{Sum: 171, Min: 1, Max: 100, Last: 100, Count: 8},
		{Sum: 450, Min: 10, Max: 90, Last: 90, Count: 9},
	}

	checkGaugeFields(t, "T2 key a", t2.Keys["a"], wantA)

	if got, want := t2.Keys["a"][0].Avg(), 171.0/8; got != want {
		t.Errorf("T2 key a field 0 avg = %v, want %v", got, want)
	}

	if got, want := t2.Keys["a"][1].Avg(), 50.0; got != want {
		t.Errorf("T2 key a field 1 avg = %v, want %v", got, want)
	}

	wantB := []GaugeValue{
		{Sum: 8, Min: 8, Max: 8, Last: 8, Count: 1},
		{Sum: 80, Min: 80, Max: 80, Last: 80, Count: 1},
	}

	checkGaugeFields(t, "T2 key b", t2.Keys["b"], wantB)

	if _, ok := t2.Keys["nan"]; ok {
		t.Error("all-NaN sample created a key")
	}
}

func TestCounterRollupExactAcrossTiers(t *testing.T) {
	base := BucketStart(1_700_000_000_000, Step1h)

	type sample struct {
		minute int64
		key    string
		values []uint64
	}

	samples := []sample{
		{minute: 0, key: "mac", values: []uint64{100, 200}},
		{minute: 0, key: "mac", values: []uint64{120, 210}},
		{minute: 1, key: "mac", values: []uint64{130, 205}},
		{minute: 4, key: "mac", values: []uint64{150, 220}},
		{minute: 0, key: "other", values: []uint64{500, 600}},
		{minute: 5, key: "mac", values: []uint64{10, 10}},
		{minute: 5, key: "mac", values: []uint64{15, 25}},
		{minute: 59, key: "mac", values: []uint64{115, 125}},
		{minute: 59, key: "other", values: []uint64{600, 650}},
	}

	tracker := NewCounterTracker()
	t0 := make(map[int64]*CounterBucket)

	for _, entry := range samples {
		delta := tracker.Apply(entry.key, entry.values)
		startMs := base + entry.minute*Step1m
		bucket := t0[startMs]

		if bucket == nil {
			created := NewCounterBucket(startMs)
			bucket = &created
			t0[startMs] = bucket
		}

		bucket.AddDelta(entry.key, delta)
	}

	t1 := make(map[int64]*CounterBucket)
	t1Starts := []int64{base, base + 5*Step1m, base + 55*Step1m}

	for _, minute := range []int64{0, 1, 4, 5, 59} {
		source := t0[base+minute*Step1m]
		startMs := BucketStart(source.StartMs, Tier1.StepMs())
		destination := t1[startMs]

		if destination == nil {
			created := NewCounterBucket(startMs)
			destination = &created
			t1[startMs] = destination
		}

		destination.Merge(*source)
	}

	t2 := NewCounterBucket(base)

	for _, startMs := range t1Starts {
		t2.Merge(*t1[startMs])
	}

	first := t1[base].Keys["mac"]

	if !slices.Equal(first.Sums, []uint64{50, 230}) || first.Count != 4 || !first.Reset {
		t.Errorf("T1 first bucket mac = %+v, want sums [50 230] count 4 reset true", first)
	}

	second := t1[base+5*Step1m].Keys["mac"]

	if !slices.Equal(second.Sums, []uint64{15, 25}) || second.Count != 2 || !second.Reset {
		t.Errorf("T1 second bucket mac = %+v, want sums [15 25] count 2 reset true", second)
	}

	gotMac := t2.Keys["mac"]

	if !slices.Equal(gotMac.Sums, []uint64{165, 355}) || gotMac.Count != 7 || !gotMac.Reset {
		t.Errorf("T2 mac = %+v, want sums [165 355] count 7 reset true", gotMac)
	}

	gotOther := t2.Keys["other"]

	if !slices.Equal(gotOther.Sums, []uint64{100, 50}) || gotOther.Count != 2 || gotOther.Reset {
		t.Errorf("T2 other = %+v, want sums [100 50] count 2 reset false", gotOther)
	}
}

func TestCounterTrackerFirstSampleResetAndGap(t *testing.T) {
	steps := []struct {
		name      string
		key       string
		values    []uint64
		wantSums  []uint64
		wantReset bool
	}{
		{name: "first sample sets baseline", key: "a", values: []uint64{100, 200}, wantSums: []uint64{0, 0}},
		{name: "ordinary delta", key: "a", values: []uint64{150, 200}, wantSums: []uint64{50, 0}},
		{name: "reset on one field", key: "a", values: []uint64{10, 250}, wantSums: []uint64{10, 50}, wantReset: true},
		{name: "gap delta from previous sample", key: "a", values: []uint64{110, 260}, wantSums: []uint64{100, 10}},
		{name: "new key starts at zero", key: "b", values: []uint64{7, 8}, wantSums: []uint64{0, 0}},
	}

	tracker := NewCounterTracker()

	for _, step := range steps {
		t.Run(step.name, func(t *testing.T) {
			got := tracker.Apply(step.key, step.values)

			if !slices.Equal(got.Sums, step.wantSums) || got.Reset != step.wantReset {
				t.Fatalf("Apply(%q, %v) = %+v, want sums %v reset %v", step.key, step.values, got, step.wantSums, step.wantReset)
			}
		})
	}

	restored := NewCounterTracker()

	restored.SetBaseline("a", []uint64{110, 260})

	if got := restored.Apply("a", []uint64{120, 270}); !slices.Equal(got.Sums, []uint64{10, 10}) || got.Reset {
		t.Errorf("restored baseline Apply = %+v, want sums [10 10] reset false", got)
	}

	restored.SetBaseline("newfield", []uint64{5})

	if got := restored.Apply("newfield", []uint64{7, 9}); !slices.Equal(got.Sums, []uint64{2, 0}) || got.Reset {
		t.Errorf("new field Apply = %+v, want sums [2 0] reset false", got)
	}

	restored.Forget("newfield")

	if got := restored.Apply("newfield", []uint64{12, 13}); !slices.Equal(got.Sums, []uint64{0, 0}) || got.Reset {
		t.Errorf("forgotten key Apply = %+v, want sums [0 0] reset false", got)
	}

	baselines := tracker.Baselines()

	if !slices.Equal(baselines["b"], []uint64{7, 8}) {
		t.Errorf("Baselines()[b] = %v, want [7 8]", baselines["b"])
	}

	baselines["b"][0] = 999

	if got := tracker.Baselines()["b"]; !slices.Equal(got, []uint64{7, 8}) {
		t.Errorf("Baselines() exposed internal slice: %v", got)
	}
}

func TestRebuildOpenBucketFromLowerTier(t *testing.T) {
	t.Run("gauge", func(t *testing.T) {
		first := NewGaugeBucket(60_000)

		first.AddSample("a", []float64{1})
		first.AddSample("a", []float64{3})

		second := NewGaugeBucket(180_000)
		second.Keys = map[string][]GaugeValue{
			"a": {GaugeFromAvg(4, 2, 6, 6, 2)},
		}

		outside := NewGaugeBucket(300_000)

		outside.AddSample("a", []float64{99})

		rebuilt := RebuildGaugeBucket(0, Tier1.StepMs(), []GaugeBucket{second, outside, first})

		if rebuilt.StartMs != 0 {
			t.Errorf("StartMs = %d, want 0", rebuilt.StartMs)
		}

		want := []GaugeValue{{Sum: 12, Min: 1, Max: 6, Last: 6, Count: 4}}

		checkGaugeFields(t, "rebuilt gauge", rebuilt.Keys["a"], want)
	})

	t.Run("counter", func(t *testing.T) {
		first := NewCounterBucket(0)

		first.AddDelta("k", CounterDelta{Sums: []uint64{5, 10}, Reset: true})
		first.AddDelta("k", CounterDelta{Sums: []uint64{1, 2}})

		second := NewCounterBucket(300_000)

		second.AddDelta("k", CounterDelta{Sums: []uint64{3, 4}})

		outside := NewCounterBucket(3_600_000)

		outside.AddDelta("k", CounterDelta{Sums: []uint64{99, 99}})

		rebuilt := RebuildCounterBucket(0, Tier2.StepMs(), []CounterBucket{second, outside, first})

		if rebuilt.StartMs != 0 {
			t.Errorf("StartMs = %d, want 0", rebuilt.StartMs)
		}

		got := rebuilt.Keys["k"]

		if !slices.Equal(got.Sums, []uint64{9, 16}) || got.Count != 3 || !got.Reset {
			t.Errorf("rebuilt counter = %+v, want sums [9 16] count 3 reset true", got)
		}
	})
}

func checkGaugeFields(t *testing.T, label string, got, want []GaugeValue) {
	t.Helper()

	if len(got) != len(want) {
		t.Fatalf("%s field count = %d, want %d", label, len(got), len(want))
	}

	for index := range want {
		if got[index] != want[index] {
			t.Errorf("%s field %d = %+v, want %+v", label, index, got[index], want[index])
		}
	}
}
