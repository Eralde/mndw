package agg

import (
	"cmp"
	"math"
	"slices"
)

// BucketStart returns the aligned start of the bucket containing ms.
func BucketStart(ms, stepMs int64) int64 {
	if stepMs <= 0 {
		return ms
	}

	remainder := ms % stepMs

	if remainder < 0 {
		remainder += stepMs
	}

	return ms - remainder
}

// GaugeValue is one gauge field's bucket values.
// Sum and Count keep the exact mean; Avg derives the stored average.
type GaugeValue struct {
	Sum   float64
	Min   float64
	Max   float64
	Last  float64
	Count uint64
}

// AddValue folds one sample into the bucket; NaN samples are ignored.
func (g *GaugeValue) AddValue(value float64) {
	if math.IsNaN(value) {
		return
	}

	if g.Count == 0 {
		g.Sum = value
		g.Min = value
		g.Max = value
		g.Last = value
		g.Count = 1

		return
	}

	g.Sum += value

	if value < g.Min {
		g.Min = value
	}

	if value > g.Max {
		g.Max = value
	}

	g.Last = value
	g.Count++
}

// Avg returns the sample-count-weighted mean, or NaN when there are no samples.
func (g GaugeValue) Avg() float64 {
	if g.Count == 0 {
		return math.NaN()
	}

	return g.Sum / float64(g.Count)
}

// Merge folds a chronologically later gauge bucket field into g.
func (g *GaugeValue) Merge(later GaugeValue) {
	if later.Count == 0 {
		return
	}

	if g.Count == 0 {
		*g = later

		return
	}

	g.Sum += later.Sum
	g.Count += later.Count

	if later.Min < g.Min {
		g.Min = later.Min
	}

	if later.Max > g.Max {
		g.Max = later.Max
	}

	g.Last = later.Last
}

// GaugeFromAvg rebuilds a value from a stored row that keeps avg instead of sum.
func GaugeFromAvg(avg, minimum, maximum, last float64, count uint64) GaugeValue {
	if count == 0 {
		return GaugeValue{}
	}

	return GaugeValue{
		Sum:   avg * float64(count),
		Min:   minimum,
		Max:   maximum,
		Last:  last,
		Count: count,
	}
}

// GaugeBucket holds the gauge fields of every key in one time bucket.
type GaugeBucket struct {
	StartMs int64
	Keys    map[string][]GaugeValue
}

// NewGaugeBucket creates an empty bucket starting at startMs.
func NewGaugeBucket(startMs int64) GaugeBucket {
	return GaugeBucket{StartMs: startMs}
}

// AddSample folds one sample's field values into the key's fields in this bucket and returns
// the number of cells it added.
func (b *GaugeBucket) AddSample(key string, values []float64) int {
	if len(values) == 0 {
		return 0
	}

	valid := false

	for _, value := range values {
		if !math.IsNaN(value) {
			valid = true

			break
		}
	}

	if !valid {
		return 0
	}

	if b.Keys == nil {
		b.Keys = make(map[string][]GaugeValue)
	}

	fields := b.Keys[key]
	before := len(fields)

	if len(fields) < len(values) {
		fields = append(fields, make([]GaugeValue, len(values)-len(fields))...)
	}

	for index, value := range values {
		fields[index].AddValue(value)
	}

	b.Keys[key] = fields

	return len(fields) - before
}

// Merge folds later's keys and fields into b using the exact rollup rules.
func (b *GaugeBucket) Merge(later GaugeBucket) {
	if len(later.Keys) == 0 {
		return
	}

	if b.Keys == nil {
		b.Keys = make(map[string][]GaugeValue)
	}

	for key, laterFields := range later.Keys {
		fields := b.Keys[key]

		if len(fields) < len(laterFields) {
			fields = append(fields, make([]GaugeValue, len(laterFields)-len(fields))...)
		}

		for index := range laterFields {
			fields[index].Merge(laterFields[index])
		}

		b.Keys[key] = fields
	}
}

// Empty reports whether the bucket has no key data.
func (b GaugeBucket) Empty() bool {
	return len(b.Keys) == 0
}

// CellCount returns the stored key-field cells in the bucket.
func (b GaugeBucket) CellCount() int {
	cells := 0

	for _, fields := range b.Keys {
		cells += len(fields)
	}

	return cells
}

// CounterValue holds all field sums for one key in one counter bucket.
type CounterValue struct {
	Sums  []uint64
	Count uint64
	Reset bool
}

// CounterDelta is one sample's deltas and reset state for all fields.
type CounterDelta struct {
	Sums  []uint64
	Reset bool
}

// CounterBucket holds the counter values of every key in one time bucket.
type CounterBucket struct {
	StartMs int64
	Keys    map[string]CounterValue
}

// NewCounterBucket creates an empty bucket starting at startMs.
func NewCounterBucket(startMs int64) CounterBucket {
	return CounterBucket{StartMs: startMs}
}

// AddDelta folds one sample delta into the key's value, counts the sample, and returns
// the number of cells it added.
func (b *CounterBucket) AddDelta(key string, delta CounterDelta) int {
	if b.Keys == nil {
		b.Keys = make(map[string]CounterValue)
	}

	value := b.Keys[key]
	before := len(value.Sums)

	if len(value.Sums) < len(delta.Sums) {
		value.Sums = append(value.Sums, make([]uint64, len(delta.Sums)-len(value.Sums))...)
	}

	for index, sum := range delta.Sums {
		value.Sums[index] += sum
	}

	value.Count++
	value.Reset = value.Reset || delta.Reset
	b.Keys[key] = value

	return len(value.Sums) - before
}

// Merge folds later's keys and fields into b using the exact rollup rules.
func (b *CounterBucket) Merge(later CounterBucket) {
	if len(later.Keys) == 0 {
		return
	}

	if b.Keys == nil {
		b.Keys = make(map[string]CounterValue)
	}

	for key, laterValue := range later.Keys {
		value := b.Keys[key]

		if len(value.Sums) < len(laterValue.Sums) {
			value.Sums = append(value.Sums, make([]uint64, len(laterValue.Sums)-len(value.Sums))...)
		}

		for index, sum := range laterValue.Sums {
			value.Sums[index] += sum
		}

		value.Count += laterValue.Count
		value.Reset = value.Reset || laterValue.Reset
		b.Keys[key] = value
	}
}

// Empty reports whether the bucket has no key data.
func (b CounterBucket) Empty() bool {
	return len(b.Keys) == 0
}

// CellCount returns the stored key-field cells in the bucket.
func (b CounterBucket) CellCount() int {
	cells := 0

	for _, value := range b.Keys {
		cells += len(value.Sums)
	}

	return cells
}

// RebuildGaugeBucket rebuilds an open bucket for [startMs, startMs+stepMs) from closed lower-tier buckets.
func RebuildGaugeBucket(startMs, stepMs int64, lower []GaugeBucket) GaugeBucket {
	result := NewGaugeBucket(startMs)

	if stepMs <= 0 {
		return result
	}

	end := startMs + stepMs
	inside := make([]GaugeBucket, 0, len(lower))

	for _, bucket := range lower {
		if bucket.StartMs >= startMs && bucket.StartMs < end {
			inside = append(inside, bucket)
		}
	}

	slices.SortStableFunc(inside, func(left, right GaugeBucket) int {
		return cmp.Compare(left.StartMs, right.StartMs)
	})

	for _, bucket := range inside {
		result.Merge(bucket)
	}

	return result
}

// RebuildCounterBucket rebuilds an open bucket for [startMs, startMs+stepMs) from closed lower-tier buckets.
func RebuildCounterBucket(startMs, stepMs int64, lower []CounterBucket) CounterBucket {
	result := NewCounterBucket(startMs)

	if stepMs <= 0 {
		return result
	}

	end := startMs + stepMs
	inside := make([]CounterBucket, 0, len(lower))

	for _, bucket := range lower {
		if bucket.StartMs >= startMs && bucket.StartMs < end {
			inside = append(inside, bucket)
		}
	}

	slices.SortStableFunc(inside, func(left, right CounterBucket) int {
		return cmp.Compare(left.StartMs, right.StartMs)
	})

	for _, bucket := range inside {
		result.Merge(bucket)
	}

	return result
}
