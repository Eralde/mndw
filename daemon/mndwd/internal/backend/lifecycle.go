package backend

import (
	"context"
	"errors"
	"fmt"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/registry"
)

var (
	ErrLifecycleConflict = errors.New("lifecycle conflict")
	ErrCleanupTimeout    = fmt.Errorf("%w: backend cleanup timed out", context.DeadlineExceeded)
	// ErrServiceDidNotExit reports that a service still owned its process after the kill and reap window.
	ErrServiceDidNotExit = errors.New("did not exit after kill")
	// ErrRemovalPending reports the refusal of a lifecycle operation because the plugin has the remove intent: only
	// install and delete are admitted until a delete finishes the removal. It wraps ErrLifecycleConflict because the
	// request answers the same 409.
	ErrRemovalPending    = fmt.Errorf("%w: plugin is pending removal", ErrLifecycleConflict)
	ErrForceStopTerminal = errors.New("force stop terminal")
	errWorkPanic         = errors.New("lifecycle work panic")
)

// LifecycleControl exposes generation-bound physical service work.
type LifecycleControl interface {
	StartPlugin(plugin *registry.Plugin) error
	StopService() error
	// StopServiceForRemoval returns the supervisor's observed cleanup result for a delete lifecycle run.
	StopServiceForRemoval() (CleanupResult, error)
	// DropService retires the prior service record on a replacement install or an update whose new manifest has no
	// backend. Updates stop the service first; a replacement upload of a removal-pending plugin fails while it still
	// owns a process, slot, or stop. Both call it after persisting the new manifest.
	DropService() error
	IsCurrent() bool
}

// CleanupStatus is what mndwd can observe about backend cleanup while deleting a plugin.
type CleanupStatus string

const (
	CleanupDone    CleanupStatus = "done"
	CleanupFailed  CleanupStatus = "failed"
	CleanupTimeout CleanupStatus = "timeout"
	CleanupKept    CleanupStatus = "kept"
	CleanupNotRun  CleanupStatus = "not-run"
	CleanupNone    CleanupStatus = "none"
)

// CleanupResult carries a cleanup outcome independently from lifecycle errors that must stop deletion.
type CleanupResult struct {
	Status CleanupStatus
	Err    error
}

type lifecycleControl struct {
	runtime *Runtime
	token   *lifecycleToken
}

func (c *lifecycleControl) StartPlugin(plugin *registry.Plugin) error {
	if !c.IsCurrent() {
		return errSuperseded
	}

	spec, ok := c.runtime.serviceSpec(plugin)

	if !ok {
		return nil
	}

	return c.runtime.supervisor.startServiceForLifecycle(c.token, spec)
}

func (c *lifecycleControl) StopService() error {
	if !c.IsCurrent() {
		return errSuperseded
	}

	return c.runtime.supervisor.stopServiceForLifecycle(c.token)
}

func (c *lifecycleControl) StopServiceForRemoval() (CleanupResult, error) {
	if !c.IsCurrent() {
		return CleanupResult{}, errSuperseded
	}

	return c.runtime.supervisor.stopServiceForRemoval(c.token)
}

func (c *lifecycleControl) stopServiceWithReason(reason core.ShutdownReason) error {
	if !c.IsCurrent() {
		return errSuperseded
	}

	return c.runtime.supervisor.stopServiceForLifecycleWithReason(c.token, reason)
}

func (c *lifecycleControl) DropService() error {
	if c.token == nil {
		return errSuperseded
	}

	return c.runtime.supervisor.dropServiceForLifecycle(c.token)
}

func (c *lifecycleControl) IsCurrent() bool {
	return c.runtime.supervisor.isLifecycleCurrent(c.token)
}

func (c *lifecycleControl) markServiceReady(record *pluginRecord) bool {
	return c.runtime.supervisor.markLifecycleServiceReady(c.token, record)
}

// ExecuteLifecycle admits, executes, and terminalizes one plugin lifecycle run.
func (r *Runtime) ExecuteLifecycle(
	name string,
	op Operation,
	intent Intent,
	work func(context.Context, LifecycleControl) error,
) error {
	return r.executeLifecycle(name, op, intent, core.ShutdownReason(""), work)
}

// ExecuteDeleteLifecycle keeps removal intent for supervisor state while choosing the shutdown reason for this run.
func (r *Runtime) ExecuteDeleteLifecycle(
	name string,
	keepData bool,
	work func(context.Context, LifecycleControl) error,
) error {
	reason := core.ShutdownReasonRemove

	if keepData {
		reason = core.ShutdownReasonDisable
	}

	return r.executeLifecycle(name, OpDeleting, IntentRemove, reason, work)
}

func (r *Runtime) executeLifecycle(
	name string,
	op Operation,
	intent Intent,
	shutdownReason core.ShutdownReason,
	work func(context.Context, LifecycleControl) error,
) error {
	if _, ok := operationTraits[op]; !ok {
		return fmt.Errorf("%w: %d", errUnknownOperation, op)
	}

	begun := r.supervisor.beginLifecycleWithShutdownReason(name, op, intent, shutdownReason)

	return r.executeLifecycleOutcome(name, op, work, lifecycleOperationFromOutcome(begun))
}

func (r *Runtime) executeLifecycleOutcome(
	name string,
	op Operation,
	work func(context.Context, LifecycleControl) error,
	outcome lifecycleOperation,
) error {

	if outcome.removeIntent {
		return ErrRemovalPending
	}

	if outcome.conflict {
		return ErrLifecycleConflict
	}

	if outcome.joined {
		return r.supervisor.waitLifecycle(outcome.token)
	}

	if traitsOf(op).exclusive {
		r.supervisor.closePluginSockets(name)
	}

	if outcome.supersededWorkDone != nil {
		<-outcome.supersededWorkDone
	}

	control := &lifecycleControl{runtime: r, token: outcome.token}
	err := r.supervisor.runLifecycleWork(outcome.token, control, work)

	if released, effects := r.supervisor.releaseUnstartedReservationForLifecycle(outcome.token); released {
		r.supervisor.runEffects(effects)
	}

	var lifecycleEvent *LifecycleEvent

	if err == nil {
		lifecycleEvent = r.supervisor.finishLifecycle(outcome.token, op)
	} else {
		r.supervisor.failLifecycle(outcome.token, err)
	}

	if lifecycleEvent != nil {
		r.lifecycleObserver(*lifecycleEvent)
	}

	return r.supervisor.waitLifecycle(outcome.token)
}

// BlocksTraffic reports whether plugin traffic must remain gated.
func (r *Runtime) BlocksTraffic(pluginID string) bool {
	return r.supervisor.blocksTraffic(pluginID)
}

// IsMaintenance reports whether backend traffic is currently gated for pluginID.
func (r *Runtime) IsMaintenance(pluginID string) bool {
	return r.supervisor.platformMaintenanceActive() || r.BlocksTraffic(pluginID)
}
