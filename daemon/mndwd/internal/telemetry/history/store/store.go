package store

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/telemetry/history/agg"
	"mndwd/internal/telemetry/history/segment"
	"mndwd/internal/telemetry/ring"
)

var keyPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,64}$`)

type segmentHandle interface {
	Header() segment.Header
	Key(index uint16) (string, bool)
	KeyIndex(key string) (uint16, bool)
	NextKeyIndex() (uint16, bool)
	Baseline(keyIndex uint16) ([]uint64, bool)
	ForEachBlock(func(offset int64, block segment.Block) error) error
	Append(block segment.Block) error
	Sync() error
	Close() error
}

type segmentFactory interface {
	Create(path string, header segment.Header) (segmentHandle, error)
	Open(path string) (segmentHandle, error)
	OpenReadOnly(path string) (segmentHandle, error)
}

type osSegmentFactory struct{}

func (osSegmentFactory) Create(path string, header segment.Header) (segmentHandle, error) {
	return segment.Create(path, header)
}

func (osSegmentFactory) Open(path string) (segmentHandle, error) {
	return segment.Open(path)
}

func (osSegmentFactory) OpenReadOnly(path string) (segmentHandle, error) {
	return segment.OpenReadOnly(path)
}

type request struct {
	ctx   context.Context
	op    func(*storeState) (any, error)
	reply chan response
}

type response struct {
	value any
	err   error
}

// Store serializes all segment reads and writes through one worker goroutine.
// A canceled call is skipped if the worker has not accepted it; once accepted, the operation may run even if its caller stops waiting.
type Store struct {
	requests  chan request
	ticks     Ticker
	done      chan struct{}
	closeOnce sync.Once
	closeErr  error
}

type storeState struct {
	cfg              Config
	dir              string
	unlock           func() error
	series           map[string]*seriesState
	writers          map[string]segmentHandle
	anchored         bool
	offsetMs         int64
	down             bool
	full             bool
	usedBytes        int64
	limitBytes       int64
	dropped          DroppedCounts
	pluginDropped    map[string]DroppedCounts
	eventCounts      map[string]uint64
	lastSampleFlush  int64
	openedBootMs     int64
	retryAtBootMs    int64
	pendingEvents    []queuedEvent
	nextEventID      uint64
	eventFlushDueMs  int64
	lastEventFlushMs int64
	stopping         bool
}

type queuedEvent struct {
	id        uint64
	series    *seriesState
	bootTime  int64
	typeIndex uint8
	key       string
	value     *float64
}

// Open starts the single-owner worker and recovers the main-area store.
func Open(cfg Config) (*Store, error) {
	if cfg.Dir == "" {
		return nil, errors.New("history store: directory is required")
	}

	if cfg.BootNowMs == nil {
		return nil, errors.New("history store: boot clock is required")
	}

	if cfg.LimitBytes == 0 {
		cfg.LimitBytes = DefaultLimitBytes
	}

	if cfg.LimitBytes < MinLimitBytes || cfg.LimitBytes > MaxLimitBytes {
		return nil, fmt.Errorf("history store: limit must be %d..%d bytes", MinLimitBytes, MaxLimitBytes)
	}

	if cfg.FlushInterval == 0 {
		cfg.FlushInterval = 15 * time.Minute
	}

	if cfg.FlushInterval < 5*time.Minute || cfg.FlushInterval > 15*time.Minute {
		return nil, errors.New("history store: flush interval must be 5..15 minutes")
	}

	if cfg.RetryInterval <= 0 {
		cfg.RetryInterval = defaultRetryEvery
	}

	if cfg.StatFreeBytes == nil {
		cfg.StatFreeBytes = freeBytes
	}

	if cfg.NewTicker == nil {
		cfg.NewTicker = func(interval time.Duration) Ticker {
			return realTicker{ticker: time.NewTicker(interval)}
		}
	}

	if cfg.segments == nil {
		cfg.segments = osSegmentFactory{}
	}

	prepared, err := prepareSeries(cfg.Series)
	if err != nil {
		return nil, err
	}

	cfg.Series = nil
	store := &Store{
		requests: make(chan request),
		ticks:    cfg.NewTicker(defaultTickEvery),
		done:     make(chan struct{}),
	}
	ready := make(chan error, 1)

	go store.run(cfg, prepared, ready)

	if err := <-ready; err != nil {
		store.ticks.Stop()
		<-store.done

		return nil, err
	}

	return store, nil
}

type realTicker struct {
	ticker *time.Ticker
}

func (t realTicker) C() <-chan time.Time {
	return t.ticker.C
}

func (t realTicker) Stop() {
	t.ticker.Stop()
}

func prepareSeries(declarations []SeriesDeclaration) (map[string]*seriesState, error) {
	series := make(map[string]*seriesState, len(declarations))
	bufferedSeries := 0

	for _, declaration := range declarations {
		if declaration.Series.Kind != manifest.HistoryKindEvent {
			bufferedSeries++
		}
	}

	cellBudget := UnanchoredCellBudget

	if bufferedSeries > 0 {
		cellBudget /= bufferedSeries
	}

	if cellBudget < 1 {
		cellBudget = 1
	}

	for _, declaration := range declarations {
		if !pathSafe(declaration.PluginID) || !pathSafe(declaration.Series.ID) {
			return nil, errors.New("history store: plugin and series ids must be safe path components")
		}

		key := seriesKey(declaration.PluginID, declaration.Series.ID)

		if _, exists := series[key]; exists {
			return nil, fmt.Errorf("history store: duplicate series %s/%s", declaration.PluginID, declaration.Series.ID)
		}

		state, err := newSeriesState(declaration, cellBudget)
		if err != nil {
			return nil, err
		}

		series[key] = state
	}

	return series, nil
}

// ValidateSeries reports whether a single declaration can be opened by the history store.
func ValidateSeries(declaration SeriesDeclaration) error {
	_, err := prepareSeries([]SeriesDeclaration{declaration})

	return err
}

func (s *Store) run(cfg Config, prepared map[string]*seriesState, ready chan<- error) {
	defer close(s.done)

	state, err := newStoreState(cfg, prepared)
	if err != nil {
		ready <- err

		return
	}

	ready <- nil

	for {
		select {
		case queuedRequest := <-s.requests:
			if err := queuedRequest.ctx.Err(); err != nil {
				queuedRequest.reply <- response{err: err}

				continue
			}

			state.advance()

			value, err := queuedRequest.op(state)
			queuedRequest.reply <- response{value: value, err: err}

			if state.stopping {
				return
			}
		case <-s.ticks.C():
			state.advance()
		}
	}
}

func (s *Store) call(ctx context.Context, op func(*storeState) (any, error)) (any, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	reply := make(chan response, 1)
	pendingRequest := request{ctx: ctx, op: op, reply: reply}

	select {
	case s.requests <- pendingRequest:
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-s.done:
		return nil, ErrClosed
	}

	select {
	case result := <-reply:
		return result.value, result.err
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-s.done:
		select {
		case result := <-reply:
			return result.value, result.err
		default:
			return nil, ErrClosed
		}
	}
}

// Close flushes queued rows and events, closes every segment, and stops the worker.
func (s *Store) Close(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}

	s.closeOnce.Do(func() {
		_, err := s.call(context.Background(), func(state *storeState) (any, error) {
			return nil, state.close()
		})
		s.closeErr = err

		s.ticks.Stop()
	})

	select {
	case <-s.done:
		return s.closeErr
	case <-ctx.Done():
		return ctx.Err()
	}
}

// EnqueueSamples accepts known keys and new keys while room remains, returning refused-key count.
// If the caller's context is canceled after the worker takes the request, the write may still occur.
func (s *Store) EnqueueSamples(ctx context.Context, pluginID, seriesID string, samples []Sample) (SampleEnqueueResult, error) {
	value, err := s.call(ctx, func(state *storeState) (any, error) {
		return state.enqueueSamples(pluginID, seriesID, samples)
	})
	if err != nil {
		return SampleEnqueueResult{}, err
	}

	result, ok := value.(SampleEnqueueResult)

	if !ok {
		return SampleEnqueueResult{}, errors.New("history store: invalid sample enqueue response")
	}

	return result, nil
}

// EnqueueEvents validates and queues events for one declared event series.
// Events over the month cap are refused and counted without failing the batch.
func (s *Store) EnqueueEvents(ctx context.Context, pluginID, seriesID string, events []Event) error {
	_, err := s.call(ctx, func(state *storeState) (any, error) {
		return nil, state.enqueueEvents(pluginID, seriesID, events)
	})

	return err
}

// SetClockAnchor publishes the accepted boot-to-UTC offset and moves buffered data.
func (s *Store) SetClockAnchor(ctx context.Context, anchored bool, offsetMs int64) error {
	_, err := s.call(ctx, func(state *storeState) (any, error) {
		return nil, state.setClockAnchor(anchored, offsetMs)
	})

	return err
}

// Query reads one declared series at a supported resolution.
func (s *Store) Query(ctx context.Context, pluginID, seriesID string, options QueryOptions) (QueryResult, error) {
	value, err := s.call(ctx, func(state *storeState) (any, error) {
		return state.query(pluginID, seriesID, options)
	})
	if err != nil {
		return QueryResult{}, err
	}

	result, ok := value.(QueryResult)

	if !ok {
		return QueryResult{}, errors.New("history store: invalid query response")
	}

	return result, nil
}

// Status returns current storage usage and dropped-record counters.
func (s *Store) Status(ctx context.Context) (Status, error) {
	value, err := s.call(ctx, func(state *storeState) (any, error) {
		return state.status(), nil
	})
	if err != nil {
		return Status{}, err
	}

	status, ok := value.(Status)

	if !ok {
		return Status{}, errors.New("history store: invalid status response")
	}

	return status, nil
}

// PluginStatus reports one plugin's usage and dropped-record counters.
func (s *Store) PluginStatus(ctx context.Context, pluginID string) (PluginStatus, error) {
	value, err := s.call(ctx, func(state *storeState) (any, error) {
		return state.pluginStatus(pluginID)
	})
	if err != nil {
		return PluginStatus{}, err
	}

	status, ok := value.(PluginStatus)

	if !ok {
		return PluginStatus{}, errors.New("history store: invalid plugin status response")
	}

	return status, nil
}

// SetSeries replaces live declarations and preserves state for unchanged series.
func (s *Store) SetSeries(ctx context.Context, declarations []SeriesDeclaration) error {
	_, err := s.call(ctx, func(state *storeState) (any, error) {
		return nil, state.setSeries(declarations)
	})

	return err
}

// DeletePlugin closes its writers, drops buffered records, and removes all plugin history.
func (s *Store) DeletePlugin(ctx context.Context, pluginID string) error {
	_, err := s.call(ctx, func(state *storeState) (any, error) {
		return nil, state.deletePlugin(pluginID)
	})

	return err
}

// DeleteSeries closes its writers, drops buffered events, and removes all data for one series.
func (s *Store) DeleteSeries(ctx context.Context, pluginID, seriesID string) error {
	_, err := s.call(ctx, func(state *storeState) (any, error) {
		return nil, state.deleteSeries(pluginID, seriesID)
	})

	return err
}

// SetLimit changes the main-area byte limit and immediately evicts eligible segments.
func (s *Store) SetLimit(ctx context.Context, limitBytes int64) error {
	_, err := s.call(ctx, func(state *storeState) (any, error) {
		return nil, state.setLimit(limitBytes)
	})

	return err
}

func newStoreState(cfg Config, prepared map[string]*seriesState) (*storeState, error) {
	dir := filepath.Join(cfg.Dir, "history")

	if err := ensureDurableDirectory(dir); err != nil {
		return nil, fmt.Errorf("history store: create main area: %w", err)
	}

	unlock, err := ring.Lock(dir)
	if err != nil {
		return nil, err
	}

	openedBootMs := cfg.BootNowMs()
	state := &storeState{
		cfg:             cfg,
		dir:             dir,
		unlock:          unlock,
		series:          prepared,
		writers:         make(map[string]segmentHandle),
		pluginDropped:   make(map[string]DroppedCounts),
		eventCounts:     make(map[string]uint64),
		lastSampleFlush: openedBootMs,
		openedBootMs:    openedBootMs,
		limitBytes:      cfg.LimitBytes,
	}

	if cfg.ClockOffsetMs != nil {
		state.anchored = true
		state.offsetMs = *cfg.ClockOffsetMs
	}

	if err := state.recover(); err != nil {
		_ = state.closeFiles()
		_ = unlock()

		return nil, err
	}

	return state, nil
}

func (s *storeState) advance() {
	now := s.cfg.BootNowMs()

	if s.down {
		if now >= s.retryAtBootMs {
			if err := s.reopen(); err != nil {
				s.retryAtBootMs = now + s.cfg.RetryInterval.Milliseconds()
			} else {
				s.down = false
				s.lastSampleFlush = now
			}
		}

		return
	}

	if s.full && now >= s.retryAtBootMs {
		nowUtc := int64(0)

		if s.anchored {
			nowUtc = now + s.offsetMs
		}

		if err := s.enforceLimit(nowUtc); err != nil {
			s.markDown(now)

			return
		}

		s.retryAtBootMs = now + s.cfg.RetryInterval.Milliseconds()
	}

	if s.anchored && len(s.pendingEvents) > 0 && now >= s.eventFlushDueMs {
		if err := s.flushEvents(); err != nil {
			s.markDown(now)

			return
		}

		nowUtc := int64(0)

		if s.anchored {
			nowUtc = now + s.offsetMs
		}

		if err := s.enforceLimit(nowUtc); err != nil {
			s.markDown(now)

			return
		}
	}

	if now-s.lastSampleFlush >= s.cfg.FlushInterval.Milliseconds() {
		if err := s.flushSamples(); err != nil {
			s.markDown(now)

			return
		}

		s.lastSampleFlush = now

		if s.anchored {
			if err := s.enforceLimit(now + s.offsetMs); err != nil {
				s.markDown(now)
			}
		}
	}
}

func (s *storeState) enqueueSamples(pluginID, seriesID string, samples []Sample) (SampleEnqueueResult, error) {
	if s.down {
		s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Samples += uint64(len(samples)) })

		return SampleEnqueueResult{}, ErrUnavailable
	}

	if s.full {
		s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Samples += uint64(len(samples)) })

		return SampleEnqueueResult{}, ErrFull
	}

	series := s.series[seriesKey(pluginID, seriesID)]

	if series == nil || series.kind == agg.KindEvent {
		return SampleEnqueueResult{}, ErrUnknownSeries
	}

	nowBoot := s.cfg.BootNowMs()
	nowMs := nowBoot

	if s.anchored {
		nowMs += s.offsetMs
	}

	type preparedSample struct {
		sample   Sample
		gauges   []float64
		counters []uint64
	}

	prepared := make([]preparedSample, 0, len(samples))

	for _, sample := range samples {
		gauges, counters, err := series.sampleValues(sample)
		if err != nil {
			s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Samples += uint64(len(samples)) })

			return SampleEnqueueResult{}, err
		}

		prepared = append(prepared, preparedSample{sample: sample, gauges: gauges, counters: counters})
	}

	if series.keyed {
		for _, item := range prepared {
			if !keyPattern.MatchString(item.sample.Key) {
				s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Samples += uint64(len(samples)) })

				return SampleEnqueueResult{}, ErrInvalidSample
			}
		}

		if s.anchored {
			s.expireKeys(series, nowMs)
		}
	} else {
		for _, item := range prepared {
			if item.sample.Key != "" {
				s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Samples += uint64(len(samples)) })

				return SampleEnqueueResult{}, ErrInvalidSample
			}
		}
	}

	acceptedKeys := make(map[string]struct{}, len(series.activeKeys)+len(prepared))

	for key := range series.activeKeys {
		acceptedKeys[key] = struct{}{}
	}

	refusedKeys := make(map[string]struct{})

	if series.keyed {
		for _, item := range prepared {
			key := item.sample.Key

			if _, exists := acceptedKeys[key]; exists {
				continue
			}

			if len(acceptedKeys) < series.maxKeys {
				acceptedKeys[key] = struct{}{}
			} else {
				refusedKeys[key] = struct{}{}
			}
		}
	} else {
		acceptedKeys[""] = struct{}{}
	}

	result := SampleEnqueueResult{DroppedKeys: len(refusedKeys)}

	if result.DroppedKeys > 0 {
		count := uint64(result.DroppedKeys)

		s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Keys += count })
	}

	for _, item := range prepared {
		if _, refused := refusedKeys[item.sample.Key]; refused {
			continue
		}

		if series.keyed {
			series.activeKeys[item.sample.Key] = nowMs
		}

		if !s.anchored {
			series.addUnanchored(nowBoot, item.sample.Key, item.gauges, item.counters)

			continue
		}

		series.addAnchored(nowMs, item.sample.Key, item.gauges, item.counters)
	}

	return result, nil
}

func (s *storeState) enqueueEvents(pluginID, seriesID string, events []Event) error {
	if s.down {
		s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Events += uint64(len(events)) })

		return ErrUnavailable
	}

	if s.full {
		s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Events += uint64(len(events)) })

		return ErrFull
	}

	series := s.series[seriesKey(pluginID, seriesID)]

	if series == nil || series.kind != agg.KindEvent {
		return ErrUnknownSeries
	}

	now := s.cfg.BootNowMs()
	prepared := make([]queuedEvent, 0, len(events))

	for _, event := range events {
		if event.Ago < 0 || event.Ago > maxEventAge || (event.Key != "" && !keyPattern.MatchString(event.Key)) ||
			(event.Value != nil && (math.IsNaN(*event.Value) || math.IsInf(*event.Value, 0))) {
			s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Events += uint64(len(events)) })

			return ErrInvalidEvent
		}

		typeIndex := -1

		for index, eventType := range series.eventTypes {
			if event.Type == eventType {
				typeIndex = index

				break
			}
		}

		if typeIndex < 0 {
			s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Events += uint64(len(events)) })

			return ErrInvalidEvent
		}

		var value *float64

		if event.Value != nil {
			copyValue := *event.Value
			value = &copyValue
		}

		prepared = append(prepared, queuedEvent{
			id:        s.nextEventID,
			series:    series,
			bootTime:  now - event.Ago.Milliseconds(),
			typeIndex: uint8(typeIndex),
			key:       event.Key,
			value:     value,
		})
		s.nextEventID++
	}

	queuedCounts := make(map[string]uint64)

	for _, event := range s.pendingEvents {
		queuedCounts[s.queuedEventPath(event)]++
	}

	accepted := prepared[:0]

	for _, event := range prepared {
		path := s.queuedEventPath(event)

		if s.eventCounts[path]+queuedCounts[path] >= MaxEventsPerSeries {
			s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Events++ })

			continue
		}

		queuedCounts[path]++
		accepted = append(accepted, event)
	}

	prepared = accepted

	if len(s.pendingEvents) == 0 && len(prepared) > 0 {
		s.eventFlushDueMs = now + eventFlushEvery.Milliseconds()
	}

	s.pendingEvents = append(s.pendingEvents, prepared...)

	return nil
}

func (s *storeState) queuedEventPath(event queuedEvent) string {
	if s.anchored {
		path, _ := s.eventPath(event.series, event.bootTime+s.offsetMs)

		return path
	}

	return "unanchored"
}

func (s *storeState) setClockAnchor(anchored bool, offsetMs int64) error {
	if s.down {
		return ErrUnavailable
	}

	if !anchored {
		if s.anchored {
			return errors.New("history store: clock anchor cannot be removed during a boot")
		}

		return nil
	}

	if s.anchored {
		if s.offsetMs != offsetMs {
			return errors.New("history store: clock offset changed after acceptance")
		}

		return nil
	}

	s.anchored = true
	s.offsetMs = offsetMs

	s.reconcileUnanchoredCounterBaselines(offsetMs)

	for _, series := range s.series {
		series.anchor(offsetMs, s.openedBootMs+offsetMs)

		for key, lastSeen := range series.activeKeys {
			series.activeKeys[key] = lastSeen + offsetMs
		}
	}

	if err := s.flushSamples(); err != nil {
		s.markDown(s.cfg.BootNowMs())

		return ErrUnavailable
	}

	if len(s.pendingEvents) > 0 {
		s.eventFlushDueMs = s.cfg.BootNowMs()

		if err := s.flushEvents(); err != nil {
			s.markDown(s.cfg.BootNowMs())

			return ErrUnavailable
		}
	}

	nowUtc := int64(0)

	if s.anchored {
		nowUtc = s.cfg.BootNowMs() + s.offsetMs
	}

	return s.enforceLimit(nowUtc)
}

func (s *storeState) expireKeys(series *seriesState, nowMs int64) {
	for active, lastSeen := range series.activeKeys {
		if nowMs-lastSeen <= keyActiveFor.Milliseconds() {
			continue
		}

		delete(series.activeKeys, active)

		if series.tracker != nil {
			series.tracker.Forget(active)
		}

		delete(series.lastCounterSeen, active)
		delete(series.changedBaselines, active)
		delete(series.changedBaselineTimes, active)
	}
}

func (s *storeState) addDropped(pluginID string, update func(*DroppedCounts)) {
	update(&s.dropped)

	plugin := s.pluginDropped[pluginID]

	update(&plugin)

	s.pluginDropped[pluginID] = plugin
}

func (s *storeState) status() Status {
	used, err := s.measureUsed()
	if err != nil {
		s.markDown(s.cfg.BootNowMs())

		used = s.usedBytes
	}

	s.usedBytes = used

	return Status{
		Anchored:   s.anchored,
		Down:       s.down,
		Full:       s.full,
		UsedBytes:  s.usedBytes,
		LimitBytes: s.limitBytes,
		Dropped:    s.dropped,
	}
}

func (s *storeState) pluginStatus(pluginID string) (PluginStatus, error) {
	if !pathSafe(pluginID) {
		return PluginStatus{}, ErrUnknownSeries
	}

	found := false

	for _, series := range s.series {
		if series.pluginID == pluginID {
			found = true

			break
		}
	}

	if !found {
		info, err := os.Stat(filepath.Join(s.dir, pluginID))
		if errors.Is(err, os.ErrNotExist) {
			return PluginStatus{}, ErrUnknownSeries
		}

		if err != nil {
			s.markDown(s.cfg.BootNowMs())

			return PluginStatus{}, ErrUnavailable
		}

		if !info.IsDir() {
			return PluginStatus{}, ErrUnknownSeries
		}
	}

	used, err := s.measurePluginUsed(pluginID)
	if err != nil {
		s.markDown(s.cfg.BootNowMs())

		return PluginStatus{}, ErrUnavailable
	}

	return PluginStatus{
		PluginID:   pluginID,
		Anchored:   s.anchored,
		Down:       s.down,
		Full:       s.full,
		UsedBytes:  used,
		LimitBytes: s.limitBytes,
		Dropped:    s.pluginDropped[pluginID],
	}, nil
}

func (s *storeState) setLimit(limitBytes int64) error {
	if limitBytes < MinLimitBytes || limitBytes > MaxLimitBytes {
		return fmt.Errorf("history store: limit must be %d..%d bytes", MinLimitBytes, MaxLimitBytes)
	}

	s.limitBytes = limitBytes

	if s.down {
		return nil
	}

	nowUtc := int64(0)

	if s.anchored {
		nowUtc = s.cfg.BootNowMs() + s.offsetMs
	}

	if err := s.enforceLimit(nowUtc); err != nil {
		s.markDown(s.cfg.BootNowMs())

		return ErrUnavailable
	}

	return nil
}

func (s *storeState) setSeries(declarations []SeriesDeclaration) error {
	if s.down {
		return ErrUnavailable
	}

	prepared, err := prepareSeries(declarations)
	if err != nil {
		return err
	}

	needsFlush := false
	restoreSeries := make(map[*seriesState]struct{})

	for key, current := range s.series {
		next := prepared[key]

		if next == nil || !sameSeriesLayout(current, next) {
			needsFlush = true
		}
	}

	for key, next := range prepared {
		current := s.series[key]

		if current == nil || !sameSeriesLayout(current, next) {
			restoreSeries[next] = struct{}{}
		}
	}

	if needsFlush {
		if err := s.flushSamples(); err != nil {
			s.markDown(s.cfg.BootNowMs())

			return ErrUnavailable
		}

		if err := s.flushEvents(); err != nil {
			s.markDown(s.cfg.BootNowMs())

			return ErrUnavailable
		}
	}

	for key, next := range prepared {
		current := s.series[key]

		if current == nil {
			continue
		}

		if sameSeriesLayout(current, next) {
			current.keyed = next.keyed
			current.maxKeys = next.maxKeys
			prepared[key] = current

			continue
		}

		if err := s.closeWritersForSeries(current.pluginID, current.id); err != nil {
			s.markDown(s.cfg.BootNowMs())

			return ErrUnavailable
		}
	}

	for key, current := range s.series {
		if _, kept := prepared[key]; kept {
			continue
		}

		if err := s.closeWritersForSeries(current.pluginID, current.id); err != nil {
			s.markDown(s.cfg.BootNowMs())

			return ErrUnavailable
		}
	}

	keptSeries := make(map[*seriesState]struct{}, len(prepared))

	for _, series := range prepared {
		keptSeries[series] = struct{}{}
	}

	queued := s.pendingEvents[:0]

	for _, event := range s.pendingEvents {
		if _, kept := keptSeries[event.series]; kept {
			queued = append(queued, event)

			continue
		}

		s.addDropped(event.series.pluginID, func(dropped *DroppedCounts) { dropped.Events++ })
	}

	s.pendingEvents = queued
	s.series = prepared

	if len(restoreSeries) > 0 {
		if err := s.restoreCounterBaselinesFor(restoreSeries); err != nil {
			s.markDown(s.cfg.BootNowMs())

			return ErrUnavailable
		}

		if err := s.catchUpUpperBucketsFor(s.cfg.BootNowMs()+s.offsetMs, restoreSeries); err != nil {
			s.markDown(s.cfg.BootNowMs())

			return ErrUnavailable
		}
	}

	return nil
}

func sameSeriesLayout(left, right *seriesState) bool {
	return left.kind == right.kind && left.stepMs == right.stepMs && reflect.DeepEqual(left.fields, right.fields) &&
		reflect.DeepEqual(left.eventTypes, right.eventTypes)
}

func (s *storeState) closeWritersForSeries(pluginID, seriesID string) error {
	prefix := filepath.Join(s.dir, pluginID, seriesID) + string(os.PathSeparator)

	for path, handle := range s.writers {
		if !strings.HasPrefix(path, prefix) {
			continue
		}

		if err := handle.Close(); err != nil {
			return err
		}

		delete(s.writers, path)
	}

	return nil
}

func (s *storeState) deletePlugin(pluginID string) error {
	if !pathSafe(pluginID) {
		return ErrUnknownSeries
	}

	if err := s.closePluginWriters(pluginID); err != nil {
		s.markDown(s.cfg.BootNowMs())

		return ErrUnavailable
	}

	directory := filepath.Join(s.dir, pluginID)

	if err := os.RemoveAll(directory); err != nil {
		return err
	}

	if err := syncDirectory(s.dir); err != nil {
		return err
	}

	for key, series := range s.series {
		if series.pluginID == pluginID {
			delete(s.series, key)
		}
	}

	queued := s.pendingEvents[:0]

	for _, event := range s.pendingEvents {
		if event.series.pluginID == pluginID {
			s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Events++ })

			continue
		}

		queued = append(queued, event)
	}

	s.pendingEvents = queued

	for path := range s.eventCounts {
		if strings.HasPrefix(path, directory+string(os.PathSeparator)) {
			delete(s.eventCounts, path)
		}
	}

	delete(s.pluginDropped, pluginID)

	return nil
}

func (s *storeState) deleteSeries(pluginID, seriesID string) error {
	if !pathSafe(pluginID) || !pathSafe(seriesID) {
		return ErrUnknownSeries
	}

	if err := s.closeWritersForSeries(pluginID, seriesID); err != nil {
		s.markDown(s.cfg.BootNowMs())

		return ErrUnavailable
	}

	key := seriesKey(pluginID, seriesID)

	if series := s.series[key]; series != nil {
		delete(s.series, key)
	}

	queued := s.pendingEvents[:0]

	for _, event := range s.pendingEvents {
		if event.series.pluginID == pluginID && event.series.id == seriesID {
			s.addDropped(pluginID, func(dropped *DroppedCounts) { dropped.Events++ })

			continue
		}

		queued = append(queued, event)
	}

	s.pendingEvents = queued

	directory := filepath.Join(s.dir, pluginID, seriesID)

	if err := os.RemoveAll(directory); err != nil {
		s.markDown(s.cfg.BootNowMs())

		return ErrUnavailable
	}

	if _, statErr := os.Stat(filepath.Dir(directory)); statErr == nil {
		if err := syncDirectory(filepath.Dir(directory)); err != nil {
			s.markDown(s.cfg.BootNowMs())

			return ErrUnavailable
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		s.markDown(s.cfg.BootNowMs())

		return ErrUnavailable
	}

	prefix := directory + string(os.PathSeparator)

	for path := range s.eventCounts {
		if strings.HasPrefix(path, prefix) {
			delete(s.eventCounts, path)
		}
	}

	return nil
}

func (s *storeState) closePluginWriters(pluginID string) error {
	prefix := filepath.Join(s.dir, pluginID) + string(os.PathSeparator)

	for path, handle := range s.writers {
		if !strings.HasPrefix(path, prefix) {
			continue
		}

		if err := handle.Close(); err != nil {
			return err
		}

		delete(s.writers, path)
	}

	return nil
}

func (s *storeState) close() error {
	s.stopping = true
	var result error

	if !s.down {
		if err := s.flushEvents(); err != nil {
			result = errors.Join(result, err)
		}

		if err := s.flushSamples(); err != nil {
			result = errors.Join(result, err)
		}
	}

	if err := s.closeFiles(); err != nil {
		result = errors.Join(result, err)
	}

	if s.unlock != nil {
		if err := s.unlock(); err != nil {
			result = errors.Join(result, err)
		}
	}

	return result
}

func (s *storeState) markDown(now int64) {
	if !s.down {
		s.dropBufferedSamples()
	}

	s.resetUpperWatermarks()

	s.down = true
	s.retryAtBootMs = now + s.cfg.RetryInterval.Milliseconds()
	_ = s.closeFiles()
}

func (s *storeState) dropBufferedSamples() {
	for _, series := range s.series {
		if series.kind == agg.KindEvent {
			continue
		}

		baseTier, _ := (agg.Spec{Kind: series.kind, StepMs: series.stepMs}).BaseTier()

		for _, pair := range series.buckets[baseTier] {
			if series.kind == agg.KindGauge {
				for _, values := range pair.gaugePending.Keys {
					var maxCount uint64

					for _, value := range values {
						if value.Count > maxCount {
							maxCount = value.Count
						}
					}

					count := maxCount

					s.addDropped(series.pluginID, func(dropped *DroppedCounts) { dropped.Samples += count })
				}
			} else {
				for _, value := range pair.counterDelta.Keys {
					count := value.Count

					s.addDropped(series.pluginID, func(dropped *DroppedCounts) { dropped.Samples += count })
				}
			}
		}

		series.buckets = make(map[agg.Tier]map[int64]*bucketPair)
		series.changedBaselines = make(map[string][]uint64)
		series.changedBaselineTimes = make(map[string]int64)
	}
}

func (s *storeState) closeFiles() error {
	var result error

	for path, handle := range s.writers {
		if err := handle.Close(); err != nil {
			result = errors.Join(result, fmt.Errorf("close %s: %w", path, err))
		}

		delete(s.writers, path)
	}

	return result
}

func seriesKey(pluginID, seriesID string) string {
	return pluginID + "/" + seriesID
}

func pathSafe(value string) bool {
	return value != "" && value != "." && value != ".." && !strings.ContainsAny(value, `/\\`)
}
