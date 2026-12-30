package store

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/telemetry/history/agg"
	"mndwd/internal/telemetry/history/segment"
)

type bucketPair struct {
	gaugePending agg.GaugeBucket
	counterDelta agg.CounterBucket
	// gaugeLastTimes stores each field's last source bucket start beside the in-memory bucket.
	gaugeLastTimes map[string][]int64
}

type seriesState struct {
	pluginID   string
	id         string
	kind       agg.Kind
	stepMs     int64
	layoutID   string
	fields     []manifest.HistoryField
	eventTypes []string
	keyed      bool
	maxKeys    int

	tracker              *agg.CounterTracker
	activeKeys           map[string]int64
	changedBaselines     map[string][]uint64
	changedBaselineTimes map[string]int64
	lastCounterSeen      map[string]int64
	restoredBaselines    map[string]counterBaseline
	firstUnanchored      map[string]counterObservation
	unanchoredSamples    uint64
	gaugeBoot            *agg.GaugeBuffer
	counterBoot          *agg.CounterBuffer
	buckets              map[agg.Tier]map[int64]*bucketPair
	upperWatermarks      map[agg.Tier]int64
	pendingUpper         map[agg.Tier]map[int64]struct{}
}

type counterBaseline struct {
	values   []uint64
	lastSeen int64
}

type counterObservation struct {
	bootMs int64
	values []uint64
}

func newSeriesState(declaration SeriesDeclaration, cellBudget int) (*seriesState, error) {
	entry := declaration.Series
	state := &seriesState{
		pluginID:             declaration.PluginID,
		id:                   entry.ID,
		fields:               append([]manifest.HistoryField(nil), entry.Fields...),
		eventTypes:           append([]string(nil), entry.Types...),
		keyed:                entry.Keyed,
		maxKeys:              entry.MaxKeys,
		activeKeys:           make(map[string]int64),
		changedBaselines:     make(map[string][]uint64),
		changedBaselineTimes: make(map[string]int64),
		lastCounterSeen:      make(map[string]int64),
		restoredBaselines:    make(map[string]counterBaseline),
		firstUnanchored:      make(map[string]counterObservation),
		buckets:              make(map[agg.Tier]map[int64]*bucketPair),
		upperWatermarks:      make(map[agg.Tier]int64),
		pendingUpper:         make(map[agg.Tier]map[int64]struct{}),
	}

	switch entry.Kind {
	case manifest.HistoryKindGauge:
		state.kind = agg.KindGauge
	case manifest.HistoryKindCounter:
		state.kind = agg.KindCounter
		state.tracker = agg.NewCounterTracker()
	case manifest.HistoryKindEvent:
		state.kind = agg.KindEvent
	default:
		return nil, fmt.Errorf("history store: unsupported series kind %q", entry.Kind)
	}

	if state.kind != agg.KindEvent {
		switch entry.Step {
		case "1m":
			state.stepMs = agg.Step1m
		case "5m":
			state.stepMs = agg.Step5m
		default:
			return nil, fmt.Errorf("history store: invalid step %q", entry.Step)
		}

		fields := make([]string, len(entry.Fields))

		for index, field := range entry.Fields {
			fields[index] = field.Name
		}

		spec := agg.Spec{Kind: state.kind, StepMs: state.stepMs, Fields: fields, Keyed: state.keyed}

		if err := spec.Validate(); err != nil {
			return nil, err
		}

		if state.keyed {
			if state.maxKeys == 0 {
				state.maxKeys = manifest.DefaultHistoryMaxKeys
			}

			if state.maxKeys < 1 || state.maxKeys > manifest.MaxHistoryKeys {
				return nil, errors.New("history store: maxKeys is outside manifest limits")
			}
		} else {
			state.maxKeys = 1
		}

		if state.kind == agg.KindGauge {
			state.gaugeBoot = agg.NewGaugeBuffer(state.stepMs, cellBudget)
		} else {
			state.counterBoot = agg.NewCounterBuffer(state.stepMs, cellBudget)
		}
	} else {
		spec := agg.Spec{Kind: state.kind, EventTypes: state.eventTypes}

		if err := spec.Validate(); err != nil {
			return nil, err
		}
	}

	state.layoutID = historyLayoutID(state)

	return state, nil
}

func historyLayoutID(series *seriesState) string {
	layout, _ := json.Marshal(struct {
		Kind       agg.Kind                `json:"kind"`
		StepMs     int64                   `json:"stepMs"`
		Fields     []manifest.HistoryField `json:"fields"`
		EventTypes []string                `json:"eventTypes"`
	}{series.kind, series.stepMs, series.fields, series.eventTypes})

	digest := sha256.Sum256(layout)
	keyed := "k0"

	if series.keyed {
		keyed = "k1"
	}

	return keyed + "-" + hex.EncodeToString(digest[:16])
}

func layoutVersionKey(series *seriesState) string {
	return seriesKey(series.pluginID, series.id) + "\x00" + series.layoutID
}

func (s *seriesState) resetUpperWatermarks() {
	clear(s.upperWatermarks)
}

func (s *seriesState) sampleValues(sample Sample) ([]float64, []uint64, error) {
	if s.kind == agg.KindGauge {
		if len(sample.Counters) != 0 || len(sample.Values) != len(s.fields) {
			return nil, nil, ErrInvalidSample
		}

		values := make([]float64, len(s.fields))

		for index, field := range s.fields {
			value, exists := sample.Values[field.Name]

			if !exists || (!math.IsNaN(value) && math.IsInf(value, 0)) {
				return nil, nil, ErrInvalidSample
			}

			values[index] = value
		}

		return values, nil, nil
	}

	if len(sample.Values) != 0 || len(sample.Counters) != len(s.fields) {
		return nil, nil, ErrInvalidSample
	}

	values := make([]uint64, len(s.fields))

	for index, field := range s.fields {
		value, exists := sample.Counters[field.Name]

		if !exists {
			return nil, nil, ErrInvalidSample
		}

		values[index] = value
	}

	return nil, values, nil
}

func (s *seriesState) addUnanchored(bootMs int64, key string, gauges []float64, counters []uint64) {
	if s.kind == agg.KindGauge {
		s.gaugeBoot.Add(bootMs, key, gauges)

		return
	}

	delta := s.tracker.Apply(key, counters)

	if _, hasRestoredBaseline := s.restoredBaselines[key]; hasRestoredBaseline {
		if _, seen := s.firstUnanchored[key]; !seen {
			// The clock anchor decides whether this disk baseline is still active.
			s.firstUnanchored[key] = counterObservation{bootMs: bootMs, values: append([]uint64(nil), counters...)}

			return
		}
	}

	s.counterBoot.Add(bootMs, key, delta)

	s.lastCounterSeen[key] = bootMs
}

func (s *seriesState) addAnchored(nowMs int64, key string, gauges []float64, counters []uint64) {
	baseTier, _ := (agg.Spec{Kind: s.kind, StepMs: s.stepMs}).BaseTier()
	baseStart := agg.BucketStart(nowMs, baseTier.StepMs())
	pair := s.bucket(baseTier, baseStart)

	if s.kind == agg.KindGauge {
		pair.gaugePending.AddSample(key, gauges)
		pair.noteGaugeSampleLast(key, gauges, baseStart)

		return
	}

	delta := s.tracker.Apply(key, counters)
	s.changedBaselines[key] = append([]uint64(nil), counters...)
	s.changedBaselineTimes[key] = nowMs
	s.lastCounterSeen[key] = nowMs

	pair.counterDelta.AddDelta(key, delta)
}

func (pair *bucketPair) noteGaugeSampleLast(key string, values []float64, timeMs int64) {
	for index, value := range values {
		if !math.IsNaN(value) {
			pair.setGaugeLastTime(key, index, timeMs)
		}
	}
}

func (pair *bucketPair) noteGaugeRowLast(key string, values []agg.GaugeValue, timeMs int64) {
	for index, value := range values {
		if value.Count > 0 {
			pair.setGaugeLastTime(key, index, timeMs)
		}
	}
}

func (pair *bucketPair) setGaugeLastTime(key string, index int, timeMs int64) {
	if pair.gaugeLastTimes == nil {
		pair.gaugeLastTimes = make(map[string][]int64)
	}

	times := pair.gaugeLastTimes[key]

	if len(times) <= index {
		times = append(times, make([]int64, index-len(times)+1)...)
	}

	times[index] = timeMs
	pair.gaugeLastTimes[key] = times
}

func (pair *bucketPair) gaugeLastTime(key string, index int) int64 {
	if times := pair.gaugeLastTimes[key]; index < len(times) {
		return times[index]
	}

	return pair.gaugePending.StartMs
}

func (s *seriesState) tiers() []agg.Tier {
	return (agg.Spec{Kind: s.kind, StepMs: s.stepMs}).Tiers()
}

func (s *seriesState) bucket(tier agg.Tier, start int64) *bucketPair {
	byStart := s.buckets[tier]

	if byStart == nil {
		byStart = make(map[int64]*bucketPair)
		s.buckets[tier] = byStart
	}

	pair := byStart[start]

	if pair == nil {
		pair = &bucketPair{
			gaugePending: agg.NewGaugeBucket(start),
			counterDelta: agg.NewCounterBucket(start),
		}
		byStart[start] = pair
	}

	return pair
}

func (s *seriesState) anchor(offsetMs, openedMs int64) {
	if s.kind == agg.KindEvent {
		return
	}

	if s.kind == agg.KindGauge {
		for _, bucket := range s.gaugeBoot.Anchor(offsetMs) {
			baseTier, _ := (agg.Spec{Kind: s.kind, StepMs: s.stepMs}).BaseTier()
			start := agg.BucketStart(max(bucket.StartMs, openedMs), baseTier.StepMs())
			target := s.bucket(baseTier, start)
			copyBucket := bucket
			copyBucket.StartMs = start

			target.gaugePending.Merge(copyBucket)

			for key, values := range bucket.Keys {
				target.noteGaugeRowLast(key, values, start)
			}
		}

		s.unanchoredSamples = 0

		return
	}

	baseTier, _ := (agg.Spec{Kind: s.kind, StepMs: s.stepMs}).BaseTier()
	baseStarts := make(map[string]int64)

	for _, bucket := range s.counterBoot.Anchor(offsetMs) {
		start := agg.BucketStart(max(bucket.StartMs, openedMs), baseTier.StepMs())
		target := s.bucket(baseTier, start)
		copyBucket := bucket
		copyBucket.StartMs = start

		target.counterDelta.Merge(copyBucket)

		for key := range bucket.Keys {
			if start > baseStarts[key] {
				baseStarts[key] = start
			}
		}
	}

	for key, values := range s.tracker.Baselines() {
		start, sampled := baseStarts[key]

		if !sampled {
			continue
		}

		s.changedBaselines[key] = values
		s.changedBaselineTimes[key] = start
	}

	s.unanchoredSamples = 0
}

func (s *seriesState) header(tier agg.Tier, segmentStart int64) segment.Header {
	header := segment.Header{
		Kind:           segment.Kind(s.kind),
		SegmentStartMS: segmentStart,
		PluginID:       s.pluginID,
		SeriesID:       s.id,
	}

	if s.kind == agg.KindEvent {
		header.EventTypes = append([]string(nil), s.eventTypes...)

		return header
	}

	header.StepSeconds = uint32(tier.StepMs() / 1000)
	header.Fields = make([]segment.Field, len(s.fields))

	for index, field := range s.fields {
		header.Fields[index] = segment.Field{Name: field.Name, Unit: field.Unit}
	}

	return header
}
