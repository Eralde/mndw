package backend

type startupEffect struct {
	spec   ServiceSpec
	ticket *startupTicket
	start  func(ServiceSpec)
}

func (e startupEffect) run(s *Supervisor) {
	go func() {
		defer func() {
			s.mu.Lock()

			if record := s.serviceRecordLocked(e.spec.PluginID); record != nil && record.service.startup == e.ticket {
				record.service.startup = nil
			}

			s.doneStartupLocked()

			s.unlock()
		}()

		e.start(e.spec)
	}()
}

// addStartupLocked, doneStartupLocked, and startupsIdleLocked require Supervisor.mu held.
func (s *Supervisor) addStartupLocked() {
	if s.startups == 0 {
		s.startupsIdle = make(chan struct{})
	}

	s.startups++
}

func (s *Supervisor) doneStartupLocked() {
	if s.startups == 0 {
		panic("startup count underflow")
	}

	s.startups--

	if s.startups == 0 {
		close(s.startupsIdle)

		s.startupsIdle = nil
	}
}

func (s *Supervisor) startupsIdleLocked() <-chan struct{} {
	if s.startups > 0 {
		return s.startupsIdle
	}

	idle := make(chan struct{})

	close(idle)

	return idle
}

func (s *Supervisor) setDesiredLocked(pluginID string, desired *ServiceSpec) {
	if desired == nil {
		if record := s.plugins[pluginID]; record != nil {
			s.clearPendingStartLocked(record)

			record.desired = nil

			s.prunePluginRecordLocked(pluginID)
		}

		return
	}

	record := s.ensurePluginRecordLocked(pluginID)

	if pending := record.pendingRequest(); pending != nil && !pending.spec.Equal(*desired) {
		s.clearPendingStartLocked(record)
	}

	desiredCopy := *desired
	record.desired = &desiredCopy
}

func (s *Supervisor) clearDesiredLocked() {
	for pluginID, record := range s.plugins {
		if record.desired != nil {
			record.desired = nil

			s.prunePluginRecordLocked(pluginID)
		}
	}
}

func (s *Supervisor) beginDesiredStartupOutcome(spec ServiceSpec) beginOutcome {
	s.mu.Lock()

	defer s.unlock()

	desired := s.plugins[spec.PluginID]
	transitionRecord := s.transitionRecordLocked(spec.PluginID)

	if s.shuttingDown || s.lifetimeCtx.Err() != nil || desired == nil || desired.desired == nil || !desired.desired.Enabled ||
		!desired.desired.Equal(spec) || transitionRecord == nil || transitionRecord.transition.intent != IntentRun ||
		transitionRecord.transition.operation != OpNone {
		return beginOutcome{conflict: true}
	}

	if service := s.serviceRecordLocked(spec.PluginID); service != nil {
		service.service.startup = nil
	}

	return s.beginLocked(spec.PluginID, OpStarting, IntentRun)
}

func (s *Supervisor) beginDesiredStartup(spec ServiceSpec) lifecycleOperation {
	return lifecycleOperationFromOutcome(s.beginDesiredStartupOutcome(spec))
}

func (s *Supervisor) startDesiredService(token *lifecycleToken, spec ServiceSpec) error {
	if !s.isLifecycleCurrent(token) {
		return errSuperseded
	}

	return s.startService(token.run, spec)
}

func (s *Supervisor) trackDesiredStartupLocked(spec ServiceSpec) []effect {
	if s.shuttingDown || s.lifetimeCtx.Err() != nil || s.startDesired == nil {
		return nil
	}

	desiredRecord := s.plugins[spec.PluginID]
	serviceRecord := s.serviceRecordLocked(spec.PluginID)
	transitionRecord := s.transitionRecordLocked(spec.PluginID)

	if desiredRecord == nil || desiredRecord.desired == nil || !desiredRecord.desired.Enabled ||
		!desiredRecord.desired.Equal(spec) || serviceRecord == nil || transitionRecord == nil || transitionRecord.transition.intent != IntentRun ||
		transitionRecord.transition.operation != OpNone {
		return nil
	}

	if serviceRecord.service.launching() != nil || serviceRecord.service.stop != nil ||
		(serviceRecord.service.process() != nil && serviceRecord.service.spec.Equal(spec)) {
		s.markPendingStartLocked(serviceRecord, spec, false)

		return nil
	}

	if serviceRecord.service.startup != nil {
		return nil
	}

	ticket := &startupTicket{spec: spec}
	serviceRecord.service.startup = ticket

	s.addStartupLocked()

	return []effect{startupEffect{spec: spec, ticket: ticket, start: s.startDesired}}
}

func (s *Supervisor) markPendingStartLocked(record *pluginRecord, spec ServiceSpec, retry bool) {
	s.stopRetryTimerLocked(spec.PluginID)

	spec.Args = append([]string(nil), spec.Args...)

	record.service.pending = &startRequest{
		spec:       spec,
		retry:      retry,
		generation: s.transitionGenerationLocked(spec.PluginID),
	}
}

func (s *Supervisor) launchDesiredStartup(spec ServiceSpec) {
	s.mu.Lock()

	effects := s.trackDesiredStartupLocked(spec)

	s.unlock()

	s.runEffects(effects)
}

func (s *Supervisor) pendingStartEligibleLocked(pluginID string, spec ServiceSpec, generation uint64) bool {
	plugin := s.plugins[pluginID]
	service := s.serviceRecordLocked(pluginID)
	transition := s.transitionRecordLocked(pluginID)

	return !s.shuttingDown && s.lifetimeCtx.Err() == nil && plugin != nil && plugin.desired != nil &&
		plugin.desired.Enabled && plugin.desired.Equal(spec) && service != nil && transition != nil &&
		transition.transition.intent == IntentRun && transition.transition.operation == OpNone &&
		s.transitionGenerationLocked(pluginID) == generation
}

func (s *Supervisor) clearPendingStartLocked(record *pluginRecord) {
	if record.service != nil {
		record.service.pending = nil
	}
}

// settleLocked decides whether the pending start may run now and returns effects for the caller to run after unlocking.
func (s *Supervisor) settleLocked(pluginID string) []effect {
	record := s.serviceRecordLocked(pluginID)
	plugin := s.plugins[pluginID]
	transition := s.transitionRecordLocked(pluginID)

	if record == nil || plugin == nil || transition == nil || record.service.pending == nil {
		return nil
	}

	if record.service.proc != nil || record.service.stop != nil || transition.transition.operation != OpNone {
		return nil
	}

	request := record.service.pending
	spec := request.spec

	if !s.pendingStartEligibleLocked(pluginID, spec, request.generation) {
		s.clearPendingStartLocked(record)

		return nil
	}

	if request.retry && record.service.status.State != StateBackoff {
		s.clearPendingStartLocked(record)

		return nil
	}

	if !record.service.spec.Equal(spec) && record.service.slot != slotNone {
		record.service.status.State = StateStopped
		record.service.status.NextAttemptAt = nil

		s.keepRestartSlotLocked(record, spec)
	}

	reserved, effects := s.reserveForReconcileLocked(spec)

	s.clearPendingStartLocked(record)

	if !reserved {
		return effects
	}

	record.service.status.NextAttemptAt = nil

	return append(effects, s.trackDesiredStartupLocked(spec)...)
}
