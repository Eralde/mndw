package backend

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"slices"
	"sync"
	"time"

	"mndwd/internal/pluginhost/core"
)

type stopOperationResult struct {
	err    error
	record *pluginRecord
	stop   *stopState
}

type processReapWait func(context.Context, <-chan struct{}, time.Duration) (bool, error)

// StopAll stops every supervised service and removes its runtime evidence.
func (s *Supervisor) StopAll(ctx context.Context) error {
	return s.stopAll(ctx, core.ShutdownReasonStop)
}

func (s *Supervisor) stopAll(ctx context.Context, reason core.ShutdownReason) error {
	if ctx == nil {
		return errors.New("backend: stop context is required")
	}

	s.mu.Lock()

	s.shuttingDown = true
	idle := s.startupsIdleLocked()

	s.clearDesiredLocked()

	s.stopRetryTimersLocked()

	for _, record := range s.plugins {
		if record.transition != nil && record.transition.run != nil && !record.transition.run.completed {
			record.transition.run.cancel()
		}
	}

	pluginIDs := make([]string, 0, len(s.plugins))

	for pluginID, record := range s.plugins {
		if record.service != nil {
			pluginIDs = append(pluginIDs, pluginID)
		}
	}

	slices.Sort(pluginIDs)

	stopResults := make([]stopOperationResult, len(pluginIDs))
	stopNow := make([]int, 0, len(pluginIDs))
	stopAfterStartup := make([]int, 0, len(pluginIDs))

	for index, pluginID := range pluginIDs {
		record := s.plugins[pluginID]
		stopResults[index].record = record

		if record.service.launching() != nil {
			stopAfterStartup = append(stopAfterStartup, index)
		} else {
			stopNow = append(stopNow, index)
		}
	}

	s.unlock()

	var stops sync.WaitGroup

	startStops := func(indices []int) {
		for _, index := range indices {
			pluginID := pluginIDs[index]

			stops.Add(1)

			go func(index int, pluginID string) {
				defer stops.Done()

				record := stopResults[index].record

				stopErr := s.stopProcessBoundedWithReason(ctx, pluginID, stopRelease, reason)

				var stop *stopState

				if record != nil {
					s.mu.Lock()

					if record.service != nil {
						stop = record.service.stop
					}

					s.unlock()
				}

				stopResults[index] = stopOperationResult{err: stopErr, record: record, stop: stop}
			}(index, pluginID)
		}
	}

	startStops(stopNow)

	select {
	case <-idle:
	case <-ctx.Done():
	}

	startStops(stopAfterStartup)

	stops.Wait()
	s.waitForStopFinalizers(ctx, stopResults)

	stopErrors := make([]error, len(stopResults))

	for index, result := range stopResults {
		stopErrors[index] = result.err
	}

	stopErrors = append(stopErrors, ctx.Err())

	return errors.Join(stopErrors...)
}

func (s *Supervisor) waitForStopFinalizers(ctx context.Context, results []stopOperationResult) {
	waitCtx, cancel := context.WithTimeout(ctx, s.cfg.FinalReapTimeout)

	defer cancel()

	var waiters sync.WaitGroup

	for index, result := range results {
		if result.record == nil {
			continue
		}

		if result.stop == nil {
			s.mu.Lock()

			if result.record.service != nil {
				results[index].err = result.record.service.lastStopErr
			}

			s.unlock()

			continue
		}

		waiters.Add(1)

		go func(index int, result stopOperationResult) {
			defer waiters.Done()

			if !stopFinished(waitCtx, result.stop.done) {
				return
			}

			results[index].err = result.stop.err
		}(index, result)
	}

	waiters.Wait()
}

func stopFinished(ctx context.Context, done <-chan struct{}) bool {
	select {
	case <-done:
		return true
	case <-ctx.Done():
		select {
		case <-done:
			return true
		default:
			return false
		}
	}
}

func (s *Supervisor) stopService(run *operationRun) error {
	if run == nil {
		return errSuperseded
	}

	return s.stopServiceWithReason(run, run.shutdownReason)
}

func (s *Supervisor) stopServiceWithReason(run *operationRun, reason core.ShutdownReason) error {
	if !s.isCurrent(run) {
		return errSuperseded
	}

	s.mu.Lock()

	if record := s.serviceRecordLocked(run.name); record != nil {
		s.clearPendingStartLocked(record)
	}

	s.unlock()

	stopTimeout := s.stopTimeoutFor(run.name, reason)
	stopContextTimeout := stopTimeout

	if reason == core.ShutdownReasonRemove {
		stopContextTimeout += s.cfg.FinalReapTimeout
	}

	stopCtx, cancel := context.WithTimeout(run.ctx, stopContextTimeout)

	defer cancel()

	kind := stopRelease

	if run.op == OpUpdating {
		kind = stopRestart
	}

	return s.stopProcessWithReason(stopCtx, run.name, kind, reason)
}

func (s *Supervisor) stopServiceForRemovalRun(run *operationRun) (CleanupResult, error) {
	if run == nil || !s.isCurrent(run) {
		return CleanupResult{}, errSuperseded
	}

	s.mu.Lock()

	savedResult := run.interruptedCleanup
	savedErr := run.interruptedCleanupErr
	run.interruptedCleanup = nil
	run.interruptedCleanupErr = nil

	s.unlock()

	if savedResult != nil {
		if errors.Is(savedErr, ErrServiceDidNotExit) {
			return *savedResult, savedErr
		}

		return *savedResult, nil
	}

	reason := run.shutdownReason
	err := s.stopServiceWithReason(run, reason)
	result := cleanupResultForStop(reason, err)

	if errors.Is(err, ErrServiceDidNotExit) {
		return result, err
	}

	return result, nil
}

func cleanupResultForStop(reason core.ShutdownReason, err error) CleanupResult {
	if reason == core.ShutdownReasonDisable {
		return CleanupResult{Status: CleanupKept, Err: err}
	}

	if errors.Is(err, context.DeadlineExceeded) {
		return CleanupResult{Status: CleanupTimeout, Err: err}
	}

	if err != nil {
		return CleanupResult{Status: CleanupFailed, Err: err}
	}

	return CleanupResult{Status: CleanupDone}
}

func (s *Supervisor) stopTimeoutFor(pluginID string, reason core.ShutdownReason) time.Duration {
	if reason != core.ShutdownReasonRemove {
		return s.cfg.StopTimeout
	}

	s.mu.Lock()

	record := s.serviceRecordLocked(pluginID)
	hosted := record != nil && record.service.spec.Runtime != ""

	s.unlock()

	if hosted {
		return s.cfg.RemovalStopTimeout
	}

	return s.cfg.StandaloneRemovalStopTimeout
}

func (s *Supervisor) stopProcess(ctx context.Context, pluginID string, kind stopKind) error {
	return s.stopProcessWithReason(ctx, pluginID, kind, core.ShutdownReasonStop)
}

func (s *Supervisor) stopProcessWithReason(ctx context.Context, pluginID string, kind stopKind, reason core.ShutdownReason) error {
	return s.stopProcessWithReapWait(ctx, pluginID, kind, waitForProcessReap, reason)
}

func (s *Supervisor) stopProcessBoundedWithReason(
	ctx context.Context,
	pluginID string,
	kind stopKind,
	reason core.ShutdownReason,
) error {
	return s.stopProcessWithReapWait(ctx, pluginID, kind, waitForProcessExitContext, reason)
}

func (s *Supervisor) stopProcessWithReapWait(
	ctx context.Context,
	pluginID string,
	kind stopKind,
	waitForReap processReapWait,
	reason core.ShutdownReason,
) error {
	stopTimeout := s.stopTimeoutFor(pluginID, reason)

	for {
		s.mu.Lock()

		record := s.serviceRecordLocked(pluginID)

		if record == nil {
			s.unlock()

			return nil
		}

		if launch := record.service.launching(); launch != nil {
			launchDone := launch.done
			restartCount := record.service.status.RestartCount

			s.stopRetryTimerLocked(pluginID)

			if kind != stopKeep {
				record.service.status = RuntimeStatus{State: StateStopped, RestartCount: restartCount}

				record.service.claimSlot()
			}

			s.unlock()

			select {
			case <-launchDone:
				continue
			case <-ctx.Done():
				return ctx.Err()
			}
		}

		if record.service.stop != nil {
			stop := record.service.stop

			if kind != stopKeep {
				stop.kind = max(stop.kind, kind)
				restartCount := record.service.status.RestartCount
				record.service.status = RuntimeStatus{State: StateStopped, RestartCount: restartCount}

				record.service.claimSlot()
			}

			s.unlock()

			select {
			case <-stop.done:
				return stop.err
			case <-ctx.Done():
				return ctx.Err()
			}
		}

		process, paths := record.service.process(), record.service.paths
		hosted := record.service.spec.Runtime != ""
		restartCount := record.service.status.RestartCount
		stop := &stopState{done: make(chan struct{}), kind: kind}
		record.service.stop = stop

		s.stopRetryTimerLocked(pluginID)

		if kind != stopKeep {
			record.service.status = RuntimeStatus{State: StateStopped, RestartCount: restartCount}

			record.service.claimSlot()
		}

		s.unlock()

		var stopErr error
		reaped := process == nil

		if process != nil {
			if err := writeShutdownReason(paths, reason); err != nil {
				s.cfg.Logger.Warn("shutdown reason file unavailable", "plugin", pluginID, "error", err)
			}

			if process.handle != nil {
				_ = process.handle.Terminate()
			}

			exited, waitErr := waitForProcessExitContext(ctx, process.exit.done, stopTimeout)
			reaped = exited

			if waitErr != nil {
				stopErr = errors.Join(stopErr, fmt.Errorf("stop service %q: %w", pluginID, waitErr))
			}

			if !exited {
				if reason == core.ShutdownReasonRemove {
					stopErr = errors.Join(stopErr, ErrCleanupTimeout)
				}

				if process.handle != nil {
					_ = process.handle.Kill()
				}

				var reapErr error

				reaped, reapErr = waitForReap(ctx, process.exit.done, s.cfg.FinalReapTimeout)

				if reapErr != nil {
					stopErr = errors.Join(stopErr, fmt.Errorf("reap service %q: %w", pluginID, reapErr))
				}

				if !reaped {
					stopErr = errors.Join(stopErr, fmt.Errorf("service %q %w", pluginID, ErrServiceDidNotExit))

					if process.handle != nil {
						s.cfg.Logger.Warn("service did not exit after kill", "plugin", pluginID, "pid", process.handle.Pid())
					}
				}
			}

			if reaped && reason == core.ShutdownReasonRemove && process.exit.err != nil {
				var exitErr *exec.ExitError

				if hosted && errors.As(process.exit.err, &exitErr) && exitErr.ExitCode() == 124 {
					stopErr = errors.Join(stopErr, ErrCleanupTimeout)
				} else {
					stopErr = errors.Join(stopErr, process.exit.err)
				}
			}
		}

		if !reaped {
			s.mu.Lock()

			if s.plugins[pluginID] == record && record.service.stop == stop {
				stop.err = stopErr
			}

			s.unlock()

			go s.finishStopAfterExit(pluginID, record, process, paths, stop)

			return stopErr
		}

		// The process is gone, so the stop is complete whatever happened to the caller's context while it waited. The
		// stop records what the finalizer would record, nil, so joiners and lastStopErr do not see the first caller's
		// context error; that caller still hears its own.
		return errors.Join(stopErr, s.finishStop(pluginID, record, process, paths, stop, nil))
	}
}

func (s *Supervisor) finishStopAfterExit(
	pluginID string,
	record *pluginRecord,
	process *registeredProcess,
	paths RuntimePaths,
	stop *stopState,
) {
	// One finalizer and retained record remain per never-exiting process until it or the daemon exits.
	if process != nil {
		<-process.exit.done
	}

	// Exact Wait completed, so a deferred reap timeout no longer makes stop incomplete.
	_ = s.finishStop(pluginID, record, process, paths, stop, nil)
}

func (s *Supervisor) finishStop(
	pluginID string,
	record *pluginRecord,
	process *registeredProcess,
	paths RuntimePaths,
	stop *stopState,
	stopErr error,
) error {
	if err := removeRuntimeEvidence(paths); err != nil {
		stopErr = errors.Join(stopErr, err)
	}

	s.mu.Lock()

	ownsProcess := record.service.process() == process

	if s.plugins[pluginID] != record || record.service.stop != stop || !ownsProcess {
		s.unlock()

		return stopErr
	}

	releaseSlot := stop.kind == stopRelease

	if process != nil {
		record.service.proc = nil
	}

	if releaseSlot {
		s.releaseServiceSlotLocked(record)

		record.service.claimSlot()
	}

	stop.err = stopErr
	record.service.lastStopErr = stopErr
	record.service.stop = nil

	close(stop.done)

	effects := s.settleAndAdmitLocked(pluginID)

	s.unlock()

	s.runEffects(effects)

	return stopErr
}
