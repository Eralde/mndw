package agg

import "sort"

// GaugeBuffer holds boot-time gauge buckets until the clock anchor is known.
// Its memory bound is max(cellBudget, distinct keys x fields) cells, so the store must enforce maxKeys
// before the anchor. Per-key map entries and key strings cost more than one cell.
type GaugeBuffer struct {
	stepMs     int64
	limit      int
	cellBudget int
	cells      int
	buckets    []GaugeBucket
}

// NewGaugeBuffer creates a boot-time gauge buffer for stepMs. It merges oldest buckets while the
// 12-hour time window or cellBudget stored key-field cells is exceeded; one bucket alone may exceed
// a budget smaller than its own cells. A non-positive cellBudget is treated as one cell.
func NewGaugeBuffer(stepMs int64, cellBudget int) *GaugeBuffer {
	if stepMs <= 0 {
		stepMs = Step1m
	}

	if cellBudget < 1 {
		cellBudget = 1
	}

	limit := int(UnanchoredWindowMs / stepMs)

	if limit < 2 {
		limit = 2
	}

	return &GaugeBuffer{stepMs: stepMs, limit: limit, cellBudget: cellBudget}
}

// Add folds one sample into its boot-time bucket, merging the two oldest buckets while over a limit.
func (b *GaugeBuffer) Add(bootMs int64, key string, values []float64) {
	startMs := BucketStart(bootMs, b.stepMs)
	index := sort.Search(len(b.buckets), func(index int) bool {
		return b.buckets[index].StartMs >= startMs
	})

	if index < len(b.buckets) && b.buckets[index].StartMs == startMs {
		b.cells += b.buckets[index].AddSample(key, values)

		b.enforceLimits()

		return
	}

	bucket := NewGaugeBucket(startMs)
	added := bucket.AddSample(key, values)

	if added == 0 {
		return
	}

	b.buckets = append(b.buckets, GaugeBucket{})

	copy(b.buckets[index+1:], b.buckets[index:])

	b.buckets[index] = bucket
	b.cells += added

	b.enforceLimits()
}

func (b *GaugeBuffer) enforceLimits() {
	for len(b.buckets) > b.limit || (b.cells > b.cellBudget && len(b.buckets) >= 2) {
		b.mergeOldest()
	}
}

func (b *GaugeBuffer) mergeOldest() {
	if len(b.buckets) < 2 {
		return
	}

	before := b.buckets[0].CellCount() + b.buckets[1].CellCount()

	b.buckets[0].Merge(b.buckets[1])

	b.cells -= before - b.buckets[0].CellCount()

	copy(b.buckets[1:], b.buckets[2:])

	b.buckets = b.buckets[:len(b.buckets)-1]
}

// Len returns the number of buckets currently buffered.
func (b *GaugeBuffer) Len() int {
	return len(b.buckets)
}

// CellCount returns the stored key-field cells across all buffered buckets.
func (b *GaugeBuffer) CellCount() int {
	return b.cells
}

// Anchor moves every boot-time bucket to the UTC bucket that contains its start.
// The buffer is consumed.
func (b *GaugeBuffer) Anchor(offsetMs int64) []GaugeBucket {
	result := make([]GaugeBucket, 0, len(b.buckets))

	for _, bucket := range b.buckets {
		utcStart := BucketStart(bucket.StartMs+offsetMs, b.stepMs)

		if len(result) > 0 && result[len(result)-1].StartMs == utcStart {
			result[len(result)-1].Merge(bucket)

			continue
		}

		bucket.StartMs = utcStart
		result = append(result, bucket)
	}

	b.buckets = nil
	b.cells = 0

	return result
}

// CounterBuffer holds boot-time counter buckets until the clock anchor is known.
// Its memory bound is max(cellBudget, distinct keys x fields) cells, so the store must enforce maxKeys
// before the anchor. Per-key map entries and key strings cost more than one cell.
type CounterBuffer struct {
	stepMs     int64
	limit      int
	cellBudget int
	cells      int
	buckets    []CounterBucket
}

// NewCounterBuffer creates a boot-time counter buffer for stepMs. It merges oldest buckets while the
// 12-hour time window or cellBudget stored key-field cells is exceeded; one bucket alone may exceed
// a budget smaller than its own cells. A non-positive cellBudget is treated as one cell.
func NewCounterBuffer(stepMs int64, cellBudget int) *CounterBuffer {
	if stepMs <= 0 {
		stepMs = Step1m
	}

	if cellBudget < 1 {
		cellBudget = 1
	}

	limit := int(UnanchoredWindowMs / stepMs)

	if limit < 2 {
		limit = 2
	}

	return &CounterBuffer{stepMs: stepMs, limit: limit, cellBudget: cellBudget}
}

// Add folds one sample delta into its boot-time bucket, merging the two oldest buckets while over a limit.
func (b *CounterBuffer) Add(bootMs int64, key string, delta CounterDelta) {
	startMs := BucketStart(bootMs, b.stepMs)
	index := sort.Search(len(b.buckets), func(index int) bool {
		return b.buckets[index].StartMs >= startMs
	})

	if index < len(b.buckets) && b.buckets[index].StartMs == startMs {
		b.cells += b.buckets[index].AddDelta(key, delta)

		b.enforceLimits()

		return
	}

	bucket := NewCounterBucket(startMs)
	added := bucket.AddDelta(key, delta)

	b.buckets = append(b.buckets, CounterBucket{})

	copy(b.buckets[index+1:], b.buckets[index:])

	b.buckets[index] = bucket
	b.cells += added

	b.enforceLimits()
}

func (b *CounterBuffer) enforceLimits() {
	for len(b.buckets) > b.limit || (b.cells > b.cellBudget && len(b.buckets) >= 2) {
		b.mergeOldest()
	}
}

func (b *CounterBuffer) mergeOldest() {
	if len(b.buckets) < 2 {
		return
	}

	before := b.buckets[0].CellCount() + b.buckets[1].CellCount()

	b.buckets[0].Merge(b.buckets[1])

	b.cells -= before - b.buckets[0].CellCount()

	copy(b.buckets[1:], b.buckets[2:])

	b.buckets = b.buckets[:len(b.buckets)-1]
}

// Len returns the number of buckets currently buffered.
func (b *CounterBuffer) Len() int {
	return len(b.buckets)
}

// CellCount returns the stored key-field cells across all buffered buckets.
func (b *CounterBuffer) CellCount() int {
	return b.cells
}

// Anchor moves every boot-time bucket to the UTC bucket that contains its start.
// The buffer is consumed.
func (b *CounterBuffer) Anchor(offsetMs int64) []CounterBucket {
	result := make([]CounterBucket, 0, len(b.buckets))

	for _, bucket := range b.buckets {
		utcStart := BucketStart(bucket.StartMs+offsetMs, b.stepMs)

		if len(result) > 0 && result[len(result)-1].StartMs == utcStart {
			result[len(result)-1].Merge(bucket)

			continue
		}

		bucket.StartMs = utcStart
		result = append(result, bucket)
	}

	b.buckets = nil
	b.cells = 0

	return result
}
