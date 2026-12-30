package agg

import (
	"math"
	"slices"
	"testing"
)

func TestGaugeBufferMergesOldestAndKeepsSums(t *testing.T) {
	limit := int(UnanchoredWindowMs / Step1m)
	buffer := NewGaugeBuffer(Step1m, limit*2)
	wantSum := 0.0

	for index := 0; index <= limit; index++ {
		value := float64(index + 1)

		buffer.Add(int64(index)*Step1m+17_000, "k", []float64{value})

		wantSum += value
	}

	buckets := buffer.Anchor(0)

	if len(buckets) != limit {
		t.Fatalf("bucket count = %d, want %d", len(buckets), limit)
	}

	first := buckets[0].Keys["k"][0]

	if first.Count != 2 || first.Sum != 3 || first.Min != 1 || first.Max != 2 || first.Last != 2 || first.Avg() != 1.5 {
		t.Errorf("merged oldest bucket = %+v avg %v, want count 2 sum 3 min 1 max 2 last 2 avg 1.5", first, first.Avg())
	}

	last := buckets[len(buckets)-1]

	if last.StartMs != int64(limit)*Step1m {
		t.Errorf("last start = %d, want %d", last.StartMs, int64(limit)*Step1m)
	}

	if got := last.Keys["k"][0]; got.Count != 1 || got.Sum != float64(limit+1) {
		t.Errorf("last bucket = %+v, want count 1 sum %d", got, limit+1)
	}

	var totalSum float64
	var totalCount uint64

	for _, bucket := range buckets {
		for _, value := range bucket.Keys["k"] {
			totalSum += value.Sum
			totalCount += value.Count
		}
	}

	if totalSum != wantSum || totalCount != uint64(limit+1) {
		t.Errorf("buffer totals sum %v count %d, want sum %v count %d", totalSum, totalCount, wantSum, limit+1)
	}

	if got := buffer.Len(); got != 0 {
		t.Errorf("buffer Len() after anchor = %d, want 0", got)
	}

	if got := buffer.CellCount(); got != 0 {
		t.Errorf("buffer CellCount() after anchor = %d, want 0", got)
	}
}

func TestCounterBufferMergesOldestAndKeepsSums(t *testing.T) {
	limit := int(UnanchoredWindowMs / Step5m)
	buffer := NewCounterBuffer(Step5m, limit*2)
	var wantSum uint64

	for index := 0; index <= limit; index++ {
		sum := uint64(index + 1)

		buffer.Add(int64(index)*Step5m, "k", CounterDelta{Sums: []uint64{sum}, Reset: index == 0})

		wantSum += sum
	}

	buckets := buffer.Anchor(0)

	if len(buckets) != limit {
		t.Fatalf("bucket count = %d, want %d", len(buckets), limit)
	}

	first := buckets[0].Keys["k"]

	if !slices.Equal(first.Sums, []uint64{3}) || first.Count != 2 || !first.Reset {
		t.Errorf("merged oldest counter = %+v, want sums [3] count 2 reset true", first)
	}

	var totalSum uint64
	var totalCount uint64

	for _, bucket := range buckets {
		value := bucket.Keys["k"]
		totalSum += value.Sums[0]
		totalCount += value.Count
	}

	if totalSum != wantSum || totalCount != uint64(limit+1) {
		t.Errorf("buffer totals sum %d count %d, want sum %d count %d", totalSum, totalCount, wantSum, limit+1)
	}

	if got := buffer.CellCount(); got != 0 {
		t.Errorf("buffer CellCount() after anchor = %d, want 0", got)
	}
}

func TestAnchorMapsBootBucketsToUTC(t *testing.T) {
	t.Run("gauge", func(t *testing.T) {
		buffer := NewGaugeBuffer(Step1m, 64)

		buffer.Add(12_345, "a", []float64{1})
		buffer.Add(12_345+Step1m, "a", []float64{2})
		buffer.Add(12_345+2*Step1m, "nan", []float64{math.NaN()})

		offsetMs := int64(1_700_000_030_000)
		buckets := buffer.Anchor(offsetMs)

		if len(buckets) != 2 {
			t.Fatalf("bucket count = %d, want 2", len(buckets))
		}

		wantFirst := BucketStart(offsetMs, Step1m)

		if buckets[0].StartMs != wantFirst || buckets[1].StartMs != wantFirst+Step1m {
			t.Errorf("starts = [%d %d], want [%d %d]", buckets[0].StartMs, buckets[1].StartMs, wantFirst, wantFirst+Step1m)
		}

		if got := buckets[0].Keys["a"][0]; got.Count != 1 || got.Sum != 1 || got.Last != 1 {
			t.Errorf("first bucket = %+v, want count 1 sum 1 last 1", got)
		}

		if got := buckets[1].Keys["a"][0]; got.Count != 1 || got.Sum != 2 || got.Last != 2 {
			t.Errorf("second bucket = %+v, want count 1 sum 2 last 2", got)
		}
	})

	t.Run("counter", func(t *testing.T) {
		buffer := NewCounterBuffer(Step5m, 64)

		buffer.Add(0, "k", CounterDelta{Sums: []uint64{7, 9}, Reset: true})
		buffer.Add(Step5m, "k", CounterDelta{Sums: []uint64{3, 4}})

		offsetMs := int64(1_700_000_123_000)
		buckets := buffer.Anchor(offsetMs)

		if len(buckets) != 2 {
			t.Fatalf("bucket count = %d, want 2", len(buckets))
		}

		wantFirst := BucketStart(offsetMs, Step5m)

		if buckets[0].StartMs != wantFirst || buckets[1].StartMs != wantFirst+Step5m {
			t.Errorf("starts = [%d %d], want [%d %d]", buckets[0].StartMs, buckets[1].StartMs, wantFirst, wantFirst+Step5m)
		}

		gotFirst := buckets[0].Keys["k"]

		if !slices.Equal(gotFirst.Sums, []uint64{7, 9}) || gotFirst.Count != 1 || !gotFirst.Reset {
			t.Errorf("first counter bucket = %+v, want sums [7 9] count 1 reset true", gotFirst)
		}

		gotSecond := buckets[1].Keys["k"]

		if !slices.Equal(gotSecond.Sums, []uint64{3, 4}) || gotSecond.Count != 1 || gotSecond.Reset {
			t.Errorf("second counter bucket = %+v, want sums [3 4] count 1 reset false", gotSecond)
		}
	})
}

func TestUnanchoredBuffersRespectCellBudget(t *testing.T) {
	t.Run("gauge", func(t *testing.T) {
		const budget = 40

		keys := []string{"a", "b", "c"}
		buffer := NewGaugeBuffer(Step1m, budget)

		for minute := 0; minute < 30; minute++ {
			startMs := int64(minute) * Step1m

			for keyIndex, key := range keys {
				value := float64(minute*len(keys) + keyIndex + 1)

				buffer.Add(startMs, key, []float64{value, 2 * value})
			}

			value := float64(minute*len(keys) + 1)

			buffer.Add(startMs, "a", []float64{value, 2 * value})
		}

		if got := buffer.CellCount(); got > budget {
			t.Fatalf("buffer cells = %d, want <= %d", got, budget)
		}

		if got := buffer.Len(); got != 6 {
			t.Fatalf("buffer Len() = %d, want 6", got)
		}

		bufferedCells := buffer.CellCount()
		buckets := buffer.Anchor(0)
		cells := 0
		totalFirst := 0.0
		totalSecond := 0.0
		totalCount := uint64(0)

		for _, bucket := range buckets {
			cells += bucket.CellCount()

			for _, key := range keys {
				fields := bucket.Keys[key]
				totalFirst += fields[0].Sum
				totalSecond += fields[1].Sum
				totalCount += fields[0].Count
			}
		}

		if cells > budget {
			t.Errorf("anchored cells = %d, want <= %d", cells, budget)
		}

		if bufferedCells != cells {
			t.Errorf("buffered cells = %d, anchored cells = %d, want equal", bufferedCells, cells)
		}

		if totalFirst != 5430 || totalSecond != 10860 || totalCount != 120 {
			t.Errorf("totals = (%v, %v, %d), want (5430, 10860, 120)", totalFirst, totalSecond, totalCount)
		}

		if oldest := buckets[0].Keys["a"]; oldest[0].Count <= 1 {
			t.Errorf("oldest bucket count = %d, want merged oldest bucket", oldest[0].Count)
		}

		last := buckets[len(buckets)-1]
		lastFirst := 0.0
		lastSecond := 0.0
		lastCount := uint64(0)

		for _, key := range keys {
			fields := last.Keys[key]
			lastFirst += fields[0].Sum
			lastSecond += fields[1].Sum
			lastCount += fields[0].Count
		}

		if lastCount != 4 || lastFirst != 355 || lastSecond != 710 {
			t.Errorf("last bucket totals = (%v, %v, %d), want (355, 710, 4)", lastFirst, lastSecond, lastCount)
		}
	})

	t.Run("counter", func(t *testing.T) {
		const budget = 20

		keys := []string{"a", "b"}
		buffer := NewCounterBuffer(Step5m, budget)

		for minute := 0; minute < 30; minute++ {
			startMs := int64(minute) * Step5m

			for keyIndex, key := range keys {
				sum := uint64(minute*len(keys) + keyIndex + 1)

				buffer.Add(startMs, key, CounterDelta{
					Sums:  []uint64{sum, 2 * sum},
					Reset: minute == 0 && keyIndex == 0,
				})
			}

			sum := uint64(minute*len(keys) + 1)

			buffer.Add(startMs, "a", CounterDelta{Sums: []uint64{sum, 2 * sum}})
		}

		if got := buffer.CellCount(); got > budget {
			t.Fatalf("buffer cells = %d, want <= %d", got, budget)
		}

		if got := buffer.Len(); got != 5 {
			t.Fatalf("buffer Len() = %d, want 5", got)
		}

		bufferedCells := buffer.CellCount()
		buckets := buffer.Anchor(0)
		cells := 0
		totalFirst := uint64(0)
		totalSecond := uint64(0)
		totalCount := uint64(0)
		anyReset := false

		for _, bucket := range buckets {
			cells += bucket.CellCount()

			for _, key := range keys {
				value := bucket.Keys[key]
				totalFirst += value.Sums[0]
				totalSecond += value.Sums[1]
				totalCount += value.Count
				anyReset = anyReset || value.Reset
			}
		}

		if cells > budget {
			t.Errorf("anchored cells = %d, want <= %d", cells, budget)
		}

		if bufferedCells != cells {
			t.Errorf("buffered cells = %d, anchored cells = %d, want equal", bufferedCells, cells)
		}

		if totalFirst != 2730 || totalSecond != 5460 || totalCount != 90 || !anyReset {
			t.Errorf("totals = (%d, %d, %d, reset=%v), want (2730, 5460, 90, true)", totalFirst, totalSecond, totalCount, anyReset)
		}

		if oldest := buckets[0].Keys["a"]; oldest.Count <= 1 {
			t.Errorf("oldest bucket count = %d, want merged oldest bucket", oldest.Count)
		}

		last := buckets[len(buckets)-1]
		lastFirst := uint64(0)
		lastSecond := uint64(0)
		lastCount := uint64(0)

		for _, key := range keys {
			value := last.Keys[key]
			lastFirst += value.Sums[0]
			lastSecond += value.Sums[1]
			lastCount += value.Count
		}

		if lastCount != 3 || lastFirst != 178 || lastSecond != 356 {
			t.Errorf("last bucket totals = (%d, %d, %d), want (178, 356, 3)", lastFirst, lastSecond, lastCount)
		}
	})
}
