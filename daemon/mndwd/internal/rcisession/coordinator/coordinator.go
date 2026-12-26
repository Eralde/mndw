// Package coordinator keeps the persistent-RCI session subsystem converged:
// it reconciles per-plugin sockets with the encrypted credential state,
// enumerates and establishes member sessions, heartbeats them, and publishes the
// activation snapshot that gates persistent-RCI plugins.
package coordinator

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"mndwd/internal/rcisession"
	"mndwd/internal/rcisession/enumeration"
	"mndwd/internal/rcisession/establisher"
	"mndwd/internal/rcisession/heartbeat"
	"mndwd/internal/rcisession/sessionmanager"
	rcisessionsocket "mndwd/internal/rcisession/socket"
	"mndwd/internal/rcisession/status"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// DefaultHeartbeatInterval applies when Config.HeartbeatInterval is zero.
const DefaultHeartbeatInterval = 60 * time.Second

// DefaultReconnectInterval applies when Config.ReconnectInterval is zero.
const DefaultReconnectInterval = 10 * time.Second

// DefaultReconnectWindow applies when Config.ReconnectWindow is zero.
const DefaultReconnectWindow = 5 * time.Minute

const (
	listDeadline     = 20 * time.Second
	establishTimeout = 15 * time.Second
	establishWorkers = 4
	heartbeatWorkers = 16
)

// Config wires a Coordinator. The caller builds Service and Reconciler because
// the session HTTP handler and proxy share them.
type Config struct {
	Registry          *registry.Registry
	Store             *state.Store
	RuntimeRoot       string
	Service           *rcisession.Service
	Establisher       establisher.Establisher
	Heartbeat         heartbeat.Probe
	Reconciler        *rcisessionsocket.Reconciler
	HeartbeatInterval time.Duration
	ReconnectInterval time.Duration
	ReconnectWindow   time.Duration
	Logger            *slog.Logger
	Parent            context.Context
	ActivationPoke    func()
}

type sessionEstablisher interface {
	Establish(context.Context, enumeration.Member) (establisher.EstablishResult, error)
}

// Coordinator owns the persistent-RCI socket bindings and their reconciliation
// with the encrypted credential state.
type Coordinator struct {
	registry            *registry.Registry
	store               *state.Store
	runtimeRoot         string
	service             *rcisession.Service
	unsubscribeMutation func()
	unsubscribeLost     func()
	enumerator          rcisession.Enumerator
	manager             *sessionmanager.Manager
	establisher         sessionEstablisher
	heartbeat           heartbeat.Probe
	lifetime            context.Context
	cancel              context.CancelFunc
	tickDone            chan struct{}
	poke                chan struct{}
	enumerationRequest  chan struct{}
	activeCancel        context.CancelFunc
	establishSem        chan struct{}
	heartbeatEvery      time.Duration
	reconnectEvery      time.Duration
	reconnectWindow     time.Duration
	reconciler          *rcisessionsocket.Reconciler
	logger              *slog.Logger
	activation          atomic.Pointer[activationSnapshot]
	activationPoke      func()
	mu                  sync.Mutex
	establishmentWG     sync.WaitGroup
}

// New builds a Coordinator whose lifetime is cancelled by Close or its parent.
func New(cfg Config) *Coordinator {
	interval := cfg.HeartbeatInterval

	if interval <= 0 {
		interval = DefaultHeartbeatInterval
	}

	reconnectInterval := cfg.ReconnectInterval

	if reconnectInterval <= 0 {
		reconnectInterval = DefaultReconnectInterval
	}

	reconnectWindow := cfg.ReconnectWindow

	if reconnectWindow <= 0 {
		reconnectWindow = DefaultReconnectWindow
	}

	parent := cfg.Parent

	if parent == nil {
		parent = context.Background()
	}

	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.DiscardHandler)
	}

	lifetime, cancel := context.WithCancel(parent)

	var enumerator rcisession.Enumerator
	var manager *sessionmanager.Manager

	if cfg.Service != nil {
		enumerator = cfg.Service.Enumerator()
		manager = cfg.Service.SessionManager()
	}

	coordinator := &Coordinator{
		registry:           cfg.Registry,
		store:              cfg.Store,
		runtimeRoot:        cfg.RuntimeRoot,
		service:            cfg.Service,
		enumerator:         enumerator,
		manager:            manager,
		establisher:        &cfg.Establisher,
		heartbeat:          cfg.Heartbeat,
		lifetime:           lifetime,
		cancel:             cancel,
		poke:               make(chan struct{}, 1),
		enumerationRequest: make(chan struct{}, 1),
		establishSem:       make(chan struct{}, establishWorkers),
		heartbeatEvery:     interval,
		reconnectEvery:     reconnectInterval,
		reconnectWindow:    reconnectWindow,
		reconciler:         cfg.Reconciler,
		logger:             cfg.Logger,
		activationPoke:     cfg.ActivationPoke,
	}

	if cfg.Service != nil {
		coordinator.unsubscribeMutation = cfg.Service.SubscribeMutations(coordinator.onServiceMutation)
		coordinator.unsubscribeLost = cfg.Service.SubscribeSessionLost(coordinator.Poke)
	}

	return coordinator
}

// Service returns the session service this coordinator reconciles against.
func (c *Coordinator) Service() *rcisession.Service {
	return c.service
}

// Start launches the reconcile loop and requests an immediate tick. Call it once.
func (c *Coordinator) Start() {
	c.tickDone = make(chan struct{})

	if c.service != nil && c.reconciler != nil {
		c.reconcileSockets(false)
	}

	go c.loop()

	c.Poke()
}

func (c *Coordinator) onServiceMutation() {
	c.ReconcileSockets()
	c.Poke()
}

func (c *Coordinator) loop() {
	defer close(c.tickDone)

	ticker := time.NewTicker(c.heartbeatEvery)

	defer ticker.Stop()

	reconnectTimer := time.NewTimer(c.reconnectEvery)

	defer reconnectTimer.Stop()

	for {
		select {
		case <-c.lifetime.Done():
			return
		case <-ticker.C:
			c.tick()
		case <-c.poke:
			if c.enumerator != nil {
				c.enumerator.Invalidate()
			}

			c.tick()
		case <-c.enumerationRequest:
			c.enumerationTick()
		case <-reconnectTimer.C:
			c.reconnectTick()
			reconnectTimer.Reset(c.reconnectEvery)
		}
	}
}

func (c *Coordinator) Poke() {
	if c == nil || c.enumerator == nil {
		return
	}

	c.mu.Lock()

	if c.activeCancel != nil {
		c.activeCancel()
	}

	select {
	case c.poke <- struct{}{}:
	default:
	}

	c.mu.Unlock()
}

// RequestEnumeration schedules one serialized member-list read without starting a heartbeat pass.
func (c *Coordinator) RequestEnumeration() {
	if c == nil || c.enumerator == nil {
		return
	}

	select {
	case c.enumerationRequest <- struct{}{}:
	default:
	}
}

func (c *Coordinator) tick() {
	tickContext, cancel := context.WithCancel(c.lifetime)

	if c.service != nil && c.service.AuthMode() == rcisession.AuthModeUnknown {
		c.service.DetectAuthMode(tickContext)
	}

	c.mu.Lock()

	c.activeCancel = cancel

	c.mu.Unlock()
	c.reconcileSessions(tickContext)
	cancel()
	c.mu.Lock()

	c.activeCancel = nil

	c.mu.Unlock()
}

func (c *Coordinator) reconcileSessions(ctx context.Context) {
	c.reconcileMembers(ctx)
	c.heartbeatSessions(ctx)
}

func (c *Coordinator) reconnectTick() {
	if c.manager == nil || c.enumerator == nil || !c.manager.ReconnectDue(c.reconnectWindow) {
		return
	}

	ctx, cancel := context.WithCancel(c.lifetime)

	defer cancel()

	c.enumerator.Invalidate()
	c.reconcileMembers(ctx)
}

func (c *Coordinator) enumerationTick() {
	if c.service == nil || c.manager == nil || c.enumerator == nil {
		return
	}

	ctx, cancel := context.WithCancel(c.lifetime)

	defer cancel()

	c.enumerator.Invalidate()
	c.reconcileMembers(ctx)
}

func (c *Coordinator) reconcileMembers(ctx context.Context) {
	controller := c.service.CaptureController()

	if controller.Active {
		// show mws member is a controller-only command: learn the device facts first, and enumerate only on a router
		// whose firmware has the mws component.
		c.service.LearnDeviceFacts(ctx)
	}

	if controller.Active && c.service.ControllerOnlyAllowed() {
		listContext, cancel := context.WithTimeout(ctx, listDeadline)
		members, err := c.enumerator.List(listContext)

		cancel()

		if err == nil && ctx.Err() == nil && c.service.ControllerEpoch() == controller.Epoch {
			c.manager.ApplyEnumeration(members)
			c.startEstablishments(ctx, members)
		} else if err != nil {
			var controllerError enumeration.ControllerHTTPError

			if errors.As(err, &controllerError) {
				c.service.InvalidateController(controllerError.Epoch)
			}
		}
	}

}

func (c *Coordinator) heartbeatSessions(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}

	targets := c.manager.LiveHeartbeatTargets()

	heartbeat.RunBounded(ctx, targets, heartbeatWorkers, c.heartbeat, func(target heartbeat.Target, result heartbeat.Result) {
		c.commitHeartbeatResult(ctx, target, result)
	})

	for _, target := range targets {
		c.manager.CancelHeartbeat(target.Identity, target.Generation)
	}
}

func (c *Coordinator) commitHeartbeatResult(ctx context.Context, target heartbeat.Target, result heartbeat.Result) {
	if ctx.Err() != nil {
		c.manager.CancelHeartbeat(target.Identity, target.Generation)

		return
	}

	c.manager.CommitHeartbeat(target.Identity, target.Generation, result)

	if result.Unauthorized {
		c.Poke()
	}
}

func (c *Coordinator) startEstablishments(parent context.Context, members []enumeration.Member) {
	tickEpoch := c.manager.Epoch()

	for _, member := range members {
		if parent.Err() != nil {
			return
		}

		establishContext, generation, ok := c.manager.BeginEstablishment(member.Identity, tickEpoch)

		if !ok {
			continue
		}

		c.establishmentWG.Add(1)

		go func(member enumeration.Member, establishContext context.Context, generation uint64) {
			defer c.establishmentWG.Done()

			select {
			case c.establishSem <- struct{}{}:
			case <-establishContext.Done():
				return
			case <-c.lifetime.Done():
				return
			}

			defer func() { <-c.establishSem }()

			boundedContext, cancel := context.WithTimeout(establishContext, establishTimeout)
			result, err := c.establisher.Establish(boundedContext, member)

			cancel()

			if err == nil {
				c.manager.CommitEstablishment(member.Identity, generation, sessionmanager.Candidate{BaseURL: result.BaseURL, Jar: result.Jar, Client: result.Client})

				return
			}

			var establishError establisher.EstablishError

			if errors.As(err, &establishError) && establishError.Kind == "stale" {
				return
			}

			if errors.As(err, &establishError) && establishError.Kind == "unauthorized" {
				c.service.InvalidateController(establishError.Epoch)

				return
			}

			c.manager.FailEstablishment(member.Identity, generation, establishmentCategory(err), false)
		}(member, establishContext, generation)
	}
}

func establishmentCategory(err error) status.Category {
	var establishError establisher.EstablishError

	if errors.As(err, &establishError) {
		switch establishError.Kind {
		case "validation":
			return status.Validation
		case "malformed-response":
			return status.MalformedResponse
		case "redemption-failed":
			return status.RedemptionFailed
		case "controller-unavailable":
			return status.ControllerUnavailable
		}
	}

	return status.Transient
}

func (c *Coordinator) Close() {
	if c.unsubscribeMutation != nil {
		c.unsubscribeMutation()
	}

	if c.unsubscribeLost != nil {
		c.unsubscribeLost()
	}

	if c.cancel != nil {
		c.cancel()
	}

	if c.manager != nil {
		c.manager.DiscardAll()
	}

	if c.tickDone != nil {
		<-c.tickDone
	}

	c.establishmentWG.Wait()
	c.mu.Lock()

	if c.reconciler != nil {
		c.reconciler.Close()
	}

	c.mu.Unlock()
}
