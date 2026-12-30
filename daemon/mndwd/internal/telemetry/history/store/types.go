// Package store owns durable plugin history in the main storage area.
package store

import (
	"errors"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
)

const (
	// DefaultLimitBytes is the owner's selected default main-area limit.
	DefaultLimitBytes int64 = 16 << 20
	MinLimitBytes     int64 = 4 << 20
	MaxLimitBytes     int64 = 256 << 20
	FreeSpaceGuard    int64 = 10 << 20
	// UnanchoredCellBudget shares 16,384 cells across gauge and counter series.
	// The hard bound is the sum over those series of max(share, maxKeys × fields),
	// which can exceed this budget when each series reaches its manifest key cap.
	UnanchoredCellBudget = 16_384
	MaxEventsPerSeries   = 10_000
	maxEventAge          = 10 * time.Minute
	// Leave one worker tick for scheduling jitter while meeting the 10-second event bound.
	eventFlushEvery   = 9 * time.Second
	keyActiveFor      = 24 * time.Hour
	defaultRetryEvery = time.Minute
	defaultTickEvery  = time.Second
)

var (
	// ErrClosed reports a call made after Store.Close.
	ErrClosed = errors.New("history store: closed")
	// ErrUnknownSeries reports a series absent from the declared plugin manifests.
	ErrUnknownSeries = errors.New("history store: unknown series")
	// ErrInvalidSample reports values that do not match a declared series.
	ErrInvalidSample = errors.New("history store: invalid sample")
	// ErrInvalidEvent reports an invalid type, key, or age for an event.
	ErrInvalidEvent = errors.New("history store: invalid event")
	// ErrKeyLimit reports that a keyed series has reached its declared live-key limit.
	ErrKeyLimit = errors.New("history store: maxKeys reached")
	// ErrFull reports that the configured size or free-space guard refuses more history.
	ErrFull = errors.New("history store: main area full")
	// ErrUnavailable reports storage I/O failure until the retry succeeds.
	ErrUnavailable = errors.New("history store: unavailable")
	// ErrInvalidRange reports a query range or resolution outside the store contract.
	ErrInvalidRange = errors.New("history store: invalid query range")
	// ErrRangeTooLarge reports a valid query whose estimated result exceeds the value cap.
	ErrRangeTooLarge = errors.New("history store: query range is too large")
)

// Ticker is the worker's timer source. Tests can advance it without sleeping.
type Ticker interface {
	C() <-chan time.Time
	Stop()
}

// SeriesDeclaration associates a validated manifest series with its plugin.
type SeriesDeclaration struct {
	PluginID string
	Series   manifest.HistorySeries
}

// Config supplies storage, declared series, and injected clock/stat dependencies.
type Config struct {
	Dir           string
	BootID        [16]byte
	BootNowMs     func() int64
	Series        []SeriesDeclaration
	LimitBytes    int64
	ClockOffsetMs *int64
	FlushInterval time.Duration
	RetryInterval time.Duration
	StatFreeBytes func(path string) (uint64, error)
	NewTicker     func(interval time.Duration) Ticker

	segments segmentFactory
}

// Sample contains one complete field set for a declared gauge or counter series.
type Sample struct {
	Key      string
	Values   map[string]float64
	Counters map[string]uint64
}

// SampleEnqueueResult reports keys refused by maxKeys. Their samples were skipped.
type SampleEnqueueResult struct {
	DroppedKeys int
}

// Event is one event record. Nil Value means the event has no numeric value.
type Event struct {
	Type  string
	Key   string
	Value *float64
	Ago   time.Duration
}

// QueryOptions selects UTC range, stored resolution, keys, and fields.
type QueryOptions struct {
	FromMs     int64
	ToMs       int64
	StepMs     int64
	Keys       []string
	Fields     []string
	EventTypes []string
	EventLimit int
}

// GaugeField is one field's aggregate in one returned gauge row.
type GaugeField struct {
	Average float64
	Minimum float64
	Maximum float64
	Last    float64
	Count   uint64
	// lastTimeMs is the source bucket start of Last; it is not part of the stored/API row.
	lastTimeMs int64
}

// ReadRow is one series bucket for a key. Gauge and counter members depend on Kind.
type ReadRow struct {
	TimeMs      int64
	Key         string
	Gauge       []GaugeField
	CounterSums []uint64
	Count       uint64
	Reset       bool
}

// EventRecord is one persisted event with its declared type and optional key/value.
type EventRecord struct {
	TimeMs int64
	Type   string
	Key    string
	Value  *float64
}

// QueryResult contains rows or event records for one declared series.
type QueryResult struct {
	PluginID string
	SeriesID string
	Kind     string
	StepMs   int64
	Fields   []string
	Rows     []ReadRow
	Events   []EventRecord
	Anchored bool
}

// DroppedCounts tracks records rejected or made unplaceable by the store.
type DroppedCounts struct {
	Samples  uint64
	Keys     uint64
	Events   uint64
	Unplaced uint64
}

// Status reports store health, limit usage, clock state, and dropped records.
type Status struct {
	Anchored   bool
	Down       bool
	Full       bool
	UsedBytes  int64
	LimitBytes int64
	Dropped    DroppedCounts
}

// PluginStatus reports usage and drop counters scoped to one plugin.
type PluginStatus struct {
	PluginID   string
	Anchored   bool
	Down       bool
	Full       bool
	UsedBytes  int64
	LimitBytes int64
	Dropped    DroppedCounts
}
