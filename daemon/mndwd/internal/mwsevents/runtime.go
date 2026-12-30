package mwsevents

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"mndwd/internal/events"
	"mndwd/internal/mwsmembers"
)

type RuntimeConfig struct {
	Do                 events.DoFunc
	Publisher          events.Publisher
	Normalizer         *events.Normalizer
	Logger             *slog.Logger
	Now                func() time.Time
	TickerFactory      func(time.Duration) (<-chan time.Time, func())
	RequestEnumeration func()
	OnClientHealth     func(string, time.Time)
	SessionSnapshot    func() []SessionSignal
	MembersSnapshot    func(uint64) []Member
}

type ControllerState struct {
	Active     bool
	FeaturesOn bool
	MWSAllowed bool
	Epoch      uint64
	Mutation   bool
}

// Runtime owns MWS event readers, their tracker queue, and their shutdown.
type Runtime struct {
	mu                    sync.Mutex
	inputMu               sync.RWMutex
	cfg                   RuntimeConfig
	tracker               *Tracker
	queue                 *TrackerQueue
	apMap                 *APMap
	readers               *Readers
	controllerUp          bool
	featuresOn            bool
	mwsAllowed            bool
	stateKnown            bool
	pollerReady           bool
	acceptLogs            bool
	acceptSessions        bool
	acceptAnySessionEpoch bool
	inputEpoch            uint64
	closed                bool
	epoch                 uint64
	location              *time.Location
	controllerLabels      *events.PortLabelReader
	preparedDiscard       string
	preparedSessions      []SessionSignal
	preparedController    ControllerState
	ctx                   context.Context
	cancel                context.CancelFunc
	tickerDone            chan struct{}
	clientCancel          context.CancelFunc
	clientDone            chan struct{}
	closeDone             chan struct{}
}

func NewRuntime(config RuntimeConfig) *Runtime {
	if config.Logger == nil {
		config.Logger = slog.New(slog.DiscardHandler)
	}

	if config.Now == nil {
		config.Now = time.Now
	}

	if config.Normalizer == nil {
		config.Normalizer = events.NewNormalizer(nil, nil)
	}

	runtime := &Runtime{cfg: config, tracker: NewTracker(TrackerConfig{Now: config.Now}), apMap: NewAPMap(), closeDone: make(chan struct{})}
	runtime.queue = NewTrackerQueue(TrackerQueueConfig{
		Tracker: runtime.tracker,
		Publish: runtime.publish,
		RequestEnumeration: func() {
			runtime.mu.Lock()

			active := runtime.runningLocked() && !runtime.closed

			runtime.mu.Unlock()

			if active && runtime.cfg.RequestEnumeration != nil {
				runtime.cfg.RequestEnumeration()
			}
		},
		OnSession: runtime.applySession,
		OnMembers: runtime.setMembers,
		Logger:    config.Logger,
		Now:       config.Now,
	})

	return runtime
}

func (r *Runtime) Start(ctx context.Context) {
	r.mu.Lock()

	if r.closed || r.cancel != nil {
		r.mu.Unlock()

		return
	}

	r.ctx, r.cancel = context.WithCancel(ctx)
	r.tickerDone = make(chan struct{})
	child := r.ctx
	done := r.tickerDone
	tickerFactory := r.cfg.TickerFactory

	r.mu.Unlock()

	go func() {
		defer close(done)

		var ticker <-chan time.Time
		var stopTicker func()

		if tickerFactory == nil {
			t := time.NewTicker(time.Second)
			ticker = t.C
			stopTicker = t.Stop
		} else {
			ticker, stopTicker = tickerFactory(time.Second)
		}

		defer stopTicker()

		for {
			select {
			case <-child.Done():
				return
			case <-ticker:
				r.queue.Tick()
			}
		}
	}()
}

func (r *Runtime) ControllerUp(epoch uint64, location *time.Location, labels *events.PortLabelReader) {
	r.mu.Lock()

	if r.closed {
		r.mu.Unlock()

		return
	}

	r.location = location
	r.controllerLabels = labels
	r.pollerReady = true

	r.mu.Unlock()

	r.UpdateController(ControllerState{Active: true, FeaturesOn: true, MWSAllowed: true, Epoch: epoch, Mutation: true})
}

func (r *Runtime) UpdateController(state ControllerState) bool {
	r.mu.Lock()

	defer r.mu.Unlock()

	if r.closed {
		return false
	}

	changed := !r.stateKnown || r.controllerUp != state.Active || r.featuresOn != state.FeaturesOn ||
		r.mwsAllowed != state.MWSAllowed || r.epoch != state.Epoch
	prepared := r.preparedDiscard

	if prepared != "" && !state.Mutation && state.Active == r.preparedController.Active &&
		state.FeaturesOn == r.preparedController.FeaturesOn && state.MWSAllowed == r.preparedController.MWSAllowed &&
		state.Epoch == r.preparedController.Epoch {
		return false
	}

	if !changed && prepared == "" {
		return false
	}

	wasRunning := r.runningLocked()
	epochChanged := r.stateKnown && r.epoch != state.Epoch
	willRun := state.Active && state.FeaturesOn && state.MWSAllowed

	if wasRunning && (!willRun || epochChanged) {
		r.stopProducersLocked()
	}

	if epochChanged {
		r.pollerReady = false

		r.apMap.SetControllerAccessPoints(nil)

		if prepared != "disabled" && prepared != "controller-deleted" {
			r.queue.Reset()
		}
	}

	r.controllerUp = state.Active
	r.featuresOn = state.FeaturesOn
	r.mwsAllowed = state.MWSAllowed
	r.epoch = state.Epoch
	r.stateKnown = true

	r.inputMu.Lock()

	r.inputEpoch = state.Epoch
	r.acceptAnySessionEpoch = false

	r.inputMu.Unlock()

	if prepared != "" && willRun {
		r.queue.CancelDisable()
	}

	if !willRun {
		r.inputMu.Lock()

		r.acceptLogs = false
		r.acceptSessions = false
		r.acceptAnySessionEpoch = false

		r.inputMu.Unlock()
		r.apMap.SetControllerAccessPoints(nil)

		if prepared == "disabled" || prepared == "controller-deleted" {
			r.queue.Disable(r.preparedSessions)
		} else if wasRunning || epochChanged {
			r.queue.Reset()
		}

		r.preparedDiscard = ""
		r.preparedSessions = nil

		return changed
	}

	if willRun && r.pollerReady && (!wasRunning || prepared != "" || epochChanged) {
		r.startProducersLocked(false)
	}

	r.preparedDiscard = ""
	r.preparedSessions = nil

	return changed
}

// ControllerLogReady updates controller log metadata from the poller goroutine and starts eligible MWS readers.
func (r *Runtime) ControllerLogReady(location *time.Location, labels *events.PortLabelReader) {
	r.mu.Lock()

	defer r.mu.Unlock()

	if r.closed || r.preparedDiscard != "" {
		return
	}

	if location == nil {
		location = time.UTC
	}

	r.location = location
	r.controllerLabels = labels
	r.pollerReady = true

	if r.runningLocked() || !r.controllerUp || !r.featuresOn || !r.mwsAllowed {
		return
	}

	r.startProducersLocked(false)
}

func (r *Runtime) runningLocked() bool {
	return r.controllerUp && r.featuresOn && r.mwsAllowed && r.readers != nil
}

func (r *Runtime) startProducersLocked(reset bool) {
	r.inputMu.Lock()

	r.acceptLogs = true
	r.acceptSessions = true
	r.inputEpoch = r.epoch
	r.acceptAnySessionEpoch = false

	if reset {
		r.queue.Reset()
	}

	if r.cfg.MembersSnapshot != nil {
		members := r.cfg.MembersSnapshot(r.epoch)

		if members != nil {
			r.queue.Members(MembersSignal{Epoch: r.epoch, At: r.cfg.Now(), Members: members})
		}
	}

	if r.cfg.SessionSnapshot != nil {
		for _, session := range r.cfg.SessionSnapshot() {
			if session.To == "live" {
				r.queue.Session(session)
			}
		}
	}

	r.apMap.SetControllerAccessPoints(r.controllerLabels)

	r.readers = r.newReadersLocked()

	r.startClientLogLocked()
	r.inputMu.Unlock()
}

func (r *Runtime) stopProducersLocked() {
	r.inputMu.Lock()

	r.acceptLogs = false
	r.acceptSessions = false
	r.acceptAnySessionEpoch = false

	r.inputMu.Unlock()

	r.stopReadersLocked()
	r.stopClientLogLocked()
	r.apMap.SetControllerAccessPoints(nil)
}

func (r *Runtime) ControllerDown() {
	r.mu.Lock()

	epoch := r.epoch

	r.mu.Unlock()
	r.UpdateController(ControllerState{Epoch: epoch})
}

// PrepareSessionDiscard stops readers while their session clients still exist.
func (r *Runtime) PrepareSessionDiscard(reason string) {
	r.mu.Lock()

	if r.closed {
		r.mu.Unlock()

		return
	}

	r.preparedDiscard = reason
	r.preparedSessions = nil
	r.preparedController = ControllerState{
		Active: r.controllerUp, FeaturesOn: r.featuresOn, MWSAllowed: r.mwsAllowed, Epoch: r.epoch,
	}

	r.inputMu.Lock()

	r.acceptLogs = false
	r.acceptSessions = true
	r.acceptAnySessionEpoch = true

	r.inputMu.Unlock()

	if reason == "disabled" || reason == "controller-deleted" {
		r.queue.BeginDisable()

		if r.cfg.SessionSnapshot != nil {
			for _, session := range r.cfg.SessionSnapshot() {
				if session.To == "live" {
					r.preparedSessions = append(r.preparedSessions, session)
				}
			}
		}
	}

	readers := r.readers
	r.readers = nil
	clientCancel := r.clientCancel
	clientDone := r.clientDone
	r.clientCancel = nil

	r.mu.Unlock()

	if readers != nil {
		readers.Close()
	}

	if clientCancel != nil {
		r.stopClientLog(clientCancel, clientDone)
	}

	r.apMap.SetControllerAccessPoints(nil)
}

func (r *Runtime) Session(signal SessionSignal) bool {
	r.inputMu.RLock()

	defer r.inputMu.RUnlock()

	if !r.acceptSessions || !r.acceptAnySessionEpoch && signal.Epoch != r.inputEpoch {
		return false
	}

	return r.queue.Session(signal)
}

func (r *Runtime) Members(signal MembersSignal) bool {
	r.inputMu.RLock()

	defer r.inputMu.RUnlock()

	if !r.acceptLogs || signal.Epoch != r.inputEpoch {
		return false
	}

	return r.queue.Members(signal)
}

func (r *Runtime) Backhaul(signal BackhaulSignal) bool {
	r.inputMu.RLock()

	defer r.inputMu.RUnlock()

	if !r.acceptLogs || signal.Epoch != r.inputEpoch {
		return false
	}

	return r.queue.Backhaul(signal)
}

func (r *Runtime) LogRead(signal LogReadSignal) bool {
	r.inputMu.RLock()

	defer r.inputMu.RUnlock()

	if !r.acceptLogs || signal.Epoch != r.inputEpoch {
		return false
	}

	return r.queue.LogRead(signal)
}

func (r *Runtime) Close() {
	r.mu.Lock()

	if r.closed {
		done := r.closeDone

		r.mu.Unlock()
		<-done

		return
	}

	r.closed = true
	r.controllerUp = false
	r.featuresOn = false
	r.mwsAllowed = false

	r.inputMu.Lock()

	r.acceptLogs = false
	r.acceptSessions = false

	r.inputMu.Unlock()

	if r.cancel != nil {
		r.cancel()
	}

	readers := r.readers
	r.readers = nil
	clientCancel := r.clientCancel
	clientDone := r.clientDone
	r.clientCancel = nil

	r.mu.Unlock()

	if r.tickerDone != nil {
		<-r.tickerDone
	}

	r.queue.Close()

	if readers != nil {
		readers.Close()
	}

	if clientCancel != nil {
		r.stopClientLog(clientCancel, clientDone)
	}

	r.apMap.SetControllerAccessPoints(nil)
	close(r.closeDone)
}

func (r *Runtime) newReadersLocked() *Readers {
	return NewReaders(ReaderConfig{
		Context:    r.ctx,
		Do:         r.cfg.Do,
		Publisher:  r.cfg.Publisher,
		Normalizer: r.cfg.Normalizer,
		Logger:     r.cfg.Logger,
		Location:   r.location,
		Now:        r.cfg.Now,
		OnRead: func(signal LogReadSignal) {
			r.LogRead(signal)
		},
		OnBackhaul: func(signal BackhaulSignal) {
			r.Backhaul(signal)
		},
	})
}

func (r *Runtime) applySession(signal SessionSignal) {
	r.mu.Lock()

	defer r.mu.Unlock()

	if !r.runningLocked() || r.closed || r.preparedDiscard != "" || r.readers == nil {
		return
	}

	r.readers.ApplySession(signal)

	if signal.To == "live" {
		r.apMap.SetNodeAccessPoints(signal.CID, r.readers.AccessPointLookup(signal.CID))
	} else if signal.From == "live" {
		r.apMap.SetNodeAccessPoints(signal.CID, nil)
	}
}

func (r *Runtime) setMembers(members []Member) {
	r.mu.Lock()

	defer r.mu.Unlock()

	if r.closed || r.preparedDiscard != "" {
		return
	}

	r.apMap.SetMembers(toAPMembers(members))
}

func (r *Runtime) startClientLogLocked() {
	if r.ctx == nil || r.cfg.Do == nil || r.cfg.Publisher == nil {
		return
	}

	ctx, cancel := context.WithCancel(r.ctx)
	r.clientCancel = cancel
	r.clientDone = make(chan struct{})
	done := r.clientDone
	location := r.location

	go func() {
		defer close(done)

		RunClientLog(ctx, ClientLogConfig{
			Do:         r.cfg.Do,
			Publisher:  r.cfg.Publisher,
			Normalizer: r.cfg.Normalizer,
			APMap:      r.apMap,
			Location:   location,
			Logger:     r.cfg.Logger,
			Now:        r.cfg.Now,
			OnHealth:   r.cfg.OnClientHealth,
		})
	}()
}

func (r *Runtime) stopReadersLocked() {
	if r.readers == nil {
		return
	}

	r.readers.Close()

	r.readers = nil
}

func (r *Runtime) stopClientLogLocked() {
	if r.clientCancel == nil {
		return
	}

	r.stopClientLog(r.clientCancel, r.clientDone)

	r.clientCancel = nil
	r.clientDone = nil
}

func (r *Runtime) stopClientLog(cancel context.CancelFunc, done <-chan struct{}) {
	cancel()
	<-done

	if r.cfg.OnClientHealth != nil {
		r.cfg.OnClientHealth(ClientLogFailed, r.cfg.Now())
	}
}

func (r *Runtime) publish(event TrackerEvent) {
	if r.cfg.Publisher == nil {
		return
	}

	normalized, err := r.cfg.Normalizer.NormalizeInternalAt(event.Topic, event.Payload, event.At)
	if err != nil {
		r.cfg.Logger.Warn("MWS event publish failed", "topic", event.Topic, "error", err)

		return
	}

	r.cfg.Publisher.Publish(normalized)
}

func toAPMembers(members []Member) []mwsmembers.Member {
	result := make([]mwsmembers.Member, 0, len(members))

	for _, member := range members {
		result = append(result, mwsmembers.Member{CID: member.CID, MAC: member.MAC, Name: member.Name})
	}

	return result
}
