// Package rcisession owns controller persistence and RAM-only extender sessions.
package rcisession

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	rci "mndw.local/rci"
	"mndw.local/rcisock"
	"mndwd/internal/devicemode"
	"mndwd/internal/rcisession/enumeration"
	"mndwd/internal/rcisession/establisher"
	"mndwd/internal/rcisession/model"
	"mndwd/internal/rcisession/proxy"
	"mndwd/internal/rcisession/sessionmanager"
	"mndwd/internal/target"
)

const DefaultMaxResponseBytes = model.MaxResponseBytes

type SessionTransition = sessionmanager.Transition

var (
	ErrControllerInvalid = errors.New("controller session invalid")
	ErrAuthModeMismatch  = errors.New("controller auth mode mismatch")

	// ErrNoStoredController means a recheck was asked for but no token is stored.
	ErrNoStoredController = errors.New("no stored controller token")
)

type Store interface {
	State() model.StoreState
	Snapshot() (model.Document, error)
	ReplaceController(model.TokenRecord) error
	DeleteController() error
}

type EnabledStore interface {
	PersistentRCIEnabled() (bool, bool)
	SetPersistentRCIEnabled(bool) error
}

type AuthModeSource interface {
	Mode() AuthMode
	Detect(context.Context) AuthMode
}

type Enumerator interface {
	List(context.Context) ([]enumeration.Member, error)
	Invalidate()
	Status() enumeration.CacheStatus
}

type ServiceConfig struct {
	Store            Store
	HTTPClient       *http.Client
	ProxyHTTPClient  *http.Client
	ControllerURL    string
	MaxResponseBytes int64
	OperationTimeout time.Duration
	EnumerationTTL   time.Duration
	Manager          *sessionmanager.Manager
	Enumerator       Enumerator
	EnabledStore     EnabledStore
	AuthModeSource   AuthModeSource
	// DeviceFacts says whether the device can be an MWS controller. Controller-only commands (show mws member,
	// mws member auth-url) are sent only when it can; nil sends them unconditionally (tests only).
	DeviceFacts *devicemode.Store
	Logger      *slog.Logger
	Now         func() time.Time
}

type Service struct {
	store            Store
	enumerator       Enumerator
	now              func() time.Time
	proxy            *proxy.Proxy
	onMutation       []*mutationObserver
	onSessionLost    []*mutationObserver
	onBeforeDiscard  []*discardObserver
	mu               sync.RWMutex
	controllerMu     sync.Mutex
	controllerURL    string
	allowInsecure    bool
	controllerClient *http.Client
	manager          *sessionmanager.Manager
	controllerEpoch  uint64
	enabledStore     EnabledStore
	authModeSource   AuthModeSource
	authModeNotified bool
	deviceFacts      *devicemode.Store
	logger           *slog.Logger
}

type mutationObserver struct {
	callback func()
}

type discardObserver struct {
	callback func(string)
}

type destinationCaptureKey struct{}

type destinationCapture struct {
	destination proxy.Destination
}

func NewService(cfg ServiceConfig) (*Service, error) {
	if cfg.Store == nil {
		return nil, errors.New("rcisession: Store is required")
	}

	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.DiscardHandler)
	}

	controllerURL := cfg.ControllerURL

	if controllerURL == "" {
		controllerURL = DefaultControllerURL
	}

	parsedControllerURL, err := ValidateControllerURLShape(controllerURL)
	if err != nil {
		return nil, fmt.Errorf("rcisession: controller URL: %w", err)
	}

	controllerURL = strings.TrimRight(parsedControllerURL.String(), "/")

	now := cfg.Now

	if now == nil {
		now = time.Now
	}

	manager := cfg.Manager

	if manager == nil {
		manager = sessionmanager.New(sessionmanager.Options{})
	}

	service := &Service{
		store:            cfg.Store,
		now:              now,
		controllerURL:    controllerURL,
		allowInsecure:    parsedControllerURL.Scheme == "http",
		controllerClient: cfg.HTTPClient,
		manager:          manager,
		enabledStore:     cfg.EnabledStore,
		authModeSource:   cfg.AuthModeSource,
		authModeNotified: cfg.AuthModeSource != nil && cfg.AuthModeSource.Mode() != AuthModeUnknown,
		deviceFacts:      cfg.DeviceFacts,
		logger:           cfg.Logger,
	}

	var proxyClient interface {
		Do(*http.Request) (*http.Response, error)
	}

	if cfg.ProxyHTTPClient != nil {
		proxyClient = cfg.ProxyHTTPClient
	} else if cfg.HTTPClient != nil {
		proxyClient = cfg.HTTPClient
	}

	service.proxy = proxy.New(service, proxyClient, cfg.MaxResponseBytes, cfg.OperationTimeout)

	enumerator := cfg.Enumerator

	if enumerator == nil {
		enumerator = enumeration.NewCache(enumeration.HTTPSource{
			Client:            cfg.HTTPClient,
			MaxResponseBytes:  cfg.MaxResponseBytes,
			CaptureController: service.CaptureController,
			CurrentEpoch:      service.ControllerEpoch,
			Logger:            cfg.Logger,
		}, cfg.EnumerationTTL, now)
	}

	service.enumerator = enumerator

	return service, nil
}

func (s *Service) Enumerator() Enumerator {
	return s.enumerator
}

func (s *Service) AuthMode() AuthMode {
	source := s.authModeSource

	if source == nil {
		return AuthModeToken
	}

	return source.Mode()
}

func (s *Service) DetectAuthMode(ctx context.Context) AuthMode {
	source := s.authModeSource

	if source == nil {
		return AuthModeToken
	}

	mode := source.Detect(ctx)
	shouldNotify := false

	if mode != AuthModeUnknown {
		s.controllerMu.Lock()

		if !s.authModeNotified {
			s.authModeNotified = true

			s.bumpControllerEpochLocked()

			shouldNotify = true
		}

		s.controllerMu.Unlock()
	}

	if shouldNotify {
		s.notifyMutation("auth-mode-detected")
	}

	return mode
}

func (s *Service) Enabled() bool {
	mode := s.AuthMode()

	if mode != AuthModeToken && mode != AuthModeNone {
		return false
	}

	if enabledStore := s.enabledStore; enabledStore != nil {
		enabled, set := enabledStore.PersistentRCIEnabled()

		if set {
			return enabled
		}
	}

	if mode == AuthModeNone {
		return false
	}

	document, err := s.store.Snapshot()

	return err == nil && document.Controller != nil && document.Controller.Token != ""
}

func (s *Service) SessionPresent() bool {
	switch s.AuthMode() {
	case AuthModeNone:
		return s.Enabled()
	case AuthModeToken:
		if !s.Enabled() {
			return false
		}

		document, err := s.store.Snapshot()

		return err == nil && document.Controller != nil && document.Controller.Token != ""
	default:
		return false
	}
}

func (s *Service) ControllerSupport() model.Support {
	switch s.AuthMode() {
	case AuthModeNone:
		if s.Enabled() {
			return model.SupportSupported
		}

		return model.SupportUnknown
	case AuthModeToken:
		document, err := s.store.Snapshot()
		if err != nil {
			return model.SupportUnknown
		}

		if document.Controller == nil {
			if s.Enabled() {
				return model.SupportNeedsToken
			}

			return model.SupportUnknown
		}

		if document.Controller.Token == "" && s.Enabled() {
			return model.SupportNeedsToken
		}

		return document.Controller.Support
	default:
		return model.SupportUnknown
	}
}

func (s *Service) SetTokenlessEnabled(ctx context.Context, tester ControllerTester, enabled bool) (ControllerVerdict, error) {
	if s.DetectAuthMode(ctx) != AuthModeNone {
		return ControllerUnreachable, ErrAuthModeMismatch
	}

	enabledStore := s.enabledStore

	if enabledStore == nil {
		return ControllerUnreachable, fmt.Errorf("persistent RCI enabled store unavailable")
	}

	verdict := ControllerValid

	if enabled {
		if tester == nil {
			return ControllerUnreachable, fmt.Errorf("controller tester unavailable")
		}

		var err error
		verdict, err = tester.Test(ctx, "")
		if err != nil || verdict != ControllerValid {
			return verdict, err
		}
	}

	if !enabled {
		s.notifyBeforeSessionDiscard("disabled")
	}

	s.controllerMu.Lock()

	if err := enabledStore.SetPersistentRCIEnabled(enabled); err != nil {
		s.controllerMu.Unlock()
		s.notifyMutation("tokenless-enable-failed")

		return ControllerUnreachable, err
	}

	s.bumpControllerEpochLocked()
	s.controllerMu.Unlock()

	if !enabled {
		if manager := s.SessionManager(); manager != nil {
			manager.DiscardAll()
		}

		if s.enumerator != nil {
			s.enumerator.Invalidate()
		}

		s.notifyMutation("tokenless-disabled")

		return verdict, nil
	}

	s.notifyMutation("tokenless-enabled")

	return verdict, nil
}

func (s *Service) SessionManager() *sessionmanager.Manager {
	return s.manager
}

// SubscribeMutations invokes observers synchronously, in subscription order,
// after releasing the service lock. Observers must not block; record a flag or
// use a non-blocking send. The returned function removes the observer.
func (s *Service) SubscribeMutations(observer func()) func() {
	if observer == nil {
		return func() {}
	}

	subscriber := &mutationObserver{callback: observer}

	s.mu.Lock()

	s.onMutation = append(s.onMutation, subscriber)

	s.mu.Unlock()

	var once sync.Once

	return func() {
		once.Do(func() {
			s.mu.Lock()

			for index, current := range s.onMutation {
				if current == subscriber {
					copy(s.onMutation[index:], s.onMutation[index+1:])

					s.onMutation[len(s.onMutation)-1] = nil
					s.onMutation = s.onMutation[:len(s.onMutation)-1]

					break
				}
			}

			s.mu.Unlock()
		})
	}
}

// SubscribeSessionLost invokes observers when a live extender session is retired. Observers must not block.
func (s *Service) SubscribeSessionLost(observer func()) func() {
	if observer == nil {
		return func() {}
	}

	subscriber := &mutationObserver{callback: observer}

	s.mu.Lock()

	s.onSessionLost = append(s.onSessionLost, subscriber)

	s.mu.Unlock()

	var once sync.Once

	return func() {
		once.Do(func() {
			s.mu.Lock()

			for index, current := range s.onSessionLost {
				if current == subscriber {
					copy(s.onSessionLost[index:], s.onSessionLost[index+1:])

					s.onSessionLost[len(s.onSessionLost)-1] = nil
					s.onSessionLost = s.onSessionLost[:len(s.onSessionLost)-1]

					break
				}
			}

			s.mu.Unlock()
		})
	}
}

// SubscribeBeforeSessionDiscard stops readers while their session clients still exist. Never invoke this hook from a
// reader request: observers may wait for DELETE to finish.
func (s *Service) SubscribeBeforeSessionDiscard(observer func(string)) func() {
	if observer == nil {
		return func() {}
	}

	subscriber := &discardObserver{callback: observer}

	s.mu.Lock()

	s.onBeforeDiscard = append(s.onBeforeDiscard, subscriber)

	s.mu.Unlock()

	var once sync.Once

	return func() {
		once.Do(func() {
			s.mu.Lock()

			for index, current := range s.onBeforeDiscard {
				if current == subscriber {
					copy(s.onBeforeDiscard[index:], s.onBeforeDiscard[index+1:])

					s.onBeforeDiscard[len(s.onBeforeDiscard)-1] = nil
					s.onBeforeDiscard = s.onBeforeDiscard[:len(s.onBeforeDiscard)-1]

					break
				}
			}

			s.mu.Unlock()
		})
	}
}

func (s *Service) notifyBeforeSessionDiscard(reason string) {
	s.mu.RLock()

	observers := append([]*discardObserver(nil), s.onBeforeDiscard...)

	s.mu.RUnlock()

	for _, observer := range observers {
		func() {
			defer func() {
				if recovered := recover(); recovered != nil {
					s.logger.Error("persistent RCI pre-discard observer panicked", "error", recovered)
				}
			}()

			observer.callback(reason)
		}()
	}
}

// SubscribeSessionTransitions invokes observers synchronously outside the session manager lock. Observers must not block.
func (s *Service) SubscribeSessionTransitions(observer func(SessionTransition)) func() {
	if observer == nil {
		return func() {}
	}

	return s.manager.SubscribeTransitions(func(transition sessionmanager.Transition) {
		defer func() {
			if recovered := recover(); recovered != nil {
				s.logger.Error("persistent RCI session transition observer panicked", "error", recovered)
			}
		}()

		observer(transition)
	})
}

func (s *Service) invokeMutationObserver(observer *mutationObserver) {
	defer func() {
		if recovered := recover(); recovered != nil {
			s.logger.Error("persistent RCI session mutation observer panicked", "error", recovered)
		}
	}()

	observer.callback()
}

func (s *Service) notifySessionLost() {
	s.mu.RLock()

	observers := append([]*mutationObserver(nil), s.onSessionLost...)

	s.mu.RUnlock()

	for _, observer := range observers {
		func() {
			defer func() {
				if recovered := recover(); recovered != nil {
					s.logger.Error("persistent RCI session lost observer panicked", "error", recovered)
				}
			}()

			observer.callback()
		}()
	}
}

func (s *Service) Capability() (model.StoreState, model.Document) {
	state := s.store.State()
	document, err := s.store.Snapshot()
	if err != nil {
		return state, model.Document{}
	}

	return state, document
}

func (s *Service) Resolve(ctx context.Context, identity string) (proxy.Destination, error) {
	if err := ctx.Err(); err != nil {
		return proxy.Destination{}, err
	}

	if identity != "controller" {
		manager := s.SessionManager()

		if manager != nil && manager.HasMember(identity) {
			destination, err := manager.Resolve(identity)

			if capture, ok := ctx.Value(destinationCaptureKey{}).(*destinationCapture); ok {
				capture.destination = destination
			}

			return destination, err
		}

		return proxy.Destination{}, proxy.ErrNoSession
	}

	if identity == "controller" {
		snapshot, support, err := s.captureController()
		if err != nil {
			return proxy.Destination{}, err
		}

		if !s.SessionPresent() || support == model.SupportNeedsToken {
			return proxy.Destination{}, proxy.ErrNoSession
		}

		if support == model.SupportInvalid {
			return proxy.Destination{}, fmt.Errorf("%w: %w", proxy.ErrSessionInvalid, ErrControllerInvalid)
		}

		if support == model.SupportUnsupported {
			return proxy.Destination{}, proxy.ErrUnsupported
		}

		return proxy.Destination{Controller: true, BaseURL: snapshot.BaseURL, Token: snapshot.Token, Support: support, AllowInsecure: s.allowInsecure, ControllerEpoch: snapshot.Epoch}, nil
	}

	return proxy.Destination{}, proxy.ErrNoSession
}

func (s *Service) Do(ctx context.Context, request proxy.Request) (proxy.Response, error) {
	var capture *destinationCapture

	if request.Target != "controller" && target.Classify(request.Method, request.Path, request.Body) == target.AccessWrite && target.HasSystemReboot(request.Body) {
		capture = &destinationCapture{}
		ctx = context.WithValue(ctx, destinationCaptureKey{}, capture)
	}

	response, err := s.proxy.Do(ctx, request)

	if err != nil {
		return response, err
	}

	if capture != nil && response.Status >= http.StatusOK && response.Status < http.StatusMultipleChoices {
		manager := s.SessionManager()

		if manager != nil {
			manager.ExpectRestart(request.Target, capture.destination.Generation)
		}
	}

	return response, nil
}

// ControllerOnlyAllowed reports whether controller-only commands may be sent: the device runs in router mode and its
// firmware has the mws component. Unknown facts count as "no".
func (s *Service) ControllerOnlyAllowed() bool {
	return s.deviceFacts == nil || s.deviceFacts.Controller()
}

// DeviceFacts returns what is known about the device; ok is false when the service has no fact store.
func (s *Service) DeviceFacts() (devicemode.Facts, bool) {
	if s.deviceFacts == nil {
		return devicemode.Facts{}, false
	}

	return s.deviceFacts.Facts(), true
}

// LearnDeviceFacts reads the unknown device facts through the active controller session.
func (s *Service) LearnDeviceFacts(ctx context.Context) {
	if s.deviceFacts == nil || s.deviceFacts.Controller() {
		return
	}

	snapshot := s.CaptureController()

	if !snapshot.Active || snapshot.BaseURL == "" {
		return
	}

	header := http.Header{}

	if snapshot.Token != "" {
		header.Set("X-Ndma-Tkn", snapshot.Token)
	}

	client := s.controllerClient

	s.deviceFacts.Learn(ctx, "controller", func(ctx context.Context, path string) ([]byte, error) {
		return devicemode.Fetch(ctx, client, snapshot.BaseURL, path, header)
	})
}

// LearnDeviceFactsWithCookie reads the unknown device facts with the operator's session cookie.
func (s *Service) LearnDeviceFactsWithCookie(ctx context.Context, cookie string) {
	if s.deviceFacts != nil {
		s.deviceFacts.LearnWithCookie(ctx, cookie)
	}
}

// ErrDeviceFactsNotKnown is the Targets error while device facts are undecided.
var ErrDeviceFactsNotKnown = proxy.ErrDeviceFactsNotKnown

// Targets lists the extenders plugins may address. A device that cannot be an MWS controller has none, and is never
// asked: show mws member is a controller-only command. While that is not known yet, Targets answers
// ErrDeviceFactsNotKnown without asking the device.
func (s *Service) Targets(ctx context.Context) ([]rcisock.Target, error) {
	if !s.ControllerOnlyAllowed() {
		if facts, _ := s.DeviceFacts(); facts.Undecided() {
			return nil, ErrDeviceFactsNotKnown
		}

		return []rcisock.Target{}, nil
	}

	members, err := s.enumerator.List(ctx)
	if err != nil {
		return nil, err
	}

	result := make([]rcisock.Target, 0, len(members))

	for _, member := range members {
		result = append(result, rcisock.Target{
			Identity:        member.Identity,
			Name:            member.Name,
			MAC:             member.MAC,
			Firmware:        member.Firmware,
			SessionEligible: sessionmanager.MemberEligible(member),
		})
	}

	return result, nil
}

func (s *Service) notifyMutation(reason string) {
	s.logger.Info("persistent RCI session mutation", "reason", reason)

	s.mu.RLock()

	observers := append([]*mutationObserver(nil), s.onMutation...)

	s.mu.RUnlock()

	for _, observer := range observers {
		s.invokeMutationObserver(observer)
	}
}

func (s *Service) InvalidateController(capturedEpoch uint64) {
	mode := s.AuthMode()

	s.controllerMu.Lock()

	if capturedEpoch != s.controllerEpoch {
		s.controllerMu.Unlock()

		return
	}

	s.bumpControllerEpochLocked()

	if mode != AuthModeNone {
		document, err := s.store.Snapshot()
		if err == nil && document.Controller != nil && document.Controller.Support != model.SupportInvalid {
			record := *document.Controller
			record.Support = model.SupportInvalid
			_ = s.store.ReplaceController(record)
		}
	}

	s.controllerMu.Unlock()

	if s.enumerator != nil {
		s.enumerator.Invalidate()
	}

	if manager := s.SessionManager(); manager != nil {
		manager.DiscardAll()
	}

	s.notifyMutation("controller-token-invalidated")
}

func (s *Service) ControllerEpoch() uint64 {
	s.controllerMu.Lock()

	defer s.controllerMu.Unlock()

	return s.controllerEpoch
}

// CaptureController snapshots controller trust inputs for one request. The
// token and epoch are read together so late results can be fenced.
func (s *Service) CaptureController() enumeration.ControllerSnapshot {
	snapshot, support, err := s.captureController()
	if err != nil || !snapshot.Active || support != model.SupportSupported {
		return enumeration.ControllerSnapshot{}
	}

	return snapshot
}

func (s *Service) captureController() (enumeration.ControllerSnapshot, model.Support, error) {
	mode := s.AuthMode()

	s.controllerMu.Lock()

	defer s.controllerMu.Unlock()

	snapshot := enumeration.ControllerSnapshot{BaseURL: s.controllerURL, Epoch: s.controllerEpoch}

	switch mode {
	case AuthModeNone:
		support := model.SupportUnknown

		if s.persistentRCIEnabledLocked(false) {
			support = model.SupportSupported
			snapshot.Active = true
		}

		return snapshot, support, nil
	case AuthModeToken:
		document, err := s.store.Snapshot()
		if err != nil {
			return enumeration.ControllerSnapshot{}, model.SupportUnknown, err
		}

		if document.Controller == nil {
			if s.persistentRCIEnabledLocked(false) {
				return snapshot, model.SupportNeedsToken, nil
			}

			return snapshot, model.SupportUnknown, nil
		}

		snapshot.Token = document.Controller.Token
		enabled := s.persistentRCIEnabledLocked(snapshot.Token != "")
		snapshot.Active = enabled && snapshot.Token != "" && document.Controller.Support == model.SupportSupported

		return snapshot, document.Controller.Support, nil
	default:
		return snapshot, model.SupportUnknown, nil
	}
}

func (s *Service) persistentRCIEnabledLocked(defaultEnabled bool) bool {
	if s.enabledStore == nil {
		return defaultEnabled
	}

	enabled, set := s.enabledStore.PersistentRCIEnabled()

	if set {
		return enabled
	}

	return defaultEnabled
}

// AuthURL mints one controller-mediated extender relay URL. Returned errors
// are intentionally coarse except for the typed HTTP status used for epoch
// invalidation.
func (s *Service) AuthURL(ctx context.Context, identity string) (string, uint64, error) {
	snapshot := s.CaptureController()

	if !s.ControllerOnlyAllowed() {
		return "", snapshot.Epoch, fmt.Errorf("controller auth-url unavailable: the device cannot be an MWS controller")
	}

	if !snapshot.Active || snapshot.BaseURL == "" {
		return "", snapshot.Epoch, fmt.Errorf("controller auth-url unavailable")
	}

	controllerClient := s.controllerClient

	options := []rci.HTTPOption{rci.WithMaxResponseBytes(DefaultMaxResponseBytes)}

	if snapshot.Token != "" {
		options = append(options, rci.WithHeader("X-Ndma-Tkn", func() string { return snapshot.Token }))
	}

	if controllerClient != nil {
		options = append(options, rci.WithHTTPClient(controllerClient))
	}

	transport, err := rci.NewHTTPTransport(snapshot.BaseURL, options...)
	if err != nil {
		return "", snapshot.Epoch, fmt.Errorf("controller auth-url unavailable")
	}

	client, err := rci.New(transport)
	if err != nil {
		return "", snapshot.Epoch, fmt.Errorf("controller auth-url unavailable")
	}

	values, _, err := client.ExecuteRaw(ctx, rci.Q("mws.member.auth-url", map[string]string{"member": identity}))
	if err != nil {
		var httpErr *rci.HTTPError

		if errors.As(err, &httpErr) && (httpErr.StatusCode == http.StatusUnauthorized || httpErr.StatusCode == http.StatusForbidden) {
			return "", snapshot.Epoch, httpErr
		}

		if errors.Is(err, rci.ErrInvalidResponse) || errors.Is(err, rci.ErrResponseTooLarge) {
			return "", snapshot.Epoch, establisher.AuthURLResponseError{}
		}

		return "", snapshot.Epoch, fmt.Errorf("controller auth-url unavailable")
	}

	if len(values) == 0 || values[0] == nil {
		return "", snapshot.Epoch, establisher.AuthURLResponseError{}
	}

	rawURL, err := establisher.ParseAuthURLResponse(values[0])
	if err != nil {
		return "", snapshot.Epoch, establisher.AuthURLResponseError{}
	}

	if s.ControllerEpoch() != snapshot.Epoch {
		return "", snapshot.Epoch, establisher.StaleControllerResultError{}
	}

	return rawURL, snapshot.Epoch, nil
}
