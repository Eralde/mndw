package services

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"mndw.local/rcisock"
)

const (
	// DefaultRCITimeout bounds one RCI call. It is also the largest timeout a plugin may ask for.
	DefaultRCITimeout = 30 * time.Second
)

// RCIConfig is everything one plugin's RCI client needs; the host passes it in.
type RCIConfig struct {
	// SocketPath is MNDW_RCI_SESSION_SOCKET. The daemon sets it only for a plugin with a persistent-rci-session
	// grant, so an empty path means there is none.
	SocketPath string
	// PluginID is the identity the socket's hello carries; the daemon checks it against the plugin's grant.
	PluginID string
	// Dial opens the connection. The default dials SocketPath as a Unix socket.
	Dial func(context.Context) (net.Conn, error)
	// Timeout is the longest one call may take. The default is DefaultRCITimeout.
	Timeout time.Duration
	// UnsupportedMessage makes every call fail locally with unsupported and this message.
	UnsupportedMessage string
}

// RCITarget is a router the persistent session reaches.
type RCITarget = rcisock.Target

// RCIRequest is one request to a target. The socket, not the host, decides what the grant allows: a write
// without the write grant comes back as not_permitted.
type RCIRequest struct {
	Target string
	Method string
	Path   string
	// Body is a JSON document, or empty.
	Body []byte
	// Timeout is the deadline of this call. Zero means the client's Timeout.
	Timeout time.Duration
}

// RCIResponse is the router's answer: its HTTP status and the JSON body.
type RCIResponse struct {
	Status int
	Body   []byte
}

// RCI is a client of the persistent RCI session socket. It connects on the first call and after the socket
// drops, and it never repeats a call: a request that was not answered has an unknown outcome, and the plugin
// reads the state again.
//
// One call is on the wire at a time. The slot is taken before anything else, and a caller waits for it under
// its own context: a caller that gives up while it waits never touches the connection, so it cannot fail the
// call that is in flight, and a call queued behind one that timed out gets a fresh connection.
type RCI struct {
	config   RCIConfig
	inflight chan struct{}

	mu      sync.Mutex // guards current, dialing and closed only; never held across the network
	current *rciConnection
	dialing net.Conn // the connection in its opening handshake, so Close can end it
	closed  bool
}

type rciConnection struct {
	client *rcisock.Client
	conn   *trackedConn
}

// trackedConn notes that its reader or writer failed, so the next call can open a fresh connection instead
// of failing on a socket that the daemon closed while the plugin was idle.
type trackedConn struct {
	net.Conn
	dead atomic.Bool
}

func (c *trackedConn) Read(buffer []byte) (int, error) {
	count, err := c.Conn.Read(buffer)

	if err != nil && !isTimeout(err) {
		c.dead.Store(true)
	}

	return count, err
}

func (c *trackedConn) Write(buffer []byte) (int, error) {
	count, err := c.Conn.Write(buffer)

	if err != nil && !isTimeout(err) {
		c.dead.Store(true)
	}

	return count, err
}

func isTimeout(err error) bool {
	var networkErr net.Error

	return errors.As(err, &networkErr) && networkErr.Timeout()
}

// NewRCI returns the client of one plugin.
func NewRCI(config RCIConfig) *RCI {
	if config.Timeout <= 0 {
		config.Timeout = DefaultRCITimeout
	}

	return &RCI{config: config, inflight: make(chan struct{}, 1)}
}

// Targets lists the routers the session reaches.
func (r *RCI) Targets(ctx context.Context) ([]RCITarget, error) {
	if err := r.unsupportedError(); err != nil {
		return nil, err
	}

	response, err := r.call(ctx, rcisock.RequestFrame{Op: "targets"}, r.config.Timeout)
	if err != nil {
		return nil, err
	}

	if response.Targets == nil {
		return []RCITarget{}, nil
	}

	return response.Targets, nil
}

// Request sends one request to a target and returns the router's answer.
func (r *RCI) Request(ctx context.Context, request RCIRequest) (RCIResponse, error) {
	if err := r.unsupportedError(); err != nil {
		return RCIResponse{}, err
	}

	if request.Target == "" || request.Method == "" || request.Path == "" {
		return RCIResponse{}, newError(CodeBadRequest, "target, method and path are required")
	}

	if len(request.Body) > 0 && !json.Valid(request.Body) {
		return RCIResponse{}, newError(CodeBadRequest, "body is not a JSON document")
	}

	timeout := request.Timeout

	if timeout < 0 || timeout > r.config.Timeout {
		return RCIResponse{}, newError(CodeBadRequest, fmt.Sprintf("timeout must be at most %s", r.config.Timeout))
	}

	if timeout == 0 {
		timeout = r.config.Timeout
	}

	response, err := r.call(ctx, rcisock.RequestFrame{
		Op:     "request",
		Target: request.Target,
		Method: request.Method,
		Path:   request.Path,
		Body:   json.RawMessage(request.Body),
	}, timeout)
	if err != nil {
		return RCIResponse{}, err
	}

	return RCIResponse{Status: response.Status, Body: response.Body}, nil
}

func (r *RCI) unsupportedError() error {
	if r.config.UnsupportedMessage == "" {
		return nil
	}

	return &Error{Code: CodeUnsupported, Message: r.config.UnsupportedMessage, MessageOnly: true}
}

// Close ends the connection. Later calls fail with closed.
func (r *RCI) Close() error {
	r.mu.Lock()

	r.closed = true
	current := r.current
	dialing := r.dialing
	r.current = nil

	r.mu.Unlock()

	if dialing != nil {
		_ = dialing.Close()
	}

	if current == nil {
		return nil
	}

	return current.client.Close()
}

func (r *RCI) call(ctx context.Context, frame rcisock.RequestFrame, timeout time.Duration) (rcisock.ResponseFrame, error) {
	if r.config.SocketPath == "" && r.config.Dial == nil {
		return rcisock.ResponseFrame{}, newError(CodeNotPermitted, "no persistent RCI session: the plugin has no persistent-rci-session grant")
	}

	// The deadline covers the wait for the slot too: it is the caller's deadline for the answer.
	callCtx, cancel := context.WithTimeout(ctx, timeout)

	defer cancel()

	select {
	case r.inflight <- struct{}{}:
	case <-callCtx.Done():
		return rcisock.ResponseFrame{}, contextError(ctx, callCtx.Err())
	}

	defer func() { <-r.inflight }()

	connection, err := r.connection(callCtx, ctx)
	if err != nil {
		return rcisock.ResponseFrame{}, err
	}

	response, err := connection.client.Call(callCtx, frame)
	if err == nil {
		return response, nil
	}

	var remote *rcisock.RemoteError

	if errors.As(err, &remote) {
		return rcisock.ResponseFrame{}, remoteError(remote)
	}

	// The call was the only one on the wire. The client closes itself when its own call times out or is
	// canceled, or when a write fails; either way this connection is done, and the next call opens another.
	r.drop(connection)

	if callCtx.Err() != nil {
		return rcisock.ResponseFrame{}, contextError(ctx, err)
	}

	return rcisock.ResponseFrame{}, wrapError(CodeClosed, "RCI session closed", err)
}

// contextError names the end of a call's context: canceled when the caller's own context ended, timeout when
// the call's deadline did.
func contextError(caller context.Context, cause error) error {
	if errors.Is(caller.Err(), context.Canceled) {
		return wrapError(CodeCanceled, "RCI call canceled", cause)
	}

	return wrapError(CodeTimeout, "RCI call timed out", cause)
}

// connection returns the live connection, or opens one. The caller holds the in-flight slot, so there is one
// dial at a time and r.mu is held only to read and set the fields.
func (r *RCI) connection(callCtx context.Context, caller context.Context) (*rciConnection, error) {
	r.mu.Lock()

	if r.closed {
		r.mu.Unlock()

		return nil, newError(CodeClosed, "RCI client is closed")
	}

	current := r.current

	if current != nil && !current.conn.dead.Load() {
		r.mu.Unlock()

		return current, nil
	}

	r.current = nil

	r.mu.Unlock()

	if current != nil {
		_ = current.client.Close()
	}

	conn, err := r.dial(callCtx)
	if err != nil {
		if callCtx.Err() != nil {
			return nil, contextError(caller, err)
		}

		return nil, wrapError(CodeClosed, "persistent RCI session socket is unavailable", err)
	}

	tracked := &trackedConn{Conn: conn}
	client := rcisock.NewClient(tracked, rcisock.WithIOTimeout(r.config.Timeout), rcisock.WithHandshakeTimeout(r.config.Timeout))

	r.mu.Lock()

	if r.closed {
		r.mu.Unlock()

		_ = client.Close()

		return nil, newError(CodeClosed, "RCI client is closed")
	}

	r.dialing = tracked

	r.mu.Unlock()

	err = client.Handshake(callCtx, rcisock.ClientHello{PluginID: r.config.PluginID, Proto: rcisock.ProtocolVersion})

	r.mu.Lock()

	defer r.mu.Unlock()

	r.dialing = nil

	// Close ends a handshake by closing its connection, so a failure after Close is closed, not the
	// timeout or the reset that the closed connection looks like.
	if r.closed {
		_ = client.Close()

		return nil, newError(CodeClosed, "RCI client is closed")
	}

	if err != nil {
		_ = client.Close()

		return nil, handshakeError(callCtx, caller, err)
	}

	r.current = &rciConnection{client: client, conn: tracked}

	return r.current, nil
}

// handshakeError says why a hello failed. Only a rejected hello is not_permitted, and rcisock reports that as
// an error of its own that is not a network error: the socket answers a refused hello with an error frame. A
// closed socket (the daemon restarts or reconciles), a reset and a malformed frame are transient and read as
// closed, so a script does not take them for a missing grant.
func handshakeError(callCtx context.Context, caller context.Context, err error) error {
	var networkErr net.Error

	switch {
	case callCtx.Err() != nil:
		return contextError(caller, err)
	case errors.As(err, &networkErr) && networkErr.Timeout():
		return wrapError(CodeTimeout, "RCI handshake timed out", err)
	case errors.As(err, &networkErr),
		errors.Is(err, io.EOF),
		errors.Is(err, io.ErrUnexpectedEOF),
		errors.Is(err, io.ErrClosedPipe),
		errors.Is(err, rcisock.ErrClosed),
		errors.Is(err, rcisock.ErrMalformedFrame):
		return wrapError(CodeClosed, "persistent RCI session closed during the handshake", err)
	default:
		return wrapError(CodeNotPermitted, "persistent RCI session refused the plugin", err)
	}
}

func (r *RCI) dial(ctx context.Context) (net.Conn, error) {
	if r.config.Dial != nil {
		return r.config.Dial(ctx)
	}

	return (&net.Dialer{Timeout: r.config.Timeout}).DialContext(ctx, "unix", r.config.SocketPath)
}

func (r *RCI) drop(connection *rciConnection) {
	r.mu.Lock()

	if r.current == connection {
		r.current = nil
	}

	r.mu.Unlock()

	_ = connection.client.Close()
}

// remoteError maps the socket's error words to the host's closed list. Words the list has no place for stay
// in the message and count as internal.
func remoteError(remote *rcisock.RemoteError) error {
	var code Code

	switch remote.Code {
	case "bad-request":
		code = CodeBadRequest
	case "not-permitted", "write-not-permitted":
		code = CodeNotPermitted
	case "no-session-for-target", "session-invalid":
		// The session service has no live session for the requested target.
		code = CodeNotFound
	case "target-unreachable":
		code = CodeTargetUnreachable
	case "unsupported-firmware":
		code = CodeUnsupported
	default:
		code = CodeInternal
	}

	return newError(code, "RCI session answered: "+remote.Code)
}
