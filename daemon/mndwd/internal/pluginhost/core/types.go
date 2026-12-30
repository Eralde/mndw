package core

import (
	"context"
	"io"
	"net/http"
	"time"

	"github.com/coder/websocket"
	"mndwd/internal/pluginhost/runner"
)

// MaxPluginDiagnosticsBytes bounds diagnostics supplied by one plugin runtime.
const MaxPluginDiagnosticsBytes = 64 << 10

const DefaultRemovalShutdownTimeout = 20 * time.Second

// Handle is an opaque identifier shared with a guest binding.
type Handle uint64

// ErrorCode is a stable process-service error classification.
type ErrorCode string

const (
	ErrorBadRequest        ErrorCode = "bad_request"
	ErrorUnsupported       ErrorCode = "unsupported"
	ErrorNotPermitted      ErrorCode = "not_permitted"
	ErrorNotFound          ErrorCode = "not_found"
	ErrorPermission        ErrorCode = "permission"
	ErrorLimit             ErrorCode = "limit"
	ErrorOutputLimit       ErrorCode = "output_limit"
	ErrorTimeout           ErrorCode = "timeout"
	ErrorCanceled          ErrorCode = "canceled"
	ErrorClosed            ErrorCode = "closed"
	ErrorBusy              ErrorCode = "busy"
	ErrorTargetUnreachable ErrorCode = "target_unreachable"
	ErrorInternal          ErrorCode = "internal"
)

// ProcessReason describes why a process stream ended.
type ProcessReason string

const (
	ProcessReasonExit        ProcessReason = "exit"
	ProcessReasonTimeout     ProcessReason = "timeout"
	ProcessReasonCanceled    ProcessReason = "canceled"
	ProcessReasonOutputLimit ProcessReason = "output_limit"
)

// ShutdownReason is why mndwd is asking a plugin backend to stop.
type ShutdownReason string

const (
	ShutdownReasonRemove    ShutdownReason = "remove"
	ShutdownReasonDisable   ShutdownReason = "disable"
	ShutdownReasonRestart   ShutdownReason = "restart"
	ShutdownReasonUpgrade   ShutdownReason = "upgrade"
	ShutdownReasonStop      ShutdownReason = "stop"
	ShutdownReasonReconcile ShutdownReason = "reconcile"
)

func (reason ShutdownReason) Valid() bool {
	switch reason {
	case ShutdownReasonRemove, ShutdownReasonDisable, ShutdownReasonRestart, ShutdownReasonUpgrade,
		ShutdownReasonStop, ShutdownReasonReconcile:
		return true
	default:
		return false
	}
}

// ProcessError reports a process-service failure with a protocol error code.
type ProcessError struct {
	Code    ErrorCode
	Message string
	Stderr  []byte
	Cause   error
}

func (processError *ProcessError) Error() string {
	if processError.Message != "" {
		return processError.Message
	}

	if processError.Cause != nil {
		return processError.Cause.Error()
	}

	return string(processError.Code)
}

func (processError *ProcessError) Unwrap() error {
	return processError.Cause
}

// Guest is implemented by the runtime binding. Calls are made by Run's event loop.
type Guest interface {
	Load(host *Host) error
	Request(route int, request Handle)
	Opened(route int, socket Handle)
	Event(event Event)
}

// SocketMessageHandler may be implemented by a guest that keeps a browser message
// charged to the plugin budget after the event returns. Returning true defers the
// host's read completion: the guest must call Host.TakeSocketReadCharge to take over
// the charge, release it to Host.Budget when done, and call Host.CompleteSocketRead.
type SocketMessageHandler interface {
	SocketMessage(event Event) bool
}

// Config contains process-wide runner settings consumed by the host.
type Config struct {
	SocketPath       string
	TestControlPaths []string
	// TestControlHandler is served only at TestControlPaths while the test host is running.
	TestControlHandler http.Handler
	PluginID           string
	ProtocolVersion    int
	PluginDir          string
	Args               []string
	RequestTimeout     time.Duration
	AcceptTimeout      time.Duration
	// ShutdownDone, when non-nil, is closed after bounded guest shutdown, resource cleanup,
	// log draining, and Unix socket server shutdown. The caller must pass an open channel.
	ShutdownDone               chan struct{}
	ShutdownResult             chan error
	RemovalShutdownHookTimeout time.Duration
	ReadShutdownReason         func() ShutdownReason
	LogWriter                  io.Writer
	LogProcessStarts           bool
	ProcessRunner              runner.Runner
	ProcessResolve             func(program string) (resolvedPath string, err error)
	Limiter                    *Limiter
	PluginScope                *Scope
	ProcessStopGrace           time.Duration
	PipeIdleLimit              time.Duration
	Clock                      runner.Clock

	// beforeSocketCloseWrite, set only by tests, runs just before a socket writes its close frame, so a test can
	// make the write late.
	beforeSocketCloseWrite func()
	// idleProbeInterval, set only by tests, replaces websocketIdleProbeInterval.
	idleProbeInterval time.Duration
}

// Plugin describes the plugin that owns this runner process.
type Plugin struct {
	ID  string
	Dir string
}

// Request is a snapshot of an incoming HTTP request.
type Request struct {
	Context  context.Context
	Method   string
	Path     string
	RawQuery string
	Headers  http.Header
	Protocol string
	Body     []byte
}

// RouteOptions sets limits on an HTTP route. A zero body cap uses the host default.
type RouteOptions struct {
	MaxBodyBytes int64
}

// SocketRouteOptions sets limits and hook behavior for a WebSocket route.
type SocketRouteOptions struct {
	MaxMessageBytes int64
	AcceptHook      bool
}

// Response is an HTTP response supplied by the guest.
type Response struct {
	Status  int
	Headers http.Header
	Body    []byte
	// Release frees bytes reserved from the plugin's outbound message budget after the body is written.
	Release func()
}

// EventKind identifies an asynchronous host event.
type EventKind uint8

const (
	EventSocketMessage EventKind = iota + 1
	EventSocketClosed
	EventProcessLine
	// EventProcessEnd may arrive without a pending ReadLine after Wait starts draining output.
	EventProcessEnd
	EventProcessExited
	EventTimer
	EventCompletion
	EventProcessBytes
	// EventRequestCanceled says that an HTTP request the guest has not answered has ended: it timed out or the
	// client went away. A later Respond for its handle is dropped. Shutdown normally does not send it, because it
	// refuses the requests itself; a guest must treat it as idempotent with CancelRequests.
	EventRequestCanceled
)

// Event carries Go values only; no guest runtime value crosses this boundary.
type Event struct {
	Kind        EventKind
	Handle      Handle
	Reason      ProcessReason
	MessageType websocket.MessageType
	Data        []byte
	Line        string
	ExitCode    int
	Signal      int
	Dropped     int
	Stderr      []byte
	CloseCode   int
	Result      any
	Err         error
	At          time.Time
}

// ProcessSpec describes a child process and the scope that owns it.
type ProcessSpec struct {
	Path         string
	Args         []string
	Env          []string
	Timeout      time.Duration
	MaxLineBytes int
	Stdout       string
	Scope        *Scope
}

// CaptureSpec describes one bounded process.capture request.
type CaptureSpec struct {
	ProcessSpec
	Timeout        time.Duration
	MaxStdoutBytes int64
	MaxStderrBytes int64
}

// CaptureResult is the completed process output with stdout and stderr separated.
type CaptureResult struct {
	Stdout   []byte
	Stderr   []byte
	ExitCode int
	Signal   int
}

type processExit struct {
	code    int
	signal  int
	dropped int
	reason  ProcessReason
	stderr  []byte
	err     error
}

type internalEventKind uint8

const (
	internalRequest internalEventKind = iota + 1
	internalSocketOpened
	internalSocketMessage
	internalSocketClosed
	internalProcessLine
	internalProcessEnd
	internalProcessExited
	internalTimer
	internalCompletion
	internalDiagnostics
	internalProcessBytes
	internalRequestCanceled
)

type internalEvent struct {
	kind        internalEventKind
	handle      Handle
	route       int
	request     Request
	requestCtx  context.Context
	response    chan Response
	releaseBody func()
	messageType websocket.MessageType
	data        []byte
	line        string
	exit        processExit
	completion  any
	diagnostics chan []byte
	closeCode   int
	err         error
	at          time.Time
}
