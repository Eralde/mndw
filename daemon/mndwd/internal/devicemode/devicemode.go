// Package devicemode learns whether the device can be the controller of a Wi-Fi System (MWS): it must run in router
// mode (RCI `show system mode`, field `active`) and its firmware must have the `mws` component (RCI `show version`,
// field `ndw.components`). Only then does mndwd send controller-only commands (`show mws member`, `mws member
// auth-url`) or start a plugin that declares the `mws-controller` capability.
//
// Both facts are read once and kept for the process lifetime: the active mode changes only after a reboot, which
// restarts mndwd, and so do the firmware components. While a fact is unknown it is read again, at most once per
// retry interval per source; an unknown fact blocks like a missing one.
//
// One read runs at a time, on the store's own context: a caller that asks while a read is running joins it, and a
// caller whose context ends (a browser abort, a coordinator poke) stops waiting while the read goes on.
package devicemode

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/manifest"
)

const (
	// PathMode is the RCI read of the device mode. A router answers
	// {"active": "router", "selected": "router", "supported": "router, extender", "hw_controlled": false, "hw_locked": false}.
	PathMode = "show/system/mode"
	// PathVersion is the RCI read of the firmware version; ndw.components is a comma-separated component list.
	PathVersion = "show/version"

	// DefaultRetryInterval bounds how often one source reads a fact that is still unknown.
	DefaultRetryInterval = 30 * time.Second
	// DefaultWait bounds how long LearnWithCookie, called from HTTP handlers, waits for a read.
	DefaultWait = 2 * time.Second

	maxAnswerBytes = 64 << 10
	readTimeout    = 5 * time.Second
	routerMode     = "router"
	mwsComponent   = "mws"
)

// ModeState is the device mode as far as MWS is concerned.
type ModeState string

const (
	ModeRouter  ModeState = "router"
	ModeOther   ModeState = "other"
	ModeUnknown ModeState = "unknown"
)

// ComponentState tells whether the firmware has the mws component.
type ComponentState string

const (
	ComponentPresent ComponentState = "present"
	ComponentMissing ComponentState = "missing"
	ComponentUnknown ComponentState = "unknown"
)

// Mode is the parsed `show system mode` answer. Only Active decides; Selected is the mode after the next reboot.
type Mode struct {
	State    ModeState `json:"state"`
	Active   string    `json:"active,omitempty"`
	Selected string    `json:"selected,omitempty"`
}

// Facts is what mndwd knows about the device.
type Facts struct {
	Mode         Mode
	MWSComponent ComponentState
}

// Controller reports whether the device can be an MWS controller: a router whose firmware has the mws component.
func (f Facts) Controller() bool {
	return f.Mode.State == ModeRouter && f.MWSComponent == ComponentPresent
}

// Undecided reports a device that may still turn out to be a controller: no part is known to be missing, but not
// every part is known yet.
func (f Facts) Undecided() bool {
	return f.Mode.State != ModeOther && f.MWSComponent != ComponentMissing && !f.Controller()
}

// Missing lists the prerequisites the device does not meet. A part known to be missing is named; device-mode stands
// for "not read yet" only when nothing known is missing. Empty when the device can be a controller.
func (f Facts) Missing() []backend.BlockerPrerequisite {
	missing := make([]backend.BlockerPrerequisite, 0, 2)

	if f.Mode.State == ModeOther {
		missing = append(missing, backend.BlockerPrerequisiteRouterMode)
	}

	if f.MWSComponent == ComponentMissing {
		missing = append(missing, backend.BlockerPrerequisiteMWSComponent)
	}

	if len(missing) == 0 && !f.Controller() {
		missing = append(missing, backend.BlockerPrerequisiteDeviceMode)
	}

	return missing
}

// ParseMode reads the `show system mode` answer. An answer without a non-empty string `active` is an error.
func ParseMode(body []byte) (Mode, error) {
	var answer struct {
		Active   *string `json:"active"`
		Selected *string `json:"selected"`
	}

	if err := json.Unmarshal(body, &answer); err != nil {
		return Mode{}, fmt.Errorf("show system mode: %w", err)
	}

	if answer.Active == nil || strings.TrimSpace(*answer.Active) == "" {
		return Mode{}, errors.New("show system mode: no active mode")
	}

	mode := Mode{State: ModeOther, Active: strings.TrimSpace(*answer.Active)}

	if answer.Selected != nil {
		mode.Selected = strings.TrimSpace(*answer.Selected)
	}

	if mode.Active == routerMode {
		mode.State = ModeRouter
	}

	return mode, nil
}

// ParseMWSComponent reads the `show version` answer. An answer without a string ndw.components is an error.
func ParseMWSComponent(body []byte) (ComponentState, error) {
	var answer struct {
		NDW *struct {
			Components *string `json:"components"`
		} `json:"ndw"`
	}

	if err := json.Unmarshal(body, &answer); err != nil {
		return ComponentUnknown, fmt.Errorf("show version: %w", err)
	}

	if answer.NDW == nil || answer.NDW.Components == nil {
		return ComponentUnknown, errors.New("show version: no ndw.components")
	}

	for _, component := range strings.Split(*answer.NDW.Components, ",") {
		if strings.EqualFold(strings.TrimSpace(component), mwsComponent) {
			return ComponentPresent, nil
		}
	}

	return ComponentMissing, nil
}

// Reader performs one RCI read (PathMode or PathVersion) and returns the answer body.
type Reader func(ctx context.Context, path string) ([]byte, error)

// Fetch sends GET {baseURL}/rci/{path} with the given headers and returns the answer body of a 2xx response.
func Fetch(ctx context.Context, client *http.Client, baseURL, path string, header http.Header) ([]byte, error) {
	if client == nil {
		client = &http.Client{Timeout: readTimeout}
	}

	requestContext, cancel := context.WithTimeout(ctx, readTimeout)

	defer cancel()

	request, err := http.NewRequestWithContext(requestContext, http.MethodGet, strings.TrimRight(baseURL, "/")+"/rci/"+path, nil)
	if err != nil {
		return nil, err
	}

	for name, values := range header {
		for _, value := range values {
			request.Header.Add(name, value)
		}
	}

	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}

	defer func() {
		_ = response.Body.Close()
	}()

	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return nil, fmt.Errorf("device answered HTTP %d", response.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(response.Body, maxAnswerBytes+1))
	if err != nil {
		return nil, err
	}

	if len(body) > maxAnswerBytes {
		return nil, fmt.Errorf("answer exceeds %d bytes", maxAnswerBytes)
	}

	return body, nil
}

// CookieReader reads through the device URL with the operator's session cookie, the way deviceinfo reads
// ndmConstants.json.
func CookieReader(client *http.Client, deviceURL string) func(cookie string) Reader {
	return func(cookie string) Reader {
		return func(ctx context.Context, path string) ([]byte, error) {
			return Fetch(ctx, client, deviceURL, path, http.Header{"Cookie": []string{cookie}})
		}
	}
}

// Options configures a Store.
type Options struct {
	RetryInterval time.Duration
	Now           func() time.Time
	Logger        *slog.Logger
	// CookieRead builds the reader LearnWithCookie uses; nil disables that source.
	CookieRead func(cookie string) Reader
	// Context is the daemon lifetime; reads run on it. Nil means context.Background().
	Context context.Context
	// Wait bounds how long LearnWithCookie waits for a read; DefaultWait when zero.
	Wait time.Duration
}

// Store keeps the device facts and tells observers when one is learned.
type Store struct {
	retry      time.Duration
	wait       time.Duration
	now        func() time.Time
	logger     *slog.Logger
	cookieRead func(cookie string) Reader
	lifetime   context.Context

	mu        sync.Mutex
	facts     Facts
	attempts  map[string]time.Time
	flight    chan struct{}
	observers []*observer
}

type observer struct {
	callback func()
}

func NewStore(options Options) *Store {
	retry := options.RetryInterval

	if retry <= 0 {
		retry = DefaultRetryInterval
	}

	now := options.Now

	if now == nil {
		now = time.Now
	}

	logger := options.Logger

	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	wait := options.Wait

	if wait <= 0 {
		wait = DefaultWait
	}

	lifetime := options.Context

	if lifetime == nil {
		lifetime = context.Background()
	}

	return &Store{
		retry:      retry,
		wait:       wait,
		now:        now,
		logger:     logger,
		cookieRead: options.CookieRead,
		lifetime:   lifetime,
		facts:      Facts{Mode: Mode{State: ModeUnknown}, MWSComponent: ComponentUnknown},
		attempts:   make(map[string]time.Time),
	}
}

// Facts returns what is known now, without a request.
func (s *Store) Facts() Facts {
	s.mu.Lock()

	defer s.mu.Unlock()

	return s.facts
}

// Controller reports whether controller-only commands may be sent. Unknown facts count as "no".
func (s *Store) Controller() bool {
	return s.Facts().Controller()
}

func (s *Store) known(facts Facts) bool {
	return facts.Mode.State != ModeUnknown && facts.MWSComponent != ComponentUnknown
}

// Learn reads the facts that are still unknown through one source and waits for the read until ctx ends. A read
// already running, from any source, is joined instead of starting another one. A source starts a read at most once
// per retry interval; known facts are never read again.
func (s *Store) Learn(ctx context.Context, source string, read Reader) {
	if read == nil || ctx.Err() != nil {
		return
	}

	done := s.startRead(source, read)

	if done == nil {
		return
	}

	select {
	case <-done:
	case <-ctx.Done():
	}
}

// startRead returns the running read's channel, starting a read when none runs and the source may read again; nil
// when there is nothing to wait for.
func (s *Store) startRead(source string, read Reader) <-chan struct{} {
	s.mu.Lock()

	defer s.mu.Unlock()

	if s.known(s.facts) || s.lifetime.Err() != nil {
		return nil
	}

	if s.flight != nil {
		return s.flight
	}

	if last, attempted := s.attempts[source]; attempted && s.now().Sub(last) < s.retry {
		return nil
	}

	done := make(chan struct{})
	s.flight = done

	go s.read(source, read, s.facts, done)

	return done
}

// read runs one read on the store's context. It counts as the source's attempt unless that context ended.
func (s *Store) read(source string, read Reader, facts Facts, done chan struct{}) {
	learned := false

	if facts.Mode.State == ModeUnknown {
		if mode, err := s.readMode(s.lifetime, source, read); err == nil {
			facts.Mode = mode
			learned = true
		}
	}

	if facts.MWSComponent == ComponentUnknown && s.lifetime.Err() == nil {
		if component, err := s.readComponent(s.lifetime, source, read); err == nil {
			facts.MWSComponent = component
			learned = true
		}
	}

	s.mu.Lock()

	if s.lifetime.Err() == nil {
		s.attempts[source] = s.now()
	}

	if learned {
		s.facts = facts
	}

	s.flight = nil
	observers := append([]*observer(nil), s.observers...)

	s.mu.Unlock()
	close(done)

	if !learned {
		return
	}

	s.logger.Info("device facts read", "source", source, "mode", facts.Mode.Active, "selected", facts.Mode.Selected,
		"mwsComponent", string(facts.MWSComponent), "controller", facts.Controller())

	for _, current := range observers {
		current.callback()
	}
}

func (s *Store) readMode(ctx context.Context, source string, read Reader) (Mode, error) {
	body, err := read(ctx, PathMode)

	if err == nil {
		var mode Mode

		if mode, err = ParseMode(body); err == nil {
			return mode, nil
		}
	}

	s.logger.Warn("device mode read failed", "source", source, "error", err)

	return Mode{}, err
}

func (s *Store) readComponent(ctx context.Context, source string, read Reader) (ComponentState, error) {
	body, err := read(ctx, PathVersion)

	if err == nil {
		var component ComponentState

		if component, err = ParseMWSComponent(body); err == nil {
			return component, nil
		}
	}

	s.logger.Warn("firmware components read failed", "source", source, "error", err)

	return ComponentUnknown, err
}

// LearnWithCookie reads unknown facts with the operator's session cookie and waits for the read at most the wait
// bound, so a handler then answers with what is known. Without a cookie nothing is sent.
func (s *Store) LearnWithCookie(ctx context.Context, cookie string) {
	if s == nil || s.cookieRead == nil || cookie == "" || s.known(s.Facts()) {
		return
	}

	waitContext, cancel := context.WithTimeout(ctx, s.wait)

	defer cancel()

	s.Learn(waitContext, "cookie", s.cookieRead(cookie))
}

// Subscribe calls callback after each read that learns a fact, outside the store's locks and after the read's
// waiters are released. The returned function
// removes it.
func (s *Store) Subscribe(callback func()) func() {
	if callback == nil {
		return func() {}
	}

	current := &observer{callback: callback}

	s.mu.Lock()

	s.observers = append(s.observers, current)

	s.mu.Unlock()

	var once sync.Once

	return func() {
		once.Do(func() {
			s.mu.Lock()

			defer s.mu.Unlock()

			for index, entry := range s.observers {
				if entry == current {
					s.observers = append(s.observers[:index:index], s.observers[index+1:]...)

					return
				}
			}
		})
	}
}

// ActivationBlockers is the activation gate of the mws-controller capability.
func (s *Store) ActivationBlockers(_, capability string) []backend.ActivationBlocker {
	if capability != manifest.MWSControllerCapability {
		return nil
	}

	missing := s.Facts().Missing()
	blockers := make([]backend.ActivationBlocker, 0, len(missing))

	for _, prerequisite := range missing {
		blockers = append(blockers, backend.ActivationBlocker{
			Capability:   capability,
			Reason:       backend.BlockerPrerequisiteUnavailable,
			Prerequisite: prerequisite,
		})
	}

	return blockers
}

// RegisterActivationGates makes the mws-controller capability consult this store.
func (s *Store) RegisterActivationGates(gates *backend.ActivationGateRegistry) {
	if gates == nil {
		return
	}

	gates.Register(manifest.MWSControllerCapability, s.ActivationBlockers)
}
