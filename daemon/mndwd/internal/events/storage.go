package events

import (
	"context"
	"log/slog"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

const (
	StorageLowThreshold  uint64 = 5 * 1024 * 1024
	StorageOKThreshold   uint64 = 10 * 1024 * 1024
	StorageCheckInterval        = 30 * time.Second
)

type StorageStatFunc func(path string) (availableBytes uint64, totalBytes uint64, err error)
type storageTicker interface {
	C() <-chan time.Time
	Stop()
}
type storageTickerFactory func(time.Duration) storageTicker

type StorageMonitor struct {
	path      string
	stat      StorageStatFunc
	ticker    storageTickerFactory
	publisher *InternalPublisher
	logger    *slog.Logger
	low       bool
	mu        chan struct{}
}

func NewStorageMonitor(path string, stat StorageStatFunc, publisher *InternalPublisher, logger *slog.Logger) *StorageMonitor {
	if path == "" {
		path = "/opt"
	}

	if stat == nil {
		stat = statAvailable
	}

	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	return &StorageMonitor{
		path:      path,
		stat:      stat,
		publisher: publisher,
		logger:    logger,
		mu:        make(chan struct{}, 1),
		ticker: func(interval time.Duration) storageTicker {
			return realStorageTicker{Ticker: time.NewTicker(interval)}
		},
	}
}

type realStorageTicker struct{ *time.Ticker }

func (t realStorageTicker) C() <-chan time.Time { return t.Ticker.C }

func (m *StorageMonitor) Check() {
	available, total, err := m.stat(m.path)
	if err != nil {
		m.logger.Warn("storage monitor statfs failed", "path", m.path, "error", err)

		return
	}

	m.mu <- struct{}{}

	defer func() { <-m.mu }()

	if available < StorageLowThreshold {
		if m.low {
			return
		}

		m.low = true

		if m.publisher != nil {
			if err := m.publisher.PublishStorageLow(contractEvents.StorageLowPayload{
				Path:           "/opt",
				AvailableBytes: int64(available),
				ThresholdBytes: int64(StorageLowThreshold),
				TotalBytes:     storageBytesPointer(total),
			}); err != nil {
				m.logger.Warn("storage.low publish failed", "error", err)
			}
		}

		return
	}

	if m.low && available > StorageOKThreshold {
		m.low = false

		if m.publisher != nil {
			if err := m.publisher.PublishStorageOK(contractEvents.StorageOkPayload{
				Path:           "/opt",
				AvailableBytes: int64(available),
				TotalBytes:     storageBytesPointer(total),
			}); err != nil {
				m.logger.Warn("storage.ok publish failed", "error", err)
			}
		}
	}
}

func storageBytesPointer(value uint64) *int64 {
	converted := int64(value)

	return &converted
}

func (m *StorageMonitor) Run(ctx context.Context) {
	m.Check()

	ticker := m.ticker(StorageCheckInterval)

	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C():
			m.Check()
		}
	}
}
