package agg

// CounterTracker keeps the last cumulative value per key and field and turns each new sample into deltas.
type CounterTracker struct {
	previous map[string][]uint64
}

// NewCounterTracker creates an empty baseline set.
func NewCounterTracker() *CounterTracker {
	return &CounterTracker{previous: make(map[string][]uint64)}
}

// Apply computes deltas from the previous cumulative sample for key.
// A fresh tracker stores the first sample for each key as a baseline and adds zero. The store restores persisted
// baselines for a returning layout or after a restart, so a first sample can add the difference when that baseline
// is still active.
// A new field stores a baseline and adds zero.
// A decrease is a reset: the delta is the new value and the reset flag is set.
func (t *CounterTracker) Apply(key string, values []uint64) CounterDelta {
	if t.previous == nil {
		t.previous = make(map[string][]uint64)
	}

	delta := CounterDelta{Sums: make([]uint64, len(values))}
	previous, known := t.previous[key]

	if known {
		for index, value := range values {
			if index >= len(previous) {
				continue
			}

			if value >= previous[index] {
				delta.Sums[index] = value - previous[index]

				continue
			}

			delta.Sums[index] = value
			delta.Reset = true
		}
	}

	t.previous[key] = append([]uint64(nil), values...)

	return delta
}

// SetBaseline restores a key's saved cumulative values after a restart.
func (t *CounterTracker) SetBaseline(key string, values []uint64) {
	if t.previous == nil {
		t.previous = make(map[string][]uint64)
	}

	t.previous[key] = append([]uint64(nil), values...)
}

// Forget drops a key's baseline so its next sample starts a new baseline.
func (t *CounterTracker) Forget(key string) {
	delete(t.previous, key)
}

// Baselines returns a copy of every key's last cumulative values for persistence.
func (t *CounterTracker) Baselines() map[string][]uint64 {
	result := make(map[string][]uint64, len(t.previous))

	for key, values := range t.previous {
		result[key] = append([]uint64(nil), values...)
	}

	return result
}
