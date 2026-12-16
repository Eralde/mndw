// Package ttyd starts, tracks, and stops the ttyd processes that back terminal-page consoles. It owns per-console
// sockets and grace and idle timers so a console stops after its last client leaves.
package ttyd

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	// GracePeriod is how long a console's ttyd stays alive after its last
	// proxied client disconnects. A new connection cancels the timer.
	GracePeriod = 30 * time.Second
	// SpawnIdleTimeout stops a ttyd that was spawned but never received a
	// client connection.
	SpawnIdleTimeout = 60 * time.Second
)

var errManagerClosed = errors.New("ttyd manager is closed")

var ErrNotReady = errors.New("ttyd is not ready")

const readinessPollInterval = 25 * time.Millisecond

type ExitError struct {
	Stderr string
}

func (err *ExitError) Error() string {
	message := "ttyd exited before it was ready"
	stderr := strings.TrimRight(err.Stderr, "\n")

	if index := strings.LastIndexByte(stderr, '\n'); index >= 0 {
		stderr = stderr[index+1:]
	}

	if stderr == "" {
		return message
	}

	return message + ": " + stderr
}

// Timer is the subset of time.Timer the manager needs. Tests inject a fake
// implementation so lifecycle decisions can be asserted without sleeping.
type Timer interface {
	Stop() bool
}

// ManagerOptions injects test seams. Zero values keep the production behavior.
type ManagerOptions struct {
	AfterFunc func(time.Duration, func()) Timer
	// Log receives the forwarded ttyd lines; nil means the backend's stderr.
	Log io.Writer
	// Now is the forwarder's clock; nil means time.Now.
	Now func() time.Time
}

type consoleState struct {
	process     *Process
	connections int
	timer       Timer
	generation  uint64
	stopping    chan struct{}
}

// Manager owns one Process per console and tracks how many proxied client
// connections each console currently has. Lifecycle follows those counts:
// a console with no clients is stopped after GracePeriod, and one spawned
// without any client is stopped after SpawnIdleTimeout.
type Manager struct {
	getenv           func(string) string
	socketDir        string
	mu               sync.Mutex
	closed           bool
	consoles         map[Console]*consoleState
	afterFunc        func(time.Duration, func()) Timer
	gracePeriod      time.Duration
	spawnIdleTimeout time.Duration
	forwarder        *Forwarder
}

func NewManager(getenv func(string) string, socketDir string, options ...ManagerOptions) *Manager {
	settings := ManagerOptions{}

	if len(options) > 0 {
		settings = options[0]
	}

	afterFunc := settings.AfterFunc

	if afterFunc == nil {
		afterFunc = func(duration time.Duration, callback func()) Timer {
			return time.AfterFunc(duration, callback)
		}
	}

	var logWriter io.Writer = stderrWriter{}

	if settings.Log != nil {
		logWriter = settings.Log
	}

	now := settings.Now

	if now == nil {
		now = time.Now
	}

	return &Manager{
		forwarder:        NewForwarder(logWriter, now),
		getenv:           getenv,
		socketDir:        socketDir,
		consoles:         make(map[Console]*consoleState),
		afterFunc:        afterFunc,
		gracePeriod:      GracePeriod,
		spawnIdleTimeout: SpawnIdleTimeout,
	}
}

// SocketPath returns the console's private Unix socket path.
func (manager *Manager) SocketPath(console Console) string {
	return filepath.Join(manager.socketDir, console.SocketName())
}

// Start launches the console's own ttyd process. A running process is reused;
// other consoles are never stopped. A start waits for an in-flight stop of the
// same console, so a stale timer can never tear down a new process.
func (manager *Manager) Start(ctx context.Context, console Console) error {
	if ctx == nil {
		return errors.New("ttyd start context is required")
	}

	for {
		manager.mu.Lock()

		if manager.closed {
			manager.mu.Unlock()

			return errManagerClosed
		}

		state := manager.stateLocked(console)

		if state.stopping != nil {
			stopping := state.stopping

			manager.mu.Unlock()

			select {
			case <-stopping:
				continue
			case <-ctx.Done():
				return ctx.Err()
			}
		}

		err := state.process.Start(ctx)
		if err == nil {
			manager.scheduleStopLocked(console, state, manager.spawnIdleTimeout)
		}

		manager.mu.Unlock()

		return err
	}
}

// WaitReady waits until the console's own ttyd process is alive and accepts a
// connection on its Unix socket.
func (manager *Manager) WaitReady(ctx context.Context, console Console) error {
	var lastDialErr error
	ticker := time.NewTicker(readinessPollInterval)

	defer ticker.Stop()

	dialer := &net.Dialer{}

	for {
		manager.mu.Lock()

		if manager.closed {
			manager.mu.Unlock()

			return ErrNotReady
		}

		state, ok := manager.consoles[console]

		if !ok || state.stopping != nil {
			manager.mu.Unlock()
		} else {
			process := state.process

			manager.mu.Unlock()

			running, stopped, stderr := process.exitState()

			if !running {
				return processReadinessError(stopped, stderr)
			}

			connection, err := dialer.DialContext(ctx, "unix", process.SocketPath())
			if err == nil {
				_ = connection.Close()

				running, stopped, stderr = process.exitState()

				if !running {
					return processReadinessError(stopped, stderr)
				}

				if err := os.Chmod(process.SocketPath(), 0o600); err != nil {
					return err
				}

				return nil
			}

			lastDialErr = err
		}

		select {
		case <-ctx.Done():
			if lastDialErr == nil {
				return ErrNotReady
			}

			return fmt.Errorf("%w: %v", ErrNotReady, lastDialErr)
		case <-ticker.C:
		}
	}
}

func processReadinessError(stopped bool, stderr string) error {
	if stopped {
		return ErrNotReady
	}

	return &ExitError{Stderr: stderr}
}

// Acquire registers a live proxied connection. It returns false when the
// console has no running ttyd, so callers never count a dead session.
func (manager *Manager) Acquire(console Console) bool {
	manager.mu.Lock()

	defer manager.mu.Unlock()

	state, ok := manager.consoles[console]

	if !ok || manager.closed || state.stopping != nil || !state.process.Running() {
		return false
	}

	state.connections++

	manager.cancelTimerLocked(state)

	return true
}

// Release removes a live proxied connection. Losing the last one starts the
// grace timer; a later Acquire cancels it.
func (manager *Manager) Release(console Console) {
	manager.mu.Lock()

	defer manager.mu.Unlock()

	state, ok := manager.consoles[console]

	if !ok || state.connections == 0 {
		return
	}

	state.connections--

	if manager.closed || state.stopping != nil {
		return
	}

	if state.connections == 0 && state.process.Running() {
		manager.scheduleStopLocked(console, state, manager.gracePeriod)
	}
}

// StopIfIdle stops a console only when no proxied client is connected. It
// returns true when it actually stopped a running process.
func (manager *Manager) StopIfIdle(console Console) bool {
	manager.mu.Lock()

	state, ok := manager.consoles[console]

	if !ok || manager.closed || state.connections > 0 || state.stopping != nil {
		manager.mu.Unlock()

		return false
	}

	manager.cancelTimerLocked(state)

	if !state.process.Running() {
		manager.mu.Unlock()

		return false
	}

	state.stopping = make(chan struct{})
	process := state.process

	manager.mu.Unlock()

	_ = process.Stop(context.Background())

	manager.mu.Lock()
	close(state.stopping)

	state.stopping = nil

	manager.mu.Unlock()

	return true
}

// Running reports whether the console's ttyd process is alive.
func (manager *Manager) Running(console Console) bool {
	manager.mu.Lock()

	defer manager.mu.Unlock()

	state, ok := manager.consoles[console]

	return ok && state.stopping == nil && state.process.Running()
}

// Connections reports the current number of proxied clients for a console.
func (manager *Manager) Connections(console Console) int {
	manager.mu.Lock()

	defer manager.mu.Unlock()

	state, ok := manager.consoles[console]

	if !ok {
		return 0
	}

	return state.connections
}

// Shutdown stops every timer and every ttyd process. No console can be
// restarted afterwards.
func (manager *Manager) Shutdown(ctx context.Context) error {
	if ctx == nil {
		return errors.New("ttyd shutdown context is required")
	}

	manager.mu.Lock()

	manager.closed = true

	processes := make([]*Process, 0, len(manager.consoles))
	stopping := make([]chan struct{}, 0)

	for _, state := range manager.consoles {
		manager.cancelTimerLocked(state)

		if state.stopping != nil {
			stopping = append(stopping, state.stopping)

			continue
		}

		if state.process.Running() {
			processes = append(processes, state.process)
		}
	}

	manager.mu.Unlock()

	var firstErr error

	for _, process := range processes {
		if err := process.Stop(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}

	for _, done := range stopping {
		select {
		case <-done:
		case <-ctx.Done():
			return errors.Join(firstErr, ctx.Err())
		}
	}

	return firstErr
}

func (manager *Manager) stateLocked(console Console) *consoleState {
	state, ok := manager.consoles[console]

	if !ok {
		process := New(manager.getenv, console, manager.SocketPath(console))

		process.forwardTo(manager.forwarder)

		state = &consoleState{process: process}
		manager.consoles[console] = state
	}

	return state
}

func (manager *Manager) scheduleStopLocked(console Console, state *consoleState, delay time.Duration) {
	manager.cancelTimerLocked(state)

	if manager.closed || state.stopping != nil || state.connections > 0 {
		return
	}

	generation := state.generation

	state.timer = manager.afterFunc(delay, func() {
		manager.stopWhenIdle(console, generation)
	})
}

func (manager *Manager) cancelTimerLocked(state *consoleState) {
	// Every cancel creates a new generation so a callback that already fired
	// and is waiting on the mutex becomes stale.
	state.generation++

	if state.timer == nil {
		return
	}

	state.timer.Stop()

	state.timer = nil
}

func (manager *Manager) stopWhenIdle(console Console, generation uint64) {
	manager.mu.Lock()

	if manager.closed {
		manager.mu.Unlock()

		return
	}

	state, ok := manager.consoles[console]

	if !ok || state.generation != generation {
		manager.mu.Unlock()

		return
	}

	state.timer = nil

	if state.stopping != nil || state.connections > 0 || !state.process.Running() {
		manager.mu.Unlock()

		return
	}

	state.stopping = make(chan struct{})
	process := state.process

	manager.mu.Unlock()

	_ = process.Stop(context.Background())

	manager.mu.Lock()
	close(state.stopping)

	state.stopping = nil

	manager.mu.Unlock()
}
