package backend

import (
	"slices"
)

// acquireServiceSlotLocked requires record.service.
func (s *Supervisor) acquireServiceSlotLocked(record *pluginRecord) bool {
	if record.service.slot != slotNone {
		return true
	}

	if s.reservedServices >= s.cfg.Limits.MaxSupervisedServices {
		return false
	}

	record.service.slot = slotHeld
	s.reservedServices++

	return true
}

// releaseServiceSlotLocked requires record.service.
func (s *Supervisor) releaseServiceSlotLocked(record *pluginRecord) bool {
	if record.service.slot == slotNone || record.service.proc != nil {
		return false
	}

	record.service.slot = slotNone
	s.reservedServices--

	return true
}

// lessServiceSpec is the supervisor's ordering policy: builtin services first, then by PluginID.
// Both start (Reconcile) and admission (admitQueueLocked) sort by it so they act in one consistent order.
func lessServiceSpec(a, b ServiceSpec) bool {
	if a.Builtin != b.Builtin {
		return a.Builtin
	}

	return a.PluginID < b.PluginID
}

// reserveForReconcileLocked makes service admission follow the sorted Reconcile order.
// The returned candidate already owns its slot before Runtime launches startup work. The effects start plugins that
// the admission queue admitted ahead of this one; the caller runs them after unlocking.
func (s *Supervisor) reserveForReconcileLocked(spec ServiceSpec) (bool, []effect) {
	record, done, ok := s.prepareReservationLocked(spec)

	if done {
		return ok, nil
	}

	granted, effects := s.requestSlotLocked(record, spec)

	s.finishReservationLocked(record, spec, granted)

	return granted, effects
}

// prepareReservationLocked is everything reserveForReconcileLocked decides before it needs a slot. When done is
// true, ok is the answer and no slot is involved.
func (s *Supervisor) prepareReservationLocked(spec ServiceSpec) (record *pluginRecord, done, ok bool) {
	record = s.serviceRecordLocked(spec.PluginID)

	if record == nil {
		record = s.ensureServiceRecordLocked(spec.PluginID)
		record.service.spec = spec
	} else if record.service.process() == nil && (record.service.status.State == StateStopped || record.service.status.State == StateCapacityBlocked) {
		// No process is using the old spec, so a pre-launch update can safely
		// replace the record spec without forcing a stop/re-reserve cycle.
		record.service.spec = spec
	}

	if record.service.stop != nil {
		return record, true, false
	}

	if !s.compatibleSpec(spec) {
		if record.service.status.State == StateCapacityBlocked {
			record.service.status.State = StateStopped
			record.service.status.NextAttemptAt = nil
		}

		return record, true, true
	}

	if record.service.slot != slotNone {
		if record.service.status.State == StateCapacityBlocked {
			record.service.setReservation(record.service.process() == nil)
		}

		return record, true, true
	}

	return record, false, false
}

// finishReservationLocked writes the status that follows the slot decision of a reservation.
func (s *Supervisor) finishReservationLocked(record *pluginRecord, spec ServiceSpec, granted bool) {
	if granted {
		record.service.setReservation(record.service.status.State == StateStopped || record.service.status.State == StateCapacityBlocked)

		return
	}

	record.service.status.State = StateCapacityBlocked
	record.service.status.NextAttemptAt = nil

	s.stampCompatibilityLocked(record, spec)
}

// admissionOpenLocked says whether admission may start plugins other than a requester.
func (s *Supervisor) admissionOpenLocked() bool {
	return !s.shuttingDown && s.lifetimeCtx.Err() == nil && s.startDesired != nil
}

// admissibleLocked defines which plugin the admission queue may hand a slot to; checkWaiterWithFreeSlot in the tests
// checks that a free slot does not leave an admissible plugin waiting.
func (s *Supervisor) admissibleLocked(pluginID string, plugin *pluginRecord) bool {
	service := s.serviceRecordLocked(pluginID)
	transition := s.transitionRecordLocked(pluginID)

	return plugin.desired != nil && plugin.desired.Enabled && service != nil && service.service.slot == slotNone &&
		service.service.status.State == StateCapacityBlocked && service.service.stop == nil && transition != nil &&
		transition.transition.operation == OpNone && transition.transition.intent == IntentRun
}

// admitLocked hands free slots to admissible capacity-blocked plugins in lessServiceSpec order and returns their
// startup effects. Admissible means what the waiter-with-free-slot rule (checkWaiterWithFreeSlot in the tests)
// uses: a service, desired.Enabled, no slot, StateCapacityBlocked, operation OpNone, intent IntentRun, and no stop.
// It does nothing while
// shutting down, after the lifetime ends, or before startDesired is set.
func (s *Supervisor) admitLocked() []effect {
	_, effects := s.admitQueueLocked(nil, ServiceSpec{})

	return effects
}

// settleAndAdmitLocked is the tail every event rule ends with: the plugin's own pending start first, then the slot
// the plugin no longer owns, then admission, so a slot freed here goes to the first waiter in the same critical
// section.
func (s *Supervisor) settleAndAdmitLocked(pluginID string) []effect {
	effects := s.settleLocked(pluginID)

	s.releaseOwnerlessSlotLocked(s.plugins[pluginID])

	return append(effects, s.admitLocked()...)
}

// keepRestartSlotLocked decides what a restart with a changed spec does with the slot the old process held. A spec
// the daemon can run keeps the slot, as an unclaimed reservation until the start claims it. An incompatible spec
// cannot start, so the slot is released at once, as reserveForReconcileLocked does not ask for one for it, and the
// first admissible waiter gets it in the caller's tail.
func (s *Supervisor) keepRestartSlotLocked(record *pluginRecord, spec ServiceSpec) {
	if s.compatibleSpec(spec) {
		record.service.unclaimSlot()

		return
	}

	s.releaseServiceSlotLocked(record)
}

// releaseOwnerlessSlotLocked releases a held slot that nothing owns any more and reports whether it did. Ownerless
// means: held, no process phase, no stop, no pending start, no startup ticket, no active run of this plugin, and the
// status is StateStopped (a restart that did not continue) or StateFailed (past the retry cutoff). Every other state
// without a process either has an owner that will act (backoff, a retry or startup in flight) or is not this rule's
// to judge.
//
// The predicate is the held-slot-without-owner violation condition (checkHeldSlotWithoutOwner in the tests) limited
// to Stopped and Failed. Its pending-start and startup-ticket terms are kept on purpose: no current path reaches a
// held, Stopped or Failed slot with either of them set, but dropping them would stop the rule from reading as a
// held-slot-without-owner violation, and let a later step release a slot that still has an owner.
func (s *Supervisor) releaseOwnerlessSlotLocked(record *pluginRecord) bool {
	if record == nil || record.service == nil {
		return false
	}

	service := record.service
	activeRun := record.transition != nil && record.transition.run != nil && !record.transition.run.completed

	if service.slot != slotHeld || service.proc != nil || service.stop != nil || service.pending != nil ||
		service.startup != nil || activeRun ||
		(service.status.State != StateStopped && service.status.State != StateFailed) {
		return false
	}

	return s.releaseServiceSlotLocked(record)
}

// requestSlotLocked is how a starting plugin asks for a slot: the requester joins the queue for this one pass (it
// counts as admissible even though its own operation is in flight), the admission loop runs over the queue in
// lessServiceSpec order, and the requester learns whether it got a slot. Plugins admitted before it in that pass
// get startup effects, returned to the caller. A plugin that already owns a slot does not ask: a restart keeps it.
func (s *Supervisor) requestSlotLocked(record *pluginRecord, spec ServiceSpec) (bool, []effect) {
	if record.service.slot != slotNone {
		return true, nil
	}

	return s.admitQueueLocked(record, spec)
}

type admissionCandidate struct {
	spec      ServiceSpec
	requester bool
}

// admitQueueLocked is the one admission loop behind admitLocked (requester == nil) and requestSlotLocked. It is the
// only caller of acquireServiceSlotLocked.
func (s *Supervisor) admitQueueLocked(requester *pluginRecord, requesterSpec ServiceSpec) (bool, []effect) {
	var queue []admissionCandidate

	if s.admissionOpenLocked() {
		for pluginID, plugin := range s.plugins {
			if (requester == nil || plugin != requester) && s.admissibleLocked(pluginID, plugin) {
				queue = append(queue, admissionCandidate{spec: *plugin.desired})
			}
		}
	}

	if requester != nil {
		queue = append(queue, admissionCandidate{spec: requesterSpec, requester: true})
	}

	slices.SortStableFunc(queue, func(left, right admissionCandidate) int {
		if lessServiceSpec(left.spec, right.spec) {
			return -1
		}

		if lessServiceSpec(right.spec, left.spec) {
			return 1
		}

		return 0
	})

	granted := false
	effects := make([]effect, 0, len(queue))

	for _, candidate := range queue {
		if candidate.requester {
			granted = s.acquireServiceSlotLocked(requester)

			continue
		}

		if s.admitCandidateLocked(candidate.spec) {
			effects = append(effects, s.trackDesiredStartupLocked(candidate.spec)...)
		}
	}

	return granted, effects
}

// admitCandidateLocked reserves a slot for a capacity-blocked plugin and reports whether its startup may begin.
func (s *Supervisor) admitCandidateLocked(spec ServiceSpec) bool {
	record, done, ok := s.prepareReservationLocked(spec)

	if done {
		return ok
	}

	granted := s.acquireServiceSlotLocked(record)

	s.finishReservationLocked(record, spec, granted)

	return granted
}

func (s *Supervisor) releaseUnstartedReservation(run *operationRun) (bool, []effect) {
	s.mu.Lock()

	defer s.unlock()

	return s.takeUnstartedReservationLocked(run)
}

// takeUnstartedReservationLocked gives an unclaimed reservation back and hands the slot to the first admissible
// plugin in the same critical section; the effects start it.
func (s *Supervisor) takeUnstartedReservationLocked(run *operationRun) (bool, []effect) {
	if !s.isCurrentLocked(run) {
		return false, nil
	}

	record := s.serviceRecordLocked(run.name)

	if record == nil || record.service.proc != nil || record.service.slot != slotReservedByReconcile {
		return false, nil
	}

	s.releaseServiceSlotLocked(record)

	if record.service.status.State == StateCapacityBlocked {
		record.service.status.State = StateStopped
		record.service.status.NextAttemptAt = nil
	}

	return true, s.admitLocked()
}
