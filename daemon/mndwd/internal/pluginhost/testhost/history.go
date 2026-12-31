package testhost

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/pluginhost/services"
	historyapi "mndwd/internal/telemetry/history/api"
	"mndwd/internal/telemetry/history/store"
)

// History uses the daemon's history API and store for test-backend calls.
type History struct {
	services.HistoryService
	service *historyapi.Service
	dir     string
}

// NewHistory starts one daemon history socket for the test host's virtual clock.
func NewHistory(_ string, series []manifest.HistorySeries, now func() time.Time) (*History, error) {
	if now == nil {
		now = time.Now
	}

	dir, err := os.MkdirTemp("", "mh")
	if err != nil {
		return nil, err
	}

	service := historyapi.NewService(filepath.Join(dir, "s"), true, nil)

	service.SetNow(now)

	cleanup := func(err error) (*History, error) {
		return nil, errors.Join(err, service.Close(), os.RemoveAll(dir))
	}

	ctx := context.Background()

	const socketPluginID = "p"
	if configureErr := service.ConfigurePlugin(ctx, socketPluginID, series, true); configureErr != nil {
		return cleanup(configureErr)
	}

	dataStore, err := store.Open(store.Config{
		Dir: filepath.Join(dir, "d"), BootID: [16]byte{1}, BootNowMs: func() int64 { return now().UnixMilli() },
		Series: service.Declarations(),
	})
	if err != nil {
		return cleanup(err)
	}

	if err := service.SetStore(ctx, dataStore); err != nil {
		_ = dataStore.Close(ctx)

		return cleanup(err)
	}

	if err := service.SetClockAnchor(ctx, true, 0); err != nil {
		return cleanup(err)
	}

	client := services.NewHistory(services.HistoryConfig{
		SocketPath: filepath.Join(dir, "s", socketPluginID, "history.sock"),
	})

	return &History{HistoryService: client, service: service, dir: dir}, nil
}

// Close stops the daemon service, closes its store, and removes its temporary files.
func (history *History) Close() error {
	return errors.Join(history.HistoryService.Close(), history.service.Close(), os.RemoveAll(history.dir))
}
