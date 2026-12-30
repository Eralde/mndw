// Package services holds the host's versioned service table, declaration checks, and exec: matcher. Nothing here
// reads the environment or a signal: a host is a value, and the caller passes paths, declarations and limits in.
package services

import (
	"errors"
	"fmt"
	"maps"
)

const (
	// DeclarationsEnv names the variable in which the daemon passes a plugin's declarations to its host.
	DeclarationsEnv = "MNDW_HOST_DECLARATIONS"
	// ShutdownReasonFileEnv names the daemon-owned file that carries a service's stop reason.
	ShutdownReasonFileEnv = "MNDW_BACKEND_SHUTDOWN_REASON_FILE"
	// RemovalShutdownHookTimeoutEnv carries the daemon's remove-only host hook limit.
	RemovalShutdownHookTimeoutEnv = "MNDW_PLUGIN_REMOVAL_SHUTDOWN_HOOK_TIMEOUT"
	// DevExecSSHEnv names the setting of the remote runner under `mndw dev --ssh`.
	DevExecSSHEnv = "MNDW_DEV_EXEC_SSH"
)

const (
	ServiceCore    = "core"
	ServiceProcess = "process"
	ServiceRCI     = "rci"
	ServiceStorage = "storage"
	// ServiceEvents is the daemon event stream available to hosted backends.
	ServiceEvents = "events"
	// ServiceHistory is the daemon-owned history API available to hosted backends.
	ServiceHistory = "history"
)

// Versions returns the service table: each service this host serves and its version. Go is the authority;
// contracts/hostproto/host-services.json is generated from it. The map is fresh, so a caller cannot change it.
func Versions() map[string]int {
	return maps.Clone(versions)
}

var versions = map[string]int{
	ServiceCore:    1,
	ServiceProcess: 1,
	ServiceRCI:     1,
	ServiceStorage: 1,
	ServiceEvents:  1,
	ServiceHistory: 1,
}

// WithCore returns a copy of the declared services with core v1 implied when absent.
func WithCore(hostServices map[string]int) map[string]int {
	result := maps.Clone(hostServices)

	if result == nil {
		result = make(map[string]int)
	}

	if _, exists := result[ServiceCore]; !exists {
		result[ServiceCore] = versions[ServiceCore]
	}

	return result
}

// Code is a host error word. The words are the closed list in contracts/hostproto/PROTOCOL.md#guest-calls; the Lua API
// returns the same ones. core.ErrorCode spells the same thirteen.
type Code string

const (
	CodeBadRequest        Code = "bad_request"
	CodeUnsupported       Code = "unsupported"
	CodeNotPermitted      Code = "not_permitted"
	CodeNotFound          Code = "not_found"
	CodePermission        Code = "permission"
	CodeLimit             Code = "limit"
	CodeOutputLimit       Code = "output_limit"
	CodeTimeout           Code = "timeout"
	CodeCanceled          Code = "canceled"
	CodeClosed            Code = "closed"
	CodeBusy              Code = "busy"
	CodeTargetUnreachable Code = "target_unreachable"
	CodeInternal          Code = "internal"
)

// Error is a service failure with a stable code.
type Error struct {
	Code        Code
	Message     string
	Cause       error
	MessageOnly bool
}

func (e *Error) Error() string {
	if e.MessageOnly {
		return e.Message
	}

	if e.Cause != nil {
		return fmt.Sprintf("%s: %s: %v", e.Code, e.Message, e.Cause)
	}

	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

func (e *Error) Unwrap() error {
	return e.Cause
}

// CodeOf returns the code of err, or CodeInternal for an error that is not an *Error.
func CodeOf(err error) Code {
	var serviceErr *Error

	if errors.As(err, &serviceErr) {
		return serviceErr.Code
	}

	return CodeInternal
}

func newError(code Code, message string) *Error {
	return &Error{Code: code, Message: message}
}

func wrapError(code Code, message string, cause error) *Error {
	return &Error{Code: code, Message: message, Cause: cause}
}
