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

	"mndwd/internal/telemetry/history/agg"
)

const layoutGrace = time.Hour

type fileCandidate struct {
	path               string
	pluginID           string
	seriesID           string
	layoutID           string
	tier               agg.Tier
	events             bool
	damaged            bool
	oldLayout          bool
	replaced           bool
	undeclaredAtBootMs int64
	startMs            int64
	sizeBytes          int64
}

func (s *storeState) measureUsed() (int64, error) {
	_, used, err := s.scanFiles()

	return used, err
}

func (s *storeState) measurePluginUsed(pluginID string) (int64, error) {
	root := filepath.Join(s.dir, pluginID)
	var used int64
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}

		if entry.IsDir() {
			return nil
		}

		info, err := entry.Info()
		if err != nil {
			return err
		}

		used += info.Size()

		return nil
	})
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}

	if err != nil {
		return 0, fmt.Errorf("history store: measure plugin usage: %w", err)
	}

	return used, nil
}

func (s *storeState) enforceLimit(nowMs int64) error {
	candidates, used, scanErr := s.scanFiles()

	if scanErr != nil {
		return scanErr
	}

	if !s.anchored {
		s.full = false
		s.usedBytes = used

		return nil
	}

	kept := candidates[:0]

	for _, candidate := range candidates {
		if s.expired(candidate, nowMs) {
			if deleteErr := s.deleteCandidate(candidate); deleteErr != nil {
				return deleteErr
			}

			used -= candidate.sizeBytes

			continue
		}

		kept = append(kept, candidate)
	}

	candidates = kept

	var trimBytes int64
	candidates, trimBytes, trimErr := s.trimEventCounts(candidates, nowMs)

	if trimErr != nil {
		return trimErr
	}

	used -= trimBytes

	free, freeErr := s.cfg.StatFreeBytes(s.cfg.Dir)

	if freeErr != nil {
		return fmt.Errorf("history store: stat free space: %w", freeErr)
	}

	for used > s.limitBytes || free < uint64(FreeSpaceGuard) {
		candidate, ok := s.nextEviction(candidates, nowMs)

		if !ok {
			s.full = true
			s.usedBytes = used
			s.retryAtBootMs = s.cfg.BootNowMs() + s.cfg.RetryInterval.Milliseconds()

			return nil
		}

		if deleteErr := s.deleteCandidate(candidate); deleteErr != nil {
			return deleteErr
		}

		used -= candidate.sizeBytes

		for index := range candidates {
			if candidates[index].path == candidate.path {
				candidates = append(candidates[:index], candidates[index+1:]...)

				break
			}
		}

		free, freeErr = s.cfg.StatFreeBytes(s.cfg.Dir)

		if freeErr != nil {
			return fmt.Errorf("history store: stat free space: %w", freeErr)
		}
	}

	s.full = false
	s.usedBytes = used

	return nil
}

func (s *storeState) scanFiles() ([]fileCandidate, int64, error) {
	candidates := make([]fileCandidate, 0)
	var used int64
	err := filepath.WalkDir(s.dir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}

		if entry.IsDir() || filepath.Clean(path) == filepath.Join(s.dir, "lock") {
			return nil
		}

		info, err := entry.Info()
		if err != nil {
			return err
		}

		used += info.Size()
		candidate, ok := parseCandidate(s.dir, path, info.Size())

		if ok {
			series := s.series[seriesKey(candidate.pluginID, candidate.seriesID)]
			candidate.replaced = series != nil && series.layoutID != candidate.layoutID
			candidate.oldLayout = series == nil || series.layoutID != candidate.layoutID

			layoutKey := seriesKey(candidate.pluginID, candidate.seriesID) + "\x00" + candidate.layoutID

			if candidate.oldLayout {
				undeclaredAt, exists := s.undeclaredLayouts[layoutKey]

				if !exists {
					undeclaredAt = s.openedBootMs - layoutGrace.Milliseconds()
					s.undeclaredLayouts[layoutKey] = undeclaredAt
				}

				candidate.undeclaredAtBootMs = undeclaredAt
			} else {
				delete(s.undeclaredLayouts, layoutKey)
			}

			candidates = append(candidates, candidate)
		}

		return nil
	})
	if err != nil {
		return nil, 0, fmt.Errorf("history store: list eviction files: %w", err)
	}

	return candidates, used, nil
}

func parseCandidate(root, path string, size int64) (fileCandidate, bool) {
	name := filepath.Base(path)

	if !strings.HasSuffix(name, ".seg") && !strings.HasSuffix(name, ".seg.damaged") {
		return fileCandidate{}, false
	}

	relative, relativeErr := filepath.Rel(root, path)

	if relativeErr != nil {
		return fileCandidate{}, false
	}

	parts := strings.Split(relative, string(os.PathSeparator))

	if len(parts) != 5 {
		return fileCandidate{}, false
	}

	candidate := fileCandidate{path: path, pluginID: parts[0], seriesID: parts[1], layoutID: parts[2], sizeBytes: size}

	candidate.damaged = strings.HasSuffix(name, ".damaged")

	if candidate.damaged {
		parts[len(parts)-1] = strings.TrimSuffix(parts[len(parts)-1], ".damaged")
	}

	if tier, ok := tierFromDirectory(parts[3]); ok {
		candidate.tier = tier
	} else if parts[3] == "ev" {
		candidate.events = true
	} else {
		return fileCandidate{}, false
	}

	name = parts[len(parts)-1]

	if candidate.events {
		name = strings.TrimSuffix(name, ".seg")
		stamp, parseErr := time.ParseInLocation("200601", name, time.UTC)

		if parseErr != nil {
			return fileCandidate{}, false
		}

		candidate.startMs = stamp.UnixMilli()

		return candidate, true
	}

	startMs, parseErr := segmentStartFromName(candidate.tier, name)

	if parseErr != nil {
		return fileCandidate{}, false
	}

	candidate.startMs = startMs

	return candidate, true
}

func (s *storeState) expired(candidate fileCandidate, nowMs int64) bool {
	if candidate.damaged {
		return nowMs-candidateModTimeMs(candidate.path) >= int64(7*24*time.Hour/time.Millisecond)
	}

	retention := tierRetention(candidate.tier)

	if candidate.events {
		retention = 100 * 24 * time.Hour
	}

	return retention > 0 && candidateEndMs(candidate)+retention.Milliseconds() <= nowMs
}

func tierRetention(tier agg.Tier) time.Duration {
	info, ok := agg.TierInfo(tier)

	if !ok {
		return 0
	}

	return time.Duration(info.RetentionMs) * time.Millisecond
}

func candidateEndMs(candidate fileCandidate) int64 {
	if candidate.events {
		stamp := time.UnixMilli(candidate.startMs).UTC()

		return time.Date(stamp.Year(), stamp.Month()+1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	}

	return candidate.startMs + segmentSpanMs(candidate.tier)
}

func candidateModTimeMs(path string) int64 {
	info, err := os.Stat(path)
	if err != nil {
		return 0
	}

	return info.ModTime().UnixMilli()
}

func (s *storeState) nextEviction(candidates []fileCandidate, nowMs int64) (fileCandidate, bool) {
	usedByPlugin := make(map[string]int64)
	plugins := make(map[string]struct{})

	for _, series := range s.series {
		plugins[series.pluginID] = struct{}{}
	}

	for _, candidate := range candidates {
		usedByPlugin[candidate.pluginID] += candidate.sizeBytes
		plugins[candidate.pluginID] = struct{}{}
	}

	share := s.limitBytes

	if len(plugins) > 0 {
		share /= int64(len(plugins))
	}

	bestRank := int(^uint(0) >> 1)
	var best fileCandidate
	bestScore := int64(-1)
	bestOldLayout := false
	found := false

	for _, candidate := range candidates {
		oldLayoutReady := s.layoutEvictionReady(candidate)

		// Keep healthy live segments under byte or free-space pressure; damaged files remain evictable.
		if !candidate.damaged && !oldLayoutReady && candidateEndMs(candidate) > nowMs {
			continue
		}

		rank := evictionRank(candidate, nowMs)

		if rank < 0 {
			continue
		}

		score := usedByPlugin[candidate.pluginID] - share

		if score < 0 {
			score = 0
		}

		if !found || (oldLayoutReady && !bestOldLayout) ||
			(oldLayoutReady == bestOldLayout && (rank < bestRank || (rank == bestRank && score > bestScore) ||
				(rank == bestRank && score == bestScore && candidate.startMs < best.startMs))) {
			best = candidate
			bestRank = rank
			bestScore = score
			bestOldLayout = oldLayoutReady
			found = true
		}
	}

	return best, found
}

func (s *storeState) layoutEvictionReady(candidate fileCandidate) bool {
	if !candidate.replaced || s.cfg.BootNowMs == nil {
		return false
	}

	return s.cfg.BootNowMs()-candidate.undeclaredAtBootMs >= layoutGrace.Milliseconds()
}

func evictionRank(candidate fileCandidate, nowMs int64) int {
	if candidate.damaged {
		return 0
	}

	if candidate.events {
		return 7
	}

	// Retention and eviction age both begin when the segment span ends.
	age := nowMs - candidateEndMs(candidate)

	switch candidate.tier {
	case agg.Tier0:
		if age >= int64(6*time.Hour/time.Millisecond) {
			return 1
		}

		return 4
	case agg.Tier1:
		if age >= int64(7*24*time.Hour/time.Millisecond) {
			return 2
		}

		return 5
	case agg.Tier2:
		if age >= int64(35*24*time.Hour/time.Millisecond) {
			return 3
		}

		return 6
	default:
		return -1
	}
}

func (s *storeState) deleteCandidate(candidate fileCandidate) error {
	if handle := s.writers[candidate.path]; handle != nil {
		if err := handle.Close(); err != nil {
			return err
		}

		delete(s.writers, candidate.path)
	}

	if err := os.Remove(candidate.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("history store: delete %s: %w", candidate.path, err)
	}

	delete(s.eventCounts, candidate.path)

	if err := s.removeEmptyLayoutDirectories(candidate); err != nil {
		return err
	}

	if !candidate.events {
		if series := s.series[seriesKey(candidate.pluginID, candidate.seriesID)]; series != nil {
			series.resetUpperWatermarks()
		}
	}

	return nil
}

func (s *storeState) removeEmptyLayoutDirectories(candidate fileCandidate) error {
	layoutDirectory := filepath.Dir(filepath.Dir(candidate.path))
	entries, err := os.ReadDir(layoutDirectory)

	if errors.Is(err, os.ErrNotExist) {
		delete(s.undeclaredLayouts, seriesKey(candidate.pluginID, candidate.seriesID)+"\x00"+candidate.layoutID)

		return nil
	}

	if err != nil {
		return err
	}

	for _, entry := range entries {
		if !entry.IsDir() {
			return nil
		}

		tierDirectory := filepath.Join(layoutDirectory, entry.Name())
		children, readErr := os.ReadDir(tierDirectory)

		if errors.Is(readErr, os.ErrNotExist) {
			continue
		}

		if readErr != nil {
			return readErr
		}

		if len(children) != 0 {
			return nil
		}

		if removeErr := os.Remove(tierDirectory); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			return removeErr
		}
	}

	if err := os.Remove(layoutDirectory); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}

	delete(s.undeclaredLayouts, seriesKey(candidate.pluginID, candidate.seriesID)+"\x00"+candidate.layoutID)

	return nil
}

func (s *storeState) trimEventCounts(candidates []fileCandidate, nowMs int64) ([]fileCandidate, int64, error) {
	byLayout := make(map[string][]fileCandidate)

	for _, candidate := range candidates {
		if candidate.events && !candidate.damaged && strings.Contains(candidate.path, string(os.PathSeparator)+"ev"+string(os.PathSeparator)) {
			layoutDirectory := filepath.Dir(candidate.path)
			byLayout[layoutDirectory] = append(byLayout[layoutDirectory], candidate)
		}
	}

	deleted := make(map[string]struct{})
	var deletedBytes int64

	for _, files := range byLayout {
		sort.Slice(files, func(left, right int) bool {
			return files[left].startMs < files[right].startMs
		})

		count := uint64(0)

		for _, candidate := range files {
			if _, counted := s.eventCounts[candidate.path]; !counted {
				fileCount, err := s.countEventRows(candidate.path)
				if err != nil {
					return nil, deletedBytes, fmt.Errorf("history store: count events in %s: %w", candidate.path, err)
				}

				s.eventCounts[candidate.path] = fileCount
			}

			count += s.eventCounts[candidate.path]
		}

		for _, candidate := range files {
			if count <= MaxEventsPerSeries {
				break
			}

			if candidateEndMs(candidate) > nowMs {
				continue
			}

			fileCount := s.eventCounts[candidate.path]

			if err := s.deleteCandidate(candidate); err != nil {
				return nil, deletedBytes, err
			}

			count -= fileCount

			s.addDropped(candidate.pluginID, func(dropped *DroppedCounts) { dropped.Events += fileCount })

			deletedBytes += candidate.sizeBytes
			deleted[candidate.path] = struct{}{}
		}

	}

	kept := candidates[:0]

	for _, candidate := range candidates {
		if _, ok := deleted[candidate.path]; !ok {
			kept = append(kept, candidate)
		}
	}

	return kept, deletedBytes, nil
}
