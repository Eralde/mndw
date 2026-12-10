package backend

import (
	"context"
	"slices"
)

type reconcilePlan struct {
	startIDs  []string
	stopIDs   []string
	removeIDs []string
	// effects start plugins that admission handed a slot to ahead of a candidate; the caller runs them.
	effects []effect
}

// removalNeedsServiceLocked reports whether a removal run would do physical work for the plugin: stop a launch or a
// child, join a stop already in flight, or release a slot. Without one the run would only publish another
// plugin.stopped event, so Reconcile leaves the removal-pending plugin alone.
func (s *Supervisor) removalNeedsServiceLocked(pluginID string) bool {
	record := s.serviceRecordLocked(pluginID)

	if record == nil {
		return false
	}

	service := record.service

	return service.launching() != nil || service.process() != nil || service.stop != nil || service.slot != slotNone
}

func (s *Supervisor) reconcileEpochSnapshot() uint64 {
	s.mu.Lock()

	defer s.unlock()

	return s.reconcileEpoch
}

func (s *Supervisor) Reconcile(ctx context.Context, specs []ServiceSpec) reconcilePlan {
	plan, _ := s.reconcile(ctx, specs, nil)

	return plan
}

func (s *Supervisor) reconcileAtEpoch(ctx context.Context, specs []ServiceSpec, epoch uint64) (reconcilePlan, bool) {
	return s.reconcile(ctx, specs, &epoch)
}

func (s *Supervisor) reconcile(ctx context.Context, specs []ServiceSpec, epoch *uint64) (reconcilePlan, bool) {
	if ctx == nil {
		ctx = context.Background()
	}

	if ctx.Err() != nil {
		return reconcilePlan{}, true
	}

	ordered := slices.Clone(specs)

	slices.SortStableFunc(ordered, func(left, right ServiceSpec) int {
		if lessServiceSpec(left, right) {
			return -1
		}

		if lessServiceSpec(right, left) {
			return 1
		}

		return 0
	})

	s.mu.Lock()

	defer s.unlock()

	if ctx.Err() != nil || s.shuttingDown || s.lifetimeCtx.Err() != nil {
		return reconcilePlan{}, true
	}

	if epoch != nil && *epoch != s.reconcileEpoch {
		return reconcilePlan{}, false
	}

	plan := reconcilePlan{}
	authoritative := make(map[string]struct{}, len(ordered))

	for _, spec := range ordered {
		authoritative[spec.PluginID] = struct{}{}
		want := IntentStop

		if spec.RemovalPending {
			want = IntentRemove
		} else if spec.Enabled {
			want = IntentRun
		}

		if want != IntentRun {
			s.stopRetryTimerLocked(spec.PluginID)

			if record := s.plugins[spec.PluginID]; record != nil {
				s.clearPendingStartLocked(record)
			}
		}

		transitionRecord := s.transitionRecordLocked(spec.PluginID)

		if transitionRecord == nil {
			transitionRecord = s.ensureTransitionRecordLocked(spec.PluginID)
			transitionRecord.transition.intent = want
			transitionRecord.transition.operation = OpNone
		} else if transitionRecord.transition.operation == OpNone && transitionRecord.transition.intent != IntentRemove {
			transitionRecord.transition.intent = want
		}

		if transitionRecord.transition.operation != OpNone {
			continue
		}

		if transitionRecord.transition.intent == IntentRemove {
			s.setDesiredLocked(spec.PluginID, nil)

			if s.removalNeedsServiceLocked(spec.PluginID) {
				plan.removeIDs = append(plan.removeIDs, spec.PluginID)
			}

			continue
		}

		spec.Enabled = transitionRecord.transition.intent == IntentRun && spec.Enabled

		s.setDesiredLocked(spec.PluginID, &spec)

		service := s.serviceRecordLocked(spec.PluginID)

		if service != nil && !service.service.spec.Equal(spec) {
			s.stopRetryTimerLocked(spec.PluginID)
		}

		if transitionRecord.transition.intent == IntentStop {
			if service != nil && (service.service.status.State != StateStopped || service.service.slot != slotNone) {
				plan.stopIDs = append(plan.stopIDs, spec.PluginID)
			}

			continue
		}

		if service == nil || service.service.status.State == StateStopped || service.service.status.State == StateCapacityBlocked ||
			!service.service.spec.Equal(spec) {
			reserved, effects := s.reserveForReconcileLocked(spec)

			plan.effects = append(plan.effects, effects...)

			if !reserved && service != nil && service.service.stop != nil {
				s.markPendingStartLocked(service, spec, false)
			}

			if reserved {
				plan.startIDs = append(plan.startIDs, spec.PluginID)
			}
		}
	}

	for pluginID, service := range s.plugins {
		if service.service == nil {
			continue
		}

		if _, exists := authoritative[pluginID]; exists {
			continue
		}

		s.setDesiredLocked(pluginID, nil)
		s.stopRetryTimerLocked(pluginID)

		transitionRecord := s.transitionRecordLocked(pluginID)

		if transitionRecord != nil && transitionRecord.transition.operation != OpNone {
			continue
		}

		if transitionRecord == nil {
			transitionRecord = s.ensureTransitionRecordLocked(pluginID)
			transitionRecord.transition.intent = IntentRemove
			transitionRecord.transition.operation = OpNone
		} else {
			transitionRecord.transition.intent = IntentRemove
		}

		if s.removalNeedsServiceLocked(pluginID) {
			plan.removeIDs = append(plan.removeIDs, pluginID)
		}
	}

	slices.Sort(plan.stopIDs)
	slices.Sort(plan.removeIDs)

	return plan, true
}
