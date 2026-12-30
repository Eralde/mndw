// Package backend contains the manifest backend runtime. It owns bounded
// request execution, foreground service supervision, and Unix-socket routing.
package backend

import "time"

type LifecycleState string

const (
	LifecycleStarted LifecycleState = "started"
	LifecycleStopped LifecycleState = "stopped"
)

type LifecycleReason string

const (
	LifecycleReasonReconciled LifecycleReason = "reconciled"
	LifecycleReasonRemoved    LifecycleReason = "removed"
	LifecycleReasonDisabled   LifecycleReason = "disabled"
	LifecycleReasonRestarted  LifecycleReason = "restarted"
	LifecycleReasonUpdated    LifecycleReason = "updated"
	LifecycleReasonShutdown   LifecycleReason = "shutdown"
	LifecycleReasonFailed     LifecycleReason = "failed"
)

type BlockerReason string

const (
	BlockerNotGranted              BlockerReason = "not-granted"
	BlockerPrerequisiteUnavailable BlockerReason = "prerequisite-unavailable"
)

// BlockerPrerequisite names the missing prerequisite of a
// BlockerPrerequisiteUnavailable blocker.
type BlockerPrerequisite string

const (
	BlockerPrerequisiteControllerToken BlockerPrerequisite = "controller-token"
	// BlockerPrerequisiteRouterMode: the device runs in a mode other than router (extender, access point...).
	BlockerPrerequisiteRouterMode BlockerPrerequisite = "router-mode"
	// BlockerPrerequisiteMWSComponent: the firmware has no "mws" component (show version, ndw.components).
	BlockerPrerequisiteMWSComponent BlockerPrerequisite = "mws-component"
	// BlockerPrerequisiteDeviceMode: mndwd has not read the device mode or the firmware components yet.
	BlockerPrerequisiteDeviceMode BlockerPrerequisite = "device-mode"
)

type ServiceState string

const (
	StateStopped         ServiceState = "stopped"
	StateCapacityBlocked ServiceState = "capacity_blocked"
	StateStarting        ServiceState = "starting"
	StateReady           ServiceState = "ready"
	StateBackoff         ServiceState = "backoff"
	StateFailed          ServiceState = "failed"
)

// BackendState is the shared public vocabulary for backend status and the management list.
type BackendState string

const (
	BackendStateReady        BackendState = "ready"
	BackendStateStarting     BackendState = "starting"
	BackendStateUnavailable  BackendState = "unavailable"
	BackendStateMaintenance  BackendState = "maintenance"
	BackendStateDisabled     BackendState = "disabled"
	BackendStateNotApproved  BackendState = "not-approved"
	BackendStateBlocked      BackendState = "blocked"
	BackendStateIncompatible BackendState = "incompatible"
)

// BackendStateReason refines unavailable in the management list without changing the public status response.
type BackendStateReason string

const (
	BackendStateReasonBackoff  BackendStateReason = "backoff"
	BackendStateReasonFailed   BackendStateReason = "failed"
	BackendStateReasonCapacity BackendStateReason = "capacity"
)

type Limits struct {
	MaxConcurrentExecTotal     int
	MaxConcurrentExecPerPlugin int
	MaxSupervisedServices      int
}

type RuntimeStatus struct {
	State               ServiceState `json:"state"`
	StartedAt           *time.Time   `json:"startedAt,omitempty"`
	ConsecutiveFailures int          `json:"consecutiveFailures"`
	RestartCount        int          `json:"restartCount"`
	NextAttemptAt       *time.Time   `json:"nextAttemptAt,omitempty"`
	LastExit            string       `json:"lastExit,omitempty"`
	LastError           string       `json:"lastError,omitempty"`
	RecentStderr        []string     `json:"recentStderr,omitempty"`
	RequiredProtocol    int          `json:"requiredProtocol,omitempty"`
	Compatible          *bool        `json:"compatible,omitempty"`
	SupportedProtocols  []int        `json:"supportedProtocols,omitempty"`
	// Missing names what a hosted plugin needs that this mndwd's host lacks: the reason it is incompatible when the
	// protocol is not.
	Missing []MissingService `json:"missing,omitempty"`
}

// RuntimeStatusView is the management-list projection of supervisor state.
type RuntimeStatusView struct {
	State               BackendState       `json:"state"`
	Reason              BackendStateReason `json:"reason,omitempty"`
	StartedAt           *time.Time         `json:"startedAt,omitempty"`
	ConsecutiveFailures int                `json:"consecutiveFailures"`
	RestartCount        int                `json:"restartCount"`
	NextAttemptAt       *time.Time         `json:"nextAttemptAt,omitempty"`
	LastExit            string             `json:"lastExit,omitempty"`
	LastError           string             `json:"lastError,omitempty"`
	RecentStderr        []string           `json:"recentStderr,omitempty"`
	RequiredProtocol    int                `json:"requiredProtocol,omitempty"`
	Compatible          *bool              `json:"compatible,omitempty"`
	SupportedProtocols  []int              `json:"supportedProtocols,omitempty"`
	Missing             []MissingService   `json:"missing,omitempty"`
}

// ProjectRuntimeStatus maps supervisor states into the shared backend status vocabulary.
func ProjectRuntimeStatus(status RuntimeStatus) RuntimeStatusView {
	view := RuntimeStatusView{
		State:               BackendStateUnavailable,
		StartedAt:           status.StartedAt,
		ConsecutiveFailures: status.ConsecutiveFailures,
		RestartCount:        status.RestartCount,
		NextAttemptAt:       status.NextAttemptAt,
		LastExit:            status.LastExit,
		LastError:           status.LastError,
		RecentStderr:        status.RecentStderr,
		RequiredProtocol:    status.RequiredProtocol,
		Compatible:          status.Compatible,
		SupportedProtocols:  status.SupportedProtocols,
		Missing:             status.Missing,
	}

	switch status.State {
	case StateReady:
		view.State = BackendStateReady
	case StateStarting:
		view.State = BackendStateStarting
	case StateBackoff:
		view.Reason = BackendStateReasonBackoff
	case StateFailed:
		view.Reason = BackendStateReasonFailed
	case StateCapacityBlocked:
		view.Reason = BackendStateReasonCapacity
	}

	return view
}
