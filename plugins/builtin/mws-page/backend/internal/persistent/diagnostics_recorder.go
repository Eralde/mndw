package persistent

import (
	"sort"
	"time"
)

// diagnosticsRecorder keeps only what the node state cannot say: when things
// happened, why a session changed and the last errors. Counts and per-node
// liveness are computed from the store's records when diagnostics are read.
// It has no lock; the target store guards it with its own mutex.
//
// Published values (errors, the last target change) are replaced, never
// changed in place, so a snapshot can share them with the recorder.
type diagnosticsRecorder struct {
	now     Clock
	global  Diagnostics
	targets map[string]*targetEvents
}

// targetEvents is one node's event history. name, mac and misses are captured
// when the node leaves the store so a removed entry keeps its last values.
type targetEvents struct {
	firstSeenAt         time.Time
	lastSeenAt          time.Time
	removedAt           time.Time
	sessionReason       string
	lastSessionChangeAt time.Time
	lastProbeAt         time.Time
	lastProbeOKAt       time.Time
	lastProbeStatus     int
	lastProbeError      *DiagnosticError
	lastTelemetryAt     time.Time
	lastTelemetryError  *DiagnosticError
	telemetry           TelemetryDiagnostics
	name                string
	mac                 string
	misses              int
}

func (e *targetEvents) present() bool {
	return e.removedAt.IsZero()
}

func newDiagnosticsRecorder(now Clock, base Diagnostics) *diagnosticsRecorder {
	return &diagnosticsRecorder{now: now, global: base, targets: make(map[string]*targetEvents)}
}

func (d *diagnosticsRecorder) connectionAttempt() {
	d.global.ConnectionAttempts++
}

func (d *diagnosticsRecorder) connected() {
	if !d.global.LastConnectedAt.IsZero() {
		d.global.ReconnectCount++
	}

	d.global.Connected = true
	d.global.LastConnectedAt = d.now()
}

func (d *diagnosticsRecorder) disconnected(reason string) {
	d.global.Connected = false
	d.global.LastDisconnectedAt = d.now()
	d.global.LastDisconnectReason = reason
}

func (d *diagnosticsRecorder) enumerated() {
	d.global.TargetEnumerations++
	d.global.LastTargetsAt = d.now()
}

func (d *diagnosticsRecorder) telemetrySuccess() {
	d.global.LastTelemetryAt = d.now()
}

func (d *diagnosticsRecorder) lastError(diagnostic DiagnosticError) {
	diagnostic.At = d.now()
	d.global.LastError = &diagnostic
}

func (d *diagnosticsRecorder) targetError(identity string, status int, err error) {
	d.lastError(*newDiagnosticError(identity, status, err, d.now(), targetDiagnosticMessages))
}

func (d *diagnosticsRecorder) targetTelemetrySuccess(identity string) {
	if events := d.targets[identity]; events != nil {
		events.lastTelemetryAt = d.now()
		events.lastTelemetryError = nil
	}
}

func (d *diagnosticsRecorder) targetTelemetryError(identity string, diagnostic DiagnosticError) {
	if events := d.targets[identity]; events != nil {
		diagnostic.At = d.now()
		events.lastTelemetryError = &diagnostic
	}
}

func (d *diagnosticsRecorder) telemetryPhase(identity, phase string, status int, err error) {
	now := d.now()
	events := d.targets[identity]

	if events == nil {
		// A phase can be reported before the node's first enumeration.
		events = &targetEvents{firstSeenAt: now}
		d.targets[identity] = events
	}

	diagnostic := phaseDiagnostics(&events.telemetry, phase)

	if diagnostic == nil {
		return
	}

	diagnostic.LastAttemptAt = now

	if err == nil && status == 200 {
		diagnostic.LastSuccessAt = now
	} else {
		diagnostic.LastError = newDiagnosticError(identity, status, err, now, newTelemetryDiagnosticMessages(phase))
	}
}

func (d *diagnosticsRecorder) targetChange(reason string, added, removed []string, at time.Time) {
	sort.Strings(added)
	sort.Strings(removed)

	d.global.LastTargetChange = &TargetChange{
		At: at, Reason: reason, Added: append([]string(nil), added...), Removed: append([]string(nil), removed...),
	}
}

// seen records that an enumeration listed the node and reports whether it was
// already present.
func (d *diagnosticsRecorder) seen(identity string, now time.Time) (wasPresent bool) {
	events, known := d.targets[identity]

	if !known {
		events = &targetEvents{firstSeenAt: now}
		d.targets[identity] = events
	}

	wasPresent = known && events.present()
	events.lastSeenAt = now
	events.removedAt = time.Time{}

	if !wasPresent {
		d.sessionChanged(identity, "target-added", now)
	}

	return wasPresent
}

func (d *diagnosticsRecorder) sessionChanged(identity, reason string, now time.Time) {
	if events := d.targets[identity]; events != nil {
		events.sessionReason = reason
		events.lastSessionChangeAt = now
	}
}

func (d *diagnosticsRecorder) probed(identity string, now time.Time, status int, diagnostic *DiagnosticError) {
	if events := d.targets[identity]; events != nil {
		events.lastProbeAt = now
		events.lastProbeStatus = status
		events.lastProbeError = diagnostic

		if diagnostic == nil {
			events.lastProbeOKAt = now
		}
	}
}

// gone marks the node as having left the store and keeps its last values.
func (d *diagnosticsRecorder) gone(identity, reason string, record targetRecord, now time.Time) {
	events := d.targets[identity]

	if events == nil {
		return
	}

	events.name = record.target.Name
	events.mac = record.target.MAC
	events.misses = 0

	if record.session != nil {
		events.misses = record.session.misses
	}

	events.removedAt = now

	d.sessionChanged(identity, reason, now)
}

// prune keeps the newest maxRecentTargetDiagnostics removed entries.
func (d *diagnosticsRecorder) prune() {
	var removed []string

	for identity, events := range d.targets {
		if !events.present() {
			removed = append(removed, identity)
		}
	}

	if len(removed) <= maxRecentTargetDiagnostics {
		return
	}

	sort.Slice(removed, func(i, j int) bool {
		return d.targets[removed[i]].removedAt.Before(d.targets[removed[j]].removedAt)
	})

	for _, identity := range removed[:len(removed)-maxRecentTargetDiagnostics] {
		delete(d.targets, identity)
	}
}

func (e *targetEvents) diagnostics(identity string) TargetDiagnostics {
	diagnostic := TargetDiagnostics{
		Identity:            identity,
		Name:                e.name,
		MAC:                 e.mac,
		Misses:              e.misses,
		SessionReason:       e.sessionReason,
		FirstSeenAt:         e.firstSeenAt,
		LastSeenAt:          e.lastSeenAt,
		RemovedAt:           e.removedAt,
		LastProbeAt:         e.lastProbeAt,
		LastProbeOKAt:       e.lastProbeOKAt,
		LastProbeError:      e.lastProbeError,
		LastTelemetryAt:     e.lastTelemetryAt,
		LastTelemetryError:  e.lastTelemetryError,
		Telemetry:           e.telemetry,
		LastSessionChangeAt: e.lastSessionChangeAt,
	}

	if e.lastProbeStatus != 0 {
		status := e.lastProbeStatus
		diagnostic.LastProbeStatus = &status
	}

	return diagnostic
}

func phaseDiagnostics(diagnostics *TelemetryDiagnostics, phase string) *TelemetryPhaseDiagnostics {
	switch phase {
	case "system":
		return &diagnostics.System
	case "cpuRrd":
		return &diagnostics.CPURRD
	case "memoryRrd":
		return &diagnostics.MemoryRRD
	default:
		return nil
	}
}
