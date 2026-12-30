// Package httpx holds the daemon's HTTP plumbing: the structured error envelope
// and request-logging middleware. JSON API handlers write through these helpers
// so responses stay uniform and greppable in the device log. Static assets,
// event hooks and WebSocket handshakes use net/http directly because their
// callers do not read JSON.
package httpx

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"

	"github.com/eralde/mndw/daemon/contracts-go/protocol"
)

const HeaderErrorMarker = "X-Mndw-Error"

// Stable machine-readable error codes. Clients map these to typed
// errors / UI copy; the human-readable message is advisory only. Grow this list as
// handlers are added — never repurpose an existing code.
// Every code needs a doc comment; then run `pnpm generate-contracts` and add a host
// translation. The host catalog-parity test fails until every user-facing code has one.
const (
	// CodeUploadTooLarge reports that an uploaded archive exceeds the configured limit.
	CodeUploadTooLarge = "UPLOAD_TOO_LARGE"
	// CodeInvalidZip reports that an uploaded archive is not a valid ZIP file.
	CodeInvalidZip = "INVALID_ZIP"
	// CodeManifestInvalid reports that a plugin manifest failed validation.
	CodeManifestInvalid = "MANIFEST_INVALID"
	// CodeManifestMissing reports that an archive does not contain a root manifest.
	CodeManifestMissing = "MANIFEST_MISSING"
	// CodeUnsupportedManifestVersion reports that a manifest version is unsupported.
	CodeUnsupportedManifestVersion = "UNSUPPORTED_MANIFEST_VERSION"
	// CodeBadRequest reports that a request is malformed or invalid.
	CodeBadRequest = "BAD_REQUEST"
	// CodeNotFound reports that a requested resource does not exist.
	CodeNotFound = "NOT_FOUND"
	// CodeConflict reports that a request conflicts with current state.
	CodeConflict = "CONFLICT"
	// CodeMethodNotAllowed is reserved for requests using an unsupported HTTP method.
	CodeMethodNotAllowed = "METHOD_NOT_ALLOWED"
	// CodeInternal reports an unexpected daemon failure while handling a request.
	CodeInternal = "INTERNAL"
	// CodeStorageFull reports that the device does not have enough free storage.
	CodeStorageFull = "STORAGE_FULL"

	// Backend route and session-gate errors. NOT_APPROVED / DISABLED /
	// ROUTE_NOT_FOUND are the codes the SDK backend client maps onto its typed errors
	// (frontend/sdk/src/backend-client.ts) — never repurpose them.

	// CodeRouteNotFound reports that a declared backend route does not exist.
	CodeRouteNotFound = "ROUTE_NOT_FOUND"
	// CodeNotApproved reports that a plugin requires operator approval.
	CodeNotApproved = "NOT_APPROVED"
	// CodeApprovalRequired is reserved for operations gated by explicit approval.
	CodeApprovalRequired = "APPROVAL_REQUIRED"
	// CodeDisabled reports that a plugin or backend is disabled.
	CodeDisabled = "DISABLED"
	// CodeScriptFailed reports that an exec backend command failed.
	CodeScriptFailed = "SCRIPT_FAILED"
	// CodeScriptTimeout reports that an exec backend command exceeded its deadline.
	CodeScriptTimeout = "SCRIPT_TIMEOUT"
	// CodeBodyTooLarge reports that an incoming request body exceeds the allowed size.
	CodeBodyTooLarge = "BODY_TOO_LARGE"
	// CodeRequestTimeout reports that a backend request exceeded its deadline.
	CodeRequestTimeout = "REQUEST_TIMEOUT"
	// CodeServerBusy reports that daemon request intake is temporarily busy.
	CodeServerBusy = "SERVER_BUSY"
	// CodeTooManyRequests is reserved for rate-limited requests.
	CodeTooManyRequests = "TOO_MANY_REQUESTS"
	// CodeBackendBusy reports that a backend cannot accept another request yet.
	CodeBackendBusy = "BACKEND_BUSY"
	// CodeServiceCapacityExceeded reports that no supervised service capacity is available.
	CodeServiceCapacityExceeded = "SERVICE_CAPACITY_EXCEEDED"
	// CodeBackendBodyTooLarge reports that a request body exceeds the backend limit.
	CodeBackendBodyTooLarge = "BACKEND_BODY_TOO_LARGE"
	// CodeBackendOutputTooLarge reports that backend output exceeds the response limit.
	CodeBackendOutputTooLarge = "BACKEND_OUTPUT_TOO_LARGE"
	// CodeBackendUnavailable reports that a backend is not available to serve requests.
	CodeBackendUnavailable = "BACKEND_UNAVAILABLE"
	// CodeHistoryDisabled reports that plugin history is disabled for writes.
	CodeHistoryDisabled = "history_disabled"
	// CodeHistoryUnavailable reports that the history store cannot serve a request.
	CodeHistoryUnavailable = "history_unavailable"
	// CodeHistoryFull reports that the plugin history store cannot accept more data.
	CodeHistoryFull = "history_full"
	// CodeHistoryRangeTooLarge reports that a history query asks for more values than one answer holds.
	CodeHistoryRangeTooLarge = "HISTORY_RANGE_TOO_LARGE"
	// CodeBackendStarting reports that a backend has not finished starting.
	CodeBackendStarting = "BACKEND_STARTING"
	// CodeBackendMaintenance reports that a backend is temporarily stopped for maintenance.
	CodeBackendMaintenance = "BACKEND_MAINTENANCE"
	// CodeBackendBlocked reports that a backend is blocked by unmet requirements.
	CodeBackendBlocked = "BACKEND_BLOCKED"
	// CodeBackendIncompatible reports that a backend protocol version is unsupported.
	CodeBackendIncompatible = "BACKEND_INCOMPATIBLE"
	// CodeBackendArchMismatch reports that a backend binary targets another device architecture.
	CodeBackendArchMismatch = "BACKEND_ARCH_MISMATCH"
	// CodeCsrfRequired reports that a state-changing request lacks CSRF protection.
	CodeCsrfRequired = "CSRF_REQUIRED"
	// CodeUnauthorized reports that the request has no valid authenticated session.
	CodeUnauthorized = "UNAUTHORIZED"
	// CodeBadGateway reports that a backend returned an invalid response.
	CodeBadGateway = "BAD_GATEWAY"

	// Explicit package management and backend lifecycle errors.

	// CodeOpkgFailed reports that package manager installation failed.
	CodeOpkgFailed = "OPKG_FAILED"
	// CodeOpkgBusy reports that the package manager is already running another operation.
	CodeOpkgBusy = "OPKG_BUSY"
	// CodeOpkgUnavailable reports that the package manager cannot be used.
	CodeOpkgUnavailable = "OPKG_UNAVAILABLE"
	// CodeSelfUpdateNotAvailable reports that no daemon update can be installed.
	CodeSelfUpdateNotAvailable = "SELF_UPDATE_NOT_AVAILABLE"
	// CodeSelfUpdateRollbackUnavailable reports that the previous daemon version cannot be restored.
	CodeSelfUpdateRollbackUnavailable = "SELF_UPDATE_ROLLBACK_UNAVAILABLE"
	// CodeSelfUpdateFailed reports that installing the daemon update failed.
	CodeSelfUpdateFailed = "SELF_UPDATE_FAILED"
	// CodeInvalidPackageName reports that a package name is invalid.
	CodeInvalidPackageName = "INVALID_PACKAGE_NAME"
	// CodeProtectedPackage reports that a protected system package cannot be changed.
	CodeProtectedPackage = "PROTECTED_PACKAGE"
	// CodeDependencyConflict reports that a requested package conflicts with dependencies.
	CodeDependencyConflict = "DEPENDENCY_CONFLICT"
	// CodeInvalidServiceName reports that a service name is invalid.
	CodeInvalidServiceName = "INVALID_SERVICE_NAME"
	// CodeProtectedService reports that a protected system service cannot be changed.
	CodeProtectedService = "PROTECTED_SERVICE"
	// CodeServiceUnavailable reports that a requested system service is unavailable.
	CodeServiceUnavailable = "SERVICE_UNAVAILABLE"
	// CodeActionFailed reports that a requested system action failed.
	CodeActionFailed = "ACTION_FAILED"
	// CodeActionTimeout reports that a requested system action exceeded its deadline.
	CodeActionTimeout = "ACTION_TIMEOUT"
	// CodeUnknown reports that an error could not be classified.
	CodeUnknown = "UNKNOWN"
	// CodeDaemonFailed is a legacy code that the daemon does not currently emit.
	CodeDaemonFailed = "DAEMON_FAILED"
	// CodeRCITokenInvalid reports that the router access token is invalid.
	CodeRCITokenInvalid = "RCI_TOKEN_INVALID"
	// CodeRCIFirmwareUnsupported reports that the router firmware lacks required support.
	CodeRCIFirmwareUnsupported = "RCI_FIRMWARE_UNSUPPORTED"
	// CodeRCIDeviceUnreachable reports that the router could not be reached.
	CodeRCIDeviceUnreachable = "RCI_DEVICE_UNREACHABLE"
	// CodeRCIAuthModeMismatch reports that configured and detected router auth modes differ.
	CodeRCIAuthModeMismatch = "RCI_AUTH_MODE_MISMATCH"
	// CodeControllerSessionUnavailable reports that no controller token session is available.
	CodeControllerSessionUnavailable = "CONTROLLER_SESSION_UNAVAILABLE"
	// CodeRCISocketStartFailed reports that the router access socket could not be started.
	CodeRCISocketStartFailed = "RCI_SOCKET_START_FAILED"

	// CodeRepositoryNotConfigured reports that no repository address and public key are configured.
	CodeRepositoryNotConfigured = "REPOSITORY_NOT_CONFIGURED"
	// CodeRepositoryUnavailable reports that no verified repository index is stored.
	CodeRepositoryUnavailable = "REPOSITORY_UNAVAILABLE"
	// CodeRepositoryVersionNotFound reports that a requested plugin version is not the current offer.
	CodeRepositoryVersionNotFound = "REPOSITORY_VERSION_NOT_FOUND"
	// CodeRepositoryIncompatible reports that a repository version cannot run on this device.
	CodeRepositoryIncompatible = "REPOSITORY_INCOMPATIBLE"
	// CodeRepositoryDownloadFailed reports that a repository archive could not be downloaded.
	CodeRepositoryDownloadFailed = "REPOSITORY_DOWNLOAD_FAILED"
	// CodeRepositoryArchiveMismatch reports that a downloaded archive differs from the signed index.
	CodeRepositoryArchiveMismatch = "REPOSITORY_ARCHIVE_MISMATCH"
)

// APIError is the single shape of every non-2xx response body written by the
// daemon's own JSON API. Static assets, event hooks and WebSocket handshakes use
// net/http's plain text errors because their callers are browsers, shell hooks
// and WebSocket clients rather than JSON clients. APIError also implements error
// so handlers can build one and return it up the stack.
type APIError struct {
	// Status is the HTTP status code to send; not part of the wire envelope.
	Status int `json:"-"`
	protocol.StructuredError
}

// Error satisfies the error interface.
func (e *APIError) Error() string {
	return e.Code + ": " + e.Message
}

// NewError builds an APIError with the given status, code and message.
func NewError(status int, code, message string) *APIError {
	return &APIError{
		Status: status,
		StructuredError: protocol.StructuredError{
			Code:    code,
			Message: message,
		},
	}
}

// WithDetail attaches a detail payload and returns the receiver for chaining.
func (e *APIError) WithDetail(detail any) *APIError {
	e.Detail = detail

	return e
}

// envelope is the wire wrapper: {"error": {...}}.
type envelope struct {
	Error protocol.StructuredError `json:"error"`
}

// WriteError serializes err as the standard envelope with its status code. The
// logger is required; a nil logger panics instead of silently dropping the log
// line. 5xx codes are logged at error level, everything else at debug.
func WriteError(w http.ResponseWriter, logger *slog.Logger, err *APIError) {
	if logger == nil {
		panic("httpx: WriteError requires a non-nil logger")
	}

	level := slog.LevelDebug

	if err.Status >= http.StatusInternalServerError {
		level = slog.LevelError
	}

	logger.Log(context.Background(), level, "request error",
		"status", err.Status, "code", err.Code, "message", err.Message)

	w.Header().Set(HeaderErrorMarker, "1")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(err.Status)

	_ = json.NewEncoder(w).Encode(envelope{Error: err.StructuredError})
}

// WriteJSON writes a 2xx JSON body. The logger is required; a nil logger panics
// instead of silently dropping the encode-failure log line. Encoding failures
// are logged, not surfaced — headers are already committed by then.
func WriteJSON(w http.ResponseWriter, logger *slog.Logger, status int, body any) {
	if logger == nil {
		panic("httpx: WriteJSON requires a non-nil logger")
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)

	if err := json.NewEncoder(w).Encode(body); err != nil {
		logger.Error("failed to encode response body", "error", err)
	}
}
