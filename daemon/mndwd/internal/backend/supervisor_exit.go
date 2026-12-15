package backend

import (
	"errors"
	"os/exec"
	"time"
)

const (
	maxConsecutiveFailures = 5
	healthyServiceDuration = 60 * time.Second
)

func (s *Supervisor) observeProcessExit(pluginID string, process *registeredProcess) {
	err := process.exit.wait()

	var effects []effect

	s.mu.Lock()

	record := s.serviceRecordLocked(pluginID)

	if record == nil || record.service.stop != nil || record.service.process() != process {
		s.unlock()

		return
	}

	record.service.proc = nil

	plugin := s.plugins[pluginID]
	transition := s.transitionRecordLocked(pluginID)
	desiredChanged := plugin != nil && plugin.desired != nil && plugin.desired.Enabled &&
		!plugin.desired.Equal(record.service.spec)
	healthy := record.service.status.StartedAt != nil && s.now().Sub(*record.service.status.StartedAt) >= healthyServiceDuration
	lastExit, cause := exitStatusText(err)

	if healthy {
		record.service.status.ConsecutiveFailures = 0
	}

	if desiredChanged && transition != nil && transition.transition.intent == IntentRun && transition.transition.operation == OpNone {
		s.stopRetryTimerLocked(pluginID)

		record.service.status.State = StateStopped
		record.service.status.NextAttemptAt = nil

		s.keepRestartSlotLocked(record, *plugin.desired)

		s.markPendingStartLocked(record, *plugin.desired, false)

		reserved, reserveEffects := s.reserveForReconcileLocked(*plugin.desired)

		effects = append(effects, reserveEffects...)

		if !reserved {
			s.clearPendingStartLocked(record)
		}
	} else if record.service.status.State != StateStopped {
		if record.service.pending != nil {
			_, retry := recordFailure(&record.service.status, s.now(), lastExit, cause)

			if retry {
				s.stopRetryTimerOnlyLocked(record)

				record.service.status.NextAttemptAt = nil
			} else {
				s.stopRetryTimerLocked(pluginID)

				// Past the retry cutoff the plugin stays failed, so a start request for the spec it ran with
				// is dropped. A changed spec stays: it settles when the run in flight ends, or went through the
				// changed-spec branch above when no run is in flight.
				if record.service.pending.spec.Equal(record.service.spec) {
					s.clearPendingStartLocked(record)
				}
			}
		} else {
			s.transitionFailureLocked(record, pluginID, lastExit, cause)
		}
	}

	effects = append(effects, s.settleAndAdmitLocked(pluginID)...)

	s.unlock()

	s.runEffects(effects)
}

// exitStatusText returns the wait status text in the shape of os.ProcessState.String(): a nil wait error is a clean
// exit (status 0), an exit error carries its status, and any other wait error also follows a clean exit, so it stays
// as the cause.
func exitStatusText(err error) (string, error) {
	if err == nil {
		return "exit status 0", nil
	}

	var exitErr *exec.ExitError

	if errors.As(err, &exitErr) {
		return exitErr.Error(), nil
	}

	return "exit status 0", err
}

// recordFailure advances status into backoff or, past the retry cutoff, failed.
// It is deterministic over status plus the injected now and reports whether
// the caller should schedule a retry and after what delay.
func recordFailure(status *RuntimeStatus, now time.Time, lastExit string, err error) (time.Duration, bool) {
	status.ConsecutiveFailures++
	status.LastExit = lastExit
	status.LastError = ""

	if err != nil && err.Error() != lastExit {
		status.LastError = err.Error()
	}

	if status.ConsecutiveFailures >= maxConsecutiveFailures {
		status.State = StateFailed
		status.NextAttemptAt = nil

		return 0, false
	}

	delay := time.Second << (status.ConsecutiveFailures - 1)
	next := now.Add(delay)
	status.State = StateBackoff
	status.NextAttemptAt = &next

	return delay, true
}

func (s *Supervisor) transitionFailureLocked(record *pluginRecord, pluginID, lastExit string, err error) {
	delay, retry := recordFailure(&record.service.status, s.now(), lastExit, err)

	if retry {
		s.scheduleRetryLocked(pluginID, delay)
	} else {
		s.stopRetryTimerLocked(pluginID)
	}
}

func (s *Supervisor) stopRetryTimerLocked(pluginID string) {
	record := s.plugins[pluginID]

	if record == nil {
		return
	}

	s.stopRetryTimerOnlyLocked(record)

	s.prunePluginRecordLocked(pluginID)
}

func (s *Supervisor) stopRetryTimerOnlyLocked(record *pluginRecord) {
	if record.service == nil || record.service.retry == nil {
		return
	}

	if record.service.retry.timer != nil {
		record.service.retry.timer.Stop()
	}

	record.service.retry = nil
}

func (s *Supervisor) stopRetryTimersLocked() {
	for pluginID, record := range s.plugins {
		s.stopRetryTimerLocked(pluginID)
		s.clearPendingStartLocked(record)
	}
}

func (s *Supervisor) scheduleRetryLocked(pluginID string, delay time.Duration) {
	s.stopRetryTimerLocked(pluginID)

	if s.shuttingDown || s.lifetimeCtx.Err() != nil {
		return
	}

	record := s.ensurePluginRecordLocked(pluginID)
	plugin := s.plugins[pluginID]

	if plugin == nil || plugin.desired == nil || !plugin.desired.Enabled {
		return
	}

	retrySpec := *plugin.desired
	retrySpec.Args = append([]string(nil), plugin.desired.Args...)
	retryTargetGen := s.transitionGenerationLocked(pluginID)
	service := s.serviceRecordLocked(pluginID)

	if service == nil {
		return
	}

	state := &retryState{}
	state.timer = time.AfterFunc(delay, func() {
		if callbackDone := s.hooks.retryCallbackDone; callbackDone != nil {
			defer callbackDone(pluginID)
		}

		if callbackStarting := s.hooks.retryCallbackStarting; callbackStarting != nil {
			callbackStarting(pluginID)
		}

		s.mu.Lock()

		current := s.serviceRecordLocked(pluginID)

		if s.plugins[pluginID] != record || current == nil || current.service.retry != state {
			s.unlock()

			return
		}

		current.service.retry = nil

		if !s.pendingStartEligibleLocked(pluginID, retrySpec, retryTargetGen) {
			s.unlock()

			return
		}

		if current.service.proc != nil || current.service.stop != nil {
			s.markPendingStartLocked(record, retrySpec, true)

			s.unlock()

			return
		}

		if current.service.status.State != StateBackoff {
			s.unlock()

			return
		}

		effects := s.trackDesiredStartupLocked(retrySpec)

		s.unlock()

		s.runEffects(effects)
	})
	service.service.retry = state
}
