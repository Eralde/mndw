package backend

import (
	"context"
	"errors"
	"fmt"
	"runtime/debug"

	"mndwd/internal/pluginhost/core"
)

type lifecycleToken struct {
	run *operationRun
}

type lifecycleOperation struct {
	token              *lifecycleToken
	joined             bool
	conflict           bool
	removeIntent       bool
	supersededWorkDone <-chan struct{}
}

// beginLocked requires Supervisor.mu held.
func (s *Supervisor) beginLocked(name string, op Operation, want Intent) beginOutcome {
	record := s.transitionRecordLocked(name)

	if op == OpRemoving && (record == nil || record.transition.intent != IntentRemove) {
		return beginOutcome{conflict: true}
	}

	if record != nil && record.transition.operation != OpNone {
		if record.transition.operation == op && traitsOf(op).joinable {
			return beginOutcome{run: record.transition.run, joined: true}
		}

		// A management delete takes over a reconcile removal: the removal run only stops the service, while the delete
		// work also removes the files and the record. Cancel the removal and start the delete once its work quiesces.
		if op == OpDeleting && record.transition.operation == OpRemoving {
			return s.supersedeLocked(record, op, want)
		}

		if traitsOf(op).supersedes && traitsOf(record.transition.operation).supersedable {
			return s.supersedeLocked(record, op, want)
		}

		// A removal run in flight is still the remove intent: the right action is to delete again, not to wait for a
		// different operation. Install sets the intent to run before this point, so it never reports as a removal.
		return beginOutcome{conflict: true, removeIntent: record.transition.intent == IntentRemove &&
			op != OpInstalling && op != OpDeleting && op != OpRemoving}
	}

	priorIntent := IntentRemove
	createdRecord := record == nil

	if createdRecord && op == OpStarting {
		priorIntent = IntentRun
	}

	if record != nil {
		priorIntent = record.transition.intent

		if record.transition.intent == IntentRemove && op != OpInstalling && op != OpDeleting && op != OpRemoving {
			return beginOutcome{conflict: true, removeIntent: true}
		}
	}

	run := s.newRunLocked(name, op, want)
	run.discardRecordOnFailure = createdRecord && (op == OpStarting || op == OpUpdating)
	record = s.ensureTransitionRecordLocked(name)
	record.transition.intent = want
	record.transition.operation = op
	record.transition.priorIntent = priorIntent
	record.transition.run = run

	return beginOutcome{run: run}
}

// supersedeLocked ends the running operation as superseded and starts the replacing run. beginLocked calls it with
// Supervisor.mu held.
func (s *Supervisor) supersedeLocked(record *pluginRecord, op Operation, want Intent) beginOutcome {
	oldRun := record.transition.run
	priorIntent := record.transition.intent

	s.completeSupersededLocked(oldRun)
	oldRun.cancel()

	run := s.newRunLocked(oldRun.name, op, want)
	record.transition.intent = want
	record.transition.operation = op
	record.transition.priorIntent = priorIntent
	record.transition.run = run

	return beginOutcome{run: run, supersededWorkDone: oldRun.workDone}
}

// isCurrentLocked requires Supervisor.mu held.
func (s *Supervisor) isCurrentLocked(run *operationRun) bool {
	if run == nil || run.completed {
		return false
	}

	record := s.transitionRecordLocked(run.name)

	return record != nil && record.transition.run == run && record.transition.operation == run.op
}

// commitLocked requires Supervisor.mu held. Like every rule below that ends a run, it returns effects for the caller
// to run after unlocking.
func (s *Supervisor) commitLocked(run *operationRun) []effect {
	if run == nil {
		return nil
	}

	if run.targetIntent == IntentRemove {
		if !s.isCurrentLocked(run) {
			return nil
		}

		s.nextGen++
	}

	return s.terminalizeLocked(run, run.targetIntent, nil)
}

// failRestoreLocked requires Supervisor.mu held.
func (s *Supervisor) failRestoreLocked(run *operationRun, err error) []effect {
	if run == nil {
		return nil
	}

	record := s.transitionRecordLocked(run.name)

	if record == nil {
		return nil
	}

	return s.terminalizeLocked(run, record.transition.priorIntent, err)
}

// failKeepLocked requires Supervisor.mu held.
func (s *Supervisor) failKeepLocked(run *operationRun, err error) []effect {
	if run == nil {
		return nil
	}

	return s.terminalizeLocked(run, run.targetIntent, err)
}

// failLocked requires Supervisor.mu held.
func (s *Supervisor) failLocked(run *operationRun, err error) []effect {
	if run == nil {
		return nil
	}

	if traitsOf(run.op).restoreOnFail {
		return s.failRestoreLocked(run, err)
	}

	return s.failKeepLocked(run, err)
}

// forceStopLocked requires Supervisor.mu held.
func (s *Supervisor) forceStopLocked(run *operationRun, err error) []effect {
	return s.terminalizeLocked(run, IntentStop, err)
}

func (s *Supervisor) newRunLocked(name string, op Operation, want Intent) *operationRun {
	s.nextGen++
	ctx, cancel := context.WithCancel(s.lifetimeCtx)

	return &operationRun{
		name:           name,
		generation:     s.nextGen,
		op:             op,
		targetIntent:   want,
		shutdownReason: shutdownReasonForLifecycle(op, want),
		ctx:            ctx,
		done:           make(chan struct{}),
		workDone:       make(chan struct{}),
		cancel:         cancel,
	}
}

// terminalizeLocked ends the current run and settles in the same critical section: the plugin's own pending start
// first, then admission, because the ended operation can make this plugin or a blocked one admissible.
func (s *Supervisor) terminalizeLocked(run *operationRun, intent Intent, err error) []effect {
	if !s.isCurrentLocked(run) {
		return nil
	}

	// OpRemoving writes no registry state and leaves sticky IntentRemove, which Reconcile never overwrites.
	if run.op != OpRemoving {
		s.reconcileEpoch++
	}

	record := s.transitionRecordLocked(run.name)
	record.transition.intent = intent
	record.transition.operation = OpNone
	run.result = err
	run.completed = true

	run.cancel()
	close(run.done)

	retire := record.retireOnCommit && err == nil
	discard := run.discardRecordOnFailure && err != nil

	if run.op == OpStarting && record.service != nil {
		// A failed start with a recorded runtime state must remain visible for retry and diagnostics.
		discard = false
	}

	record.retireOnCommit = false

	if retire || discard {
		service := record.service

		if service != nil && (service.proc != nil || service.stop != nil) {
			// Reconcile must see a live service that is being retired and stop it before removing its record.
			s.setDesiredLocked(run.name, nil)
			s.stopRetryTimerLocked(run.name)

			record.transition.intent = IntentRemove
		} else {
			s.setDesiredLocked(run.name, nil)
			s.stopRetryTimerLocked(run.name)

			if service != nil {
				s.releaseServiceSlotLocked(record)
			}

			delete(s.plugins, run.name)
		}
	}

	return s.settleAndAdmitLocked(run.name)
}

func (s *Supervisor) completeSupersededLocked(run *operationRun) {
	if run == nil || run.completed {
		return
	}

	run.result = errSuperseded
	run.completed = true

	close(run.done)
}

func (s *Supervisor) beginLifecycle(name string, op Operation, intent Intent) beginOutcome {
	return s.beginLifecycleWithShutdownReason(name, op, intent, core.ShutdownReason(""))
}

func (s *Supervisor) beginLifecycleWithShutdownReason(
	name string,
	op Operation,
	intent Intent,
	shutdownReason core.ShutdownReason,
) beginOutcome {
	s.mu.Lock()

	defer s.unlock()

	outcome := s.beginLocked(name, op, intent)

	if outcome.run != nil && shutdownReason.Valid() {
		outcome.run.shutdownReason = shutdownReason
	}

	return outcome
}

func lifecycleOperationFromOutcome(outcome beginOutcome) lifecycleOperation {
	operation := lifecycleOperation{
		joined:             outcome.joined,
		conflict:           outcome.conflict,
		removeIntent:       outcome.removeIntent,
		supersededWorkDone: outcome.supersededWorkDone,
	}

	if outcome.run != nil {
		operation.token = &lifecycleToken{run: outcome.run}
	}

	return operation
}

func (s *Supervisor) beginLifecycleOperation(name string, op Operation, intent Intent) lifecycleOperation {
	return lifecycleOperationFromOutcome(s.beginLifecycle(name, op, intent))
}

func (s *Supervisor) isLifecycleCurrent(token *lifecycleToken) bool {
	return token != nil && s.isCurrent(token.run)
}

func (s *Supervisor) waitLifecycle(token *lifecycleToken) error {
	if token == nil {
		return nil
	}

	return waitRun(token.run)
}

func (s *Supervisor) startServiceForLifecycle(token *lifecycleToken, spec ServiceSpec) error {
	if token == nil {
		return errSuperseded
	}

	return s.startService(token.run, spec)
}

func (s *Supervisor) stopServiceForLifecycle(token *lifecycleToken) error {
	if token == nil {
		return errSuperseded
	}

	return s.stopService(token.run)
}

func (s *Supervisor) stopServiceForLifecycleWithReason(token *lifecycleToken, reason core.ShutdownReason) error {
	if token == nil {
		return errSuperseded
	}

	return s.stopServiceWithReason(token.run, reason)
}

func (s *Supervisor) stopServiceForRemoval(token *lifecycleToken) (CleanupResult, error) {
	if token == nil {
		return CleanupResult{}, errSuperseded
	}

	return s.stopServiceForRemovalRun(token.run)
}

// dropServiceForLifecycle removes a service record whose new manifest no longer declares a backend. An update has
// already stopped the service and can discard its service part immediately; other operations keep the record until
// commit so a refusal cannot lose a slot or a live process.
func (s *Supervisor) dropServiceForLifecycle(token *lifecycleToken) error {
	if token == nil {
		return errSuperseded
	}

	run := token.run

	s.mu.Lock()

	if !s.isCurrentLocked(run) {
		s.unlock()

		return errSuperseded
	}

	record := s.transitionRecordLocked(run.name)

	if record == nil {
		s.unlock()

		return nil
	}

	if record.service == nil {
		record.retireOnCommit = true

		s.unlock()

		return nil
	}

	if record.service.proc != nil || record.service.stop != nil {
		s.unlock()

		return fmt.Errorf("drop service %q: the service is still running", run.name)
	}

	if record.service.slot != slotNone && run.op != OpUpdating {
		s.unlock()

		return fmt.Errorf("drop service %q: the service still owns a slot", run.name)
	}

	s.setDesiredLocked(run.name, nil)
	s.stopRetryTimerLocked(run.name)

	if run.op == OpUpdating {
		s.releaseServiceSlotLocked(record)
		discardServicePartForUpdateLocked(record)
	}

	record.retireOnCommit = true
	var effects []effect

	if run.op == OpUpdating {
		effects = s.admitLocked()
	}

	s.unlock()
	s.runEffects(effects)

	return nil
}

// Updating to a backend-free manifest discards only service ownership; the lifecycle record survives if the run fails.
func discardServicePartForUpdateLocked(record *pluginRecord) {
	record.service = nil
}

func (s *Supervisor) markLifecycleServiceReady(token *lifecycleToken, record *pluginRecord) bool {
	return token != nil && s.markServiceReady(token.run, record)
}

func (s *Supervisor) releaseUnstartedReservationForLifecycle(token *lifecycleToken) (bool, []effect) {
	if token == nil {
		return false, nil
	}

	return s.releaseUnstartedReservation(token.run)
}

func (s *Supervisor) runLifecycleWork(
	token *lifecycleToken,
	control LifecycleControl,
	work func(context.Context, LifecycleControl) error,
) (err error) {
	if token == nil {
		return errSuperseded
	}

	run := token.run

	defer close(run.workDone)

	defer func() {
		if recovered := recover(); recovered != nil {
			stack := debug.Stack()
			err = fmt.Errorf("%w: %v", errWorkPanic, recovered)

			s.cfg.Logger.Error("lifecycle work panicked", "plugin", run.name, "operation", run.op, "panic", recovered, "stack", string(stack))
		}
	}()

	return work(run.ctx, control)
}

func (s *Supervisor) finishLifecycle(token *lifecycleToken, op Operation) *LifecycleEvent {
	if token == nil {
		return nil
	}

	run := token.run

	s.mu.Lock()

	current := s.isCurrentLocked(run)
	effects := s.commitLocked(run)

	s.unlock()

	s.runEffects(effects)

	if !current {
		return nil
	}

	state := LifecycleStopped
	reason := lifecycleStopReason(op, run.targetIntent)

	if run.targetIntent == IntentRun {
		state = LifecycleStarted
		reason = LifecycleReasonReconciled
	}

	return &LifecycleEvent{Plugin: run.name, State: state, Reason: reason}
}

func (s *Supervisor) failLifecycle(token *lifecycleToken, err error) {
	if token == nil {
		return
	}

	var effects []effect

	s.mu.Lock()

	if errors.Is(err, ErrForceStopTerminal) {
		effects = s.forceStopLocked(token.run, err)
	} else {
		effects = s.failLocked(token.run, err)
	}

	s.unlock()

	s.runEffects(effects)
}

func (s *Supervisor) blocksTraffic(pluginID string) bool {
	s.mu.Lock()

	defer s.unlock()

	record := s.transitionRecordLocked(pluginID)

	if record == nil {
		return false
	}

	if record.transition.intent == IntentStop || record.transition.intent == IntentRemove {
		return true
	}

	return traitsOf(record.transition.operation).exclusive
}

func (s *Supervisor) transitionGenerationLocked(pluginID string) uint64 {
	transition := s.transitionRecordLocked(pluginID)

	if transition == nil || transition.transition.run == nil {
		return 0
	}

	return transition.transition.run.generation
}

func (s *Supervisor) isCurrent(run *operationRun) bool {
	s.mu.Lock()

	defer s.unlock()

	return s.isCurrentLocked(run)
}
