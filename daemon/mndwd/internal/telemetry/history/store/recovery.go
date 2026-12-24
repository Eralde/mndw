package store

import (
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"mndwd/internal/telemetry/history/agg"
	"mndwd/internal/telemetry/history/segment"
)

type diskRow struct {
	timeMs int64
	key    string
	row    segment.Row
}

func skipSegmentReadError(err error) bool {
	return errors.Is(err, segment.ErrInvalidHeader) || errors.Is(err, segment.ErrInvalidBlock) ||
		errors.Is(err, segment.ErrDamaged) || errors.Is(err, segment.ErrNewerVersion)
}

func (s *storeState) repairUpperBuckets(nowMs int64) error {
	return s.repairUpperBucketsFor(nowMs, nil)
}

func (s *storeState) repairUpperBucketsFor(nowMs int64, only map[*seriesState]struct{}) error {
	for _, series := range s.series {
		if only != nil {
			if _, ok := only[series]; !ok {
				continue
			}
		}

		if series.kind == agg.KindEvent {
			continue
		}

		tiers := series.tiers()

		for index := 1; index < len(tiers); index++ {
			sourceTier := tiers[index-1]
			targetTier := tiers[index]
			repairFromMs := agg.BucketStart(nowMs-tierRetention(sourceTier).Milliseconds(), targetTier.StepMs())
			newestUpperMs, found, err := s.newestClosedUpperBucket(series, targetTier, repairFromMs, nowMs)
			if err != nil {
				return err
			}

			if found && newestUpperMs+targetTier.StepMs() > repairFromMs {
				repairFromMs = newestUpperMs + targetTier.StepMs()
			}

			if repairFromMs < nowMs {
				if err := s.repairUpperRange(series, sourceTier, targetTier, repairFromMs, nowMs); err != nil {
					return err
				}
			}
		}

		if err := s.markOpenUpperBuckets(series, nowMs); err != nil {
			return err
		}
	}

	return nil
}

func (s *storeState) newestClosedUpperBucket(series *seriesState, tier agg.Tier, fromMs, nowMs int64) (int64, bool, error) {
	paths, err := s.tierPaths(series, tier)
	if err != nil {
		return 0, false, err
	}

	for index := len(paths) - 1; index >= 0; index-- {
		path := paths[index]
		segmentStartMs, parseErr := segmentStartFromName(tier, filepath.Base(path))

		if parseErr != nil || segmentStartMs+segmentSpanMs(tier) <= fromMs || segmentStartMs >= nowMs {
			continue
		}

		handle, err := s.cfg.segments.OpenReadOnly(path)
		if err != nil {
			if skipSegmentReadError(err) {
				continue
			}

			return 0, false, fmt.Errorf("history store: open upper tier %s: %w", path, err)
		}

		header := handle.Header()

		if header.SegmentStartMS != segmentStart(tier, header.SegmentStartMS) ||
			header.StepSeconds != uint32(tier.StepMs()/1000) ||
			!headersMatch(header, series.header(tier, header.SegmentStartMS)) {
			_ = handle.Close()

			continue
		}

		var newest int64
		found := false
		err = handle.ForEachBlock(func(_ int64, block segment.Block) error {
			for _, row := range block.Rows {
				timeMs := header.SegmentStartMS + int64(row.Seconds)*1000

				if timeMs < fromMs || timeMs >= nowMs || timeMs+tier.StepMs() > nowMs {
					continue
				}

				if _, err := rowSeconds(tier, header.SegmentStartMS, timeMs); err == nil && (!found || timeMs > newest) {
					newest = timeMs
					found = true
				}
			}

			return nil
		})
		closeErr := handle.Close()

		if err != nil {
			return 0, false, fmt.Errorf("history store: scan upper tier %s: %w", path, err)
		}

		if closeErr != nil {
			return 0, false, fmt.Errorf("history store: close upper tier %s: %w", path, closeErr)
		}

		if found {
			return newest, true, nil
		}
	}

	return 0, false, nil
}

func (s *storeState) repairUpperRange(series *seriesState, sourceTier, targetTier agg.Tier, fromMs, toMs int64) error {
	var currentSegmentPath string
	var batch *segmentBatch
	buckets := make(map[int64]*bucketPair)
	flush := func() error {
		if batch == nil {
			return nil
		}

		starts := make([]int64, 0, len(buckets))

		for start := range buckets {
			starts = append(starts, start)
		}

		sort.Slice(starts, func(left, right int) bool { return starts[left] < starts[right] })

		for _, start := range starts {
			pair := buckets[start]

			for _, key := range pairKeys(series, pair) {
				batch.buckets = append(batch.buckets, bucketWrite{series: series, tier: targetTier, start: start, key: key, value: pair})
			}
		}

		if len(batch.buckets) == 0 {
			return nil
		}

		if err := s.appendSampleBatch(currentSegmentPath, batch); errors.Is(err, segment.ErrNewerVersion) {
			if series.pendingUpper[targetTier] == nil {
				series.pendingUpper[targetTier] = make(map[int64]struct{})
			}

			for start := range buckets {
				series.pendingUpper[targetTier][start] = struct{}{}
			}

			return nil
		} else if err != nil {
			return fmt.Errorf("history store: repair tier %s: %w", tierName(targetTier), err)
		}

		return nil
	}

	err := s.walkTierRange(series, sourceTier, fromMs, toMs, func(stored diskRow) error {
		start := agg.BucketStart(stored.timeMs, targetTier.StepMs())

		if start+targetTier.StepMs() > toMs {
			return nil
		}

		if _, pending := series.pendingUpper[targetTier][start]; pending {
			return nil
		}

		path, segmentStartMs := s.segmentPath(series, targetTier, start)

		if batch != nil && path != currentSegmentPath {
			if err := flush(); err != nil {
				return err
			}

			batch = nil
			buckets = make(map[int64]*bucketPair)
		}

		if batch == nil {
			currentSegmentPath = path
			batch = &segmentBatch{series: series, tier: targetTier, segmentStartMs: segmentStartMs}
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
		return fmt.Errorf("history store: scan tier %s for repair: %w", tierName(sourceTier), err)
	}

	if err := flush(); err != nil {
		return err
	}

	return nil
}

func (s *storeState) markOpenUpperBuckets(series *seriesState, nowMs int64) error {
	tiers := series.tiers()

	for index := 1; index < len(tiers); index++ {
		sourceTier := tiers[index-1]
		targetTier := tiers[index]
		start := agg.BucketStart(nowMs, targetTier.StepMs())
		rows, err := s.readTierRange(series, sourceTier, start, start+targetTier.StepMs())
		if err != nil {
			return err
		}

		hasPendingSource := false

		for pendingStart := range series.pendingUpper[sourceTier] {
			if pendingStart < start+targetTier.StepMs() && pendingStart+sourceTier.StepMs() > start {
				hasPendingSource = true

				break
			}
		}

		if len(rows) > 0 || hasPendingSource {
			if series.pendingUpper[targetTier] == nil {
				series.pendingUpper[targetTier] = make(map[int64]struct{})
			}

			series.pendingUpper[targetTier][start] = struct{}{}
		}
	}

	return nil
}

func mergeStoredRow(series *seriesState, pair *bucketPair, stored diskRow) {
	if series.kind == agg.KindGauge {
		values := make([]agg.GaugeValue, len(stored.row.Gauge))

		for index, value := range stored.row.Gauge {
			values[index] = agg.GaugeFromAvg(float64(value.Average), float64(value.Minimum), float64(value.Maximum), float64(value.Last), uint64(value.Count))
		}

		pair.gaugePending.Merge(agg.GaugeBucket{StartMs: pair.gaugePending.StartMs, Keys: map[string][]agg.GaugeValue{stored.key: values}})

		return
	}

	pair.counterDelta.Merge(agg.CounterBucket{
		StartMs: pair.counterDelta.StartMs,
		Keys: map[string]agg.CounterValue{stored.key: {
			Sums:  append([]uint64(nil), stored.row.CounterSums...),
			Count: uint64(stored.row.Count),
			Reset: stored.row.Reset,
		}},
	})
}

func (s *storeState) restoreCounterBaselines() error {
	return s.restoreCounterBaselinesFor(nil)
}

func (s *storeState) restoreCounterBaselinesFor(only map[*seriesState]struct{}) error {
	nowMs := s.cfg.BootNowMs() + s.offsetMs
	cutoff := nowMs - keyActiveFor.Milliseconds()

	for _, series := range s.series {
		if only != nil {
			if _, ok := only[series]; !ok {
				continue
			}
		}

		series.activeKeys = make(map[string]int64)
		series.changedBaselines = make(map[string][]uint64)
		series.changedBaselineTimes = make(map[string]int64)
		series.lastCounterSeen = make(map[string]int64)

		if series.kind == agg.KindCounter {
			series.tracker = agg.NewCounterTracker()
		}

		if series.kind == agg.KindEvent {
			continue
		}

		baseTier, _ := (agg.Spec{Kind: series.kind, StepMs: series.stepMs}).BaseTier()
		paths, err := s.tierPaths(series, baseTier)
		if err != nil {
			return err
		}

		latest := make(map[string]int64)
		baselines := make(map[string][]uint64)

		for _, path := range paths {
			segmentStartMs, parseErr := segmentStartFromName(baseTier, filepath.Base(path))

			if parseErr == nil && segmentStartMs+segmentSpanMs(baseTier) < cutoff {
				continue
			}

			handle, err := s.cfg.segments.OpenReadOnly(path)
			if err != nil {
				if skipSegmentReadError(err) {
					continue
				}

				return fmt.Errorf("history store: read baselines %s: %w", path, err)
			}

			header := handle.Header()

			if header.SegmentStartMS != segmentStart(baseTier, header.SegmentStartMS) ||
				header.StepSeconds != uint32(baseTier.StepMs()/1000) ||
				!headersMatch(header, series.header(baseTier, header.SegmentStartMS)) {
				// Archived layouts remain retained for queries and accounting, but cannot restore the active counter baseline.
				_ = handle.Close()

				continue
			}

			err = handle.ForEachBlock(func(_ int64, block segment.Block) error {
				blockTimes := make(map[string]int64)

				for _, row := range block.Rows {
					key := ""

					if row.KeyIndex != 0 {
						var ok bool
						key, ok = handle.Key(row.KeyIndex)

						if !ok {
							continue
						}
					}

					timeMs := header.SegmentStartMS + int64(row.Seconds)*1000

					if _, err := rowSeconds(baseTier, header.SegmentStartMS, timeMs); err == nil && timeMs > blockTimes[key] {
						blockTimes[key] = timeMs
					}
				}

				for key, timeMs := range blockTimes {
					if timeMs > latest[key] {
						latest[key] = timeMs
					}
				}

				if series.kind == agg.KindCounter {
					for _, baseline := range block.Baselines {
						key := ""

						if baseline.KeyIndex != 0 {
							var ok bool
							key, ok = handle.Key(baseline.KeyIndex)

							if !ok {
								continue
							}
						}

						timeMs := blockTimes[key]

						if timeMs >= latest[key] && timeMs >= cutoff {
							baselines[key] = append([]uint64(nil), baseline.Values...)
							series.lastCounterSeen[key] = timeMs
						}
					}
				}

				return nil
			})
			closeErr := handle.Close()

			if err != nil {
				return fmt.Errorf("history store: scan baseline rows %s: %w", path, err)
			}

			if closeErr != nil {
				return fmt.Errorf("history store: close baseline segment %s: %w", path, closeErr)
			}
		}

		for key, timeMs := range latest {
			if timeMs >= cutoff && series.keyed {
				series.activeKeys[key] = timeMs
			}
		}

		if series.kind == agg.KindCounter {
			for key, values := range baselines {
				if series.lastCounterSeen[key] >= cutoff {
					series.tracker.SetBaseline(key, values)
				}
			}
		}
	}

	return nil
}

func (s *storeState) readTierRange(series *seriesState, tier agg.Tier, fromMs, toMs int64) ([]diskRow, error) {
	rows := make([]diskRow, 0)
	err := s.walkTierRange(series, tier, fromMs, toMs, func(row diskRow) error {
		rows = append(rows, row)

		return nil
	})

	return rows, err
}

func (s *storeState) walkTierRange(series *seriesState, tier agg.Tier, fromMs, toMs int64, visit func(diskRow) error) error {
	paths, err := s.tierPaths(series, tier)
	if err != nil {
		return err
	}

	for _, path := range paths {
		segmentStartMs, parseErr := segmentStartFromName(tier, filepath.Base(path))

		if parseErr != nil || segmentStartMs+segmentSpanMs(tier) <= fromMs || segmentStartMs >= toMs {
			continue
		}

		handle, err := s.cfg.segments.OpenReadOnly(path)
		if err != nil {
			if skipSegmentReadError(err) {
				continue
			}

			return fmt.Errorf("history store: open %s: %w", path, err)
		}

		header := handle.Header()

		if header.SegmentStartMS != segmentStart(tier, header.SegmentStartMS) ||
			header.StepSeconds != uint32(tier.StepMs()/1000) ||
			!headersMatch(header, series.header(tier, header.SegmentStartMS)) {
			_ = handle.Close()

			continue
		}

		err = handle.ForEachBlock(func(_ int64, block segment.Block) error {
			for _, row := range block.Rows {
				timeMs := header.SegmentStartMS + int64(row.Seconds)*1000

				if _, err := rowSeconds(tier, header.SegmentStartMS, timeMs); err != nil {
					continue
				}

				if timeMs < fromMs || timeMs >= toMs {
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

				if err := visit(diskRow{timeMs: timeMs, key: key, row: row}); err != nil {
					return err
				}
			}

			return nil
		})
		closeErr := handle.Close()

		if err != nil {
			return fmt.Errorf("history store: read %s: %w", path, err)
		}

		if closeErr != nil {
			return fmt.Errorf("history store: close %s: %w", path, closeErr)
		}
	}

	return nil
}

func (s *storeState) tierPaths(series *seriesState, tier agg.Tier) ([]string, error) {
	paths, err := s.allSegmentPaths()
	if err != nil {
		return nil, err
	}

	directory := s.segmentDirectory(series, tier) + string(os.PathSeparator)
	filtered := make([]string, 0)

	for _, path := range paths {
		if strings.HasPrefix(path, directory) && strings.HasSuffix(path, ".seg") {
			filtered = append(filtered, path)
		}
	}

	return filtered, nil
}

func segmentStartFromName(tier agg.Tier, name string) (int64, error) {
	name = strings.TrimSuffix(name, ".seg")

	switch tier {
	case agg.Tier0:
		stamp, err := time.ParseInLocation("20060102T15", name, time.UTC)
		if err != nil {
			return 0, err
		}

		return stamp.UnixMilli(), nil
	case agg.Tier1:
		stamp, err := time.ParseInLocation("20060102", name, time.UTC)
		if err != nil {
			return 0, err
		}

		return stamp.UnixMilli(), nil
	case agg.Tier2:
		if len(name) != 6 {
			return 0, errors.New("history store: invalid weekly segment name")
		}

		var year, week int

		if _, err := fmt.Sscanf(name, "%4d%2d", &year, &week); err != nil {
			return 0, err
		}

		stamp := isoWeekStart(year, week)

		return stamp.UnixMilli(), nil
	default:
		return 0, errors.New("history store: invalid tier")
	}
}

func isoWeekStart(year, week int) time.Time {
	jan4 := time.Date(year, time.January, 4, 0, 0, 0, 0, time.UTC)
	weekday := int(jan4.Weekday())

	if weekday == 0 {
		weekday = 7
	}

	return jan4.AddDate(0, 0, -(weekday-1)+(week-1)*7)
}

func (s *storeState) movePendingEvents() error {
	paths := make([]string, 0)
	err := filepath.WalkDir(s.dir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}

		if entry.IsDir() || !strings.HasSuffix(path, ".seg") || !strings.Contains(path, string(os.PathSeparator)+"pending-events"+string(os.PathSeparator)) {
			return nil
		}

		paths = append(paths, path)

		return nil
	})
	if err != nil {
		return fmt.Errorf("history store: list pending events: %w", err)
	}

	removeAfter := make([]string, 0)
	existingByPath := make(map[string]map[eventFingerprint]int)

	for _, path := range paths {
		relative, err := filepath.Rel(s.dir, path)
		if err != nil {
			return err
		}

		parts := strings.Split(relative, string(os.PathSeparator))

		if len(parts) != 4 {
			continue
		}

		series := s.series[seriesKey(parts[0], parts[1])]

		if series == nil || series.kind != agg.KindEvent {
			if err := os.Remove(path); err != nil {
				return err
			}

			delete(s.eventCounts, path)

			continue
		}

		bootName := strings.TrimSuffix(parts[3], ".seg")
		handle, err := s.cfg.segments.OpenReadOnly(path)
		if err != nil {
			if skipSegmentReadError(err) {
				continue
			}

			return err
		}

		if bootName != s.bootID {
			count := uint64(0)
			err = handle.ForEachBlock(func(_ int64, block segment.Block) error {
				count += uint64(len(block.Rows))

				return nil
			})
			closeErr := handle.Close()

			if err != nil {
				return err
			}

			if closeErr != nil {
				return closeErr
			}

			s.addDropped(parts[0], func(dropped *DroppedCounts) { dropped.Unplaced += count })

			removeAfter = append(removeAfter, path)

			continue
		}

		events := make([]queuedEvent, 0)
		err = handle.ForEachBlock(func(_ int64, block segment.Block) error {
			for _, row := range block.Rows {
				if row.Event == nil {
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

				event := queuedEvent{series: series, bootTime: row.Event.TimeMS, typeIndex: row.Event.Type, key: key}

				if row.Event.HasValue {
					value := row.Event.Value
					event.value = &value
				}

				events = append(events, event)
			}

			return nil
		})
		closeErr := handle.Close()

		if err != nil {
			return err
		}

		if closeErr != nil {
			return closeErr
		}

		for _, event := range events {
			timeMs := event.bootTime + s.offsetMs
			targetPath, _ := s.eventPath(series, timeMs)
			fingerprints := existingByPath[targetPath]

			if fingerprints == nil {
				fingerprints, err = s.eventFingerprints(targetPath)
				if err != nil {
					return err
				}

				existingByPath[targetPath] = fingerprints
			}

			fingerprint := fingerprintFor(event, timeMs)

			if fingerprints[fingerprint] > 0 {
				fingerprints[fingerprint]--

				continue
			}

			event.id = s.nextEventID
			s.nextEventID++
			s.pendingEvents = append(s.pendingEvents, event)
		}

		removeAfter = append(removeAfter, path)
	}

	if len(s.pendingEvents) > 0 {
		if err := s.flushEvents(); err != nil {
			return err
		}
	}

	for _, path := range removeAfter {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}

		delete(s.eventCounts, path)

		if err := syncDirectory(filepath.Dir(path)); err != nil {
			return err
		}
	}

	return nil
}

type eventFingerprint struct {
	timeMs   int64
	typeID   uint8
	key      string
	hasValue bool
	value    uint64
}

func fingerprintFor(event queuedEvent, timeMs int64) eventFingerprint {
	fingerprint := eventFingerprint{timeMs: timeMs, typeID: event.typeIndex, key: event.key}

	if event.value != nil {
		fingerprint.hasValue = true
		fingerprint.value = math.Float64bits(*event.value)
	}

	return fingerprint
}

func (s *storeState) eventFingerprints(path string) (map[eventFingerprint]int, error) {
	fingerprints := make(map[eventFingerprint]int)
	handle, err := s.cfg.segments.OpenReadOnly(path)
	if errors.Is(err, os.ErrNotExist) {
		return fingerprints, nil
	}

	if err != nil {
		if skipSegmentReadError(err) {
			return fingerprints, nil
		}

		return nil, err
	}

	err = handle.ForEachBlock(func(_ int64, block segment.Block) error {
		for _, row := range block.Rows {
			if row.Event == nil {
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

			fingerprint := eventFingerprint{
				timeMs:   row.Event.TimeMS,
				typeID:   row.Event.Type,
				key:      key,
				hasValue: row.Event.HasValue,
			}

			if row.Event.HasValue {
				fingerprint.value = math.Float64bits(row.Event.Value)
			}

			fingerprints[fingerprint]++
		}

		return nil
	})
	closeErr := handle.Close()

	if err != nil {
		return nil, err
	}

	if closeErr != nil {
		return nil, closeErr
	}

	return fingerprints, nil
}

func (s *storeState) retryQueuedEvents() error {
	if !s.anchored || len(s.pendingEvents) == 0 {
		return nil
	}

	existingByPath := make(map[string]map[eventFingerprint]int)
	remaining := make([]queuedEvent, 0, len(s.pendingEvents))

	for _, event := range s.pendingEvents {
		timeMs := event.bootTime + s.offsetMs
		path, _ := s.eventPath(event.series, timeMs)
		fingerprints := existingByPath[path]

		if fingerprints == nil {
			var err error
			fingerprints, err = s.eventFingerprints(path)
			if err != nil {
				return err
			}

			existingByPath[path] = fingerprints
		}

		fingerprint := fingerprintFor(event, timeMs)

		if fingerprints[fingerprint] > 0 {
			fingerprints[fingerprint]--

			continue
		}

		remaining = append(remaining, event)
	}

	s.pendingEvents = remaining

	if len(s.pendingEvents) == 0 {
		return nil
	}

	s.eventFlushDueMs = s.cfg.BootNowMs()

	return s.flushEvents()
}

func (s *storeState) rebuildEventCounts() error {
	s.eventCounts = make(map[string]uint64)
	paths, err := s.allSegmentPaths()
	if err != nil {
		return err
	}

	for _, path := range paths {
		relative, err := filepath.Rel(s.dir, path)
		if err != nil {
			return err
		}

		parts := strings.Split(relative, string(os.PathSeparator))

		if len(parts) < 4 || (parts[2] != "ev" && parts[2] != "pending-events") {
			continue
		}

		handle, err := s.cfg.segments.OpenReadOnly(path)
		if err != nil {
			if skipSegmentReadError(err) {
				continue
			}

			return err
		}

		var count uint64
		err = handle.ForEachBlock(func(_ int64, block segment.Block) error {
			for _, row := range block.Rows {
				if row.Event != nil {
					count++
				}
			}

			return nil
		})
		closeErr := handle.Close()

		if err != nil {
			return err
		}

		if closeErr != nil {
			return closeErr
		}

		s.eventCounts[path] = count
	}

	return nil
}
