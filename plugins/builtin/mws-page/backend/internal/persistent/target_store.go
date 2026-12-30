package persistent

import (
	"context"
	"errors"
	"sort"
	"sync"
	"time"

	"mndw.local/rcisock"
)

const (
	blockedTargetRetryDelay   = 10 * time.Minute
	initialMissingTargetRetry = 5 * time.Second
	maxMissingTargetRetry     = time.Minute
	targetPauseDuration       = 5 * time.Minute
)

type targetRecord struct {
	target                Target
	session               *sessionState
	pauseUntil            time.Time
	retryAt               time.Time
	noSessionRetryBackoff time.Duration
}

func (record targetRecord) isPaused(now time.Time) bool {
	return now.Before(record.pauseUntil)
}

// targetStore owns the node records, the per-node locks and the diagnostics
// event recorder behind one private mutex.
type targetStore struct {
	mu        sync.Mutex
	now       Clock
	events    *diagnosticsRecorder
	retention time.Duration
	records   map[string]targetRecord
	locks     map[string]chan struct{}
	// controllerLock serializes the requests to the controller itself. The controller is never in the list of
	// extenders, so it has no record and no entry in locks.
	controllerLock chan struct{}
}

// ControllerTarget is the target of a request to the controller, not to an extender.
const ControllerTarget = "controller"

func newTargetStore(now Clock, retention time.Duration, base Diagnostics) *targetStore {
	return &targetStore{
		now:       now,
		events:    newDiagnosticsRecorder(now, base),
		retention: retention,
		records:   make(map[string]targetRecord),
		locks:     make(map[string]chan struct{}),

		controllerLock: newTokenLock(),
	}
}

func newTokenLock() chan struct{} {
	lock := make(chan struct{}, 1)

	lock <- struct{}{}

	return lock
}

// record runs fn on the event recorder under the store mutex.
func (s *targetStore) record(fn func(*diagnosticsRecorder)) {
	s.mu.Lock()

	defer s.mu.Unlock()

	fn(s.events)
}

func (s *targetStore) updateTargets(targets []Target) error {
	current := make(map[string]Target, len(targets))

	for _, target := range targets {
		if target.Identity == "" {
			return errors.New("persistent session target has no identity")
		}

		mac, ok := normalizeMAC(target.MAC)

		if !ok {
			continue
		}

		target.MAC = mac

		current[target.Identity] = target
	}

	now := s.now()

	s.mu.Lock()

	defer s.mu.Unlock()

	var added, removed []string

	for identity, record := range s.records {
		if _, ok := current[identity]; !ok {
			delete(s.records, identity)
			s.events.gone(identity, "target-removed", record, now)
			s.dropLockIfFree(identity)

			removed = append(removed, identity)
		}
	}

	for identity, target := range current {
		if _, exists := s.locks[identity]; !exists {
			s.locks[identity] = make(chan struct{}, 1)
			s.locks[identity] <- struct{}{}
		}

		wasPresent := s.events.seen(identity, now)

		if !wasPresent {
			added = append(added, identity)
		}

		record, ok := s.records[identity]
		changed := ok && record.target != target

		if !ok {
			record.session = &sessionState{}
		} else if record.session == nil && (changed || !now.Before(record.retryAt)) {
			record.session = &sessionState{lastSeenAt: now}

			if record.isPaused(now) {
				record.session.misses = 2
			}

			record.retryAt = time.Time{}

			if changed {
				record.noSessionRetryBackoff = 0
			}

			if wasPresent {
				s.events.sessionChanged(identity, "session-created", now)
			}
		}

		record.target = target

		if record.session != nil {
			record.session.lastSeenAt = now
		}

		s.records[identity] = record
	}

	if len(added) > 0 || len(removed) > 0 {
		s.events.targetChange("enumeration", added, removed, now)
	}

	s.events.prune()

	return nil
}

func (s *targetStore) applyResult(target Target, response rcisock.ResponseFrame, err error) {
	now := s.now()

	s.mu.Lock()

	defer s.mu.Unlock()

	record, ok := s.records[target.Identity]

	if !ok || record.session == nil || record.isPaused(now) {
		return
	}

	state := record.session

	if err == nil && response.Status == 200 {
		state.misses = 0
		state.live = true
		record.noSessionRetryBackoff = 0
		s.records[target.Identity] = record

		s.events.probed(target.Identity, now, response.Status, nil)
		s.events.sessionChanged(target.Identity, "probe-success", now)

		return
	}

	s.events.probed(
		target.Identity,
		now,
		response.Status,
		newDiagnosticError(target.Identity, response.Status, err, now, targetDiagnosticMessages),
	)

	var remote *rcisock.RemoteError

	if errors.As(err, &remote) && (remote.Code == "no-session-for-target" || remote.Code == "unsupported-firmware" || remote.Code == "not-permitted") {
		record.session = nil

		if remote.Code == "no-session-for-target" {
			if record.noSessionRetryBackoff == 0 {
				record.noSessionRetryBackoff = initialMissingTargetRetry
			} else {
				record.noSessionRetryBackoff = min(record.noSessionRetryBackoff*2, maxMissingTargetRetry)
			}

			record.retryAt = now.Add(record.noSessionRetryBackoff)
		} else {
			record.retryAt = now.Add(blockedTargetRetryDelay)
			record.noSessionRetryBackoff = 0
		}

		s.records[target.Identity] = record

		s.events.sessionChanged(target.Identity, "evicted:"+remote.Code, now)

		return
	}

	if errors.As(err, &remote) && !isMissCode(remote.Code) {
		return
	}

	state.misses++

	if state.misses >= 2 {
		state.live = false
	}

	s.events.sessionChanged(target.Identity, "probe-miss", now)
}

// isMissCode lists the socket words that count as a failed probe of a live
// session. The redirect, resolver, secure-endpoint and TLS verification words used to share
// target-unreachable, so a node's liveness must keep reacting to them.
func isMissCode(code string) bool {
	switch code {
	case "session-invalid", "target-unreachable", "redirect-rejected", "resolver-unavailable", "secure-endpoint-unavailable", "tls-verification-failed":
		return true
	}

	return false
}

// snapshot is a pure read: the visible sessions, ordered by MAC.
func (s *targetStore) snapshot() []Session {
	s.mu.Lock()

	defer s.mu.Unlock()

	result := make([]Session, 0, len(s.records))
	now := s.now()

	for _, record := range s.records {
		if !record.isPaused(now) && (record.session == nil || !record.session.visible()) {
			continue
		}

		session := Session{
			Identity: record.target.Identity,
			Mac:      record.target.MAC,
		}

		if record.session != nil {
			session.Live = record.session.live
			session.Power2G = record.session.power2G
			session.Power5G = record.session.power5G
		}

		result = append(result, session)
	}

	sort.Slice(result, func(i, j int) bool { return result[i].Mac < result[j].Mac })

	return result
}

func (s *targetStore) has(identity string) bool {
	s.mu.Lock()

	defer s.mu.Unlock()

	_, ok := s.records[identity]

	return ok
}

func (s *targetStore) paused(identity string) bool {
	now := s.now()

	s.mu.Lock()

	defer s.mu.Unlock()

	record, ok := s.records[identity]

	if !ok {
		return false
	}

	return record.isPaused(now)
}

func (s *targetStore) identityByCIDOrMAC(cid, mac string) string {
	s.mu.Lock()

	defer s.mu.Unlock()

	if _, ok := s.records[cid]; ok && cid != "" {
		return cid
	}

	normalized, ok := normalizeMAC(mac)

	if !ok {
		return ""
	}

	for identity, record := range s.records {
		if record.target.MAC == normalized {
			return identity
		}
	}

	return ""
}

func (s *targetStore) pause(identity, reason string) bool {
	now := s.now()

	s.mu.Lock()

	defer s.mu.Unlock()

	record, ok := s.records[identity]

	if !ok {
		return false
	}

	if !record.isPaused(now) {
		record.pauseUntil = now.Add(targetPauseDuration)
	}

	if record.session != nil {
		record.session.live = false
		record.session.misses = max(record.session.misses, 2)
		record.session.lastSeenAt = now
	}

	s.records[identity] = record

	s.events.sessionChanged(identity, reason, now)

	return true
}

func (s *targetStore) resume(identity string, resetRetry bool) bool {
	now := s.now()

	s.mu.Lock()

	defer s.mu.Unlock()

	record, ok := s.records[identity]

	if !ok {
		return false
	}

	record.pauseUntil = time.Time{}

	if record.session == nil {
		record.session = &sessionState{lastSeenAt: now}
	}

	if resetRetry {
		record.retryAt = time.Time{}
		record.noSessionRetryBackoff = 0
	}

	s.records[identity] = record

	return true
}

func (s *targetStore) resumeAll() []string {
	now := s.now()
	var resumed []string

	s.mu.Lock()

	defer s.mu.Unlock()

	for identity, record := range s.records {
		if !record.pauseUntil.IsZero() {
			if record.isPaused(now) {
				resumed = append(resumed, identity)
			}

			record.pauseUntil = time.Time{}

			if record.session == nil {
				record.session = &sessionState{lastSeenAt: now}
			}

			s.records[identity] = record
		}
	}

	return resumed
}

func (s *targetStore) eventTarget(identity string) (Target, bool) {
	now := s.now()

	s.mu.Lock()

	defer s.mu.Unlock()

	record, ok := s.records[identity]

	return record.target, ok && record.session != nil && !record.isPaused(now)
}

func (s *targetStore) targetIdentities() map[string]struct{} {
	s.mu.Lock()

	defer s.mu.Unlock()

	identities := make(map[string]struct{}, len(s.records))

	for identity := range s.records {
		identities[identity] = struct{}{}
	}

	return identities
}

// lockFor returns the node's lock, or nil when the node is not in the store. The controller always has one.
func (s *targetStore) lockFor(identity string) chan struct{} {
	if identity == ControllerTarget {
		return s.controllerLock
	}

	s.mu.Lock()

	defer s.mu.Unlock()

	if _, ok := s.records[identity]; !ok {
		return nil
	}

	return s.locks[identity]
}

// acquireLock takes the node's lock token. A waiter can get the token of a
// lock that was dropped meanwhile; that lock no longer excludes anyone, so the
// token goes back and the wait starts again on the node's current lock.
func (s *targetStore) acquireLock(ctx context.Context, identity string) (chan struct{}, error) {
	for {
		lock := s.lockFor(identity)

		if lock == nil {
			return nil, ErrNoSession
		}

		if err := acquireTarget(ctx, lock); err != nil {
			return nil, err
		}

		if s.isCurrentLock(identity, lock) {
			return lock, nil
		}

		lock <- struct{}{}
	}
}

func (s *targetStore) isCurrentLock(identity string, lock chan struct{}) bool {
	if identity == ControllerTarget {
		return lock == s.controllerLock
	}

	s.mu.Lock()

	defer s.mu.Unlock()

	return s.locks[identity] == lock
}

// releaseLock hands the lock token back. A lock whose node left the store
// while it was held is dropped here, so the lock map never outlives its nodes.
func (s *targetStore) releaseLock(identity string, lock chan struct{}) {
	if identity == ControllerTarget {
		lock <- struct{}{}

		return
	}

	s.mu.Lock()

	defer s.mu.Unlock()

	lock <- struct{}{}

	if _, present := s.records[identity]; !present && s.locks[identity] == lock {
		delete(s.locks, identity)
	}
}

// dropLockIfFree removes the node's lock when nobody holds it; a held lock is
// removed by releaseLock. The caller holds the mutex.
func (s *targetStore) dropLockIfFree(identity string) {
	if lock, ok := s.locks[identity]; ok && len(lock) == 1 {
		delete(s.locks, identity)
	}
}

func (s *targetStore) identities() []Target {
	s.mu.Lock()

	defer s.mu.Unlock()

	targets := make([]Target, 0, len(s.records))
	now := s.now()

	for _, record := range s.records {
		if record.session != nil && !record.isPaused(now) {
			targets = append(targets, record.target)
		}
	}

	return targets
}

func (s *targetStore) roundTargets() []Target {
	s.mu.Lock()

	defer s.mu.Unlock()

	targets := make([]Target, 0, len(s.records))

	for _, record := range s.records {
		if record.session != nil {
			targets = append(targets, record.target)
		}
	}

	return targets
}

func (s *targetStore) markDisconnected(reason string) {
	now := s.now()

	s.mu.Lock()

	defer s.mu.Unlock()

	for identity, record := range s.records {
		if record.session == nil {
			continue
		}

		state := record.session
		state.live = false

		if state.misses < 2 {
			state.misses = 2
		}

		s.events.sessionChanged(identity, reason, now)
	}
}

func (s *targetStore) clear(reason string) {
	now := s.now()

	s.mu.Lock()

	defer s.mu.Unlock()

	removed := make([]string, 0, len(s.records))

	for identity, record := range s.records {
		s.events.gone(identity, reason, record, now)

		removed = append(removed, identity)
	}

	if len(removed) > 0 {
		s.events.targetChange(reason, nil, removed, now)
	}

	s.records = make(map[string]targetRecord)
	s.locks = make(map[string]chan struct{})

	s.events.prune()
}

// expireStaleSessions drops nodes not listed for longer than the retention. The
// run loop calls it, so nodes expire while the socket is down and nobody reads.
func (s *targetStore) expireStaleSessions() {
	now := s.now()

	s.mu.Lock()

	defer s.mu.Unlock()

	for identity, record := range s.records {
		if record.session == nil || record.session.lastSeenAt.IsZero() || now.Sub(record.session.lastSeenAt) <= s.retention {
			continue
		}

		delete(s.records, identity)
		s.events.gone(identity, "retention-expired", record, now)
		s.dropLockIfFree(identity)
	}

	s.events.prune()
}

// diagnostics builds the wire snapshot in one pass: counts and per-node
// liveness come from the records, event times and errors from the recorder.
func (s *targetStore) diagnostics() Diagnostics {
	s.mu.Lock()

	defer s.mu.Unlock()

	diagnostics := s.events.global

	diagnostics.TargetCount = len(s.records)
	diagnostics.Targets = make([]TargetDiagnostics, 0, len(s.events.targets))

	for identity, events := range s.events.targets {
		diagnostic := events.diagnostics(identity)

		if record, ok := s.records[identity]; ok {
			diagnostic.Name = record.target.Name
			diagnostic.MAC = record.target.MAC
			diagnostic.Present = true
			diagnostic.Misses = 0

			if record.session != nil {
				diagnostic.SessionPresent = true
				diagnostic.Live = record.session.live
				diagnostic.Misses = record.session.misses
			}
		} else if events.present() {
			diagnostic.Present = true
			diagnostic.SessionPresent = true
		}

		diagnostics.Targets = append(diagnostics.Targets, diagnostic)
	}

	for _, record := range s.records {
		if record.session != nil && record.session.visible() {
			diagnostics.SessionCount++
		}
	}

	sort.Slice(diagnostics.Targets, func(i, j int) bool {
		return diagnostics.Targets[i].Identity < diagnostics.Targets[j].Identity
	})

	return diagnostics
}

func (s *targetStore) powerDue(identity string, at time.Time, every time.Duration) bool {
	now := s.now()

	s.mu.Lock()

	defer s.mu.Unlock()

	record, ok := s.records[identity]

	if !ok || record.session == nil || record.isPaused(now) {
		return false
	}

	return record.session.powerReadAt.IsZero() || at.Sub(record.session.powerReadAt) >= every
}

func (s *targetStore) applyPowerRead(identity string, at time.Time, radios [2]*PowerState, success bool) bool {
	now := s.now()

	s.mu.Lock()

	defer s.mu.Unlock()

	record, ok := s.records[identity]

	if !ok || record.session == nil || record.isPaused(now) || at.Before(record.session.powerReadAt) {
		return false
	}

	state := record.session

	for index, radio := range radios {
		previous := state.power2G

		if index == 1 {
			previous = state.power5G
		}

		power := unavailablePower(previous)

		if radio != nil {
			power = *radio
		}

		if index == 0 {
			state.power2G = power
		} else {
			state.power5G = power
		}
	}

	if success {
		state.powerReadAt = at
	}

	s.records[identity] = record

	return true
}
