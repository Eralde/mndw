package backend

import (
	"context"
	"fmt"
	"time"

	"mndwd/internal/pluginhost/core"
)

type startAction int

const (
	// startNoop means Start should return plan.err without launching a process.
	startNoop startAction = iota
	// startProceed means the record is reserved and marked starting; launch it.
	startProceed
	// startStopIncompatible means an old runtime must be stopped, then the
	// incompatible protocol status re-stamped, before returning plan.err.
	startStopIncompatible
	// startReplace means a live service has a different desired spec and must
	// be stopped before the replacement process is launched.
	startReplace
)

type startPlan struct {
	record *pluginRecord
	action startAction
	err    error
	// effects start plugins that admission handed a slot to ahead of this one; planStartForRun runs them.
	effects []effect
}

func (s *Supervisor) planStartForRun(run *operationRun, spec ServiceSpec, paths RuntimePaths) startPlan {
	s.mu.Lock()

	if !s.isCurrentLocked(run) {
		s.unlock()

		return startPlan{action: startNoop, err: errSuperseded}
	}

	plan := s.planStartLocked(spec, paths)

	s.unlock()

	s.runEffects(plan.effects)

	plan.effects = nil

	return plan
}

func (s *Supervisor) planStartLocked(spec ServiceSpec, paths RuntimePaths) startPlan {
	if s.shuttingDown {
		return startPlan{action: startNoop, err: context.Canceled}
	}

	if err := s.lifetimeCtx.Err(); err != nil {
		return startPlan{action: startNoop, err: err}
	}

	s.setDesiredLocked(spec.PluginID, &spec)

	record := s.serviceRecordLocked(spec.PluginID)
	previousSpec := ServiceSpec{}

	if record != nil {
		previousSpec = record.service.spec
	}

	if record == nil {
		record = s.ensureServiceRecordLocked(spec.PluginID)
		record.service.paths = paths
		record.service.spec = spec
	} else {
		if record.service.proc == nil {
			record.service.spec = spec
		}

		record.service.paths = paths
	}

	s.stampCompatibilityLocked(record, spec)

	if !s.compatibleSpec(spec) {
		unsupported := s.incompatibleError(spec)

		if record.service.proc != nil || record.service.slot != slotNone {
			return startPlan{record: record, action: startStopIncompatible, err: unsupported}
		}

		return startPlan{record: record, action: startNoop, err: unsupported}
	}

	if record.service.launching() != nil {
		if !previousSpec.Equal(spec) {
			s.markPendingStartLocked(record, spec, false)
		}

		return startPlan{action: startNoop}
	}

	if record.service.process() != nil {
		if !previousSpec.Equal(spec) {
			s.markPendingStartLocked(record, spec, false)

			if !record.service.registered() {
				return startPlan{action: startNoop}
			}

			return startPlan{record: record, action: startReplace}
		}

		if record.service.stop != nil {
			s.markPendingStartLocked(record, spec, false)
		}

		return startPlan{action: startNoop}
	}

	// A changed spec restarts the plugin and it keeps the slot it holds; only the status starts over.
	if !previousSpec.Equal(spec) && record.service.slot != slotNone {
		record.service.status.State = StateStopped
		record.service.status.NextAttemptAt = nil
	}

	now := s.now()

	if record.service.status.State == StateReady || record.service.status.State == StateStarting {
		if !previousSpec.Equal(spec) {
			return startPlan{record: record, action: startReplace}
		}

		return startPlan{action: startNoop}
	}

	if record.service.status.State == StateBackoff && record.service.status.NextAttemptAt != nil && now.Before(*record.service.status.NextAttemptAt) {
		return startPlan{action: startNoop, err: fmt.Errorf("service is in backoff until %s", record.service.status.NextAttemptAt.Format(time.RFC3339))}
	}

	record.service.claimSlot()

	s.clearPendingStartLocked(record)

	granted, effects := s.requestSlotLocked(record, spec)

	if !granted {
		record.service.status.State = StateCapacityBlocked

		return startPlan{action: startNoop, err: ErrServiceCapacityExceeded, effects: effects}
	}

	record.service.status.State = StateStarting
	record.service.status.NextAttemptAt = nil

	return startPlan{record: record, action: startProceed, effects: effects}
}

// restampIncompatible re-applies the protocol status fields that stopProcess
// resets, so an updated-but-unsupported service stays represented as stopped
// and incompatible rather than as a bare stopped record.
func (s *Supervisor) restampIncompatible(run *operationRun, spec ServiceSpec) {
	s.mu.Lock()

	defer s.unlock()

	if !s.isCurrentLocked(run) {
		return
	}

	record := s.serviceRecordLocked(spec.PluginID)

	if record == nil {
		return
	}

	s.stampCompatibilityLocked(record, spec)
}

func (s *Supervisor) startService(run *operationRun, spec ServiceSpec) error {
	if contextErr := run.ctx.Err(); contextErr != nil {
		return contextErr
	}

	if !s.isCurrent(run) {
		return errSuperseded
	}

	if !spec.Enabled {
		return nil
	}

	paths, err := NewRuntimePaths(s.cfg.RuntimeRoot, spec.PluginID)
	if err != nil {
		return err
	}

	plan := s.planStartForRun(run, spec, paths)

	if !s.isCurrent(run) {
		return errSuperseded
	}

	if contextErr := run.ctx.Err(); contextErr != nil {
		return contextErr
	}

	switch plan.action {
	case startStopIncompatible:
		// An updated service may already own a slot. Stop that old process,
		// then leave the incompatible manifest represented as stopped without
		// exposing a listener or scheduling retries for the unsupported version.
		_ = s.stopProcessWithReason(run.ctx, spec.PluginID, stopRelease, shutdownReasonForLifecycle(run.op, run.targetIntent))

		s.restampIncompatible(run, spec)

		return plan.err
	case startReplace:
		if stopErr := s.stopProcessWithReason(run.ctx, spec.PluginID, stopRestart, shutdownReasonForLifecycle(run.op, run.targetIntent)); stopErr != nil {
			return stopErr
		}

		if !s.isCurrent(run) {
			return errSuperseded
		}

		plan = s.planStartForRun(run, spec, paths)

		if plan.action != startProceed {
			return plan.err
		}
	case startNoop:
		return plan.err
	}

	record := plan.record

	validated, err := s.prepareStart(paths, spec)
	if err != nil {
		s.failStart(run, spec.PluginID, "", err)

		return err
	}

	if !s.isCurrent(run) {
		return errSuperseded
	}

	if contextErr := run.ctx.Err(); contextErr != nil {
		return contextErr
	}

	launch, admitted := s.beginServiceLaunch(run, record)

	if !admitted {
		return errSuperseded
	}

	handle, stderr, err := s.launchServiceFunc(run.ctx, spec, paths, validated)
	if err != nil {
		s.finishFailedLaunch(spec.PluginID, record, launch)

		s.failStart(run, spec.PluginID, "", err)

		return err
	}

	done := newProcessExit()
	process := &registeredProcess{
		id:            launch.id,
		runGeneration: launch.runGeneration,
		handle:        handle,
		exit:          done,
	}

	s.attachStartedProcess(record, launch, process)

	go func() {
		done.err = s.waitProcessFunc(handle)

		close(done.done)
	}()

	if s.hooks.beforeRegistration != nil {
		s.hooks.beforeRegistration()
	}

	registered := s.registerServiceProcess(run, record, spec.PluginID, paths, process, stderr)

	if !registered {
		s.reapUnregisteredProcess(run, process, shutdownReasonForLifecycle(run.op, run.targetIntent))

		return errSuperseded
	}

	if err := s.probeServiceReadiness(run.ctx, paths, spec); err != nil {
		// A process that already exited keeps its own wait status; one still alive at the timeout is stopped by
		// cleanup, and that signal is not how the backend ended.
		lastExit := ""

		select {
		case <-process.exit.done:
			lastExit, _ = exitStatusText(process.exit.err)
		default:
		}

		// Readiness can fail because run.ctx was canceled, so cleanup needs its own bounded stop window.
		s.cleanupFailedStart(run, shutdownReasonForLifecycle(run.op, run.targetIntent))

		s.failStart(run, spec.PluginID, lastExit, err)

		return err
	}

	if !s.refreshServiceLease(run, record, paths, process) {
		// Supersession cancels run.ctx too; let process cleanup finish under the configured stop timeouts.
		s.cleanupFailedStart(run, shutdownReasonForLifecycle(run.op, run.targetIntent))

		return errSuperseded
	}

	if !s.markServiceReady(run, record) {
		// Supersession cancels run.ctx too; let process cleanup finish under the configured stop timeouts.
		s.cleanupFailedStart(run, shutdownReasonForLifecycle(run.op, run.targetIntent))

		return errSuperseded
	}

	go s.observeProcessExit(spec.PluginID, process)

	return nil
}

func (s *Supervisor) beginServiceLaunch(run *operationRun, record *pluginRecord) (*launchIdentity, bool) {
	s.mu.Lock()

	defer s.unlock()

	if !s.isCurrentLocked(run) || run.ctx.Err() != nil || s.shuttingDown || s.lifetimeCtx.Err() != nil ||
		s.plugins[run.name] != record || record.service == nil || record.service.proc != nil || record.service.slot == slotNone ||
		record.service.stop != nil {
		return nil, false
	}

	s.nextProcessID++
	launch := &launchIdentity{
		id:            s.nextProcessID,
		runGeneration: run.generation,
		done:          make(chan struct{}),
	}
	record.service.proc = procLaunching{launch: launch}

	return launch, true
}

// finishFailedLaunch decides nothing about a pending start: startService runs inside a current run, so the plugin's
// operation is still set and the run's own end settles the pending start (terminalizeLocked).
func (s *Supervisor) finishFailedLaunch(
	pluginID string,
	record *pluginRecord,
	launch *launchIdentity,
) {
	s.mu.Lock()

	if s.plugins[pluginID] == record && record.service.launching() == launch {
		record.service.proc = nil

		close(launch.done)

		if s.shuttingDown {
			// Shutdown has no retry owner; the failed launch has no child left to hold its slot.
			restartCount := record.service.status.RestartCount
			record.service.status = RuntimeStatus{State: StateStopped, RestartCount: restartCount}

			s.releaseServiceSlotLocked(record)
		}
	}

	s.unlock()
}

func (s *Supervisor) attachStartedProcess(record *pluginRecord, launch *launchIdentity, process *registeredProcess) {
	s.mu.Lock()

	// The launch record remains on its plugin until this child identity takes ownership. A different launch cannot
	// be in flight here: beginServiceLaunch refuses while proc != nil, so the phase is this launch or already cleared.
	if record.service.launching() == launch {
		close(launch.done)
	}

	record.service.proc = procStarted{process: process}

	s.unlock()
}

func (s *Supervisor) cleanupFailedStart(run *operationRun, reason core.ShutdownReason) {
	cleanupCtx, cancel := context.WithTimeout(s.lifetimeCtx, s.cfg.StopTimeout+s.cfg.FinalReapTimeout)

	defer cancel()

	// A failed start keeps its slot for the run's own retry. Shutdown ends the
	// run without one, so then nothing would give the slot back.
	kind := stopKeep

	s.mu.Lock()

	reason = s.shutdownReasonForCleanupLocked(run, reason)

	if s.shuttingDown {
		kind = stopRelease
	}

	s.unlock()

	_ = s.stopProcessWithReason(cleanupCtx, run.name, kind, reason)
}

func (s *Supervisor) registerServiceProcess(
	run *operationRun,
	record *pluginRecord,
	pluginID string,
	paths RuntimePaths,
	process *registeredProcess,
	stderr *StderrRing,
) bool {
	s.mu.Lock()

	started, isStarted := record.service.proc.(procStarted)
	registered := s.isCurrentLocked(run) && run.ctx.Err() == nil && !s.shuttingDown && s.lifetimeCtx.Err() == nil &&
		isStarted && started.process == process

	if registered {
		record.service.proc = procRegistered{process: process}
		record.service.recentStderr = stderr
	}

	s.unlock()

	if !registered {
		return false
	}

	if err := writeLeaseFor(paths.ServiceLease, process.handle); err != nil {
		s.cfg.Logger.Warn("service lease unavailable", "plugin", pluginID, "error", err)
	}

	return true
}

func (s *Supervisor) refreshServiceLease(
	run *operationRun,
	record *pluginRecord,
	paths RuntimePaths,
	process *registeredProcess,
) bool {
	s.mu.Lock()

	registered, isRegistered := record.service.proc.(procRegistered)
	current := s.isCurrentLocked(run) && run.ctx.Err() == nil && !s.shuttingDown && s.lifetimeCtx.Err() == nil &&
		s.plugins[run.name] == record && isRegistered && registered.process == process

	if !current {
		s.unlock()

		return false
	}

	// Keep the write under s.mu so StopAll cannot remove the lease and then have this write restore it.
	err := writeLeaseFor(paths.ServiceLease, process.handle)

	s.unlock()

	if err != nil {
		s.cfg.Logger.Warn("service lease unavailable", "plugin", run.name, "error", err)
	}

	return true
}

func (s *Supervisor) probeServiceReadiness(ctx context.Context, paths RuntimePaths, spec ServiceSpec) error {
	readinessCtx, cancel := context.WithTimeout(ctx, s.cfg.ReadinessTimeout)

	defer cancel()

	err := ProbeReadiness(readinessCtx, paths.BackendSocket, spec.PluginID, spec.ProtocolVersion, s.cfg.ReadinessTimeout)

	return err
}

func (s *Supervisor) markServiceReady(run *operationRun, record *pluginRecord) bool {
	s.mu.Lock()

	defer s.unlock()

	if !s.isCurrentLocked(run) {
		return false
	}

	record.service.status.State = StateReady
	record.service.status.StartedAt = ptrTime(s.now())
	record.service.status.NextAttemptAt = nil

	return true
}

func (s *Supervisor) failStart(run *operationRun, pluginID, lastExit string, err error) {
	var effects []effect

	s.mu.Lock()

	record := s.serviceRecordLocked(pluginID)

	if record == nil || !s.isCurrentLocked(run) || s.shuttingDown {
		s.unlock()

		return
	}

	if s.transitionFailureLocked(record, pluginID, lastExit, err) {
		effects = append(effects, failedServiceEffect{
			pluginID: pluginID, lastExit: record.service.status.LastExit, lastError: record.service.status.LastError,
		})
	}

	s.unlock()

	s.runEffects(effects)
}
