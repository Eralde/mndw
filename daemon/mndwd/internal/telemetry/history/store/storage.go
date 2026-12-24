package store

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"mndwd/internal/telemetry/history/agg"
	"mndwd/internal/telemetry/history/segment"
)

type bucketWrite struct {
	series *seriesState
	tier   agg.Tier
	start  int64
	key    string
	value  *bucketPair
}

type segmentBatch struct {
	series         *seriesState
	tier           agg.Tier
	segmentStartMs int64
	buckets        []bucketWrite
	events         []queuedEvent
	baselineKeys   []string
}

func (s *storeState) recover() error {
	if err := filepath.WalkDir(s.dir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}

		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".tmp") {
			return nil
		}

		return os.Remove(path)
	}); err != nil {
		return fmt.Errorf("history store: remove stale temporary files: %w", err)
	}

	paths, err := s.allSegmentPaths()
	if err != nil {
		return err
	}

	for _, path := range paths {
		handle, openErr := s.cfg.segments.Open(path)

		if skipSegmentReadError(openErr) {
			continue
		}

		if openErr != nil {
			return fmt.Errorf("history store: recover %s: %w", path, openErr)
		}

		if closeErr := handle.Close(); closeErr != nil {
			return fmt.Errorf("history store: close recovered %s: %w", path, closeErr)
		}
	}

	if err := s.rebuildEventCounts(); err != nil {
		return err
	}

	if s.anchored {
		if err := s.restoreCounterBaselines(); err != nil {
			return err
		}

		if err := s.repairUpperBuckets(s.cfg.BootNowMs() + s.offsetMs); err != nil {
			return err
		}

		if err := s.retryQueuedEvents(); err != nil {
			return err
		}

		if err := s.movePendingEvents(); err != nil {
			return err
		}

		if err := s.enforceLimit(s.cfg.BootNowMs() + s.offsetMs); err != nil {
			return err
		}
	} else if err := s.enforceLimit(0); err != nil {
		return err
	}

	return nil
}

func (s *storeState) allSegmentPaths() ([]string, error) {
	paths := make([]string, 0)
	err := filepath.WalkDir(s.dir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}

		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".seg") {
			return nil
		}

		paths = append(paths, path)

		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("history store: list segments: %w", err)
	}

	sort.Strings(paths)

	return paths, nil
}

func (s *storeState) segmentDirectory(series *seriesState, tier agg.Tier) string {
	return filepath.Join(s.dir, series.pluginID, series.id, tierName(tier))
}

func (s *storeState) eventDirectory(series *seriesState) string {
	return filepath.Join(s.dir, series.pluginID, series.id, "ev")
}

func (s *storeState) pendingEventDirectory(series *seriesState) string {
	return filepath.Join(s.dir, series.pluginID, series.id, "pending-events")
}

func (s *storeState) segmentPath(series *seriesState, tier agg.Tier, timeMs int64) (string, int64) {
	start := segmentStart(tier, timeMs)
	stamp := time.UnixMilli(start).UTC()
	name := ""

	switch tier {
	case agg.Tier0:
		name = stamp.Format("20060102T15") + ".seg"
	case agg.Tier1:
		name = stamp.Format("20060102") + ".seg"
	case agg.Tier2:
		year, week := stamp.ISOWeek()
		name = fmt.Sprintf("%04d%02d.seg", year, week)
	}

	return filepath.Join(s.segmentDirectory(series, tier), name), start
}

func segmentStart(tier agg.Tier, timeMs int64) int64 {
	const sixHoursMs int64 = 6 * 60 * 60 * 1000
	const dayMs int64 = 24 * 60 * 60 * 1000
	const weekMs int64 = 7 * dayMs

	switch tier {
	case agg.Tier0:
		return agg.BucketStart(timeMs, sixHoursMs)
	case agg.Tier1:
		return agg.BucketStart(timeMs, dayMs)
	case agg.Tier2:
		stamp := time.UnixMilli(timeMs).UTC()
		midnight := time.Date(stamp.Year(), stamp.Month(), stamp.Day(), 0, 0, 0, 0, time.UTC)
		weekday := int(midnight.Weekday())

		if weekday == 0 {
			weekday = 7
		}

		return midnight.AddDate(0, 0, 1-weekday).UnixMilli()
	default:
		return agg.BucketStart(timeMs, weekMs)
	}
}

func tierName(tier agg.Tier) string {
	switch tier {
	case agg.Tier0:
		return "t0"
	case agg.Tier1:
		return "t1"
	case agg.Tier2:
		return "t2"
	default:
		return "unknown"
	}
}

func (s *storeState) writer(path string, header segment.Header) (segmentHandle, error) {
	if handle := s.writers[path]; handle != nil {
		if headersMatch(handle.Header(), header) {
			return handle, nil
		}

		if err := handle.Close(); err != nil {
			return nil, err
		}

		delete(s.writers, path)
	}

	if err := ensureDurableDirectory(filepath.Dir(path)); err != nil {
		return nil, err
	}

	var handle segmentHandle

	if _, err := os.Stat(path); err == nil {
		handle, err = s.cfg.segments.Open(path)
		if err != nil {
			return nil, err
		}

		if !headersMatch(handle.Header(), header) {
			if err := handle.Close(); err != nil {
				return nil, err
			}

			aside := path + ".layout-old"

			for suffix := 1; ; suffix++ {
				if _, err := os.Stat(aside); errors.Is(err, os.ErrNotExist) {
					break
				} else if err != nil {
					return nil, err
				}

				aside = fmt.Sprintf("%s.layout-old.%d", path, suffix)
			}

			if err := os.Rename(path, aside); err != nil {
				return nil, err
			}

			if count, exists := s.eventCounts[path]; exists {
				delete(s.eventCounts, path)

				s.eventCounts[aside] = count
			}

			if err := syncDirectory(filepath.Dir(path)); err != nil {
				return nil, err
			}

			newHandle, err := s.cfg.segments.Create(path, header)
			if err != nil {
				return nil, err
			}

			s.writers[path] = newHandle

			return newHandle, nil
		}
	} else if errors.Is(err, os.ErrNotExist) {
		var createErr error
		handle, createErr = s.cfg.segments.Create(path, header)

		if createErr != nil {
			return nil, createErr
		}
	} else {
		return nil, err
	}

	s.writers[path] = handle

	return handle, nil
}

func ensureDurableDirectory(path string) error {
	if path == "" || path == "." {
		return nil
	}

	if info, err := os.Stat(path); err == nil {
		if !info.IsDir() {
			return fmt.Errorf("history store: %s is not a directory", path)
		}

		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	parent := filepath.Dir(path)

	if parent != path {
		if err := ensureDurableDirectory(parent); err != nil {
			return err
		}
	}

	if err := os.Mkdir(path, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}

	if err := syncDirectory(parent); err != nil {
		return err
	}

	return syncDirectory(path)
}

func syncDirectory(path string) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}

	syncErr := directory.Sync()
	closeErr := directory.Close()

	return errors.Join(syncErr, closeErr)
}

func headersMatch(left, right segment.Header) bool {
	if left.Kind != right.Kind || left.StepSeconds != right.StepSeconds || left.SegmentStartMS != right.SegmentStartMS ||
		left.PluginID != right.PluginID || left.SeriesID != right.SeriesID || len(left.Fields) != len(right.Fields) ||
		len(left.EventTypes) != len(right.EventTypes) {
		return false
	}

	for index := range left.Fields {
		if left.Fields[index] != right.Fields[index] {
			return false
		}
	}

	for index := range left.EventTypes {
		if left.EventTypes[index] != right.EventTypes[index] {
			return false
		}
	}

	return true
}

func (s *storeState) appendSamples() error {
	batchByPath := make(map[string]*segmentBatch)

	for _, series := range s.series {
		if !s.anchored || series.kind == agg.KindEvent {
			continue
		}

		baseTier, _ := (agg.Spec{Kind: series.kind, StepMs: series.stepMs}).BaseTier()

		for start, pair := range series.buckets[baseTier] {
			for _, key := range pairKeys(series, pair) {
				path, segmentStartMs := s.segmentPath(series, baseTier, start)
				batch := batchByPath[path]

				if batch == nil {
					batch = &segmentBatch{series: series, tier: baseTier, segmentStartMs: segmentStartMs}
					batchByPath[path] = batch
				}

				batch.buckets = append(batch.buckets, bucketWrite{series: series, tier: baseTier, start: start, key: key, value: pair})
			}
		}

		for key := range series.changedBaselines {
			path, segmentStartMs := s.segmentPath(series, baseTier, series.changedBaselineTimes[key])
			batch := batchByPath[path]

			if batch == nil {
				batch = &segmentBatch{series: series, tier: baseTier, segmentStartMs: segmentStartMs}
				batchByPath[path] = batch
			}

			batch.baselineKeys = append(batch.baselineKeys, key)
		}
	}

	paths := sortedBatchPaths(batchByPath)

	for _, path := range paths {
		batch := batchByPath[path]

		if err := s.appendSampleBatch(path, batch); err != nil {
			if errors.Is(err, segment.ErrNewerVersion) {
				s.dropNewerVersionSampleBatch(batch)

				continue
			}

			return fmt.Errorf("history store: append samples: %w", err)
		}
	}

	return s.appendClosedUpperBuckets(s.cfg.BootNowMs() + s.offsetMs)
}

func (s *storeState) dropNewerVersionSampleBatch(batch *segmentBatch) {
	for _, row := range batch.buckets {
		var count uint64

		if row.series.kind == agg.KindGauge {
			values := row.value.gaugePending.Keys[row.key]

			for _, value := range values {
				if value.Count > count {
					count = value.Count
				}
			}

			delete(row.value.gaugePending.Keys, row.key)
		} else {
			count = row.value.counterDelta.Keys[row.key].Count

			delete(row.value.counterDelta.Keys, row.key)
		}

		s.addDropped(row.series.pluginID, func(dropped *DroppedCounts) { dropped.Samples += count })
	}

	for _, key := range batch.baselineKeys {
		delete(batch.series.changedBaselines, key)
		delete(batch.series.changedBaselineTimes, key)
	}
}

func (s *storeState) appendClosedUpperBuckets(nowMs int64) error {
	for _, series := range s.series {
		if series.kind == agg.KindEvent {
			continue
		}

		tiers := series.tiers()

		for _, targetTier := range tiers[1:] {
			sourceTier := targetTier - 1
			starts := make([]int64, 0, len(series.pendingUpper[targetTier]))

			for start := range series.pendingUpper[targetTier] {
				if start+targetTier.StepMs() <= nowMs {
					starts = append(starts, start)
				}
			}

			if len(starts) == 0 {
				continue
			}

			sort.Slice(starts, func(left, right int) bool { return starts[left] < starts[right] })

			allowed := make(map[int64]struct{}, len(starts))

			for _, start := range starts {
				allowed[start] = struct{}{}
			}

			buckets := make(map[int64]*bucketPair, len(starts))
			fromMs := starts[0]
			toMs := starts[len(starts)-1] + targetTier.StepMs()
			err := s.walkTierRange(series, sourceTier, fromMs, toMs, func(stored diskRow) error {
				start := agg.BucketStart(stored.timeMs, targetTier.StepMs())

				if _, ok := allowed[start]; !ok {
					return nil
				}

				pair := buckets[start]

				if pair == nil {
					pair = &bucketPair{gaugePending: agg.NewGaugeBucket(start), counterDelta: agg.NewCounterBucket(start)}
					buckets[start] = pair
				}

				mergeStoredRow(series, pair, stored)

				return nil
			})
			if err != nil {
				return fmt.Errorf("history store: read tier %s for derivation: %w", tierName(sourceTier), err)
			}

			batches := make(map[string]*segmentBatch)
			blockedStarts := make(map[int64]struct{})

			for _, start := range starts {
				pair := buckets[start]

				if pair == nil {
					continue
				}

				path, segmentStartMs := s.segmentPath(series, targetTier, start)
				batch := batches[path]

				if batch == nil {
					batch = &segmentBatch{series: series, tier: targetTier, segmentStartMs: segmentStartMs}
					batches[path] = batch
				}

				for _, key := range pairKeys(series, pair) {
					batch.buckets = append(batch.buckets, bucketWrite{series: series, tier: targetTier, start: start, key: key, value: pair})
				}
			}

			for _, path := range sortedBatchPaths(batches) {
				if err := s.appendSampleBatch(path, batches[path]); err != nil {
					if errors.Is(err, segment.ErrNewerVersion) {
						for _, row := range batches[path].buckets {
							blockedStarts[row.start] = struct{}{}
						}

						continue
					}

					return fmt.Errorf("history store: append derived tier %s: %w", tierName(targetTier), err)
				}
			}

			for _, start := range starts {
				if _, blocked := blockedStarts[start]; !blocked {
					delete(series.pendingUpper[targetTier], start)
				}
			}
		}
	}

	return nil
}

func (s *storeState) appendSampleBatch(path string, batch *segmentBatch) error {
	header := batch.series.header(batch.tier, batch.segmentStartMs)
	handle, err := s.writer(path, header)
	if err != nil {
		return err
	}

	block := segment.Block{}
	keyIndexes := make(map[string]uint16)
	nextIndex, nextIndexAvailable := handle.NextKeyIndex()
	indexFor := func(key string) (uint16, error) {
		if key == "" {
			return 0, nil
		}

		if index, exists := keyIndexes[key]; exists {
			return index, nil
		}

		if index, exists := handle.KeyIndex(key); exists {
			keyIndexes[key] = index

			return index, nil
		}

		if !nextIndexAvailable {
			return 0, errors.New("history store: segment key dictionary is full")
		}

		index := nextIndex

		if nextIndex == ^uint16(0) {
			nextIndexAvailable = false
		} else {
			nextIndex++
		}

		keyIndexes[key] = index
		block.Keys = append(block.Keys, segment.DictionaryEntry{Index: index, Key: key})

		return index, nil
	}

	for _, row := range batch.buckets {
		seconds, err := rowSeconds(batch.tier, batch.segmentStartMs, row.start)
		if err != nil {
			return err
		}

		keyIndex, err := indexFor(row.key)
		if err != nil {
			return err
		}

		if row.series.kind == agg.KindGauge {
			fields := row.value.gaugePending.Keys[row.key]

			if len(fields) == 0 {
				continue
			}

			values := make([]segment.GaugeValue, len(fields))

			for index, value := range fields {
				count := value.Count

				if count > mathMaxUint16 {
					count = mathMaxUint16
				}

				values[index] = segment.GaugeValue{
					Average: float32(value.Avg()),
					Minimum: float32(value.Min),
					Maximum: float32(value.Max),
					Last:    float32(value.Last),
					Count:   uint16(count),
				}
			}

			block.Rows = append(block.Rows, segment.Row{Seconds: seconds, KeyIndex: keyIndex, Gauge: values})

			continue
		}

		value, exists := row.value.counterDelta.Keys[row.key]

		if !exists {
			continue
		}

		count := value.Count

		if count > mathMaxUint16 {
			count = mathMaxUint16
		}

		block.Rows = append(block.Rows, segment.Row{
			Seconds:     seconds,
			KeyIndex:    keyIndex,
			Count:       uint16(count),
			Reset:       value.Reset,
			CounterSums: append([]uint64(nil), value.Sums...),
		})
	}

	for _, key := range batch.baselineKeys {
		keyIndex, err := indexFor(key)
		if err != nil {
			return err
		}

		values := batch.series.changedBaselines[key]
		block.Baselines = append(block.Baselines, segment.CounterBaseline{KeyIndex: keyIndex, Values: append([]uint64(nil), values...)})
	}

	if len(block.Rows) == 0 && len(block.Baselines) == 0 {
		return nil
	}

	if err := handle.Append(block); err != nil {
		return err
	}

	if err := handle.Sync(); err != nil {
		return err
	}

	cleared := make(map[*bucketPair]struct{}, len(batch.buckets))

	for _, row := range batch.buckets {
		if _, ok := cleared[row.value]; ok {
			continue
		}

		cleared[row.value] = struct{}{}

		if row.series.kind == agg.KindGauge {
			row.value.gaugePending = agg.NewGaugeBucket(row.start)
		} else {
			row.value.counterDelta = agg.NewCounterBucket(row.start)
		}
	}

	for _, key := range batch.baselineKeys {
		delete(batch.series.changedBaselines, key)
		delete(batch.series.changedBaselineTimes, key)
	}

	return nil
}

func pairKeys(series *seriesState, pair *bucketPair) []string {
	keys := make([]string, 0)

	if series.kind == agg.KindGauge {
		for key, values := range pair.gaugePending.Keys {
			if len(values) > 0 {
				keys = append(keys, key)
			}
		}
	} else {
		for key, value := range pair.counterDelta.Keys {
			if len(value.Sums) > 0 {
				keys = append(keys, key)
			}
		}
	}

	sort.Strings(keys)

	return keys
}

func sortedBatchPaths(batches map[string]*segmentBatch) []string {
	paths := make([]string, 0, len(batches))

	for path := range batches {
		paths = append(paths, path)
	}

	sort.Strings(paths)

	return paths
}

func rowSeconds(tier agg.Tier, segmentStartMs, bucketStartMs int64) (uint32, error) {
	stepMs := tier.StepMs()
	spanMs := segmentSpanMs(tier)

	if stepMs <= 0 || segmentStartMs != segmentStart(tier, segmentStartMs) ||
		agg.BucketStart(bucketStartMs, stepMs) != bucketStartMs || bucketStartMs < segmentStartMs ||
		bucketStartMs >= segmentStartMs+spanMs {
		return 0, fmt.Errorf("history store: tier row is not aligned or is outside its segment")
	}

	seconds := (bucketStartMs - segmentStartMs) / 1000

	if seconds < 0 || seconds%(stepMs/1000) != 0 || seconds > int64(^uint32(0)) {
		return 0, fmt.Errorf("history store: invalid row offset")
	}

	return uint32(seconds), nil
}

const mathMaxUint16 = uint64(1<<16 - 1)

func segmentSpanMs(tier agg.Tier) int64 {
	switch tier {
	case agg.Tier0:
		return 6 * 60 * 60 * 1000
	case agg.Tier1:
		return 24 * 60 * 60 * 1000
	case agg.Tier2:
		return 7 * 24 * 60 * 60 * 1000
	default:
		return 0
	}
}

func (s *storeState) flushSamples() error {
	if !s.anchored {
		return nil
	}

	if err := s.appendSamples(); err != nil {
		return err
	}

	s.pruneClosedBuckets(s.cfg.BootNowMs() + s.offsetMs)

	if err := s.closeEndedWriters(s.cfg.BootNowMs() + s.offsetMs); err != nil {
		return err
	}

	return nil
}

func (s *storeState) closeEndedWriters(nowMs int64) error {
	for path, handle := range s.writers {
		relative, err := filepath.Rel(s.dir, path)
		if err != nil {
			return err
		}

		parts := strings.Split(relative, string(os.PathSeparator))

		if len(parts) < 4 || parts[2] == "pending-events" {
			continue
		}

		endMs := int64(0)

		switch parts[2] {
		case "t0":
			endMs = handle.Header().SegmentStartMS + segmentSpanMs(agg.Tier0)
		case "t1":
			endMs = handle.Header().SegmentStartMS + segmentSpanMs(agg.Tier1)
		case "t2":
			endMs = handle.Header().SegmentStartMS + segmentSpanMs(agg.Tier2)
		case "ev":
			stamp := time.UnixMilli(handle.Header().SegmentStartMS).UTC()
			endMs = time.Date(stamp.Year(), stamp.Month()+1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
		default:
			continue
		}

		if endMs > nowMs {
			continue
		}

		if err := handle.Close(); err != nil {
			return fmt.Errorf("history store: close ended writer %s: %w", path, err)
		}

		delete(s.writers, path)
	}

	return nil
}

func (s *storeState) pruneClosedBuckets(nowMs int64) {
	for _, series := range s.series {
		for tier, byStart := range series.buckets {
			for start := range byStart {
				if start+tier.StepMs() <= nowMs {
					delete(byStart, start)
				}
			}
		}
	}
}

func (s *storeState) flushEvents() error {
	if len(s.pendingEvents) == 0 {
		return nil
	}

	batches := make(map[string]*segmentBatch)
	queuedCounts := make(map[string]uint64)
	refusedEvents := make(map[uint64]struct{})

	for _, event := range s.pendingEvents {
		path := s.queuedEventPath(event)

		if s.eventCounts[path]+queuedCounts[path] >= MaxEventsPerSeries {
			refusedEvents[event.id] = struct{}{}

			s.addDropped(event.series.pluginID, func(dropped *DroppedCounts) { dropped.Events++ })

			continue
		}

		queuedCounts[path]++
		start := int64(0)

		if s.anchored {
			_, start = s.eventPath(event.series, event.bootTime+s.offsetMs)
		}

		batch := batches[path]

		if batch == nil {
			batch = &segmentBatch{series: event.series, segmentStartMs: start, events: make([]queuedEvent, 0)}
			batches[path] = batch
		}

		batch.events = append(batch.events, event)
	}

	if len(batches) == 0 {
		if len(refusedEvents) > 0 {
			remaining := s.pendingEvents[:0]

			for _, event := range s.pendingEvents {
				if _, refused := refusedEvents[event.id]; !refused {
					remaining = append(remaining, event)
				}
			}

			s.pendingEvents = remaining
		}

		return nil
	}

	paths := sortedBatchPaths(batches)
	writtenEvents := make(map[uint64]struct{}, len(s.pendingEvents))
	var appendErr error

	for _, path := range paths {
		batch := batches[path]
		var header segment.Header

		if s.anchored {
			header = batch.series.header(0, batch.segmentStartMs)
		} else {
			header = batch.series.header(0, 0)
		}

		handle, err := s.writer(path, header)
		if err != nil {
			if errors.Is(err, segment.ErrNewerVersion) {
				for _, event := range batch.events {
					refusedEvents[event.id] = struct{}{}

					s.addDropped(event.series.pluginID, func(dropped *DroppedCounts) { dropped.Events++ })
				}

				continue
			}

			appendErr = err

			break
		}

		block := segment.Block{}
		indexes := make(map[string]uint16)
		nextIndex, nextAvailable := handle.NextKeyIndex()

		for _, event := range batch.events {
			keyIndex := uint16(0)

			if event.key != "" {
				if existing, exists := handle.KeyIndex(event.key); exists {
					keyIndex = existing
				} else if index, added := indexes[event.key]; added {
					keyIndex = index
				} else if nextAvailable {
					keyIndex = nextIndex
					indexes[event.key] = keyIndex
					block.Keys = append(block.Keys, segment.DictionaryEntry{Index: keyIndex, Key: event.key})

					if nextIndex == ^uint16(0) {
						nextAvailable = false
					} else {
						nextIndex++
					}
				} else {
					appendErr = errors.New("history store: event key dictionary is full")

					break
				}
			}

			timeMs := event.bootTime

			if s.anchored {
				timeMs += s.offsetMs
			}

			rowEvent := &segment.Event{TimeMS: timeMs, Type: event.typeIndex}

			if event.value != nil {
				rowEvent.Value = *event.value
				rowEvent.HasValue = true
			}

			block.Rows = append(block.Rows, segment.Row{KeyIndex: keyIndex, Event: rowEvent})
		}

		if appendErr != nil {
			break
		}

		if err := s.validateEventRows(batch.series, batch.segmentStartMs, block.Rows); err != nil {
			appendErr = err

			break
		}

		if err := handle.Append(block); err != nil {
			appendErr = err

			break
		}

		if err := handle.Sync(); err != nil {
			appendErr = err

			break
		}

		s.eventCounts[path] += uint64(len(batch.events))

		for _, event := range batch.events {
			writtenEvents[event.id] = struct{}{}
		}
	}

	if len(writtenEvents) > 0 {
		remaining := s.pendingEvents[:0]

		for _, event := range s.pendingEvents {
			_, written := writtenEvents[event.id]
			_, refused := refusedEvents[event.id]

			if !written && !refused {
				remaining = append(remaining, event)
			}
		}

		s.pendingEvents = remaining
	} else if len(refusedEvents) > 0 {
		remaining := s.pendingEvents[:0]

		for _, event := range s.pendingEvents {
			if _, refused := refusedEvents[event.id]; !refused {
				remaining = append(remaining, event)
			}
		}

		s.pendingEvents = remaining
	}

	if appendErr != nil {
		return appendErr
	}

	s.lastEventFlushMs = s.cfg.BootNowMs()
	s.eventFlushDueMs = 0

	return nil
}

func (s *storeState) eventPath(series *seriesState, timeMs int64) (string, int64) {
	stamp := time.UnixMilli(timeMs).UTC()
	start := time.Date(stamp.Year(), stamp.Month(), 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	return filepath.Join(s.eventDirectory(series), time.UnixMilli(start).UTC().Format("200601")+".seg"), start
}

func (s *storeState) validateEventRows(series *seriesState, segmentStartMs int64, rows []segment.Row) error {
	if segmentStartMs == 0 {
		return nil
	}

	stamp := time.UnixMilli(segmentStartMs).UTC()
	end := time.Date(stamp.Year(), stamp.Month()+1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()

	for _, row := range rows {
		if row.Event == nil || row.Event.TimeMS < segmentStartMs || row.Event.TimeMS >= end {
			return errors.New("history store: event timestamp is outside its month segment")
		}
	}

	return nil
}

func freeBytes(path string) (uint64, error) {
	var stats unix.Statfs_t

	if err := unix.Statfs(path, &stats); err != nil {
		return 0, err
	}

	return uint64(stats.Bavail) * uint64(stats.Bsize), nil
}

func (s *storeState) reopen() error {
	if err := filepath.WalkDir(s.dir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}

		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".tmp") {
			return nil
		}

		return os.Remove(path)
	}); err != nil {
		return err
	}

	if err := s.recoverFilesOnly(); err != nil {
		return err
	}

	nowUtc := int64(0)

	if s.anchored {
		nowUtc = s.cfg.BootNowMs() + s.offsetMs
	}

	return s.enforceLimit(nowUtc)
}

func (s *storeState) recoverFilesOnly() error {
	if err := s.closeFiles(); err != nil {
		return err
	}

	paths, err := s.allSegmentPaths()
	if err != nil {
		return err
	}

	for _, path := range paths {
		handle, openErr := s.cfg.segments.Open(path)

		if skipSegmentReadError(openErr) {
			continue
		}

		if openErr != nil {
			return openErr
		}

		if closeErr := handle.Close(); closeErr != nil {
			return closeErr
		}
	}

	if err := s.rebuildEventCounts(); err != nil {
		return err
	}

	if s.anchored {
		if err := s.restoreCounterBaselines(); err != nil {
			return err
		}

		if err := s.repairUpperBuckets(s.cfg.BootNowMs() + s.offsetMs); err != nil {
			return err
		}

		if err := s.retryQueuedEvents(); err != nil {
			return err
		}

		if err := s.movePendingEvents(); err != nil {
			return err
		}
	}

	return nil
}
