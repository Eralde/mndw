package backend

import (
	"fmt"
	"time"
)

// startupTicket and retryState must remain non-zero-sized: their addresses identify one scheduled action.
type startupTicket struct {
	spec ServiceSpec
}

type retryState struct {
	timer *time.Timer
}

type serviceState struct {
	spec         ServiceSpec
	paths        RuntimePaths
	status       RuntimeStatus
	recentStderr *StderrRing
	stop         *stopState
	lastStopErr  error
	// pending is a start that waits until the plugin is idle; nil means none.
	pending *startRequest
	// proc is the launch or child process phase; nil means neither exists.
	proc procPhase
	// slot says whether the plugin owns one of the MaxSupervisedServices slots, and who claimed it.
	slot slotState
	// startup and retry identify in-flight startup/retry actions while this service record exists.
	startup *startupTicket
	retry   *retryState
}

// slotState says whether this plugin owns one of the MaxSupervisedServices slots, and who claimed it.
//
// slotReservedByReconcile and slotHeld must stay distinct: Reconcile reserves a slot in admission order before any
// Start; only an unclaimed reservation may be given back by takeUnstartedReservationLocked. A single state would let
// a shutdown sweep release a slot that an admitted launch had already claimed; an earlier StopAll deadline change
// did exactly that and was reverted.
type slotState uint8

const (
	// slotNone means no slot.
	slotNone slotState = iota
	// slotReservedByReconcile means Reconcile took the slot and Start has not claimed it; proc is nil.
	slotReservedByReconcile
	// slotHeld means Start claimed the slot; proc may be nil, launching, started or registered.
	slotHeld
)

func (s slotState) String() string {
	switch s {
	case slotNone:
		return "none"
	case slotReservedByReconcile:
		return "reserved"
	case slotHeld:
		return "held"
	default:
		return fmt.Sprintf("slotState(%d)", uint8(s))
	}
}

// claimSlot turns a reservation into a held slot. A record without a slot stays without one: claiming never
// takes a slot, only acquireServiceSlotLocked does.
func (s *serviceState) claimSlot() {
	if s.slot == slotReservedByReconcile {
		s.slot = slotHeld
	}
}

// unclaimSlot turns a held slot back into an unclaimed reservation, which is what a restart that keeps its slot
// needs: the start that follows claims it again, and a start that never launches gives it back through
// takeUnstartedReservationLocked. A record without a slot stays without one.
func (s *serviceState) unclaimSlot() {
	if s.slot == slotHeld {
		s.slot = slotReservedByReconcile
	}
}

// setReservation marks a held slot as reserved by Reconcile, or as claimed by Start. It requires a slot: on
// slotNone it would create one without counting it in Supervisor.reservedServices.
func (s *serviceState) setReservation(reserved bool) {
	if reserved {
		s.slot = slotReservedByReconcile

		return
	}

	s.slot = slotHeld
}

// procPhase is a sealed sum type: nil means no launch and no process, otherwise exactly one phase.
// A phase value is never mutated; a transition assigns a new value.
type procPhase interface{ procPhase() }

// procLaunching marks a launch that has begun and has no child yet.
type procLaunching struct{ launch *launchIdentity }

// procStarted marks a child that exists but is not registered yet.
type procStarted struct{ process *registeredProcess }

// procRegistered marks a child that the supervisor owns and has registered.
type procRegistered struct{ process *registeredProcess }

func (procLaunching) procPhase()  {}
func (procStarted) procPhase()    {}
func (procRegistered) procPhase() {}

// launching returns the launch in flight, or nil.
func (s *serviceState) launching() *launchIdentity {
	if phase, ok := s.proc.(procLaunching); ok {
		return phase.launch
	}

	return nil
}

// process returns the child process in any phase that has one; it is nil while a launch is still in flight.
func (s *serviceState) process() *registeredProcess {
	switch phase := s.proc.(type) {
	case procStarted:
		return phase.process
	case procRegistered:
		return phase.process
	default:
		return nil
	}
}

// registered reports whether the child process is registered.
func (s *serviceState) registered() bool {
	_, ok := s.proc.(procRegistered)

	return ok
}

// startRequest is never mutated once stored; markPendingStartLocked replaces it as a whole.
type startRequest struct {
	spec ServiceSpec
	// retry marks a start recorded by the retry timer, which needs StateBackoff to still hold when it runs.
	retry bool
	// generation is the transition generation when the request was recorded.
	generation uint64
}

// stopKind says what a stop does to the plugin's status and slot.
type stopKind int

const (
	// stopKeep leaves status and slot alone: the cleanup after a failed start.
	stopKeep stopKind = iota
	// stopRestart resets the status to StateStopped and keeps the slot: a replace, whose restart continues.
	stopRestart
	// stopRelease resets the status and releases the slot when the stop's cleanup is done: disable, remove, an
	// incompatible protocol, StopAll, an unregistered child.
	stopRelease
)

// stopState is never mutated after done is closed; waiters keep the pointer and read err from it. kind only grows
// while the stop runs: a disable that joins a replace stop makes it a release.
type stopState struct {
	done chan struct{}
	err  error
	kind stopKind
}

type transitionState struct {
	intent      Intent
	operation   Operation
	priorIntent Intent
	run         *operationRun
}

type pluginRecord struct {
	desired    *ServiceSpec
	service    *serviceState
	transition *transitionState

	// retireOnCommit removes the whole record when the current run commits: an update to a manifest without a
	// backend leaves the plugin with no service, so its record must not survive to be read as removed.
	retireOnCommit bool

	sockets map[socketCloser]struct{}
}

// pendingRequest reads through a possibly absent service: a record without one has no pending start.
func (r *pluginRecord) pendingRequest() *startRequest {
	if r.service == nil {
		return nil
	}

	return r.service.pending
}

// phase reads through a possibly absent service: a record without one has no launch and no process.
func (r *pluginRecord) phase() procPhase {
	if r.service == nil {
		return nil
	}

	return r.service.proc
}

// slot reads through a possibly absent service: a record without one has no slot.
func (r *pluginRecord) slot() slotState {
	if r.service == nil {
		return slotNone
	}

	return r.service.slot
}

func (s *Supervisor) ensurePluginRecordLocked(pluginID string) *pluginRecord {
	record := s.plugins[pluginID]

	if record == nil {
		record = &pluginRecord{}
		s.plugins[pluginID] = record
	}

	return record
}

func (s *Supervisor) serviceRecordLocked(pluginID string) *pluginRecord {
	record := s.plugins[pluginID]

	if record == nil || record.service == nil {
		return nil
	}

	return record
}

func (s *Supervisor) transitionRecordLocked(pluginID string) *pluginRecord {
	record := s.plugins[pluginID]

	if record == nil || record.transition == nil {
		return nil
	}

	return record
}

func (s *Supervisor) ensureTransitionRecordLocked(pluginID string) *pluginRecord {
	record := s.ensurePluginRecordLocked(pluginID)

	if record.transition == nil {
		record.transition = &transitionState{}
	}

	return record
}

func (s *Supervisor) ensureServiceRecordLocked(pluginID string) *pluginRecord {
	record := s.ensurePluginRecordLocked(pluginID)

	if record.service == nil {
		record.service = &serviceState{status: RuntimeStatus{State: StateStopped}}
	}

	return record
}

// A union record remains while any desired, service, transition, socket, process, slot, startup, or retry ownership exists.
func (s *Supervisor) prunePluginRecordLocked(pluginID string) {
	record := s.plugins[pluginID]

	if record == nil || record.desired != nil || record.service != nil || record.transition != nil ||
		record.pendingRequest() != nil || len(record.sockets) > 0 {
		return
	}

	delete(s.plugins, pluginID)
}
