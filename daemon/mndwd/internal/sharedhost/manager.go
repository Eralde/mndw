// Package sharedhost is the daemon's manager of the shared host process, the
// one process that runs every native plugin's backend (phase D2).
//
// The manager starts the host with the first Load, keeps it while any plugin
// is loaded, and stops it with the last one, so an update of the only native
// plugin stops the host and starts a new one. It has no backoff of its own: a
// Load that cannot get a host fails, and the supervisor's backoff for that
// plugin decides about retries.
//
// It imports package control and nothing of the supervisor. The supervisor
// passes in what it owns: the plugin's stderr writer and the lease writer.
package sharedhost

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sync"
	"syscall"
	"time"

	"mndwd/internal/pluginhost/control"
)

const (
	defaultHelloTimeout = 5 * time.Second
	defaultStopTimeout  = 5 * time.Second

	// controlWriteTimeout keeps a host that stopped reading from blocking the
	// supervisor goroutine that sends it an order.
	controlWriteTimeout = 5 * time.Second
)

var (
	// ErrHostGone is the cause of every handle whose host died or dropped the
	// control connection, and of every Load that was waiting for it.
	ErrHostGone = errors.New("shared host exited")
	// ErrLoadRefused is returned by Load when the host refused the plugin.
	ErrLoadRefused = errors.New("shared host refused the load")
	// ErrAlreadyLoaded is returned by Load for a plugin that still has a handle.
	ErrAlreadyLoaded = errors.New("plugin is already loaded in the shared host")
	// ErrStopped is returned by Load after Stop.
	ErrStopped = errors.New("shared host manager is stopped")
)

// Config is what the manager needs from the daemon.
type Config struct {
	// Executable is the program to start. Empty means the daemon's own.
	Executable string
	// Args are its arguments. Nil means "backend shared-host".
	Args []string
	// Path is the host's PATH, the daemon's own.
	Path string
	// HostMemoryLimit is passed as GOMEMLIMIT when it is not empty.
	HostMemoryLimit string
	// HostStderr receives the host's own stderr: a panic trace, or the reason
	// it died before hello. The daemon must pass its own stderr; nil discards it.
	HostStderr io.Writer
	// HelloTimeout bounds the wait for the host's hello. Zero means 5 s.
	HelloTimeout time.Duration
	// StopTimeout is how long a host that was sent TERM may take to exit before
	// it is killed. Zero means 5 s.
	StopTimeout time.Duration
	// WriteLease records the host process for stale recovery. It is called once
	// per host, after hello. An error fails the start, so the supervisor's
	// function logs a failed write and returns nil, as it does for a service's
	// own lease. Nothing here removes the lease when the host ends: that is the
	// supervisor's, and a stale lease is harmless because recovery checks the
	// process identity.
	WriteLease func(hostPid int) error
}

// Manager runs at most one shared host at a time.
type Manager struct {
	cfg Config

	mu     sync.Mutex
	host   *host
	closed bool

	// beforeReceive is a test seam for ordering host-process exit before reads.
	// It is nil in production.
	beforeReceive func(*host)
	afterHello    func(*host) // test seam for ordering process exit during the handshake
}

// New returns a manager with no host. The first Load starts one.
func New(cfg Config) *Manager {
	if cfg.Args == nil {
		cfg.Args = []string{"backend", "shared-host"}
	}

	if cfg.HelloTimeout <= 0 {
		cfg.HelloTimeout = defaultHelloTimeout
	}

	if cfg.StopTimeout <= 0 {
		cfg.StopTimeout = defaultStopTimeout
	}

	return &Manager{cfg: cfg}
}

// Load starts plugin id in the shared host, starting the host first when none
// runs, and returns once the host has loaded it. The plugin's log lines go to
// stderr, one line each; a refusal's reason goes there too, and so does the
// reason of a host that failed to start (one line, whatever the cause).
//
// Any error is a failed launch of that plugin only. A refusal leaves the host
// and the other handles untouched.
func (m *Manager) Load(
	ctx context.Context,
	id string,
	args []string,
	env map[string]string,
	stderr io.Writer,
) (*Handle, error) {
	if stderr == nil {
		stderr = io.Discard
	}

	handle := &Handle{
		id:     id,
		stderr: stderr,
		loaded: make(chan loadResult, 1),
		done:   make(chan struct{}),
	}

	h, err := m.attach(ctx, handle)
	if err != nil {
		return nil, err
	}

	select {
	case <-h.ready:
	case <-ctx.Done():
		m.remove(h, handle)

		return nil, ctx.Err()
	}

	if h.startErr != nil {
		// Every Load that waited on this start writes the line itself, before its
		// handle leaves the table. It is the only writer for a start that failed:
		// hostGone, which sees only the handles still attached, stays silent for a
		// host that never got ready.
		_, _ = fmt.Fprintf(stderr, "shared host failed to start: %v\n", h.startErr)

		m.remove(h, handle)

		return nil, h.startErr
	}

	if err := h.conn.Send(control.Load{Plugin: id, Args: args, Env: env}); err != nil {
		m.remove(h, handle)

		return nil, fmt.Errorf("%w: send load of %s: %v", ErrHostGone, id, err)
	}

	select {
	case result := <-handle.loaded:
		if result.err != nil {
			return nil, result.err
		}

		if result.reason != "" {
			_, _ = fmt.Fprintf(stderr, "shared host refused the load: %s\n", result.reason)

			return nil, fmt.Errorf("%w: %s: %s", ErrLoadRefused, id, result.reason)
		}

		handle.pid = result.pid
	case <-ctx.Done():
		// The host may still be starting this guest, and an order that arrives
		// during a load might be dropped as one for a plugin that is not loaded.
		// So the guest is killed after its load is answered, and the handle
		// stays in the table until its exit comes.
		go func() {
			if result := <-handle.loaded; result.err == nil && result.reason == "" {
				_ = handle.Kill()
			}
		}()

		return nil, ctx.Err()
	}

	if m.isClosed() {
		_ = handle.Terminate()

		return nil, ErrStopped
	}

	return handle, nil
}

// Stop ends every plugin and then the host, and makes later Loads fail. Plugins
// are unloaded first, so each guest gets its own shutdown before the host is
// told to end. When ctx ends first, the host is killed.
func (m *Manager) Stop(ctx context.Context) error {
	m.mu.Lock()

	m.closed = true
	h := m.host

	var handles []*Handle

	if h != nil {
		for _, handle := range h.handles {
			handles = append(handles, handle)
		}
	}

	m.mu.Unlock()

	if h == nil {
		return nil
	}

	select {
	case <-h.ready:
	case <-ctx.Done():
		h.kill()
		<-h.done

		return ctx.Err()
	}

	for _, handle := range handles {
		_ = handle.Terminate()
	}

	select {
	case <-h.done:
		return nil
	case <-ctx.Done():
		h.kill()
		<-h.done

		return ctx.Err()
	}
}

func (m *Manager) isClosed() bool {
	m.mu.Lock()

	defer m.mu.Unlock()

	return m.closed
}

// attach registers handle with the current host, before the host has said
// anything: the last handle's exit stops a host, so a Load that is only
// waiting for a host must already count.
func (m *Manager) attach(ctx context.Context, handle *Handle) (*host, error) {
	for {
		m.mu.Lock()

		if m.closed {
			m.mu.Unlock()

			return nil, ErrStopped
		}

		h := m.host

		if h == nil {
			var err error

			if h, err = m.startLocked(); err != nil {
				m.mu.Unlock()

				// No host exists, so no hostGone will report this one.
				_, _ = fmt.Fprintf(handle.stderr, "shared host failed to start: %v\n", err)

				return nil, err
			}
		}

		if h.stopping {
			m.mu.Unlock()

			// A new host starts only after the old one is gone, so that two never
			// bind the same plugin sockets.
			select {
			case <-h.done:
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}

		if _, dup := h.handles[handle.id]; dup {
			m.mu.Unlock()

			return nil, fmt.Errorf("%w: %s", ErrAlreadyLoaded, handle.id)
		}

		handle.host = h
		h.handles[handle.id] = handle

		m.mu.Unlock()

		return h, nil
	}
}

// remove drops a handle that will not get its own exit report, and stops the
// host when it was the last one.
func (m *Manager) remove(h *host, handle *Handle) {
	m.mu.Lock()

	defer m.mu.Unlock()

	if h.handles[handle.id] == handle {
		delete(h.handles, handle.id)
	}

	if len(h.handles) == 0 && !h.stopping && !h.dead {
		h.stopping = true

		go h.stop()
	}
}

func (m *Manager) lookup(h *host, plugin string) *Handle {
	m.mu.Lock()

	defer m.mu.Unlock()

	return h.handles[plugin]
}

func (m *Manager) startLocked() (*host, error) {
	executable := m.cfg.Executable

	if executable == "" {
		var err error

		if executable, err = os.Executable(); err != nil {
			return nil, fmt.Errorf("find the daemon executable: %w", err)
		}
	}

	conn, childEnd, err := controlPair()
	if err != nil {
		return nil, err
	}

	command := newCommand(executable, m.cfg, childEnd)

	err = command.Start()

	_ = childEnd.Close()

	if err != nil {
		_ = conn.Close()

		return nil, fmt.Errorf("start the shared host: %w", err)
	}

	h := &host{
		m:        m,
		cmd:      command,
		raw:      conn,
		conn:     control.NewConn(deadlineWriter{UnixConn: conn, timeout: controlWriteTimeout}),
		ready:    make(chan struct{}),
		procDone: make(chan struct{}),
		done:     make(chan struct{}),
		handles:  map[string]*Handle{},
	}

	if m.beforeReceive != nil {
		h.beforeReceive = func() { m.beforeReceive(h) }
	}

	if m.afterHello != nil {
		h.afterHello = func() { m.afterHello(h) }
	}

	m.host = h

	go h.waitProcess()

	go h.run()

	return h, nil
}

// hostGone ends every handle of a host whose process is reaped. It runs once
// per host.
func (m *Manager) hostGone(h *host, cause error) {
	m.mu.Lock()

	h.dead = true

	if m.host == h {
		m.host = nil
	}

	handles := h.handles
	h.handles = map[string]*Handle{}

	m.mu.Unlock()

	gone := fmt.Errorf("%w: %v", ErrHostGone, cause)

	for _, handle := range handles {
		// A host that never got ready leaves the reason to each Load (see Load).
		if h.startErr == nil {
			_, _ = fmt.Fprintf(handle.stderr, "shared host exited: %v\n", cause)
		}

		handle.markExited(gone)
		handle.deliver(loadResult{err: gone})
		handle.release()
	}

	close(h.done)
}

func (m *Manager) loaded(h *host, message control.Loaded) {
	handle := m.lookup(h, message.Plugin)

	if handle == nil {
		return
	}

	if message.Reason == "" {
		handle.deliver(loadResult{pid: message.Pid})

		return
	}

	// A refused load has no exited report, so the refusal ends the handle.
	handle.markExited(fmt.Errorf("%w: %s", ErrLoadRefused, message.Reason))
	m.remove(h, handle)
	handle.deliver(loadResult{reason: message.Reason})
	handle.release()
}

func (m *Manager) exited(h *host, message control.Exited) {
	handle := m.lookup(h, message.Plugin)

	if handle == nil {
		return
	}

	var err error

	if message.Code != 0 || message.Signal != "" {
		err = &ExitError{Code: message.Code, Signal: message.Signal}
	}

	// The handle stops sending orders before its id can be loaded again: orders
	// carry only the plugin id, so a late one would reach the next copy.
	handle.markExited(err)
	m.remove(h, handle)
	handle.release()
}

func (m *Manager) logLine(h *host, message control.Log) {
	if handle := m.lookup(h, message.Plugin); handle != nil {
		_, _ = io.WriteString(handle.stderr, message.Line+"\n")
	}
}

func (h *host) kill() {
	_ = h.cmd.Process.Kill()
}

func (h *host) stop() {
	_ = h.cmd.Process.Signal(syscall.SIGTERM)

	timer := time.NewTimer(h.m.cfg.StopTimeout)

	defer timer.Stop()

	select {
	case <-h.procDone:
	case <-timer.C:
		h.kill()
	}
}

// deadlineWriter bounds every write to the host. A failed write can leave half
// a frame in the stream, so it closes the connection: the reader then ends and
// the host is treated as dropped, which kills it.
type deadlineWriter struct {
	*net.UnixConn
	timeout time.Duration
}

func (w deadlineWriter) Write(data []byte) (int, error) {
	if err := w.SetWriteDeadline(time.Now().Add(w.timeout)); err != nil {
		_ = w.Close()

		return 0, err
	}

	written, err := w.UnixConn.Write(data)
	if err != nil {
		_ = w.Close()
	}

	return written, err
}
