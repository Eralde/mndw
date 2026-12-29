package mwsevents

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/events"
	"mndwd/internal/rcisession/proxy"
)

const (
	ExtenderLogReadInterval   = 10 * time.Second
	ExtenderLogBackfillLimit  = 100
	ExtenderLogRequestTimeout = 5 * time.Second
)

type ReaderTickerFactory func(time.Duration) (<-chan time.Time, func())
type ReaderWaitFunc func(context.Context, time.Duration) bool

type ReaderConfig struct {
	Context       context.Context
	Do            events.DoFunc
	Publisher     events.Publisher
	Normalizer    *events.Normalizer
	Logger        *slog.Logger
	Location      *time.Location
	Now           func() time.Time
	OnRead        func(LogReadSignal)
	OnUnreachable func(LogReadSignal)
	OnBackhaul    func(BackhaulSignal)
	TickerFactory ReaderTickerFactory
	Wait          ReaderWaitFunc
}

type Readers struct {
	mu      sync.Mutex
	cfg     ReaderConfig
	ctx     context.Context
	readers map[string]*readerSession
	all     map[*readerSession]struct{}
	closed  bool
}

type readerSession struct {
	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}
	delay  time.Duration
	member SessionSignal
	labels *events.PortLabelReader
}

func NewReaders(cfg ReaderConfig) *Readers {
	if cfg.Context == nil {
		cfg.Context = context.Background()
	}

	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.DiscardHandler)
	}

	if cfg.Location == nil {
		cfg.Location = time.Local
	}

	if cfg.Now == nil {
		cfg.Now = time.Now
	}

	if cfg.Normalizer == nil {
		cfg.Normalizer = events.NewNormalizer(nil, nil)
	}

	if cfg.Wait == nil {
		cfg.Wait = waitForReaderStart
	}

	if cfg.TickerFactory == nil {
		cfg.TickerFactory = func(interval time.Duration) (<-chan time.Time, func()) {
			ticker := time.NewTicker(interval)

			return ticker.C, ticker.Stop
		}
	}

	return &Readers{
		cfg:     cfg,
		ctx:     cfg.Context,
		readers: make(map[string]*readerSession),
		all:     make(map[*readerSession]struct{}),
	}
}

func (r *Readers) SessionUp(member SessionSignal) {
	if member.CID == "" {
		return
	}

	r.mu.Lock()

	defer r.mu.Unlock()

	if r.closed || r.readers[member.CID] != nil {
		return
	}

	count := len(r.readers)
	delay := time.Duration(0)

	if count > 0 {
		delay = ExtenderLogReadInterval * time.Duration(count) / time.Duration(count+1)
	}

	ctx, cancel := context.WithCancel(r.ctx)
	reader := &readerSession{
		ctx: ctx, cancel: cancel, done: make(chan struct{}), delay: delay, member: member,
		labels: events.NewPortLabelReader(r.cfg.Do, member.CID),
	}
	previous := make([]*readerSession, 0)

	for active := range r.all {
		if active.member.CID == member.CID {
			previous = append(previous, active)
		}
	}

	r.readers[member.CID] = reader

	r.all[reader] = struct{}{}

	go r.run(reader, previous)
}

func (r *Readers) SessionDown(cid string) {
	r.mu.Lock()

	reader := r.readers[cid]

	if reader != nil {
		delete(r.readers, cid)
	}

	r.mu.Unlock()

	if reader == nil {
		return
	}

	reader.cancel()
}

func (r *Readers) ApplySession(signal SessionSignal) {
	if signal.To == "live" {
		r.SessionUp(signal)

		return
	}

	if signal.From == "live" {
		r.SessionDown(signal.CID)
	}
}

// AccessPointLookup returns the live session's interface reader, or nil.
func (r *Readers) AccessPointLookup(cid string) AccessPointLookup {
	r.mu.Lock()

	defer r.mu.Unlock()

	if reader := r.readers[cid]; reader != nil {
		return reader.labels
	}

	return nil
}

func (r *Readers) Close() {
	r.mu.Lock()

	r.closed = true
	readers := make([]*readerSession, 0, len(r.all))

	for reader := range r.all {
		readers = append(readers, reader)

		reader.cancel()
	}

	r.mu.Unlock()

	for _, reader := range readers {
		<-reader.done
	}
}

func (r *Readers) run(reader *readerSession, previous []*readerSession) {
	defer r.finish(reader)

	for _, active := range previous {
		select {
		case <-reader.ctx.Done():
			return
		case <-active.done:
		}
	}

	if !r.cfg.Wait(reader.ctx, reader.delay) {
		return
	}

	labels := reader.labels
	_ = labels.Refresh(reader.ctx, r.cfg.Now())

	if reader.ctx.Err() != nil {
		return
	}

	logger := r.cfg.Logger.With("cid", reader.member.CID)
	parser := events.NewLogParser(r.cfg.Normalizer, r.cfg.Location, events.ExtenderLogExtractors(), logger)

	parser.SetPortLabelReader(labels)

	source := events.NewRCILogProcess(r.cfg.Do, events.RCILogProcessOptions{
		Target: reader.member.CID,
		Path:   "rci/show/log",
	})
	publisher := readerEventPublisher{
		publisher:  r.cfg.Publisher,
		member:     reader.member,
		onBackhaul: r.cfg.OnBackhaul,
		logger:     logger,
	}

	consecutiveFailures := 0
	unreachableReported := false
	onRead := func(result events.LogReadResult) {
		if errors.Is(result.Err, context.Canceled) && reader.ctx.Err() != nil {
			return
		}

		signal := LogReadSignal{
			Epoch:     reader.member.Epoch,
			CID:       reader.member.CID,
			At:        result.At,
			HighestID: result.HighestID,
			Reset:     result.Reset,
			Err:       result.Err,
		}

		if isNetworkFailure(result.Err) {
			consecutiveFailures++

			if consecutiveFailures >= 2 && !unreachableReported {
				unreachableReported = true

				if r.cfg.OnUnreachable != nil {
					r.cfg.OnUnreachable(signal)
				}
			}
		} else {
			consecutiveFailures = 0
			unreachableReported = false
		}

		if r.cfg.OnRead != nil {
			r.cfg.OnRead(signal)
		}
	}

	var ticker <-chan time.Time
	var stopTicker func()

	ticker, stopTicker = r.cfg.TickerFactory(ExtenderLogReadInterval)

	poller := events.NewLogPoller(events.LogPollerConfig{
		Source:     source,
		Parser:     parser,
		Publisher:  publisher,
		Ticker:     ticker,
		StopTicker: stopTicker,
		OnRead:     onRead,
		ReaderOptions: events.LogReaderOptions{
			SilentReset:      true,
			BackfillLimit:    ExtenderLogBackfillLimit,
			RequestTimeout:   ExtenderLogRequestTimeout,
			TimeWindowBefore: 20 * time.Second,
			TimeWindowAfter:  5 * time.Second,
			GapLogLevel:      slog.LevelDebug,
			Extractors:       events.ExtenderLogExtractors(),
		},
		Logger: logger,
	})

	poller.Run(reader.ctx)
}

func (r *Readers) finish(reader *readerSession) {
	reader.cancel()
	close(reader.done)

	r.mu.Lock()
	delete(r.all, reader)

	if r.readers[reader.member.CID] == reader {
		delete(r.readers, reader.member.CID)
	}

	r.mu.Unlock()
}

func waitForReaderStart(ctx context.Context, delay time.Duration) bool {
	if delay <= 0 {
		return ctx.Err() == nil
	}

	timer := time.NewTimer(delay)

	defer timer.Stop()

	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return ctx.Err() == nil
	}
}

// Extender requests use KeenDNS, so transport failure or timeout may reflect node reachability; HTTP 5xx also counts as a failed read.
func isNetworkFailure(err error) bool {
	if err == nil {
		return false
	}

	if errors.Is(err, proxy.ErrTargetUnreachable) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}

	if status, ok := events.LogProcessHTTPStatus(err); ok {
		return status >= http.StatusInternalServerError
	}

	return false
}

type readerEventPublisher struct {
	publisher  events.Publisher
	member     SessionSignal
	onBackhaul func(BackhaulSignal)
	logger     *slog.Logger
}

func (p readerEventPublisher) Publish(event events.Event) {
	switch event.Topic {
	case contractEvents.TopicMWSExtenderConnected:
		p.publishBackhaul(event, true)

		return
	case contractEvents.TopicMWSExtenderDisconnected:
		p.publishBackhaul(event, false)

		return
	case contractEvents.TopicPortLinkUp:
		var payload contractEvents.PortLinkUpPayload

		if err := json.Unmarshal(event.Payload, &payload); err != nil {
			p.logger.Warn("invalid extender port event", "error", err)

			return
		}

		payload.Node, payload.NodeName = readerIdentity(p.member)

		p.publishWithPayload(event, payload)

		return
	case contractEvents.TopicPortLinkDown:
		var payload contractEvents.PortLinkDownPayload

		if err := json.Unmarshal(event.Payload, &payload); err != nil {
			p.logger.Warn("invalid extender port event", "error", err)

			return
		}

		payload.Node, payload.NodeName = readerIdentity(p.member)

		p.publishWithPayload(event, payload)
	}
}

func (p readerEventPublisher) publishBackhaul(event events.Event, connected bool) {
	if p.onBackhaul == nil {
		return
	}

	var payload contractEvents.MWSExtenderConnectedPayload

	if !connected {
		var disconnected contractEvents.MWSExtenderDisconnectedPayload

		if err := json.Unmarshal(event.Payload, &disconnected); err != nil {
			p.logger.Warn("invalid extender backhaul event", "error", err)

			return
		}

		payload = contractEvents.MWSExtenderConnectedPayload{MAC: disconnected.MAC, Link: disconnected.Link, Iface: disconnected.Iface, Band: disconnected.Band}
	} else if err := json.Unmarshal(event.Payload, &payload); err != nil {
		p.logger.Warn("invalid extender backhaul event", "error", err)

		return
	}

	p.onBackhaul(BackhaulSignal{
		Epoch:     p.member.Epoch,
		MAC:       payload.MAC,
		Iface:     stringValue(payload.Iface),
		Band:      payload.Band,
		Connected: connected,
		At:        time.UnixMilli(event.Ts),
	})
}

func (p readerEventPublisher) publishWithPayload(event events.Event, payload any) {
	if p.publisher == nil {
		return
	}

	encoded, err := json.Marshal(payload)
	if err != nil {
		p.logger.Warn("encode extender event payload", "error", err)

		return
	}

	event.Payload = encoded

	p.publisher.Publish(event)
}

func readerIdentity(member SessionSignal) (*string, *string) {
	cid := member.CID

	if member.Name == "" {
		return &cid, nil
	}

	name := member.Name

	return &cid, &name
}

func stringValue(value *string) string {
	if value == nil {
		return ""
	}

	return *value
}
