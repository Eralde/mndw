package store

import (
	"container/heap"
	"errors"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"mndwd/internal/telemetry/history/agg"
	"mndwd/internal/telemetry/history/segment"
)

const maxQueryValues = 200_000

type readRowKey struct {
	timeMs int64
	key    string
}

type eventNewestHeap []EventRecord

func (h eventNewestHeap) Len() int           { return len(h) }
func (h eventNewestHeap) Less(i, j int) bool { return h[i].TimeMs < h[j].TimeMs }
func (h eventNewestHeap) Swap(i, j int)      { h[i], h[j] = h[j], h[i] }
func (h *eventNewestHeap) Push(value any)    { *h = append(*h, value.(EventRecord)) }
func (h *eventNewestHeap) Pop() any {
	old := *h
	value := old[len(old)-1]
	*h = old[:len(old)-1]

	return value
}

func (s *storeState) query(pluginID, seriesID string, options QueryOptions) (QueryResult, error) {
	if s.down {
		return QueryResult{}, ErrUnavailable
	}

	series := s.series[seriesKey(pluginID, seriesID)]

	if series == nil {
		return QueryResult{}, ErrUnknownSeries
	}

	if options.FromMs >= options.ToMs {
		return QueryResult{}, ErrInvalidRange
	}

	result := QueryResult{
		PluginID: pluginID,
		SeriesID: seriesID,
		Kind:     series.kind.String(),
		Fields:   make([]string, 0, len(series.fields)),
		Anchored: s.anchored,
	}

	if series.kind == agg.KindEvent {
		if options.StepMs != 0 {
			return QueryResult{}, ErrInvalidRange
		}

		return s.queryEvents(series, options, result)
	}

	stepMs := options.StepMs

	if stepMs == 0 {
		stepMs = series.stepMs
	}

	tier, err := queryTier(series, stepMs)
	if err != nil {
		return QueryResult{}, err
	}

	if len(options.Fields) == 0 {
		for _, field := range series.fields {
			result.Fields = append(result.Fields, field.Name)
		}
	} else {
		for _, field := range options.Fields {
			if !hasField(series, field) {
				return QueryResult{}, ErrInvalidRange
			}

			result.Fields = append(result.Fields, field)
		}
	}

	fieldIndexes := make([]int, len(result.Fields))

	for index, name := range result.Fields {
		fieldIndexes[index] = fieldIndex(series, name)
	}

	keyCount := len(options.Keys)

	if keyCount == 0 {
		if !series.keyed {
			keyCount = 1
		} else if len(series.activeKeys) > 0 {
			keyCount = len(series.activeKeys)
		} else {
			keyCount = series.maxKeys
		}
	}

	if keyCount < 1 {
		keyCount = 1
	}

	spanMs := options.ToMs - options.FromMs

	if spanMs < 0 {
		return QueryResult{}, ErrRangeTooLarge
	}

	bucketCount := spanMs / stepMs

	if spanMs%stepMs != 0 {
		bucketCount++
	}

	fieldCount := len(fieldIndexes)

	if fieldCount < 1 {
		fieldCount = 1
	}

	if keyCount > maxQueryValues/fieldCount || bucketCount > int64(maxQueryValues/(keyCount*fieldCount)) {
		return QueryResult{}, ErrRangeTooLarge
	}

	result.StepMs = stepMs
	options.StepMs = stepMs
	merged := make(map[readRowKey]*ReadRow)
	baseTier, _ := (agg.Spec{Kind: series.kind, StepMs: series.stepMs}).BaseTier()
	pendingUpper := series.pendingUpper[tier]

	merge := func(row ReadRow) error {
		mergeReadRow(merged, row, series.kind)

		if len(merged) > maxQueryValues/fieldCount {
			return ErrRangeTooLarge
		}

		return nil
	}

	err = s.walkTierRange(series, tier, options.FromMs, options.ToMs, func(stored diskRow) error {
		if !keySelected(options.Keys, stored.key) {
			return nil
		}

		if _, pending := pendingUpper[agg.BucketStart(stored.timeMs, tier.StepMs())]; pending {
			return nil
		}

		bucketTime := agg.BucketStart(stored.timeMs, stepMs)

		return merge(rowFromSegment(series, stored.row, bucketTime, stored.key, fieldIndexes))
	})
	if errors.Is(err, ErrRangeTooLarge) {
		return QueryResult{}, ErrRangeTooLarge
	}

	if err != nil {
		s.markDown(s.cfg.BootNowMs())

		return QueryResult{}, ErrUnavailable
	}

	if tier == baseTier {
		if err := s.mergePendingTier(series, baseTier, options.FromMs, options.ToMs, stepMs, fieldIndexes, merge); err != nil {
			return QueryResult{}, err
		}
	} else if s.anchored {
		if err := s.mergePendingUpperBuckets(series, baseTier, tier, options, fieldIndexes, merge); err != nil {
			if errors.Is(err, ErrRangeTooLarge) {
				return QueryResult{}, err
			}

			s.markDown(s.cfg.BootNowMs())

			return QueryResult{}, ErrUnavailable
		}
	}

	result.Rows = orderedRows(merged)

	return result, nil
}

func (s *storeState) mergePendingTier(series *seriesState, tier agg.Tier, fromMs, toMs, outputStepMs int64, fieldIndexes []int, merge func(ReadRow) error) error {
	for start, pair := range series.buckets[tier] {
		if start < fromMs || start >= toMs {
			continue
		}

		if series.kind == agg.KindGauge {
			for key, values := range pair.gaugePending.Keys {
				row := ReadRow{TimeMs: agg.BucketStart(start, outputStepMs), Key: key, Gauge: selectGaugeFields(values, fieldIndexes)}

				if err := merge(row); err != nil {
					return err
				}
			}
		} else {
			for key, value := range pair.counterDelta.Keys {
				row := ReadRow{
					TimeMs:      agg.BucketStart(start, outputStepMs),
					Key:         key,
					CounterSums: selectCounterFields(value.Sums, fieldIndexes),
					Count:       value.Count,
					Reset:       value.Reset,
				}

				if err := merge(row); err != nil {
					return err
				}
			}
		}
	}

	return nil
}

func (s *storeState) mergePendingUpperBuckets(series *seriesState, baseTier, targetTier agg.Tier, options QueryOptions, fieldIndexes []int, merge func(ReadRow) error) error {
	starts := make([]int64, 0, len(series.pendingUpper[targetTier]))

	for start := range series.pendingUpper[targetTier] {
		if start >= options.ToMs || start+targetTier.StepMs() <= options.FromMs {
			continue
		}

		starts = append(starts, start)
	}

	sort.Slice(starts, func(left, right int) bool { return starts[left] < starts[right] })

	for _, start := range starts {
		fromMs := max(start, options.FromMs)
		toMs := min(start+targetTier.StepMs(), options.ToMs)
		add := func(stored diskRow) error {
			if stored.timeMs < fromMs || stored.timeMs >= toMs || !keySelected(options.Keys, stored.key) {
				return nil
			}

			outputTime := agg.BucketStart(stored.timeMs, options.StepMs)

			return merge(rowFromSegment(series, stored.row, outputTime, stored.key, fieldIndexes))
		}

		if err := s.walkTierRange(series, baseTier, fromMs, toMs, add); err != nil {
			return err
		}

		if err := s.mergePendingTier(series, baseTier, fromMs, toMs, options.StepMs, fieldIndexes, merge); err != nil {
			return err
		}
	}

	return nil
}

func queryTier(series *seriesState, stepMs int64) (agg.Tier, error) {
	switch stepMs {
	case agg.Step1m:
		if series.stepMs != agg.Step1m {
			return 0, ErrInvalidRange
		}

		return agg.Tier0, nil
	case agg.Step5m:
		return agg.Tier1, nil
	case agg.Step1h, 24 * 60 * 60 * 1000:
		return agg.Tier2, nil
	default:
		return 0, ErrInvalidRange
	}
}

func hasField(series *seriesState, name string) bool {
	for _, field := range series.fields {
		if field.Name == name {
			return true
		}
	}

	return false
}

func keySelected(keys []string, key string) bool {
	if len(keys) == 0 {
		return true
	}

	for _, candidate := range keys {
		if candidate == key {
			return true
		}
	}

	return false
}

func rowFromSegment(series *seriesState, stored segment.Row, timeMs int64, key string, fieldIndexes []int) ReadRow {
	row := ReadRow{TimeMs: timeMs, Key: key}

	if series.kind == agg.KindGauge {
		row.Gauge = make([]GaugeField, len(fieldIndexes))

		for index, fieldIndex := range fieldIndexes {
			value := stored.Gauge[fieldIndex]
			row.Gauge[index] = GaugeField{
				Average: float64(value.Average),
				Minimum: float64(value.Minimum),
				Maximum: float64(value.Maximum),
				Last:    float64(value.Last),
				Count:   uint64(value.Count),
			}
		}

		return row
	}

	row.CounterSums = make([]uint64, len(fieldIndexes))

	for index, fieldIndex := range fieldIndexes {
		row.CounterSums[index] = stored.CounterSums[fieldIndex]
	}

	row.Count = uint64(stored.Count)
	row.Reset = stored.Reset

	return row
}

func selectGaugeFields(values []agg.GaugeValue, fieldIndexes []int) []GaugeField {
	fields := make([]GaugeField, len(fieldIndexes))

	for index, fieldIndex := range fieldIndexes {
		value := values[fieldIndex]
		fields[index] = GaugeField{
			Average: value.Avg(),
			Minimum: value.Min,
			Maximum: value.Max,
			Last:    value.Last,
			Count:   value.Count,
		}
	}

	return fields
}

func selectCounterFields(values []uint64, fieldIndexes []int) []uint64 {
	selected := make([]uint64, len(fieldIndexes))

	for index, fieldIndex := range fieldIndexes {
		selected[index] = values[fieldIndex]
	}

	return selected
}

func mergeReadRow(rows map[readRowKey]*ReadRow, incoming ReadRow, kind agg.Kind) {
	key := readRowKey{timeMs: incoming.TimeMs, key: incoming.Key}
	current := rows[key]

	if current == nil {
		copyRow := incoming
		copyRow.Gauge = append([]GaugeField(nil), incoming.Gauge...)
		copyRow.CounterSums = append([]uint64(nil), incoming.CounterSums...)
		rows[key] = &copyRow

		return
	}

	if kind == agg.KindGauge {
		for index, next := range incoming.Gauge {
			previous := current.Gauge[index]

			if next.Count == 0 {
				continue
			}

			if previous.Count == 0 {
				current.Gauge[index] = next

				continue
			}

			total := previous.Count + next.Count
			current.Gauge[index].Average = (previous.Average*float64(previous.Count) + next.Average*float64(next.Count)) / float64(total)
			current.Gauge[index].Minimum = math.Min(previous.Minimum, next.Minimum)
			current.Gauge[index].Maximum = math.Max(previous.Maximum, next.Maximum)
			current.Gauge[index].Last = next.Last
			current.Gauge[index].Count = total
		}

		return
	}

	if len(current.CounterSums) < len(incoming.CounterSums) {
		current.CounterSums = append(current.CounterSums, make([]uint64, len(incoming.CounterSums)-len(current.CounterSums))...)
	}

	for index, value := range incoming.CounterSums {
		current.CounterSums[index] += value
	}

	current.Count += incoming.Count
	current.Reset = current.Reset || incoming.Reset
}

func orderedRows(merged map[readRowKey]*ReadRow) []ReadRow {
	rows := make([]ReadRow, 0, len(merged))

	for _, row := range merged {
		rows = append(rows, *row)
	}

	sort.Slice(rows, func(left, right int) bool {
		if rows[left].TimeMs != rows[right].TimeMs {
			return rows[left].TimeMs < rows[right].TimeMs
		}

		return rows[left].Key < rows[right].Key
	})

	return rows
}

func fieldIndex(series *seriesState, name string) int {
	for index, field := range series.fields {
		if field.Name == name {
			return index
		}
	}

	return 0
}

func (s *storeState) queryEvents(series *seriesState, options QueryOptions, result QueryResult) (QueryResult, error) {
	limit := options.EventLimit

	if limit == 0 {
		limit = 1000
	}

	if limit < 1 || limit > 1000 {
		return QueryResult{}, ErrInvalidRange
	}

	allowedTypes := make(map[string]struct{}, len(options.EventTypes))

	for _, eventType := range options.EventTypes {
		found := false

		for _, declared := range series.eventTypes {
			if eventType == declared {
				found = true

				break
			}
		}

		if !found {
			return QueryResult{}, ErrInvalidRange
		}

		allowedTypes[eventType] = struct{}{}
	}

	paths, err := s.allSegmentPaths()
	if err != nil {
		s.markDown(s.cfg.BootNowMs())

		return QueryResult{}, ErrUnavailable
	}

	directory := s.eventDirectory(series) + string(os.PathSeparator)
	newest := make(eventNewestHeap, 0, min(MaxEventsPerSeries, limit))

	heap.Init(&newest)

	for _, path := range paths {
		if !strings.HasPrefix(path, directory) || strings.Contains(path, string(os.PathSeparator)+"pending-events"+string(os.PathSeparator)) {
			continue
		}

		start, err := eventSegmentStartFromName(path)
		if err != nil || start >= options.ToMs || nextMonth(start) <= options.FromMs {
			continue
		}

		handle, err := s.cfg.segments.OpenReadOnly(path)
		if err != nil {
			if skipSegmentReadError(err) {
				continue
			}

			s.markDown(s.cfg.BootNowMs())

			return QueryResult{}, ErrUnavailable
		}

		header := handle.Header()

		if header.SegmentStartMS != start || !headersMatch(header, series.header(0, start)) {
			_ = handle.Close()

			continue
		}

		err = handle.ForEachBlock(func(_ int64, block segment.Block) error {
			for _, row := range block.Rows {
				if row.Event == nil || row.Event.TimeMS < start || row.Event.TimeMS >= nextMonth(start) ||
					row.Event.TimeMS < options.FromMs || row.Event.TimeMS >= options.ToMs {
					continue
				}

				key := ""

				if row.KeyIndex != 0 {
					var ok bool
					key, ok = handle.Key(row.KeyIndex)

					if !ok {
						continue
					}
				}

				if !keySelected(options.Keys, key) {
					continue
				}

				if int(row.Event.Type) >= len(header.EventTypes) {
					continue
				}

				eventType := header.EventTypes[row.Event.Type]

				if len(allowedTypes) > 0 {
					if _, ok := allowedTypes[eventType]; !ok {
						continue
					}
				}

				event := EventRecord{TimeMs: row.Event.TimeMS, Type: eventType, Key: key}

				if row.Event.HasValue {
					value := row.Event.Value
					event.Value = &value
				}

				pushNewestEvent(&newest, event)
			}

			return nil
		})
		closeErr := handle.Close()

		if err != nil {
			s.markDown(s.cfg.BootNowMs())

			return QueryResult{}, ErrUnavailable
		}

		if closeErr != nil {
			s.markDown(s.cfg.BootNowMs())

			return QueryResult{}, ErrUnavailable
		}
	}

	for _, event := range s.pendingEvents {
		if !s.anchored || event.series != series {
			continue
		}

		timeMs := event.bootTime + s.offsetMs

		if timeMs < options.FromMs || timeMs >= options.ToMs || !keySelected(options.Keys, event.key) {
			continue
		}

		eventType := series.eventTypes[event.typeIndex]

		if len(allowedTypes) > 0 {
			if _, ok := allowedTypes[eventType]; !ok {
				continue
			}
		}

		record := EventRecord{TimeMs: timeMs, Type: eventType, Key: event.key}

		if event.value != nil {
			value := *event.value
			record.Value = &value
		}

		pushNewestEvent(&newest, record)
	}

	result.Events = append(result.Events, newest...)

	sort.Slice(result.Events, func(left, right int) bool {
		if result.Events[left].TimeMs != result.Events[right].TimeMs {
			return result.Events[left].TimeMs > result.Events[right].TimeMs
		}

		return result.Events[left].Type < result.Events[right].Type
	})

	if len(result.Events) > limit {
		result.Events = result.Events[:limit]
	}

	return result, nil
}

func pushNewestEvent(events *eventNewestHeap, event EventRecord) {
	if events.Len() < MaxEventsPerSeries {
		heap.Push(events, event)

		return
	}

	if event.TimeMs > (*events)[0].TimeMs {
		(*events)[0] = event

		heap.Fix(events, 0)
	}
}

func eventSegmentStartFromName(path string) (int64, error) {
	name := strings.TrimSuffix(filepath.Base(path), ".seg")
	stamp, err := time.ParseInLocation("200601", name, time.UTC)
	if err != nil {
		return 0, err
	}

	return stamp.UnixMilli(), nil
}

func nextMonth(startMs int64) int64 {
	stamp := time.UnixMilli(startMs).UTC()

	return time.Date(stamp.Year(), stamp.Month()+1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
}
