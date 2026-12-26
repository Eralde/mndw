// Package sessionmanager tracks the per-member RCI session state machine, including generations, backoff, and
// heartbeat targets. The RCI coordinator drives it and asks it for proxy destinations.
package sessionmanager

import (
	"cmp"
	"context"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"mndwd/internal/rcisession/enumeration"
	"mndwd/internal/rcisession/heartbeat"
	"mndwd/internal/rcisession/proxy"
	"mndwd/internal/rcisession/status"
	"mndwd/internal/target"
)

type State string

const (
	StateOffline      State = "offline"
	StateEstablishing State = "establishing"
	StateLive         State = "live"
	StateDead         State = "dead"
)

const (
	TransitionReasonRestart     = "restart"
	TransitionReasonUnreachable = "unreachable"
	TransitionReasonAuth        = "auth"
	TransitionReasonDisabled    = "disabled"
)

type Transition struct {
	CID    string
	MAC    string
	Name   string
	From   State
	To     State
	Reason string
	At     time.Time
}

// The short hold skips the extender's brief post-command HTTP window and lets
// regular reconnect passes resume soon after the extender comes back.
const restartHold = 30 * time.Second

type MemberStatus struct {
	Identity         string
	MAC              string
	Name             string
	Eligible         bool
	Reason           string
	Online           bool
	FQDN             string
	CertValid        bool
	AuthTokenCapable bool
}

type Candidate struct {
	BaseURL string
	Jar     http.CookieJar
	Client  *http.Client
}

type Options struct {
	Now     func() time.Time
	Jitter  func(time.Duration) time.Duration
	Context context.Context
}

type session struct {
	state             State
	baseURL           string
	jar               http.CookieJar
	client            *http.Client
	generation        uint64
	lastError         status.Category
	lastHeartbeatAt   *time.Time
	backoffUntil      *time.Time
	consecutiveErrors int
	establishCancel   context.CancelFunc
	heartbeatCancel   context.CancelFunc
}

type SnapshotMember struct {
	MemberStatus
	State           State
	Generation      uint64
	LastError       status.Category
	LastHeartbeatAt *time.Time
	HasSession      bool
}

type Snapshot struct {
	Members []SnapshotMember
}

type transitionObserver struct {
	callback func(Transition)
}

type pendingTransition struct {
	transition Transition
	observers  []*transitionObserver
}

func (s Snapshot) Member(identity string) SnapshotMember {
	for _, member := range s.Members {
		if member.Identity == identity {
			return member
		}
	}

	return SnapshotMember{MemberStatus: MemberStatus{Identity: identity}}
}

type Manager struct {
	mu             sync.Mutex
	members        map[string]MemberStatus
	sessions       map[string]*session
	lostAt         map[string]time.Time
	restartPending map[string]time.Time
	now            func() time.Time
	jitter         func(time.Duration) time.Duration
	baseContext    context.Context
	epoch          uint64
	nextHandle     uint64
	transitions    []*transitionObserver
	pending        []pendingTransition
	delivering     bool
}

func New(config Options) *Manager {

	if config.Now == nil {
		config.Now = time.Now
	}

	if config.Jitter == nil {
		config.Jitter = func(value time.Duration) time.Duration { return value }
	}

	if config.Context == nil {
		config.Context = context.Background()
	}

	return &Manager{
		members:        make(map[string]MemberStatus),
		sessions:       make(map[string]*session),
		lostAt:         make(map[string]time.Time),
		restartPending: make(map[string]time.Time),
		now:            config.Now,
		jitter:         config.Jitter,
		baseContext:    config.Context,
	}
}

func (m *Manager) ApplyEnumeration(values []enumeration.Member) {
	m.mu.Lock()

	now := m.now()

	m.expireRestartPendingLocked(now)

	next := make(map[string]MemberStatus, len(values))
	discarded := false

	for _, member := range values {
		fqdn := normalizedFQDN(member.FQDN)
		statusValue := MemberStatus{
			Identity:         member.Identity,
			MAC:              member.MAC,
			Name:             member.Name,
			Online:           member.IP != "",
			FQDN:             fqdn,
			CertValid:        member.FQDNCertificateValid,
			AuthTokenCapable: member.AuthTokenCapable,
		}
		statusValue.Eligible, statusValue.Reason = eligibility(statusValue)
		next[member.Identity] = statusValue

		current, exists := m.members[member.Identity]
		changed := !exists || current.FQDN != statusValue.FQDN || current.CertValid != statusValue.CertValid || current.AuthTokenCapable != statusValue.AuthTokenCapable

		if changed || !statusValue.Eligible || !statusValue.Online {
			if currentSession := m.sessions[member.Identity]; currentSession != nil {
				if currentSession.state == StateLive {
					reason := TransitionReasonAuth

					if !statusValue.Online {
						reason = TransitionReasonUnreachable
					}

					m.queueTransitionLocked(member.Identity, StateLive, StateDead, reason, now)
				}

				m.discardSessionLocked(member.Identity)

				discarded = true
			}
		}
	}

	for identity := range m.restartPending {
		member, exists := next[identity]

		if !exists || !member.Online {
			m.finishRestartPendingLocked(identity, now)
		}
	}

	for identity := range m.members {
		if _, exists := next[identity]; !exists {
			if currentSession := m.sessions[identity]; currentSession != nil {
				if currentSession.state == StateLive {
					m.queueTransitionLocked(identity, StateLive, StateDead, TransitionReasonUnreachable, now)
				}

				m.discardSessionLocked(identity)

				discarded = true
			}
		}
	}

	m.members = next

	if discarded {
		m.epoch++
	}

	m.mu.Unlock()
	m.deliverTransitions()
}

// BeginEstablishment returns the generation used to reject results from a discarded member session.
func (m *Manager) BeginEstablishment(identity string, tickEpoch uint64) (context.Context, uint64, bool) {
	m.mu.Lock()

	defer m.mu.Unlock()

	m.expireRestartPendingLocked(m.now())

	if tickEpoch != m.epoch {
		return nil, 0, false
	}

	if _, pending := m.restartPending[identity]; pending {
		return nil, 0, false
	}

	member, exists := m.members[identity]

	if !exists || !member.Eligible || !member.Online {
		return nil, 0, false
	}

	if current := m.sessions[identity]; current != nil {
		if current.state == StateEstablishing || current.state == StateLive {
			return nil, 0, false
		}

		if current.backoffUntil != nil && m.now().Before(*current.backoffUntil) {
			return nil, 0, false
		}
	}

	ctx, cancel := context.WithCancel(m.baseContext)
	generation := m.nextGenerationLocked()
	m.sessions[identity] = &session{
		state:           StateEstablishing,
		generation:      generation,
		establishCancel: cancel,
	}

	return ctx, generation, true
}

func (m *Manager) CommitEstablishment(identity string, generation uint64, candidate Candidate) bool {
	m.mu.Lock()

	current := m.sessions[identity]
	member, memberOK := m.members[identity]

	if current == nil || current.state != StateEstablishing || current.generation != generation || !memberOK || !member.Eligible || !member.Online || candidate.Client == nil || candidate.Jar == nil || !strings.HasPrefix(candidate.BaseURL, "https://") {
		m.mu.Unlock()

		return false
	}

	current.state = StateLive
	current.baseURL = strings.TrimRight(candidate.BaseURL, "/")
	current.jar = candidate.Jar
	current.client = candidate.Client
	current.lastError = ""
	current.backoffUntil = nil
	current.consecutiveErrors = 0

	delete(m.lostAt, identity)
	delete(m.restartPending, identity)

	if current.establishCancel != nil {
		current.establishCancel()

		current.establishCancel = nil
	}

	m.queueTransitionLocked(identity, StateEstablishing, StateLive, "", m.now())

	m.mu.Unlock()
	m.deliverTransitions()

	return true
}

func (m *Manager) FailEstablishment(identity string, generation uint64, category status.Category, immediate bool) {
	m.mu.Lock()

	defer m.mu.Unlock()

	current := m.sessions[identity]

	if current == nil || current.state != StateEstablishing || current.generation != generation {
		return
	}

	current.lastError = safeCategory(category)
	current.state = StateDead
	current.consecutiveErrors++

	if immediate {
		current.backoffUntil = nil
	} else {
		current.backoffUntil = m.backoffLocked(current.consecutiveErrors)
	}

	if current.establishCancel != nil {
		current.establishCancel()

		current.establishCancel = nil
	}

	current.generation = m.nextGenerationLocked()
}

func (m *Manager) LiveHeartbeatTargets() []heartbeat.Target {
	m.mu.Lock()

	defer m.mu.Unlock()

	targets := make([]heartbeat.Target, 0)

	for identity, current := range m.sessions {
		if current.state != StateLive || current.client == nil {
			continue
		}

		if current.heartbeatCancel != nil {
			continue
		}

		ctx, cancel := context.WithCancel(context.Background())
		current.heartbeatCancel = cancel
		targets = append(targets, heartbeat.Target{
			Identity: identity, BaseURL: current.baseURL, Client: current.client, Generation: current.generation, Context: ctx,
		})
	}

	slices.SortFunc(targets, func(left, right heartbeat.Target) int { return cmp.Compare(left.Identity, right.Identity) })

	return targets
}

func (m *Manager) CancelHeartbeat(identity string, generation uint64) {
	m.mu.Lock()

	defer m.mu.Unlock()

	current := m.sessions[identity]

	if current == nil || current.state != StateLive || current.generation != generation || current.heartbeatCancel == nil {
		return
	}

	current.heartbeatCancel()

	current.heartbeatCancel = nil
}

func (m *Manager) CommitHeartbeat(identity string, generation uint64, result heartbeat.Result) {
	m.mu.Lock()

	current := m.sessions[identity]

	if current == nil || current.state != StateLive || current.generation != generation {
		m.mu.Unlock()

		return
	}

	if current.heartbeatCancel != nil {
		current.heartbeatCancel()

		current.heartbeatCancel = nil
	}

	if result.Unauthorized {
		now := m.now()

		m.markDeadLocked(identity, current, status.Unauthorized, true, true, now)

		m.queueTransitionLocked(identity, StateLive, StateDead, TransitionReasonAuth, now)

		m.mu.Unlock()
		m.deliverTransitions()

		return
	}

	if result.Transient || result.Err != nil || result.Status < http.StatusOK || result.Status >= http.StatusMultipleChoices {
		current.lastError = status.Transient
		current.consecutiveErrors++

		if current.consecutiveErrors >= 2 {
			now := m.now()

			m.markDeadLocked(identity, current, status.Transient, false, true, now)

			m.queueTransitionLocked(identity, StateLive, StateDead, TransitionReasonUnreachable, now)

			m.mu.Unlock()
			m.deliverTransitions()

			return
		}

		m.mu.Unlock()

		return
	}

	now := m.now()
	current.lastHeartbeatAt = &now
	current.lastError = ""
	current.consecutiveErrors = 0

	m.mu.Unlock()
}

func (m *Manager) Resolve(identity string) (proxy.Destination, error) {
	m.mu.Lock()

	defer m.mu.Unlock()

	member, exists := m.members[identity]

	if exists && !member.Eligible {
		return proxy.Destination{}, proxy.ErrUnsupported
	}

	current := m.sessions[identity]

	if !exists || current == nil || current.state != StateLive || current.client == nil {
		return proxy.Destination{}, proxy.ErrNoSession
	}

	return proxy.Destination{
		BaseURL:    current.baseURL,
		Client:     current.client,
		Support:    "supported",
		Generation: current.generation,
	}, nil
}

func (m *Manager) HasMember(identity string) bool {
	m.mu.Lock()

	defer m.mu.Unlock()

	_, ok := m.members[identity]

	return ok
}

func (m *Manager) Unauthorized(identity string, generation uint64) bool {
	m.mu.Lock()

	current := m.sessions[identity]

	if current == nil || current.state != StateLive || current.generation != generation {
		m.mu.Unlock()

		return false
	}

	now := m.now()

	m.markDeadLocked(identity, current, status.Unauthorized, true, true, now)

	m.queueTransitionLocked(identity, StateLive, StateDead, TransitionReasonAuth, now)

	m.mu.Unlock()
	m.deliverTransitions()

	return true
}

func (m *Manager) ExpectRestart(identity string, generation uint64) bool {
	m.mu.Lock()

	current := m.sessions[identity]

	if current == nil || current.state != StateLive || current.generation != generation {
		m.mu.Unlock()

		return false
	}

	now := m.now()

	m.markDeadLocked(identity, current, "", true, false, now)
	delete(m.lostAt, identity)

	m.restartPending[identity] = now.Add(restartHold)

	m.queueTransitionLocked(identity, StateLive, StateDead, TransitionReasonRestart, now)

	m.mu.Unlock()
	m.deliverTransitions()

	return true
}

func (m *Manager) ReconnectDue(window time.Duration) bool {
	if window <= 0 {
		return false
	}

	m.mu.Lock()

	defer m.mu.Unlock()

	now := m.now()

	m.expireRestartPendingLocked(now)

	due := false

	for identity, lostAt := range m.lostAt {
		if !now.Before(lostAt.Add(window)) {
			delete(m.lostAt, identity)

			continue
		}

		due = true
	}

	return due
}

func (m *Manager) Discard(identity string) {
	m.mu.Lock()

	current := m.sessions[identity]

	if current != nil && current.state == StateLive {
		m.queueTransitionLocked(identity, StateLive, StateDead, TransitionReasonDisabled, m.now())
	}

	m.discardSessionLocked(identity)

	m.epoch++

	m.mu.Unlock()
	m.deliverTransitions()
}

func (m *Manager) DiscardAll() {
	m.mu.Lock()

	identities := make([]string, 0, len(m.sessions))

	for identity, current := range m.sessions {
		if current.state == StateLive {
			identities = append(identities, identity)
		}
	}

	slices.Sort(identities)

	for _, identity := range identities {
		m.queueTransitionLocked(identity, StateLive, StateDead, TransitionReasonDisabled, m.now())
	}

	for identity := range m.sessions {
		m.discardSessionLocked(identity)
	}

	m.sessions = make(map[string]*session)
	m.lostAt = make(map[string]time.Time)
	m.restartPending = make(map[string]time.Time)
	m.epoch++

	m.mu.Unlock()
	m.deliverTransitions()
}

// SubscribeTransitions invokes observers outside the manager lock. Observers run synchronously and must not block.
func (m *Manager) SubscribeTransitions(observer func(Transition)) func() {
	if observer == nil {
		return func() {}
	}

	subscriber := &transitionObserver{callback: observer}

	m.mu.Lock()

	m.transitions = append(m.transitions, subscriber)

	m.mu.Unlock()

	var once sync.Once

	return func() {
		once.Do(func() {
			m.mu.Lock()

			for index, current := range m.transitions {
				if current == subscriber {
					copy(m.transitions[index:], m.transitions[index+1:])

					m.transitions[len(m.transitions)-1] = nil
					m.transitions = m.transitions[:len(m.transitions)-1]

					break
				}
			}

			m.mu.Unlock()
		})
	}
}

func (m *Manager) Snapshot() Snapshot {
	m.mu.Lock()

	defer m.mu.Unlock()

	identities := make([]string, 0, len(m.members))

	for identity := range m.members {
		identities = append(identities, identity)
	}

	slices.Sort(identities)

	result := Snapshot{Members: make([]SnapshotMember, 0, len(identities))}

	for _, identity := range identities {
		member := m.members[identity]
		item := SnapshotMember{MemberStatus: member}

		if member.Eligible {
			item.State = StateOffline

			if member.Online {
				item.State = StateEstablishing
			}
		}

		if current := m.sessions[identity]; current != nil && member.Eligible {
			item.State = current.state
			item.Generation = current.generation
			item.LastError = current.lastError
			item.LastHeartbeatAt = cloneTime(current.lastHeartbeatAt)
			item.HasSession = true
		}

		result.Members = append(result.Members, item)
	}

	return result
}

func (m *Manager) Epoch() uint64 {
	m.mu.Lock()

	defer m.mu.Unlock()

	return m.epoch
}

func (m *Manager) nextGenerationLocked() uint64 {
	m.nextHandle++

	return m.nextHandle
}

func (m *Manager) discardSessionLocked(identity string) {
	current := m.sessions[identity]

	if current == nil {
		return
	}

	if current.establishCancel != nil {
		current.establishCancel()
	}

	if current.heartbeatCancel != nil {
		current.heartbeatCancel()
	}

	if current.state == StateLive {
		m.lostAt[identity] = m.now()
	}

	delete(m.sessions, identity)
}

func (m *Manager) markDeadLocked(identity string, current *session, category status.Category, immediate bool, recordLoss bool, now time.Time) {
	if recordLoss {
		m.lostAt[identity] = now
	}

	current.state = StateDead

	if category != "" {
		current.lastError = safeCategory(category)
	}

	current.jar = nil
	current.client = nil
	current.consecutiveErrors++

	if immediate {
		current.backoffUntil = nil
	} else {
		current.backoffUntil = m.backoffLocked(current.consecutiveErrors)
	}

	if current.heartbeatCancel != nil {
		current.heartbeatCancel()

		current.heartbeatCancel = nil
	}

	current.generation = m.nextGenerationLocked()
}

func (m *Manager) queueTransitionLocked(identity string, from State, to State, reason string, at time.Time) {
	member := m.members[identity]
	transition := Transition{
		CID:    identity,
		MAC:    member.MAC,
		Name:   member.Name,
		From:   from,
		To:     to,
		Reason: reason,
		At:     at,
	}

	m.pending = append(m.pending, pendingTransition{
		transition: transition,
		observers:  append([]*transitionObserver(nil), m.transitions...),
	})
}

func (m *Manager) deliverTransitions() {
	m.mu.Lock()

	if m.delivering {
		m.mu.Unlock()

		return
	}

	m.delivering = true

	m.mu.Unlock()

	defer func() {
		if recovered := recover(); recovered != nil {
			m.mu.Lock()

			m.delivering = false

			m.mu.Unlock()

			panic(recovered)
		}
	}()

	for {
		m.mu.Lock()

		if len(m.pending) == 0 {
			m.delivering = false

			m.mu.Unlock()

			return
		}

		next := m.pending[0]
		m.pending[0] = pendingTransition{}
		m.pending = m.pending[1:]

		m.mu.Unlock()

		for _, observer := range next.observers {
			observer.callback(next.transition)
		}
	}
}

func (m *Manager) expireRestartPendingLocked(now time.Time) {
	for identity, until := range m.restartPending {
		if !now.Before(until) {
			m.finishRestartPendingLocked(identity, until)
		}
	}
}

func (m *Manager) finishRestartPendingLocked(identity string, lostAt time.Time) {
	if _, pending := m.restartPending[identity]; !pending {
		return
	}

	delete(m.restartPending, identity)

	m.lostAt[identity] = lostAt
}

func (m *Manager) backoffLocked(strikes int) *time.Time {
	delay := 10 * time.Second

	for index := 1; index < strikes; index++ {
		delay *= 2

		if delay >= 5*time.Minute {
			delay = 5 * time.Minute

			break
		}
	}

	delay = m.jitter(delay)
	value := m.now().Add(delay)

	return &value
}

func eligibility(member MemberStatus) (bool, string) {
	if member.FQDN == "" {
		return false, "missing-fqdn"
	}

	if !member.CertValid {
		return false, "certificate-invalid"
	}

	if !member.AuthTokenCapable {
		return false, "no-auth-token"
	}

	return true, ""
}

// MemberEligible reports whether the current enumerated member metadata permits an RCI session.
func MemberEligible(member enumeration.Member) bool {
	statusValue := MemberStatus{
		FQDN:             normalizedFQDN(member.FQDN),
		CertValid:        member.FQDNCertificateValid,
		AuthTokenCapable: member.AuthTokenCapable,
	}

	eligible, _ := eligibility(statusValue)

	return eligible
}

func normalizedFQDN(value string) string {
	value = strings.TrimSpace(strings.ToLower(strings.TrimRight(value, ".")))

	if value == "" {
		return ""
	}

	if normalized, err := target.NormalizeFQDN(value); err == nil {
		return normalized
	}

	return ""
}

func safeCategory(value status.Category) status.Category {
	if status.IsValid(value) {
		return value
	}

	return status.MalformedResponse
}

func cloneTime(value *time.Time) *time.Time {
	if value == nil {
		return nil
	}

	clone := *value

	return &clone
}
