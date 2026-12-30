package agg

// Event is one record in an event series; events are stored as written, not downsampled.
type Event struct {
	TimeMs   int64
	Type     string
	Key      string
	Value    float64
	HasValue bool
}
