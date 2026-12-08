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
