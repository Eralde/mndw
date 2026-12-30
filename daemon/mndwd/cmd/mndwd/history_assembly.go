package main

import (
	"context"
	"log/slog"
	"net/http"
	"path/filepath"
	"sync"
	"time"

	"mndwd/internal/registry"
	"mndwd/internal/state"
	"mndwd/internal/telemetry/history/api"
	"mndwd/internal/telemetry/history/store"
	"mndwd/internal/telemetry/system"
)

const historyOpenRetry = time.Minute

// noClockReason is what a call of the history API is told when the computer has no boot clock to read. An author
// does not know the word "boot clock"; the log has the exact error.
const noClockReason = "history is not available on this computer: it needs Linux (the log of mndwd has the reason)"

// newHistoryClock is the boot clock of this computer. A test replaces it to reach the branch of a computer that has
// none.
var newHistoryClock = system.NewOSClock

type historyAssembly struct {
	service    *api.Service
	anchor     *historyAnchorState
	openCancel context.CancelFunc
	openDone   <-chan struct{}
}

type historyAnchorState struct {
	mu      sync.Mutex
	done    bool
	pending bool
	wg      sync.WaitGroup
}

func (h historyAssembly) publishView(view system.View) {
	if h.service == nil || h.anchor == nil || !view.Anchored {
		return
	}

	h.anchor.mu.Lock()

	if h.anchor.done || h.anchor.pending {
		h.anchor.mu.Unlock()

		return
	}

	h.anchor.pending = true

	h.anchor.wg.Add(1)
	h.anchor.mu.Unlock()

	go func(offsetMs int64) {
		defer h.anchor.wg.Done()

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		err := h.service.SetClockAnchor(ctx, true, offsetMs)

		cancel()

		h.anchor.mu.Lock()

		h.anchor.pending = false

		if err == nil {
			h.anchor.done = true
		}

		h.anchor.mu.Unlock()
	}(view.ClockOffsetMs)
}

func (h historyAssembly) Close() error {
	if h.openCancel != nil {
		h.openCancel()
		<-h.openDone
	}

	if h.anchor != nil {
		h.anchor.wg.Wait()
	}

	if h.service == nil {
		return nil
	}

	return h.service.Close()
}

func assembleHistory(core daemonCore, accessMux *http.ServeMux) historyAssembly {
	clock, err := newHistoryClock()
	// Without a clock the store never opens, but the routes and sockets stay: a plugin's page and backend then get
	// "unavailable" with the reason, not "not found", which tells the author to fix a manifest that is fine.
	noClock := err != nil

	if noClock {
		core.logger.Error("history clock unavailable", "error", err)
	}

	service := api.NewService(core.cfg.PluginRuntimeRoot, core.store.Snapshot().Settings.BackgroundTelemetry, core.logger)

	if noClock {
		service.SetUnavailableReason(noClockReason)
	}

	if err := service.SetRetiredSeriesFile(filepath.Join(core.cfg.RRDDir, "history-retired.json")); err != nil {
		core.logger.Error("history retired declarations unavailable", "error", err)
	}

	if err := service.SetPendingDeletesFile(filepath.Join(core.cfg.RRDDir, "history-pending-deletes.json")); err != nil {
		core.logger.Error("pending history deletes unavailable", "error", err)
	}

	openCtx, openCancel := context.WithCancel(core.lifetime)
	openDone := make(chan struct{})
	registration := historyAssembly{service: service, anchor: &historyAnchorState{}, openCancel: openCancel, openDone: openDone}

	for _, plugin := range historyPlugins(core.reg, core.store.Snapshot()) {
		if len(plugin.Manifest.History.Series) == 0 {
			continue
		}

		if err := service.ConfigurePlugin(context.Background(), plugin.Name, plugin.Manifest.History.Series,
			plugin.Approval == state.ApprovalApproved && plugin.Enabled && !plugin.RemovalPending); err != nil {
			core.logger.Error("history plugin setup failed", "plugin", plugin.Name, "error", err)
		}
	}

	service.RegisterBrowser(accessMux, core.logger)

	if noClock {
		// No goroutine will report the open as done, and Close waits for it.
		openCancel()
		close(openDone)

		return registration
	}

	go func() {
		defer close(openDone)

		openHistoryWithRetry(openCtx, core.cfg.RRDDir, clock, service, core.store.Snapshot().Settings.HistoryLimitBytes, core.logger)
	}()

	return registration
}

func openHistoryWithRetry(
	ctx context.Context,
	rrdDir string,
	clock system.Clock,
	service *api.Service,
	limitBytes int64,
	logger *slog.Logger,
) {
	reading, err := clock.Read()
	clockReady := err == nil

	if err != nil {
		logger.Error("history clock read failed; retrying", "error", err)
	}

	lastBootMs := reading.BootMs
	lastReadAt := time.Now()
	bootNow := func() int64 {
		nextReading, readErr := clock.Read()

		if readErr == nil {
			lastBootMs = nextReading.BootMs
			lastReadAt = time.Now()

			return lastBootMs
		}

		return lastBootMs + time.Since(lastReadAt).Milliseconds()
	}

	for ctx.Err() == nil {
		if !clockReady {
			timer := time.NewTimer(historyOpenRetry)

			select {
			case <-ctx.Done():
				timer.Stop()

				return
			case <-timer.C:
			}

			reading, err = clock.Read()
			if err != nil {
				logger.Error("history clock read failed; retrying", "error", err)

				continue
			}

			clockReady = true
			lastBootMs = reading.BootMs
			lastReadAt = time.Now()
		}

		config := store.Config{
			Dir:        rrdDir,
			BootID:     clock.BootID(),
			BootNowMs:  bootNow,
			Series:     service.Declarations(),
			LimitBytes: limitBytes,
		}
		dataStore, openErr := store.Open(config)

		if openErr == nil {
			openErr = service.SetStore(ctx, dataStore)

			if openErr == nil {
				logger.Info("history store opened")

				return
			}

			_ = dataStore.Close(context.Background())
		}

		logger.Error("history store open failed; retrying", "error", openErr)

		timer := time.NewTimer(historyOpenRetry)

		select {
		case <-ctx.Done():
			timer.Stop()

			return
		case <-timer.C:
		}
	}
}

func historyPlugins(reg *registry.Registry, snapshot *state.State) []*registry.Plugin {
	plugins := make(map[string]*registry.Plugin)

	if snapshot != nil {
		for pluginID := range snapshot.Plugins {
			if plugin, exists := reg.Resolve(pluginID); exists {
				plugins[pluginID] = plugin
			}
		}
	}

	builtins, err := reg.ListBuiltins()
	if err == nil {
		for _, plugin := range builtins {
			if _, exists := plugins[plugin.Name]; !exists {
				plugins[plugin.Name] = plugin
			}
		}
	}

	result := make([]*registry.Plugin, 0, len(plugins))

	for _, plugin := range plugins {
		result = append(result, plugin)
	}

	return result
}
