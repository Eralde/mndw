package backend

import (
	"fmt"
	"runtime"
	"slices"
	"strings"
	"sync"
)

type invariantID string

// I1, no launch alongside a child: serviceState.proc holds one procPhase.
// I5, a registered phase carries its child: procRegistered holds the process.
// I6, retry bool and spec stay together in the *startRequest at serviceState.pending.
// I8, a plugin without a service has no service state: pluginRecord.service is nil.
const (
	// I2: a launch or child process means the plugin has a slot.
	invProcessWithoutSlot invariantID = "process-without-slot"
	// I3: a Reconcile reservation has no launch or process before a start takes it.
	invReservationWithProcess invariantID = "reservation-with-process"
	// I4: a stop in progress has its done channel.
	invStopWithoutDoneChannel invariantID = "stop-without-done-channel"
	// I7: reservedServices equals the number of records that hold a slot.
	invSlotCountMismatch invariantID = "slot-count-mismatch"
	// I9: an operation is set exactly when an unfinished run exists.
	invOperationRunMismatch invariantID = "operation-run-mismatch"
	// I10: Ready only with a registered process.
	invReadyWithoutRegisteredProcess invariantID = "ready-without-registered-process"
	// I11: a retry timer only for a wanted, enabled plugin.
	invRetryTimerForUnwantedPlugin invariantID = "retry-timer-for-unwanted-plugin"
	// I12: no launch while a stop is in progress.
	invStopDuringLaunch invariantID = "stop-during-launch"
	// I13: while a slot is free, no admissible plugin waits for one.
	invWaiterWithFreeSlot invariantID = "waiter-with-free-slot"
	// I14: a held slot without a process has a stop, pending start, startup ticket, Backoff wait or running operation.
	invHeldSlotWithoutOwner invariantID = "held-slot-without-owner"
)

type invariantMode int

const (
	invariantEnforced invariantMode = iota
	invariantObserved
	invariantFixture
)

var invariantModes = map[invariantID]invariantMode{
	invProcessWithoutSlot:            invariantEnforced,
	invReservationWithProcess:        invariantEnforced,
	invStopWithoutDoneChannel:        invariantEnforced,
	invSlotCountMismatch:             invariantEnforced,
	invOperationRunMismatch:          invariantEnforced,
	invReadyWithoutRegisteredProcess: invariantEnforced,
	invRetryTimerForUnwantedPlugin:   invariantEnforced,
	invStopDuringLaunch:              invariantEnforced,
	invWaiterWithFreeSlot:            invariantEnforced,
	invHeldSlotWithoutOwner:          invariantEnforced,
}

type invariantViolation struct {
	ID       invariantID
	PluginID string
	Detail   string
}

type invariantRecord struct {
	invariantViolation
	Site string
	Mode invariantMode
}

type invariantFixtureDeclaration struct {
	PluginID string
	ID       invariantID
	Reason   string
}

type invariantRecordKey struct {
	ID       invariantID
	PluginID string
	Site     string
	Mode     invariantMode
}

// invariantState is what the checker keeps per supervisor. Guarded by the supervisor's mu, like the state it checks.
type invariantState struct {
	off                   bool
	createdAt, createdBy  string
	records               []invariantRecord
	fixtureExempt         map[*pluginRecord]map[invariantID]struct{}
	declaredFixtureExempt map[string]map[invariantID]string
	seen                  map[invariantRecordKey]struct{}
	dropped               map[invariantMode]int
}

// invariantWatch lists every supervisor the package's tests create, in order, for TestMain's audit.
var invariantWatch struct {
	mu          sync.Mutex
	supervisors []*Supervisor
	states      map[*Supervisor]*invariantState
}

func init() {
	supervisorCreated = watchInvariants
}

const invariantRecordLimit = 100

func captureInvariantCreationSite() (string, string) {
	programCounters := make([]uintptr, 32)
	count := runtime.Callers(2, programCounters)
	frames := runtime.CallersFrames(programCounters[:count])

	for frame, more := frames.Next(); more; frame, more = frames.Next() {
		function := frame.Function

		if closure := strings.Index(function, ".func"); closure >= 0 {
			function = function[:closure]
		}

		createdBy := function

		if separator := strings.LastIndex(function, "."); separator >= 0 {
			function = function[separator+1:]
		}

		if strings.HasPrefix(function, "Test") {
			return fmt.Sprintf("%s:%d", frame.File, frame.Line), createdBy
		}
	}

	return "", ""
}

func watchInvariants(s *Supervisor) {
	state := &invariantState{}
	state.createdAt, state.createdBy = captureInvariantCreationSite()

	invariantWatch.mu.Lock()

	if invariantWatch.states == nil {
		invariantWatch.states = make(map[*Supervisor]*invariantState)
	}

	invariantWatch.supervisors = append(invariantWatch.supervisors, s)
	invariantWatch.states[s] = state

	invariantWatch.mu.Unlock()

	// The closure holds its state: an unlock never takes invariantWatch.mu, so the global lock does not sit under
	// every supervisor's unlock and the race tests keep their timing.
	s.hooks.beforeUnlock = func() {
		if !state.off {
			s.recordInvariantViolationsLocked(state, invariantUnlockSite())
		}
	}
}

func invariantsOf(s *Supervisor) *invariantState {
	invariantWatch.mu.Lock()

	state := invariantWatch.states[s]

	invariantWatch.mu.Unlock()

	if state == nil {
		panic("invariant state missing: supervisorCreated did not run for this supervisor")
	}

	return state
}

func (s *Supervisor) recordInvariantViolationsLocked(state *invariantState, site string) {
	violations := s.checkInvariantsLocked()
	current := make(map[*pluginRecord]map[invariantID]struct{})

	for _, violation := range violations {
		if record := s.plugins[violation.PluginID]; record != nil {
			if current[record] == nil {
				current[record] = make(map[invariantID]struct{})
			}

			current[record][violation.ID] = struct{}{}
		}
	}

	for record, exemptIDs := range state.fixtureExempt {
		currentIDs := current[record]

		for id := range exemptIDs {
			if _, stillViolated := currentIDs[id]; !stillViolated {
				delete(exemptIDs, id)
			}
		}

		if len(exemptIDs) == 0 {
			delete(state.fixtureExempt, record)
		}
	}

	if len(violations) == 0 {
		return
	}

	if state.seen == nil {
		state.seen = make(map[invariantRecordKey]struct{})
	}

	modeCounts := make(map[invariantMode]int)

	for _, record := range state.records {
		modeCounts[record.Mode]++
	}

	for _, violation := range violations {
		mode := invariantModes[violation.ID]

		if _, declared := state.declaredFixtureExempt[violation.PluginID][violation.ID]; declared {
			mode = invariantFixture
		} else if record := s.plugins[violation.PluginID]; record != nil {
			if _, fixture := state.fixtureExempt[record][violation.ID]; fixture {
				mode = invariantFixture
			}
		}

		key := invariantRecordKey{ID: violation.ID, PluginID: violation.PluginID, Site: site, Mode: mode}

		if _, seen := state.seen[key]; seen {
			continue
		}

		state.seen[key] = struct{}{}

		if mode != invariantEnforced && modeCounts[mode] >= invariantRecordLimit {
			if state.dropped == nil {
				state.dropped = make(map[invariantMode]int)
			}

			state.dropped[mode]++

			continue
		}

		state.records = append(state.records, invariantRecord{
			invariantViolation: violation,
			Site:               site,
			Mode:               mode,
		})
		modeCounts[mode]++
	}
}

func invariantUnlockSite() string {
	programCounters := make([]uintptr, 8)
	count := runtime.Callers(0, programCounters)
	frames := runtime.CallersFrames(programCounters[:count])

	frame, more := frames.Next()

	for {
		if strings.HasSuffix(frame.Function, "(*Supervisor).unlock") {
			caller, _ := frames.Next()

			if caller.Function == "" {
				return "unknown"
			}

			return caller.Function
		}

		if !more {
			return "unknown"
		}

		frame, more = frames.Next()
	}
}

// checkInvariantsLocked checks supervisor state while the caller holds s.mu.
// It only inspects in-memory state and does not call hooks or wait on other work.
func (s *Supervisor) checkInvariantsLocked() []invariantViolation {
	var violations []invariantViolation

	if violation, ok := checkSlotCountMismatch(s); ok {
		violations = append(violations, violation)
	}

	// The gate mirrors admissionOpenLocked: while admission is closed, waiter-with-free-slot says nothing about
	// admitLocked.
	shouldCheckWaiterWithFreeSlot := !s.shuttingDown && (s.lifetimeCtx == nil || s.lifetimeCtx.Err() == nil) && s.startDesired != nil &&
		s.reservedServices < s.cfg.Limits.MaxSupervisedServices

	for pluginID, record := range s.plugins {
		if record == nil {
			continue
		}

		if violation, ok := checkProcessWithoutSlot(pluginID, record); ok {
			violations = append(violations, violation)
		}

		if violation, ok := checkReservationWithProcess(pluginID, record); ok {
			violations = append(violations, violation)
		}

		if violation, ok := checkStopWithoutDoneChannel(pluginID, record); ok {
			violations = append(violations, violation)
		}

		if violation, ok := checkOperationRunMismatch(pluginID, record); ok {
			violations = append(violations, violation)
		}

		if violation, ok := checkReadyWithoutRegisteredProcess(pluginID, record); ok {
			violations = append(violations, violation)
		}

		if violation, ok := checkRetryTimerForUnwantedPlugin(pluginID, record); ok {
			violations = append(violations, violation)
		}

		if violation, ok := checkStopDuringLaunch(pluginID, record); ok {
			violations = append(violations, violation)
		}

		if shouldCheckWaiterWithFreeSlot {
			if violation, ok := checkWaiterWithFreeSlot(pluginID, record, s.reservedServices, s.cfg.Limits.MaxSupervisedServices); ok {
				violations = append(violations, violation)
			}
		}

		if violation, ok := checkHeldSlotWithoutOwner(pluginID, record); ok {
			violations = append(violations, violation)
		}
	}

	if len(violations) > 1 {
		slices.SortStableFunc(violations, func(left, right invariantViolation) int {
			return strings.Compare(left.PluginID, right.PluginID)
		})
	}

	return violations
}

// invariantPhaseName names the process phase for violation details.
func invariantPhaseName(phase procPhase) string {
	switch phase.(type) {
	case procLaunching:
		return "launching"
	case procStarted:
		return "started"
	case procRegistered:
		return "registered"
	default:
		return "none"
	}
}

func checkProcessWithoutSlot(pluginID string, record *pluginRecord) (invariantViolation, bool) {
	if record.phase() == nil || record.slot() != slotNone {
		return invariantViolation{}, false
	}

	return invariantViolation{
		ID:       invProcessWithoutSlot,
		PluginID: pluginID,
		Detail:   fmt.Sprintf("proc=%s slot=%s", invariantPhaseName(record.phase()), record.slot()),
	}, true
}

func checkReservationWithProcess(pluginID string, record *pluginRecord) (invariantViolation, bool) {
	if record.slot() != slotReservedByReconcile || record.phase() == nil {
		return invariantViolation{}, false
	}

	return invariantViolation{
		ID:       invReservationWithProcess,
		PluginID: pluginID,
		Detail: fmt.Sprintf(
			"slot=%s proc=%s",
			record.slot(),
			invariantPhaseName(record.phase()),
		),
	}, true
}

func checkStopWithoutDoneChannel(pluginID string, record *pluginRecord) (invariantViolation, bool) {
	stop := record.service != nil && record.service.stop != nil

	if !stop || record.service.stop.done != nil {
		return invariantViolation{}, false
	}

	return invariantViolation{
		ID:       invStopWithoutDoneChannel,
		PluginID: pluginID,
		Detail:   fmt.Sprintf("stop=%t done=%t", stop, record.service.stop.done != nil),
	}, true
}

func checkSlotCountMismatch(s *Supervisor) (invariantViolation, bool) {
	slotRecords := 0

	for _, record := range s.plugins {
		if record != nil && record.slot() != slotNone {
			slotRecords++
		}
	}

	if s.reservedServices == slotRecords {
		return invariantViolation{}, false
	}

	return invariantViolation{
		ID:     invSlotCountMismatch,
		Detail: fmt.Sprintf("reservedServices=%d slotRecords=%d", s.reservedServices, slotRecords),
	}, true
}

func checkOperationRunMismatch(pluginID string, record *pluginRecord) (invariantViolation, bool) {
	transition := record.transition

	if transition == nil {
		return invariantViolation{}, false
	}

	runCompleted := transition.run != nil && transition.run.completed
	runActive := transition.run != nil && !transition.run.completed

	if (transition.operation != OpNone) == runActive {
		return invariantViolation{}, false
	}

	return invariantViolation{
		ID:       invOperationRunMismatch,
		PluginID: pluginID,
		Detail:   fmt.Sprintf("transition=true operation=%d runActive=%t runCompleted=%t", transition.operation, runActive, runCompleted),
	}, true
}

func checkReadyWithoutRegisteredProcess(pluginID string, record *pluginRecord) (invariantViolation, bool) {
	status := RuntimeStatus{}

	if record.service != nil {
		status = record.service.status
	}

	registered := record.service != nil && record.service.process() != nil && record.service.registered()

	if status.State != StateReady || registered {
		return invariantViolation{}, false
	}

	return invariantViolation{
		ID:       invReadyWithoutRegisteredProcess,
		PluginID: pluginID,
		Detail:   fmt.Sprintf("status.State=%q proc=%s", status.State, invariantPhaseName(record.phase())),
	}, true
}

func checkRetryTimerForUnwantedPlugin(pluginID string, record *pluginRecord) (invariantViolation, bool) {
	retry := record.service != nil && record.service.retry != nil

	if !retry || (record.desired != nil && record.desired.Enabled) {
		return invariantViolation{}, false
	}

	desiredEnabled := record.desired != nil && record.desired.Enabled

	return invariantViolation{
		ID:       invRetryTimerForUnwantedPlugin,
		PluginID: pluginID,
		Detail:   fmt.Sprintf("retry=true desiredPresent=%t desiredEnabled=%t", record.desired != nil, desiredEnabled),
	}, true
}

func checkStopDuringLaunch(pluginID string, record *pluginRecord) (invariantViolation, bool) {
	stop := record.service != nil && record.service.stop != nil

	if !stop || record.service.launching() == nil {
		return invariantViolation{}, false
	}

	return invariantViolation{ID: invStopDuringLaunch, PluginID: pluginID, Detail: "stop=true proc=launching"}, true
}

func checkWaiterWithFreeSlot(pluginID string, record *pluginRecord, reservedServices int, maxServices int) (invariantViolation, bool) {
	// admitLocked compares desired with a copy, so service.spec is not part of admissibility.
	// reserveForReconcileLocked rejects records with an active stop state.
	status := RuntimeStatus{}

	if record.service != nil {
		status = record.service.status
	}

	transition := record.transition
	stop := record.service != nil && record.service.stop != nil

	if status.State != StateCapacityBlocked || record.service == nil || record.desired == nil ||
		!record.desired.Enabled || record.slot() != slotNone || stop || transition == nil ||
		transition.operation != OpNone || transition.intent != IntentRun {
		return invariantViolation{}, false
	}

	return invariantViolation{
		ID:       invWaiterWithFreeSlot,
		PluginID: pluginID,
		Detail: fmt.Sprintf(
			"reservedServices=%d maxSupervisedServices=%d status.State=%q service=%t desired.Enabled=%t slot=%s stop=%t transition=%t operation=%d intent=%d",
			reservedServices,
			maxServices,
			status.State,
			record.service != nil,
			record.desired.Enabled,
			record.slot(),
			stop,
			transition != nil,
			transition.operation,
			transition.intent,
		),
	}, true
}

func checkHeldSlotWithoutOwner(pluginID string, record *pluginRecord) (invariantViolation, bool) {
	status := RuntimeStatus{}

	if record.service != nil {
		status = record.service.status
	}

	activeRun := record.transition != nil && record.transition.run != nil && !record.transition.run.completed
	stop := record.service != nil && record.service.stop != nil
	pending := record.pendingRequest() != nil
	startup := record.service != nil && record.service.startup != nil

	if record.slot() != slotHeld || record.phase() != nil ||
		stop || pending || startup || status.State == StateBackoff || activeRun {
		return invariantViolation{}, false
	}

	return invariantViolation{
		ID:       invHeldSlotWithoutOwner,
		PluginID: pluginID,
		Detail: fmt.Sprintf(
			"slot=%s proc=%s stop=%t pending=%t startup=%t status.State=%q activeRun=%t",
			record.slot(),
			invariantPhaseName(record.phase()),
			stop,
			pending,
			startup,
			status.State,
			activeRun,
		),
	}, true
}
