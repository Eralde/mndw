package clientlinks

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"mndwd/internal/rcisession/proxy"
)

const (
	// ReadInterval is the pace of the device read; cables have no event, so this is how a plug shows up.
	ReadInterval = 5 * time.Minute
	// ReadTimeout bounds one read; the proxy has its own limit, this keeps a stuck session from blocking the loop.
	ReadTimeout = 30 * time.Second
)

// earliestPlausibleTime: a device without a synchronized clock reports a date near 1970. Recording or pruning then
// would stamp entries with a time that the later correct date puts far beyond the retention.
var earliestPlausibleTime = time.Date(2024, time.January, 1, 0, 0, 0, 0, time.UTC)

// deviceListBody is the batched form: the plain GET of `show device-list` answers in the hotspot shape without
// `mws`, so extender placement would be lost.
var deviceListBody = []byte(`[{"show":{"device-list":{}}}]`)

// DoFunc sends one request through the controller session proxy.
type DoFunc func(context.Context, proxy.Request) (proxy.Response, error)

// PollerConfig wires a Poller. Ticker, Wake, Now and ReadTimeout exist so tests drive the loop without waiting.
type PollerConfig struct {
	Store *Store
	Do    DoFunc
	// Active says the extra features are on: a controller session exists. Nothing is read or recorded while false.
	Active     func() bool
	Ticker     <-chan time.Time
	StopTicker func()
	// Wake fires when the session may have changed (mutation observer); a read follows when Active turned true.
	Wake        <-chan struct{}
	Now         func() time.Time
	ReadTimeout time.Duration
	Logger      *slog.Logger
}

// Poller keeps the Store current with a batched read of the device list every ReadInterval. It holds no event bus
// subscription: the bus has few slots and browser tabs use them.
type Poller struct {
	cfg    PollerConfig
	active bool
}

// NewPoller fills the defaults of cfg.
func NewPoller(cfg PollerConfig) *Poller {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}

	if cfg.ReadTimeout <= 0 {
		cfg.ReadTimeout = ReadTimeout
	}

	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.DiscardHandler)
	}

	return &Poller{cfg: cfg}
}

// Run blocks until ctx ends, then writes any pending change.
func (p *Poller) Run(ctx context.Context) {
	defer func() {
		if p.cfg.StopTicker != nil {
			p.cfg.StopTicker()
		}

		p.flush(true)
	}()

	p.refresh(ctx)

	for {
		select {
		case <-ctx.Done():
			return
		case <-p.cfg.Ticker:
			p.refresh(ctx)
		case <-p.cfg.Wake:
			if p.isActive() != p.active {
				p.refresh(ctx)
			}
		}
	}
}

// refresh runs one cycle: notice the session going away or coming back, read, prune, flush.
func (p *Poller) refresh(ctx context.Context) {
	active := p.isActive()
	wasActive := p.active
	p.active = active

	if !active {
		if wasActive {
			p.flush(true)
		}

		return
	}

	now := p.cfg.Now()

	if !clockPlausible(now) {
		return
	}

	if err := p.read(ctx, now); err != nil {
		p.cfg.Logger.Warn("client link read failed", "error", err)

		return
	}

	p.cfg.Store.Prune(now)
	p.cfg.Store.MarkRead(now)
	p.flush(false)
}

func (p *Poller) read(ctx context.Context, now time.Time) error {
	readCtx, cancel := context.WithTimeout(ctx, p.cfg.ReadTimeout)

	defer cancel()

	response, err := p.cfg.Do(readCtx, proxy.Request{
		Target: "controller",
		Method: http.MethodPost,
		Path:   "rci/",
		Body:   deviceListBody,
	})
	if err != nil {
		return err
	}

	if response.Status < http.StatusOK || response.Status >= http.StatusMultipleChoices {
		return fmt.Errorf("device list request failed with status %d", response.Status)
	}

	observations, err := ParseDeviceList(response.Body)
	if err != nil {
		return err
	}

	for _, observation := range observations {
		p.cfg.Store.Observe(observation.MAC, observation.Link, now)
	}

	return nil
}

func (p *Poller) flush(force bool) {
	if err := p.cfg.Store.Flush(p.cfg.Now(), force); err != nil {
		p.cfg.Logger.Warn("client link memory write failed", "error", err)
	}
}

func (p *Poller) isActive() bool {
	return p.cfg.Active != nil && p.cfg.Active()
}

func clockPlausible(at time.Time) bool {
	return at.After(earliestPlausibleTime)
}
