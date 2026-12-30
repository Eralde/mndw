package store

import (
	"errors"
	"fmt"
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

func (s *storeState) catchUpUpperBuckets(nowMs int64) error {
	return s.catchUpUpperBucketsFor(nowMs, nil)
}

func (s *storeState) catchUpUpperBucketsFor(nowMs int64, only map[*seriesState]struct{}) error {
	if !s.anchored {
		return nil
	}

	for _, series := range s.series {
		if only != nil {
			if _, ok := only[series]; !ok {
				continue
			}
		}

		if series.kind == agg.KindEvent {
			continue
		}

		if _, err := s.catchUpSeries(series, nowMs, false); err != nil {
			return err
		}
	}

	return nil
}

func (s *storeState) resetUpperWatermarks() {
	for _, series := range s.series {
		series.resetUpperWatermarks()
	}
}

func (s *storeState) catchUpSeries(series *seriesState, nowMs int64, includeOpen bool) (map[agg.Tier][]diskRow, error) {
	fallback := make(map[agg.Tier][]diskRow)

	if !s.anchored {
		return fallback, nil
	}

	virtual := make(map[agg.Tier]map[int64]*bucketPair)
	provenance := make(map[agg.Tier]map[int64]bool)
	setVirtual := func(tier agg.Tier, start int64, pair *bucketPair, fromRAM bool) {
		if virtual[tier] == nil {
			virtual[tier] = make(map[int64]*bucketPair)
			provenance[tier] = make(map[int64]bool)
		}

		virtual[tier][start] = pair
		provenance[tier][start] = fromRAM
	}

	tiers := series.tiers()

	for index := 1; index < len(tiers); index++ {
		sourceTier, targetTier := tiers[index-1], tiers[index]
		retentionFrom := agg.BucketStart(nowMs-tierRetention(sourceTier).Milliseconds(), targetTier.StepMs())
		watermark, watermarkErr := s.loadUpperWatermark(series, targetTier, retentionFrom, nowMs)

		if watermarkErr != nil {
			return nil, watermarkErr
		}

		pending := series.pendingUpper[targetTier]

		if pending == nil {
			pending = make(map[int64]struct{})
			series.pendingUpper[targetTier] = pending
		}

		for start := range pending {
			if start < retentionFrom {
				delete(pending, start)
			}
		}

		fromMs := max(retentionFrom, watermark+targetTier.StepMs())
		scanTo := agg.BucketStart(nowMs, targetTier.StepMs())

		if includeOpen {
			scanTo = nowMs + 1
		}

		if fromMs < scanTo {
			firstFileStart := segmentStart(targetTier, fromMs)
			lastFileStart := segmentStart(targetTier, scanTo-1)

			for fileStart := firstFileStart; fileStart <= lastFileStart; fileStart += segmentSpanMs(targetTier) {
				rangeFrom := max(fromMs, fileStart)
				rangeTo := min(scanTo, fileStart+segmentSpanMs(targetTier))
				buckets := make(map[int64]*bucketPair)
				sourceRows := make(map[int64][]diskRow)

				if provenance[targetTier] == nil {
					provenance[targetTier] = make(map[int64]bool)
				}

				for start, pair := range series.buckets[sourceTier] {
					if start >= rangeFrom && start < rangeTo && hasPairRows(series, pair) {
						provenance[targetTier][agg.BucketStart(start, targetTier.StepMs())] = true
					}
				}

				for start, pair := range virtual[sourceTier] {
					if start >= rangeFrom && start < rangeTo && provenance[sourceTier][start] && hasPairRows(series, pair) {
						provenance[targetTier][agg.BucketStart(start, targetTier.StepMs())] = true
					}
				}

				collect := func(stored diskRow, fromRAM bool) {
					if stored.timeMs < rangeFrom || stored.timeMs >= rangeTo {
						return
					}

					start := agg.BucketStart(stored.timeMs, targetTier.StepMs())
					pair := buckets[start]

					if pair == nil {
						pair = newBucketPair(start)
						buckets[start] = pair
					}

					mergeStoredRow(series, pair, stored)

					if fromRAM {
						provenance[targetTier][start] = true
					}

					if fromRAM || start+targetTier.StepMs() > nowMs || provenance[targetTier][start] {
						sourceRows[start] = append(sourceRows[start], stored)
					}
				}

				if err := s.walkTierRange(series, sourceTier, rangeFrom, rangeTo, func(stored diskRow) error {
					collect(stored, false)

					return nil
				}); err != nil {
					return nil, fmt.Errorf("history store: catch up tier %s from %s: %w", tierName(targetTier), tierName(sourceTier), err)
				}

				for start, pair := range series.buckets[sourceTier] {
					if start < rangeFrom || start >= rangeTo {
						continue
					}

					for _, key := range pairKeys(series, pair) {
						collect(diskRow{timeMs: start, key: key, row: segmentRow(series, pair, key)}, true)
					}
				}

				for start, pair := range virtual[sourceTier] {
					if start < rangeFrom || start >= rangeTo {
						continue
					}

					for _, key := range pairKeys(series, pair) {
						collect(diskRow{timeMs: start, key: key, row: segmentRow(series, pair, key)}, provenance[sourceTier][start])
					}
				}

				starts := make([]int64, 0, len(buckets))

				for start := range buckets {
					starts = append(starts, start)
				}

				sort.Slice(starts, func(left, right int) bool { return starts[left] < starts[right] })

				batch := &segmentBatch{series: series, tier: targetTier, segmentStartMs: fileStart}
				startsToWrite := make([]int64, 0, len(starts))

				for _, start := range starts {
					pair := buckets[start]
					keys := pairKeys(series, pair)

					if len(keys) == 0 {
						continue
					}

					if start+targetTier.StepMs() > nowMs || provenance[targetTier][start] {
						setVirtual(targetTier, start, pair, provenance[targetTier][start])

						if includeOpen {
							fallback[targetTier] = append(fallback[targetTier], sourceRows[start]...)
						}

						continue
					}

					startsToWrite = append(startsToWrite, start)

					for _, key := range keys {
						batch.buckets = append(batch.buckets, bucketWrite{series: series, tier: targetTier, start: start, key: key, value: pair})
					}
				}

				if len(batch.buckets) == 0 {
					continue
				}

				path, _ := s.segmentPath(series, targetTier, fileStart)
				err := s.appendSampleBatch(path, batch)
				if errors.Is(err, segment.ErrNewerVersion) {
					for _, start := range startsToWrite {
						pending[start] = struct{}{}

						setVirtual(targetTier, start, buckets[start], false)
					}
				} else if errors.Is(err, segment.ErrInvalidHeader) {
					s.dropUnwritableSampleBatch(batch)

					for _, start := range startsToWrite {
						delete(pending, start)
					}
				} else if err != nil {
					return nil, fmt.Errorf("history store: append caught-up tier %s: %w", tierName(targetTier), err)
				} else {
					for _, start := range startsToWrite {
						delete(pending, start)
					}

					newestWritten := startsToWrite[len(startsToWrite)-1]

					if newestWritten > watermark {
						watermark = newestWritten
						series.upperWatermarks[targetTier] = watermark
					}
				}
			}
		}

		pendingRows, err := s.upperSourceRowsForStarts(series, sourceTier, targetTier, pending, virtual[sourceTier])
		if err != nil {
			return nil, err
		}

		for start, rows := range pendingRows {
			pair := newBucketPair(start)

			for _, row := range rows {
				mergeStoredRow(series, pair, row)
			}

			if len(pairKeys(series, pair)) == 0 {
				delete(pending, start)

				continue
			}

			setVirtual(targetTier, start, pair, provenance[targetTier][start])

			if includeOpen {
				fallback[targetTier] = append(fallback[targetTier], rows...)
			}
		}
	}

	return fallback, nil
}
func (s *storeState) loadUpperWatermark(
	series *seriesState,
	tier agg.Tier,
	retentionFrom, nowMs int64,
) (int64, error) {
	watermark, loaded := series.upperWatermarks[tier]

	if loaded {
		return watermark, nil
	}

	newest, found, err := s.newestUpperBucket(series, tier, retentionFrom, nowMs)
	if err != nil {
		return 0, err
	}

	watermark = retentionFrom - tier.StepMs()

	if found {
		watermark = newest
	}

	series.upperWatermarks[tier] = watermark

	return watermark, nil
}

func (s *storeState) upperSourceRowsForStarts(
	series *seriesState,
	sourceTier, targetTier agg.Tier,
	starts map[int64]struct{},
	virtual map[int64]*bucketPair,
) (map[int64][]diskRow, error) {
	rows := make(map[int64][]diskRow, len(starts))

	if len(starts) == 0 {
		return rows, nil
	}

	fromMs := int64(0)
	toMs := int64(0)
	found := false

	for start := range starts {
		if !found || start < fromMs {
			fromMs = start
		}

		if end := start + targetTier.StepMs(); !found || end > toMs {
			toMs = end
		}

		found = true
	}

	collect := func(stored diskRow) error {
		start := agg.BucketStart(stored.timeMs, targetTier.StepMs())

		if _, ok := starts[start]; ok {
			rows[start] = append(rows[start], stored)
		}

		return nil
	}

	if err := s.walkTierRange(series, sourceTier, fromMs, toMs, collect); err != nil {
		return nil, err
	}

	for _, source := range []map[int64]*bucketPair{series.buckets[sourceTier], virtual} {
		for start, pair := range source {
			if start < fromMs || start >= toMs {
				continue
			}

			targetStart := agg.BucketStart(start, targetTier.StepMs())

			if _, ok := starts[targetStart]; !ok {
				continue
			}

			for _, key := range pairKeys(series, pair) {
				rows[targetStart] = append(rows[targetStart], diskRow{timeMs: start, key: key, row: segmentRow(series, pair, key)})
			}
		}
	}

	return rows, nil
}

func hasPairRows(series *seriesState, pair *bucketPair) bool {
	if series.kind == agg.KindGauge {
		for _, values := range pair.gaugePending.Keys {
			if len(values) > 0 {
				return true
			}
		}

		return false
	}

	for _, value := range pair.counterDelta.Keys {
		if len(value.Sums) > 0 {
			return true
		}
	}

	return false
}

func (s *storeState) newestUpperBucket(series *seriesState, tier agg.Tier, fromMs, nowMs int64) (int64, bool, error) {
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

		handle, openErr := s.cfg.segments.Open(path)

		if openErr != nil {
			if skipSegmentReadError(openErr) {
				continue
			}

			return 0, false, fmt.Errorf("history store: open upper tier %s: %w", path, openErr)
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
		readErr := handle.ForEachBlock(func(_ int64, block segment.Block) error {
			for _, row := range block.Rows {
				timeMs := header.SegmentStartMS + int64(row.Seconds)*1000

				if timeMs < fromMs || timeMs >= nowMs || timeMs+tier.StepMs() > nowMs {
					continue
				}

				if _, rowErr := rowSeconds(tier, header.SegmentStartMS, timeMs); rowErr == nil && (!found || timeMs > newest) {
					newest = timeMs
					found = true
				}
			}

			return nil
		})
		closeErr := handle.Close()

		if readErr != nil {
			return 0, false, fmt.Errorf("history store: scan upper tier %s: %w", path, readErr)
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

func newBucketPair(start int64) *bucketPair {
	return &bucketPair{gaugePending: agg.NewGaugeBucket(start), counterDelta: agg.NewCounterBucket(start)}
}

func segmentRow(series *seriesState, pair *bucketPair, key string) segment.Row {
	if series.kind == agg.KindGauge {
		fields := pair.gaugePending.Keys[key]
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

		return segment.Row{Gauge: values}
	}

	value := pair.counterDelta.Keys[key]
	count := value.Count

	if count > mathMaxUint16 {
		count = mathMaxUint16
	}

	return segment.Row{Count: uint16(count), Reset: value.Reset, CounterSums: append([]uint64(nil), value.Sums...)}
}

func mergeStoredRow(series *seriesState, pair *bucketPair, stored diskRow) {
	if series.kind == agg.KindGauge {
		values := make([]agg.GaugeValue, len(stored.row.Gauge))

		for index, value := range stored.row.Gauge {
			values[index] = agg.GaugeFromAvg(float64(value.Average), float64(value.Minimum), float64(value.Maximum), float64(value.Last), uint64(value.Count))
		}

		if pair.gaugePending.Keys == nil {
			pair.gaugePending.Keys = make(map[string][]agg.GaugeValue)
		}

		fields := pair.gaugePending.Keys[stored.key]

		if len(fields) < len(values) {
			fields = append(fields, make([]agg.GaugeValue, len(values)-len(fields))...)
		}

		for index, value := range values {
			if value.Count == 0 {
				continue
			}

			previous := fields[index]
			previousLastTimeMs := pair.gaugeLastTime(stored.key, index)

			fields[index].Merge(value)

			if previous.Count > 0 && stored.timeMs < previousLastTimeMs {
				fields[index].Last = previous.Last
			} else {
				fields[index].Last = value.Last

				pair.setGaugeLastTime(stored.key, index, stored.timeMs)
			}
		}

		pair.gaugePending.Keys[stored.key] = fields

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

func (s *storeState) reconcileUnanchoredCounterBaselines(offsetMs int64) {
	cutoff := s.cfg.BootNowMs() + offsetMs - keyActiveFor.Milliseconds()

	for _, series := range s.series {
		for key, baseline := range series.restoredBaselines {
			first, sampled := series.firstUnanchored[key]

			if sampled {
				delta := agg.CounterDelta{Sums: make([]uint64, len(first.values))}

				if baseline.lastSeen >= first.bootMs+offsetMs-keyActiveFor.Milliseconds() {
					tracker := agg.NewCounterTracker()

					tracker.SetBaseline(key, baseline.values)

					delta = tracker.Apply(key, first.values)
				}

				series.counterBoot.Add(first.bootMs, key, delta)

				continue
			}

			if baseline.lastSeen < cutoff || (series.keyed && len(series.activeKeys) >= series.maxKeys) {
				continue
			}

			lastSeenBoot := baseline.lastSeen - offsetMs

			series.tracker.SetBaseline(key, baseline.values)

			series.lastCounterSeen[key] = lastSeenBoot

			if series.keyed {
				series.activeKeys[key] = lastSeenBoot
			}
		}

		series.restoredBaselines = nil
		series.firstUnanchored = nil
	}
}

func (s *storeState) restoreCounterBaselinesFor(only map[*seriesState]struct{}) error {
	nowMs := s.cfg.BootNowMs() + s.offsetMs
	cutoff := nowMs - keyActiveFor.Milliseconds()

	if !s.anchored {
		cutoff = math.MinInt64
	}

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
		series.restoredBaselines = make(map[string]counterBaseline)
		series.firstUnanchored = make(map[string]counterObservation)

		if series.kind == agg.KindCounter {
			series.tracker = agg.NewCounterTracker()
		}

		if series.kind == agg.KindEvent {
			continue
		}

		if !s.anchored && series.kind != agg.KindCounter {
			continue
		}

		baseTier, _ := (agg.Spec{Kind: series.kind, StepMs: series.stepMs}).BaseTier()
		paths, err := s.tierPaths(series, baseTier)
		if err != nil {
			return err
		}

		if !s.anchored && len(paths) > 0 {
			if newest, parseErr := segmentStartFromName(baseTier, filepath.Base(paths[len(paths)-1])); parseErr == nil {
				cutoff = newest - keyActiveFor.Milliseconds()
			}
		}

		latest := make(map[string]int64)
		baselines := make(map[string][]uint64)
		baselineTimes := make(map[string]int64)

		for _, path := range paths {
			segmentStartMs, parseErr := segmentStartFromName(baseTier, filepath.Base(path))

			if parseErr == nil && segmentStartMs+segmentSpanMs(baseTier) < cutoff {
				continue
			}

			handle, openErr := s.cfg.segments.Open(path)

			if openErr != nil {
				if skipSegmentReadError(openErr) {
					continue
				}

				return fmt.Errorf("history store: read baselines %s: %w", path, openErr)
			}

			header := handle.Header()

			if header.SegmentStartMS != segmentStart(baseTier, header.SegmentStartMS) ||
				header.StepSeconds != uint32(baseTier.StepMs()/1000) ||
				!headersMatch(header, series.header(baseTier, header.SegmentStartMS)) {
				// Hidden layout folders remain retained and count toward usage, but cannot restore the active counter baseline.
				_ = handle.Close()

				continue
			}

			readErr := handle.ForEachBlock(func(_ int64, block segment.Block) error {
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

					if _, rowErr := rowSeconds(baseTier, header.SegmentStartMS, timeMs); rowErr == nil && timeMs > blockTimes[key] {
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
							baselineTimes[key] = timeMs
						}
					}
				}

				return nil
			})
			closeErr := handle.Close()

			if readErr != nil {
				return fmt.Errorf("history store: scan baseline rows %s: %w", path, readErr)
			}

			if closeErr != nil {
				return fmt.Errorf("history store: close baseline segment %s: %w", path, closeErr)
			}
		}

		if s.anchored {
			for key, timeMs := range latest {
				if timeMs >= cutoff && series.keyed {
					series.activeKeys[key] = timeMs
				}
			}

			for key, values := range baselines {
				if baselineTimes[key] >= cutoff {
					series.lastCounterSeen[key] = baselineTimes[key]

					series.tracker.SetBaseline(key, values)
				}
			}
		} else {
			for key, values := range baselines {
				series.restoredBaselines[key] = counterBaseline{
					values: append([]uint64(nil), values...), lastSeen: baselineTimes[key],
				}
			}
		}
	}

	return nil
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

		handle, openErr := s.cfg.segments.Open(path)

		if openErr != nil {
			if skipSegmentReadError(openErr) {
				continue
			}

			return fmt.Errorf("history store: open %s: %w", path, openErr)
		}

		header := handle.Header()

		if header.SegmentStartMS != segmentStart(tier, header.SegmentStartMS) ||
			header.StepSeconds != uint32(tier.StepMs()/1000) ||
			!headersMatch(header, series.header(tier, header.SegmentStartMS)) {
			_ = handle.Close()

			continue
		}

		readErr := handle.ForEachBlock(func(_ int64, block segment.Block) error {
			for _, row := range block.Rows {
				timeMs := header.SegmentStartMS + int64(row.Seconds)*1000

				if _, rowErr := rowSeconds(tier, header.SegmentStartMS, timeMs); rowErr != nil {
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

				if visitErr := visit(diskRow{timeMs: timeMs, key: key, row: row}); visitErr != nil {
					return visitErr
				}
			}

			return nil
		})
		closeErr := handle.Close()

		if readErr != nil {
			return fmt.Errorf("history store: read %s: %w", path, readErr)
		}

		if closeErr != nil {
			return fmt.Errorf("history store: close %s: %w", path, closeErr)
		}
	}

	return nil
}

func (s *storeState) tierPaths(series *seriesState, tier agg.Tier) ([]string, error) {
	directory := s.segmentDirectory(series, tier)
	entries, err := os.ReadDir(directory)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}

	if err != nil {
		return nil, err
	}

	paths := make([]string, 0, len(entries))

	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".seg") {
			paths = append(paths, filepath.Join(directory, entry.Name()))
		}
	}

	sort.Strings(paths)

	return paths, nil
}

func segmentStartFromName(tier agg.Tier, name string) (int64, error) {
	name = strings.TrimSuffix(name, ".seg")
	info, ok := agg.TierInfo(tier)

	if !ok {
		return 0, errors.New("history store: invalid tier")
	}

	if info.FilenamePattern == "iso-week" {
		if len(name) != 6 {
			return 0, errors.New("history store: invalid weekly segment name")
		}

		var year, week int

		if _, err := fmt.Sscanf(name, "%4d%2d", &year, &week); err != nil {
			return 0, err
		}

		stamp := isoWeekStart(year, week)

		return stamp.UnixMilli(), nil
	}

	stamp, err := time.ParseInLocation(info.FilenamePattern, name, time.UTC)
	if err != nil {
		return 0, err
	}

	return stamp.UnixMilli(), nil
}

func isoWeekStart(year, week int) time.Time {
	jan4 := time.Date(year, time.January, 4, 0, 0, 0, 0, time.UTC)
	weekday := int(jan4.Weekday())

	if weekday == 0 {
		weekday = 7
	}

	return jan4.AddDate(0, 0, -(weekday-1)+(week-1)*7)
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
	handle, err := s.cfg.segments.Open(path)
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

func (s *storeState) countEventRows(path string) (uint64, error) {
	handle, err := s.cfg.segments.Open(path)
	if err != nil {
		if skipSegmentReadError(err) {
			return 0, nil
		}

		return 0, err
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
		return 0, err
	}

	if closeErr != nil {
		return 0, closeErr
	}

	return count, nil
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

	for _, path := range newestSegmentPaths(paths) {
		relative, err := filepath.Rel(s.dir, path)
		if err != nil {
			return err
		}

		parts := strings.Split(relative, string(os.PathSeparator))

		if len(parts) != 5 || parts[3] != "ev" {
			continue
		}

		handle, err := s.cfg.segments.Open(path)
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
