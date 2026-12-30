package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/telemetry/history/store"
)

type DataStore interface {
	EnqueueSamples(context.Context, string, string, []store.Sample) (store.SampleEnqueueResult, error)
	EnqueueEvents(context.Context, string, string, []store.Event) error
	Query(context.Context, string, string, store.QueryOptions) (store.QueryResult, error)
	SetClockAnchor(context.Context, bool, int64) error
	Status(context.Context) (store.Status, error)
	PluginStatus(context.Context, string) (store.PluginStatus, error)
	SetSeries(context.Context, []store.SeriesDeclaration) error
	DeleteSeries(context.Context, string, string) error
	DeletePlugin(context.Context, string) error
	SetLimit(context.Context, int64) error
}

type pluginState struct {
	active  []manifest.HistorySeries
	retired []manifest.HistorySeries
	enabled bool
}

type Service struct {
	mu                    sync.RWMutex
	socketMu              sync.Mutex
	socketRoot            string
	logger                *slog.Logger
	store                 DataStore
	background            bool
	plugins               map[string]pluginState
	sockets               map[string]*socketServer
	pendingSeriesDeletes  map[string]map[string]struct{}
	pendingPluginDeletes  map[string]struct{}
	storeSyncPending      bool
	retiredPersistPending bool
	requestTimes          map[string][]time.Time
	eventTimes            map[string][]time.Time
	retryCancel           context.CancelFunc
	retryDone             chan struct{}
	retiredSeriesPath     string
	// pendingDeletesPath lists the plugins whose history delete is not done yet, so a restart does not forget it.
	pendingDeletesPath           string
	pendingDeletesPersistPending bool
	// now is the wall clock that `step=auto` measures retention against; tests replace it.
	now func() time.Time
	// unavailableReason is told to a caller while there is no store and none will open, so it can say why.
	unavailableReason string
}

func NewService(socketRoot string, background bool, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	retryContext, retryCancel := context.WithCancel(context.Background())
	service := &Service{
		socketRoot:           socketRoot,
		logger:               logger,
		background:           background,
		plugins:              make(map[string]pluginState),
		sockets:              make(map[string]*socketServer),
		pendingSeriesDeletes: make(map[string]map[string]struct{}),
		pendingPluginDeletes: make(map[string]struct{}),
		requestTimes:         make(map[string][]time.Time),
		eventTimes:           make(map[string][]time.Time),
		retryCancel:          retryCancel,
		retryDone:            make(chan struct{}),
		now:                  time.Now,
	}

	go service.retryStoreSyncLoop(retryContext)

	return service
}

// SetUnavailableReason names why no store will open on this computer. A call that finds no store gets it as the
// message of its "unavailable" answer; empty keeps the generic message.
func (s *Service) SetUnavailableReason(reason string) {
	s.mu.Lock()

	s.unavailableReason = reason

	s.mu.Unlock()
}

func (s *Service) noStoreMessage() string {
	s.mu.RLock()

	defer s.mu.RUnlock()

	return s.unavailableReason
}

func (s *Service) nowMs() int64 {
	s.mu.RLock()

	now := s.now

	s.mu.RUnlock()

	return now().UnixMilli()
}

// SetNow replaces the service clock used for query retention and write rate limits.
func (s *Service) SetNow(now func() time.Time) {
	if now == nil {
		now = time.Now
	}

	s.mu.Lock()

	s.now = now

	s.mu.Unlock()
}

func (s *Service) SetStore(ctx context.Context, dataStore DataStore) error {
	if dataStore == nil {
		return errors.New("history API: store is required")
	}

	s.mu.Lock()

	defer s.mu.Unlock()

	previousStore := s.store
	s.store = dataStore
	s.storeSyncPending = true

	if err := s.syncStoreLocked(ctx); err != nil {
		if isTransientStoreError(err) {
			s.logger.Warn("history declarations will be retried", "error", err)

			return nil
		}

		s.store = previousStore

		return err
	}

	return nil
}

// SetPendingDeletesFile loads the plugins whose history delete was not done before the last stop and keeps the list
// on disk from now on. Their data is deleted when a store is attached, before any series of the same name is declared
// again.
func (s *Service) SetPendingDeletesFile(path string) error {
	if path == "" {
		return errors.New("history API: pending deletes path is required")
	}

	var pluginIDs []string
	rewrite := false
	contents, err := os.ReadFile(path)

	if err != nil && !errors.Is(err, os.ErrNotExist) {
		s.logger.Warn("pending history deletes could not be read; ignoring file", "error", err)

		rewrite = true
	} else if err == nil {
		if err := json.Unmarshal(contents, &pluginIDs); err != nil {
			s.logger.Warn("pending history deletes are invalid; ignoring file", "error", err)

			pluginIDs = nil
			rewrite = true
		}
	}

	s.mu.Lock()

	defer s.mu.Unlock()

	for _, pluginID := range pluginIDs {
		if !validID(pluginID) {
			s.logger.Warn("pending history deletes have an invalid plugin ID; ignoring entry", "plugin", pluginID)

			rewrite = true

			continue
		}

		s.pendingPluginDeletes[pluginID] = struct{}{}
		s.storeSyncPending = true

		// The retired series of a plugin whose history is going away would show it in the settings with no data.
		if _, listed := s.plugins[pluginID]; listed {
			delete(s.plugins, pluginID)

			s.retiredPersistPending = true
		}
	}

	s.pendingDeletesPath = path
	s.pendingDeletesPersistPending = s.pendingDeletesPersistPending || rewrite

	return nil
}

// persistPendingDeletesLocked writes the list of unfinished plugin deletes, or removes the file when none is left.
// A write that fails is retried with the next change and by the retry loop: a file that outlives a finished delete
// would delete the history of a plugin installed again under the same name at the next start.
func (s *Service) persistPendingDeletesLocked() {
	if s.pendingDeletesPath == "" {
		return
	}

	err := s.writePendingDeletesLocked()

	if err != nil {
		s.pendingDeletesPersistPending = true

		s.logger.Warn("pending history deletes will be retried", "error", err)

		return
	}

	s.pendingDeletesPersistPending = false
}

func (s *Service) writePendingDeletesLocked() error {
	if len(s.pendingPluginDeletes) == 0 {
		if err := os.Remove(s.pendingDeletesPath); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}

			return fmt.Errorf("history API: remove pending deletes file: %w", err)
		}

		// Without this a power cut can bring the file back, and the next start would delete the history that a plugin
		// installed again wrote in between.
		return syncDirectoryOf(s.pendingDeletesPath, "pending deletes")
	}

	pluginIDs := make([]string, 0, len(s.pendingPluginDeletes))

	for pluginID := range s.pendingPluginDeletes {
		pluginIDs = append(pluginIDs, pluginID)
	}

	slices.Sort(pluginIDs)

	contents, err := json.Marshal(pluginIDs)

	if err != nil {
		return fmt.Errorf("history API: encode pending deletes: %w", err)
	}

	return writeFileAtomically(s.pendingDeletesPath, contents, "pending deletes")
}

func (s *Service) SetRetiredSeriesFile(path string) error {
	if path == "" {
		return errors.New("history API: retired series path is required")
	}

	retired := make(map[string][]manifest.HistorySeries)
	rewrite := false
	contents, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		s.logger.Warn("retired history declarations could not be read; ignoring file", "error", err)

		rewrite = true
	} else if err == nil {
		if err := json.Unmarshal(contents, &retired); err != nil || retired == nil {
			if err == nil {
				err = errors.New("retired history declarations must be an object")
			}

			s.logger.Warn("retired history declarations are invalid; ignoring file", "error", err)

			retired = make(map[string][]manifest.HistorySeries)
			rewrite = true
		}
	}

	filtered := make(map[string][]manifest.HistorySeries, len(retired))

	for pluginID, series := range retired {
		if !validID(pluginID) {
			s.logger.Warn("retired history declarations have an invalid plugin ID; ignoring plugin", "plugin", pluginID)

			rewrite = true

			continue
		}

		seen := make(map[string]struct{}, len(series))

		for _, entry := range series {
			if _, duplicate := seen[entry.ID]; duplicate {
				s.logger.Warn("retired history declarations have a duplicate series; ignoring entry", "plugin", pluginID, "series", entry.ID)

				rewrite = true

				continue
			}

			if err := store.ValidateSeries(store.SeriesDeclaration{PluginID: pluginID, Series: entry}); err != nil {
				s.logger.Warn("retired history declarations have an invalid series; ignoring entry", "plugin", pluginID, "series", entry.ID, "error", err)

				rewrite = true

				continue
			}

			seen[entry.ID] = struct{}{}
			filtered[pluginID] = append(filtered[pluginID], entry)
		}
	}

	s.mu.Lock()

	defer s.mu.Unlock()

	for pluginID, series := range filtered {
		state := s.plugins[pluginID]
		state.retired = appendUniqueSeries(state.retired, series...)
		s.plugins[pluginID] = state
	}

	s.retiredSeriesPath = path
	s.retiredPersistPending = s.retiredPersistPending || rewrite

	return nil
}

func (s *Service) persistRetiredLocked() error {
	if s.retiredSeriesPath == "" {
		return nil
	}

	retired := make(map[string][]manifest.HistorySeries)

	for pluginID, state := range s.plugins {
		if len(state.retired) > 0 {
			retired[pluginID] = state.retired
		}
	}

	if len(retired) == 0 {
		if err := os.Remove(s.retiredSeriesPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("history API: remove retired series file: %w", err)
		}

		return nil
	}

	contents, marshalErr := json.MarshalIndent(retired, "", "  ")

	if marshalErr != nil {
		return fmt.Errorf("history API: encode retired series: %w", marshalErr)
	}

	return writeFileAtomically(s.retiredSeriesPath, contents, "retired series")
}

// writeFileAtomically publishes contents under path so a crash leaves the old file or the new one, never a torn one.
func writeFileAtomically(path string, contents []byte, label string) error {
	directory := filepath.Dir(path)

	if err := os.MkdirAll(directory, 0o700); err != nil {
		return fmt.Errorf("history API: create %s directory: %w", label, err)
	}

	temporary, createErr := os.CreateTemp(directory, ".history-*")

	if createErr != nil {
		return fmt.Errorf("history API: create %s file: %w", label, createErr)
	}

	temporaryPath := temporary.Name()

	defer func() {
		_ = os.Remove(temporaryPath)
	}()

	if err := temporary.Chmod(0o600); err != nil {
		_ = temporary.Close()

		return fmt.Errorf("history API: set %s file mode: %w", label, err)
	}

	if _, err := temporary.Write(contents); err != nil {
		_ = temporary.Close()

		return fmt.Errorf("history API: write %s file: %w", label, err)
	}

	if err := temporary.Sync(); err != nil {
		_ = temporary.Close()

		return fmt.Errorf("history API: sync %s file: %w", label, err)
	}

	if err := temporary.Close(); err != nil {
		return fmt.Errorf("history API: close %s file: %w", label, err)
	}

	if err := os.Rename(temporaryPath, path); err != nil {
		return fmt.Errorf("history API: publish %s file: %w", label, err)
	}

	directoryHandle, openErr := os.Open(directory)

	if openErr != nil {
		return fmt.Errorf("history API: open %s directory: %w", label, openErr)
	}

	syncErr := directoryHandle.Sync()
	_ = directoryHandle.Close()

	if syncErr != nil {
		return fmt.Errorf("history API: sync %s directory: %w", label, syncErr)
	}

	return nil
}

func syncDirectoryOf(path, label string) error {
	directoryHandle, err := os.Open(filepath.Dir(path))

	if err != nil {
		return fmt.Errorf("history API: open %s directory: %w", label, err)
	}

	syncErr := directoryHandle.Sync()
	_ = directoryHandle.Close()

	if syncErr != nil {
		return fmt.Errorf("history API: sync %s directory: %w", label, syncErr)
	}

	return nil
}

func (s *Service) persistRetiredIfChangedLocked(changed bool) {
	if !changed && !s.retiredPersistPending {
		return
	}

	if err := s.persistRetiredLocked(); err != nil {
		s.retiredPersistPending = true

		s.logger.Warn("retired history declarations will be retried", "error", err)

		return
	}

	s.retiredPersistPending = false
}

func (s *Service) ConfigurePlugin(ctx context.Context, pluginID string, series []manifest.HistorySeries, enabled bool) error {
	if !validID(pluginID) {
		return errors.New("history API: invalid plugin ID")
	}

	s.mu.Lock()

	previous, previousExists := s.plugins[pluginID]
	retiredChanged := false
	previousPendingResets := cloneSeriesIDs(s.pendingSeriesDeletes[pluginID])
	previousSyncPending := s.storeSyncPending
	restorePrevious := func() {
		if previousExists {
			s.plugins[pluginID] = previous
		} else {
			delete(s.plugins, pluginID)
		}

		if len(previousPendingResets) == 0 {
			delete(s.pendingSeriesDeletes, pluginID)
		} else {
			s.pendingSeriesDeletes[pluginID] = previousPendingResets
		}

		s.storeSyncPending = previousSyncPending
	}

	next := pluginState{
		active:  cloneSeries(series),
		enabled: enabled,
	}
	resetIDs := layoutResetIDs(append(cloneSeries(previous.active), previous.retired...), next.active)

	for _, retired := range previous.retired {
		if !hasSeries(next.active, retired.ID) {
			next.retired = appendUniqueSeries(next.retired, retired)
		}
	}

	for _, old := range previous.active {
		if hasSeries(next.active, old.ID) {
			continue
		}

		next.retired = appendUniqueSeries(next.retired, old)
	}

	retiredChanged = !sameHistorySeries(previous.retired, next.retired)

	if len(next.active)+len(next.retired) == 0 {
		delete(s.plugins, pluginID)
		s.persistRetiredIfChangedLocked(retiredChanged)

		s.mu.Unlock()

		return s.reconcileSocket(pluginID)
	}

	if len(resetIDs) > 0 {
		pending := s.pendingSeriesDeletes[pluginID]

		if pending == nil {
			pending = make(map[string]struct{})
			s.pendingSeriesDeletes[pluginID] = pending
		}

		for seriesID := range resetIDs {
			pending[seriesID] = struct{}{}
		}
	}

	s.plugins[pluginID] = next
	s.storeSyncPending = true

	if s.store != nil {
		if err := s.syncStoreLocked(ctx); err != nil {
			if isTransientStoreError(err) {
				s.logger.Warn("history declarations will be retried", "plugin", pluginID, "error", err)
			} else {
				restorePrevious()

				s.storeSyncPending = true
				rollbackErr := s.syncStoreLocked(ctx)

				s.mu.Unlock()

				return errors.Join(err, rollbackErr)
			}
		}
	}

	s.persistRetiredIfChangedLocked(retiredChanged)

	s.mu.Unlock()

	if err := s.reconcileSocket(pluginID); err != nil {
		s.mu.Lock()
		restorePrevious()

		s.storeSyncPending = true

		if s.store != nil {
			err = errors.Join(err, s.syncStoreLocked(ctx))
		}

		s.persistRetiredIfChangedLocked(retiredChanged)

		s.mu.Unlock()

		_ = s.reconcileSocket(pluginID)

		return err
	}

	return nil
}

func layoutResetIDs(previous, next []manifest.HistorySeries) map[string]struct{} {
	resetIDs := make(map[string]struct{})

	for _, oldSeries := range previous {
		for _, newSeries := range next {
			if oldSeries.ID == newSeries.ID && (oldSeries.Kind != newSeries.Kind || oldSeries.Step != newSeries.Step || oldSeries.Keyed != newSeries.Keyed) {
				resetIDs[oldSeries.ID] = struct{}{}

				break
			}
		}
	}

	return resetIDs
}

func filterSeriesDeclarations(declarations []store.SeriesDeclaration, excluded map[string]map[string]struct{}) []store.SeriesDeclaration {
	filtered := make([]store.SeriesDeclaration, 0, len(declarations))

	for _, declaration := range declarations {
		if _, exclude := excluded[declaration.PluginID][declaration.Series.ID]; exclude {
			continue
		}

		filtered = append(filtered, declaration)
	}

	return filtered
}

func cloneSeriesIDs(seriesIDs map[string]struct{}) map[string]struct{} {
	cloned := make(map[string]struct{}, len(seriesIDs))

	for seriesID := range seriesIDs {
		cloned[seriesID] = struct{}{}
	}

	return cloned
}

func isTransientStoreError(err error) bool {
	return errors.Is(err, store.ErrUnavailable) || errors.Is(err, store.ErrClosed)
}

func (s *Service) syncStoreLocked(ctx context.Context) error {
	if s.store == nil {
		return store.ErrUnavailable
	}

	// Each queued delete stands for itself. A folder that cannot be removed keeps its own plugin queued and its series
	// undeclared; it must not stop the history of the other plugins, now or at the next start.
	deleted := s.deleteQueuedPluginsLocked(ctx)

	if deleted.err != nil {
		return deleted.err
	}

	declarations := withoutPlugins(s.allDeclarations(), s.pendingPluginDeletes)
	seriesDeletes := withoutPluginSeries(s.pendingSeriesDeletes, s.pendingPluginDeletes)

	if len(seriesDeletes) > 0 {
		withoutResetSeries := filterSeriesDeclarations(declarations, seriesDeletes)

		if err := s.store.SetSeries(ctx, withoutResetSeries); err != nil {
			return err
		}

		if err := deleteSeriesData(ctx, s.store, seriesDeletes); err != nil {
			return err
		}

		s.logSeriesResets(seriesDeletes)
	}

	if s.storeSyncPending || deleted.any || len(seriesDeletes) > 0 {
		if err := s.store.SetSeries(ctx, declarations); err != nil {
			return err
		}
	}

	s.pendingSeriesDeletes = withPluginSeries(s.pendingSeriesDeletes, s.pendingPluginDeletes)
	s.storeSyncPending = len(s.pendingPluginDeletes) > 0

	return nil
}

type queuedDeletes struct {
	// any is true when a delete finished in this call.
	any bool
	// err is a store that is not there: the queue stays as it is and the next sync tries again.
	err error
}

func (s *Service) deleteQueuedPluginsLocked(ctx context.Context) queuedDeletes {
	pluginIDs := make([]string, 0, len(s.pendingPluginDeletes))

	for pluginID := range s.pendingPluginDeletes {
		pluginIDs = append(pluginIDs, pluginID)
	}

	slices.Sort(pluginIDs)

	result := queuedDeletes{}

	for _, pluginID := range pluginIDs {
		err := s.store.DeletePlugin(ctx, pluginID)

		if err == nil {
			delete(s.pendingPluginDeletes, pluginID)

			result.any = true

			continue
		}

		if isTransientStoreError(err) {
			result.err = err

			break
		}

		s.logger.Warn("history of a deleted plugin could not be removed; it stays queued", "plugin", pluginID, "error", err)
	}

	// What is done is written down at once: a store that fails later in the same sync must not leave a finished delete
	// on the list.
	if result.any || s.pendingDeletesPersistPending {
		s.persistPendingDeletesLocked()
	}

	return result
}

func withoutPlugins(declarations []store.SeriesDeclaration, excluded map[string]struct{}) []store.SeriesDeclaration {
	if len(excluded) == 0 {
		return declarations
	}

	kept := make([]store.SeriesDeclaration, 0, len(declarations))

	for _, declaration := range declarations {
		if _, exclude := excluded[declaration.PluginID]; !exclude {
			kept = append(kept, declaration)
		}
	}

	return kept
}

func withoutPluginSeries(seriesIDs map[string]map[string]struct{}, excluded map[string]struct{}) map[string]map[string]struct{} {
	kept := make(map[string]map[string]struct{}, len(seriesIDs))

	for pluginID, ids := range seriesIDs {
		if _, exclude := excluded[pluginID]; !exclude {
			kept[pluginID] = ids
		}
	}

	return kept
}

func withPluginSeries(seriesIDs map[string]map[string]struct{}, included map[string]struct{}) map[string]map[string]struct{} {
	kept := make(map[string]map[string]struct{}, len(included))

	for pluginID, ids := range seriesIDs {
		if _, include := included[pluginID]; include {
			kept[pluginID] = ids
		}
	}

	return kept
}

func (s *Service) retryStoreSyncLoop(ctx context.Context) {
	defer close(s.retryDone)

	ticker := time.NewTicker(time.Minute)

	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.mu.Lock()

			if s.storeSyncPending && s.store != nil {
				retryContext, cancel := context.WithTimeout(context.Background(), 5*time.Second)

				if err := s.syncStoreLocked(retryContext); err != nil {
					s.logger.Warn("history declarations retry failed", "error", err)
				}

				cancel()
			}

			if s.pendingDeletesPersistPending {
				s.persistPendingDeletesLocked()
			}

			s.mu.Unlock()
		}
	}
}

type seriesIdentity struct {
	pluginID string
	seriesID string
}

func sortedSeriesIDs(seriesIDs map[string]map[string]struct{}) []seriesIdentity {
	pluginIDs := make([]string, 0, len(seriesIDs))

	for pluginID := range seriesIDs {
		pluginIDs = append(pluginIDs, pluginID)
	}

	slices.Sort(pluginIDs)

	ordered := make([]seriesIdentity, 0)

	for _, pluginID := range pluginIDs {
		seriesNames := make([]string, 0, len(seriesIDs[pluginID]))

		for seriesID := range seriesIDs[pluginID] {
			seriesNames = append(seriesNames, seriesID)
		}

		slices.Sort(seriesNames)

		for _, seriesID := range seriesNames {
			ordered = append(ordered, seriesIdentity{pluginID: pluginID, seriesID: seriesID})
		}
	}

	return ordered
}

func deleteSeriesData(ctx context.Context, dataStore DataStore, seriesIDs map[string]map[string]struct{}) error {
	for _, identity := range sortedSeriesIDs(seriesIDs) {
		if err := dataStore.DeleteSeries(ctx, identity.pluginID, identity.seriesID); err != nil {
			return err
		}
	}

	return nil
}

func (s *Service) logSeriesResets(seriesIDs map[string]map[string]struct{}) {
	for _, identity := range sortedSeriesIDs(seriesIDs) {
		s.logger.Info("history series data removed after layout change", "plugin", identity.pluginID, "series", identity.seriesID)
	}
}

func (s *Service) SetPluginEnabled(pluginID string, enabled bool) error {
	s.mu.Lock()

	state, exists := s.plugins[pluginID]

	if !exists {
		s.mu.Unlock()

		return nil
	}

	previous := state
	state.enabled = enabled
	s.plugins[pluginID] = state

	s.mu.Unlock()

	if err := s.reconcileSocket(pluginID); err != nil {
		s.mu.Lock()

		s.plugins[pluginID] = previous

		s.mu.Unlock()

		_ = s.reconcileSocket(pluginID)

		return err
	}

	return nil
}

func (s *Service) SetBackgroundEnabled(enabled bool) error {
	s.mu.Lock()

	defer s.mu.Unlock()

	s.background = enabled

	return nil
}

// RemovePlugin ends a plugin's history. With deleteHistory the data goes too; when that is not done by the time this
// returns, it stays queued (on disk too) and kept is true. kept is only about this plugin and only when it had
// history: another plugin's open delete, or a plugin without series, never counts.
func (s *Service) RemovePlugin(ctx context.Context, pluginID string, deleteHistory bool) (kept bool, err error) {
	s.mu.Lock()

	if deleteHistory {
		previous, exists := s.plugins[pluginID]
		retiredChanged := exists && len(previous.retired) > 0

		delete(s.plugins, pluginID)
		delete(s.pendingSeriesDeletes, pluginID)

		s.pendingPluginDeletes[pluginID] = struct{}{}
		s.storeSyncPending = true

		delete(s.requestTimes, pluginID)

		for key := range s.eventTimes {
			if strings.HasPrefix(key, pluginID+"/") {
				delete(s.eventTimes, key)
			}
		}

		s.persistRetiredIfChangedLocked(retiredChanged)

		s.mu.Unlock()

		socketErr := s.reconcileSocket(pluginID)

		s.mu.Lock()

		var storeErr error

		if s.store != nil {
			storeErr = s.syncStoreLocked(ctx)
		}

		// Only a delete that is still open is written down: one that is done at once never costs a flash write.
		if len(s.pendingPluginDeletes) > 0 {
			s.persistPendingDeletesLocked()
		}

		_, open := s.pendingPluginDeletes[pluginID]
		// With no store ever, the delete stays queued (a restart on a computer with a clock still does it), but
		// nothing was recorded, so a notice that history is "still on the device" would be false.
		neverOpens := s.unavailableReason != ""

		s.mu.Unlock()

		if isTransientStoreError(storeErr) {
			storeErr = nil
		}

		return exists && open && !neverOpens, errors.Join(socketErr, storeErr)
	}

	state, exists := s.plugins[pluginID]

	if !exists {
		s.mu.Unlock()

		return false, nil
	}

	previous := state
	state.enabled = false
	state.retired = appendUniqueSeries(state.retired, state.active...)
	state.active = nil
	s.plugins[pluginID] = state
	retiredChanged := !sameHistorySeries(previous.retired, state.retired)

	delete(s.requestTimes, pluginID)

	for key := range s.eventTimes {
		if strings.HasPrefix(key, pluginID+"/") {
			delete(s.eventTimes, key)
		}
	}

	s.persistRetiredIfChangedLocked(retiredChanged)

	s.mu.Unlock()

	return false, s.reconcileSocket(pluginID)
}

func (s *Service) SetLimit(ctx context.Context, limitBytes int64) error {
	s.mu.RLock()

	dataStore := s.store

	s.mu.RUnlock()

	if dataStore == nil {
		return store.ErrUnavailable
	}

	return dataStore.SetLimit(ctx, limitBytes)
}

func (s *Service) SetClockAnchor(ctx context.Context, anchored bool, offsetMs int64) error {
	s.mu.RLock()

	dataStore := s.store

	s.mu.RUnlock()

	if dataStore == nil {
		return store.ErrUnavailable
	}

	return dataStore.SetClockAnchor(ctx, anchored, offsetMs)
}

func (s *Service) ManagementStatus(ctx context.Context) (ManagementStatus, error) {
	s.mu.RLock()

	dataStore := s.store
	pluginIDs := make([]string, 0, len(s.plugins))

	for pluginID := range s.plugins {
		pluginIDs = append(pluginIDs, pluginID)
	}

	s.mu.RUnlock()

	if dataStore == nil {
		return ManagementStatus{}, store.ErrUnavailable
	}

	status, err := dataStore.Status(ctx)
	if err != nil {
		return ManagementStatus{}, err
	}

	slices.Sort(pluginIDs)

	usage := make([]PluginUsage, 0, len(pluginIDs))

	for _, pluginID := range pluginIDs {
		pluginStatus, statusErr := dataStore.PluginStatus(ctx, pluginID)

		if errors.Is(statusErr, store.ErrUnknownSeries) {
			continue
		}

		if statusErr != nil {
			return ManagementStatus{}, statusErr
		}

		usage = append(usage, PluginUsage{
			PluginID:  pluginID,
			UsedBytes: pluginStatus.UsedBytes,
			Dropped: DroppedCounts{
				Samples:  pluginStatus.Dropped.Samples,
				Keys:     pluginStatus.Dropped.Keys,
				Events:   pluginStatus.Dropped.Events,
				Unplaced: pluginStatus.Dropped.Unplaced,
			},
			HasHistory: s.hasAnySeries(pluginID),
		})
	}

	return ManagementStatus{Status: status, Plugins: usage}, nil
}

type ManagementStatus struct {
	Status  store.Status  `json:"-"`
	Plugins []PluginUsage `json:"plugins"`
}

type PluginUsage struct {
	PluginID   string        `json:"pluginId"`
	UsedBytes  int64         `json:"usedBytes"`
	Dropped    DroppedCounts `json:"dropped"`
	HasHistory bool          `json:"hasHistory"`
}

type DroppedCounts struct {
	Samples  uint64 `json:"samples"`
	Keys     uint64 `json:"keys"`
	Events   uint64 `json:"events"`
	Unplaced uint64 `json:"unplaced"`
}

func (s *Service) Store() DataStore {
	s.mu.RLock()

	defer s.mu.RUnlock()

	return s.store
}

func (s *Service) Declarations() []store.SeriesDeclaration {
	s.mu.RLock()

	defer s.mu.RUnlock()

	return s.allDeclarations()
}

func (s *Service) CanWrite(pluginID string) bool {
	s.mu.RLock()

	defer s.mu.RUnlock()

	state, exists := s.plugins[pluginID]
	_, deletePending := s.pendingPluginDeletes[pluginID]

	// A plugin installed again before its old history is gone writes nothing yet: the delete would remove the new rows.
	return exists && state.enabled && s.background && len(state.active) > 0 && !deletePending
}

func (s *Service) HasPlugin(pluginID string) bool {
	s.mu.RLock()

	defer s.mu.RUnlock()

	_, exists := s.plugins[pluginID]

	return exists
}

func (s *Service) HasActiveSeries(pluginID, seriesID string) bool {
	s.mu.RLock()

	defer s.mu.RUnlock()

	state := s.plugins[pluginID]

	return hasSeries(state.active, seriesID)
}

func (s *Service) FindSeries(pluginID, seriesID string) (manifest.HistorySeries, bool) {
	s.mu.RLock()

	defer s.mu.RUnlock()

	state := s.plugins[pluginID]

	for _, series := range state.active {
		if series.ID == seriesID {
			return series, true
		}
	}

	for _, series := range state.retired {
		if series.ID == seriesID {
			return series, true
		}
	}

	return manifest.HistorySeries{}, false
}

func (s *Service) AllowRequest(pluginID string) bool {
	s.mu.Lock()

	defer s.mu.Unlock()

	now := s.now()
	oneSecondAgo := now.Add(-time.Second)
	recent := s.requestTimes[pluginID][:0]

	for _, accepted := range s.requestTimes[pluginID] {
		if accepted.After(oneSecondAgo) {
			recent = append(recent, accepted)
		}
	}

	if len(recent) >= 10 {
		s.requestTimes[pluginID] = recent

		return false
	}

	s.requestTimes[pluginID] = append(recent, now)

	return true
}

func (s *Service) AllowEvent(pluginID, eventSeries string) bool {
	s.mu.Lock()

	defer s.mu.Unlock()

	now := s.now()
	key := pluginID + "/" + eventSeries
	oneMinuteAgo := now.Add(-time.Minute)
	recentEvents := s.eventTimes[key][:0]

	for _, accepted := range s.eventTimes[key] {
		if accepted.After(oneMinuteAgo) {
			recentEvents = append(recentEvents, accepted)
		}
	}

	if len(recentEvents) >= 60 {
		s.eventTimes[key] = recentEvents

		return false
	}

	s.eventTimes[key] = append(recentEvents, now)

	return true
}

func (s *Service) hasAnySeries(pluginID string) bool {
	s.mu.RLock()

	defer s.mu.RUnlock()

	state := s.plugins[pluginID]

	return len(state.active)+len(state.retired) > 0
}

func (s *Service) allDeclarations() []store.SeriesDeclaration {
	declarations := make([]store.SeriesDeclaration, 0)
	pluginIDs := make([]string, 0, len(s.plugins))

	for pluginID := range s.plugins {
		pluginIDs = append(pluginIDs, pluginID)
	}

	slices.Sort(pluginIDs)

	for _, pluginID := range pluginIDs {
		state := s.plugins[pluginID]

		for _, series := range append(cloneSeries(state.active), state.retired...) {
			declarations = append(declarations, store.SeriesDeclaration{PluginID: pluginID, Series: series})
		}
	}

	return declarations
}

func (s *Service) reconcileSocket(pluginID string) error {
	s.socketMu.Lock()

	defer s.socketMu.Unlock()

	s.mu.Lock()

	state, exists := s.plugins[pluginID]
	want := exists && state.enabled && len(state.active) > 0
	current := s.sockets[pluginID]

	if (want && current != nil) || (!want && current == nil) {
		s.mu.Unlock()

		return nil
	}

	if current != nil {
		delete(s.sockets, pluginID)
	}

	s.mu.Unlock()

	if current != nil {
		if err := current.Close(); err != nil {
			s.logger.Warn("history socket close failed", "plugin", pluginID, "error", err)
		}
	}

	if !want {
		return nil
	}

	path := filepath.Join(s.socketRoot, pluginID, "history.sock")
	mux := http.NewServeMux()

	NewPluginHandler(s, pluginID, s.logger).RegisterSocket(mux)

	server := newSocketServer(path, mux)

	if err := server.Start(); err != nil {
		return fmt.Errorf("start history socket for %s: %w", pluginID, err)
	}

	s.mu.Lock()

	state, exists = s.plugins[pluginID]
	want = exists && state.enabled && len(state.active) > 0

	if want && s.sockets[pluginID] == nil {
		s.sockets[pluginID] = server

		s.mu.Unlock()

		return nil
	}

	s.mu.Unlock()

	if err := server.Close(); err != nil {
		s.logger.Warn("history socket close failed", "plugin", pluginID, "error", err)
	}

	return nil
}

func (s *Service) Close() error {
	s.retryCancel()
	<-s.retryDone
	s.socketMu.Lock()

	defer s.socketMu.Unlock()

	s.mu.Lock()

	servers := make([]*socketServer, 0, len(s.sockets))

	for _, server := range s.sockets {
		servers = append(servers, server)
	}

	s.sockets = make(map[string]*socketServer)
	dataStore := s.store
	s.store = nil

	s.mu.Unlock()

	var closeErr error

	for _, server := range servers {
		closeErr = errors.Join(closeErr, server.Close())
	}

	if dataStore != nil {
		closeErr = errors.Join(closeErr, dataStoreClose(context.Background(), dataStore))
	}

	return closeErr
}

func dataStoreClose(ctx context.Context, dataStore DataStore) error {
	closer, ok := dataStore.(interface{ Close(context.Context) error })

	if !ok {
		return nil
	}

	return closer.Close(ctx)
}

func cloneSeries(series []manifest.HistorySeries) []manifest.HistorySeries {
	cloned := make([]manifest.HistorySeries, len(series))

	for index, entry := range series {
		cloned[index] = entry
		cloned[index].Fields = slices.Clone(entry.Fields)
		cloned[index].Types = slices.Clone(entry.Types)
	}

	return cloned
}

func appendUniqueSeries(destination []manifest.HistorySeries, series ...manifest.HistorySeries) []manifest.HistorySeries {
	for _, entry := range series {
		if hasSeries(destination, entry.ID) {
			continue
		}

		destination = append(destination, cloneSeries([]manifest.HistorySeries{entry})[0])
	}

	return destination
}

func sameHistorySeries(left, right []manifest.HistorySeries) bool {
	if len(left) != len(right) {
		return false
	}

	for index := range left {
		if left[index].ID != right[index].ID || left[index].Kind != right[index].Kind || left[index].Step != right[index].Step ||
			left[index].Keyed != right[index].Keyed || left[index].MaxKeys != right[index].MaxKeys ||
			!slices.Equal(left[index].Fields, right[index].Fields) || !slices.Equal(left[index].Types, right[index].Types) {
			return false
		}
	}

	return true
}

func hasSeries(series []manifest.HistorySeries, seriesID string) bool {
	for _, entry := range series {
		if entry.ID == seriesID {
			return true
		}
	}

	return false
}

func validID(value string) bool {
	return value != "" && value != "." && value != ".." && filepath.Base(value) == value && !strings.ContainsAny(value, `/\\`)
}

type socketServer struct {
	path     string
	handler  http.Handler
	listener net.Listener
	server   *http.Server
	done     chan struct{}
}

func newSocketServer(path string, handler http.Handler) *socketServer {
	return &socketServer{path: path, handler: handler, done: make(chan struct{})}
}

func (s *socketServer) Start() error {
	if s.path == "" || s.handler == nil {
		return errors.New("history socket path and handler are required")
	}

	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}

	if err := os.Chmod(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}

	if info, err := os.Lstat(s.path); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return fmt.Errorf("history socket path is not a socket")
		}

		if removeErr := os.Remove(s.path); removeErr != nil {
			return removeErr
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	listener, err := net.Listen("unix", s.path)
	if err != nil {
		return err
	}

	if err := os.Chmod(s.path, 0o600); err != nil {
		_ = listener.Close()
		_ = os.Remove(s.path)

		return err
	}

	s.listener = listener
	s.server = &http.Server{Handler: s.handler, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 2 * time.Minute}

	go func() {
		defer close(s.done)

		_ = s.server.Serve(listener)
	}()

	return nil
}

func (s *socketServer) Close() error {
	if s.server == nil {
		return nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	err := s.server.Shutdown(ctx)
	if err != nil {
		_ = s.listener.Close()
	}

	<-s.done

	removeErr := os.Remove(s.path)

	if errors.Is(removeErr, os.ErrNotExist) {
		removeErr = nil
	}

	return errors.Join(err, removeErr)
}
