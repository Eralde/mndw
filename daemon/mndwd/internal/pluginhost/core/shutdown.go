package core

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

var ErrShutdownTimeout = errors.New("shutdown cleanup timed out")

const (
	shutdownHookTimeout    = 5 * time.Second
	shutdownLoopTimeout    = 1500 * time.Millisecond
	shutdownInterruptGrace = 200 * time.Millisecond
	shutdownLogWait        = 500 * time.Millisecond
	shutdownProcessWait    = shutdownTimeout + pipeIdleLimit + shutdownLogWait
	serverShutdownGrace    = 150 * time.Millisecond
	serverShutdownWait     = 500 * time.Millisecond
)

// shutdownSocketGrace bounds the wait for browsers to answer the 1012 close once the guest's hooks are over. It
// overlaps the hooks, so it costs time only when a guest ends at once or a browser does not answer. Without it,
// cleanup cancels the host context, which ends a socket's pending read before its close frame is written, and the
// browser sees 1006.
const shutdownSocketGrace = 150 * time.Millisecond

type shutdownGuest interface {
	Shutdown(ShutdownReason)
	ShutdownDone() <-chan struct{}
}

type requestCanceler interface {
	CancelRequests()
}

type guestInterruptor interface {
	Interrupt()
}

// runShutdownState sequences one shutdown: the request, the guest's shutdown hooks, and the end of the run.
type runShutdownState struct {
	requested    atomic.Bool
	hooksOnce    sync.Once
	request      chan struct{}
	hooksStarted chan struct{}
	hooksDone    chan struct{}
	complete     chan struct{}
	reason       ShutdownReason
}

func newRunShutdownState() *runShutdownState {
	return &runShutdownState{
		request:      make(chan struct{}),
		hooksStarted: make(chan struct{}),
		hooksDone:    make(chan struct{}),
		complete:     make(chan struct{}),
	}
}

// requestShutdown runs begin once, for the first request, before anything can observe the request.
func (state *runShutdownState) requestShutdown(begin func()) bool {
	if !state.requested.CompareAndSwap(false, true) {
		return false
	}

	if begin != nil {
		begin()
	}

	close(state.request)

	return true
}

// skipHooks ends the hook phase without a guest, for a run whose guest never loaded.
func (state *runShutdownState) skipHooks() {
	state.hooksOnce.Do(func() {
		close(state.hooksStarted)
		close(state.hooksDone)
	})
}

func (state *runShutdownState) interruptIfLoopStuck(interruptor guestInterruptor) {
	if !waitFor(state.hooksStarted, shutdownInterruptGrace) {
		interruptor.Interrupt()
	}
}

// beginShutdown stops accepting work and asks every browser WebSocket to close with 1012. The close is best
// effort: the host does not wait for the browser to answer it. A close is kept separately from queued data, so
// it remains deliverable after a socket's byte-bounded message queue fills.
func (host *Host) beginShutdown() {
	if host.stopping.Swap(true) {
		return
	}

	host.refuseRequests()

	host.socketMu.Lock()

	handles := make([]Handle, 0, len(host.sockets))

	for handle := range host.sockets {
		handles = append(handles, handle)
	}

	host.socketMu.Unlock()

	for _, handle := range handles {
		host.CloseSocket(handle, 1012, "mndw updating")
	}
}

// refuseOpening ends a WebSocket whose opening arrives while the host is stopping: a pending opening is refused
// with 503. A socket the host has already accepted was registered before the stop, so beginShutdown has already
// asked it to close with 1012; the CloseSocket call is only a guard and normally finds the close requested.
func (host *Host) refuseOpening(handle Handle) {
	socket, ok := host.socket(handle)

	if !ok {
		return
	}

	socket.connectionMu.RLock()

	accepted := socket.connection != nil

	socket.connectionMu.RUnlock()

	if accepted {
		host.CloseSocket(handle, 1012, "mndw updating")

		return
	}

	host.RefuseSocket(handle, http.StatusServiceUnavailable, "host is stopping")
}

func (host *Host) refuseRequests() {
	host.requestMu.Lock()

	for handle, state := range host.requests {
		delete(host.requests, handle)

		select {
		case state.response <- Response{Status: http.StatusServiceUnavailable}:
		default:
		}
	}

	host.requestMu.Unlock()
}

// startShutdownHooks cancels the guest's pending host calls, then tells it to shut down. It never waits for a
// WebSocket close: the guest learns that those streams ended from the shutdown itself.
func (host *Host) startShutdownHooks(guest Guest, state *runShutdownState) {
	state.hooksOnce.Do(func() {
		if canceler, ok := guest.(requestCanceler); ok {
			canceler.CancelRequests()
		}

		reason := ShutdownReasonStop

		if host.config.ReadShutdownReason != nil {
			reason = host.config.ReadShutdownReason()
		}

		state.reason = reason

		shutdown, ok := guest.(shutdownGuest)

		if ok {
			host.shutdownHooksActive.Store(true)
		}

		close(state.hooksStarted)

		if !ok {
			close(state.hooksDone)

			return
		}

		shutdown.Shutdown(reason)

		done := shutdown.ShutdownDone()

		if done == nil {
			close(state.hooksDone)

			return
		}

		go func() {
			<-done
			close(state.hooksDone)
		}()
	})
}

func (host *Host) waitSocketsClosed(timeout time.Duration) {
	host.socketMu.Lock()

	closed := make([]<-chan struct{}, 0, len(host.sockets))

	for _, socket := range host.sockets {
		closed = append(closed, socket.done)
	}

	host.socketMu.Unlock()

	timer := time.NewTimer(timeout)

	defer timer.Stop()

	for _, done := range closed {
		select {
		case <-done:
		case <-timer.C:
			return
		}
	}
}

func (host *Host) finishShutdown(cancel context.CancelFunc) {
	host.stopOnce.Do(func() {
		if host.serverCancel != nil {
			host.serverCancel()
		}

		host.stopTimers()
		host.sealLogs()
		cancel()
		host.stopProcesses(shutdownTimeout)
		host.waitProcesses(shutdownProcessWait)
	})
}

func (host *Host) waitProcesses(timeout time.Duration) {
	host.processMu.Lock()

	processes := make([]*managedProcess, 0, len(host.processes))

	for _, process := range host.processes {
		processes = append(processes, process)
	}

	host.processMu.Unlock()

	if len(processes) == 0 {
		return
	}

	timer := time.NewTimer(timeout)

	defer timer.Stop()

	for _, process := range processes {
		select {
		case <-process.cmdDone:
		case <-timer.C:
			return
		}
	}
}

// runShutdownCoordinator waits for the guest's shutdown hooks until their deadline, then stops everything that
// is left: timers, processes, the listener and the log writer.
func runShutdownCoordinator(
	host *Host,
	state *runShutdownState,
	serverStarted func() bool,
	serverDone <-chan struct{},
	logsDone <-chan struct{},
	cancel context.CancelFunc,
	shutdownDone chan struct{},
	shutdownResult chan error,
) {
	<-state.request

	result := error(nil)

	if !waitFor(state.hooksStarted, shutdownLoopTimeout) {
		result = ErrShutdownTimeout
	} else {
		hookTimeout := shutdownHookTimeout

		if state.reason == ShutdownReasonRemove {
			hookTimeout = host.config.RemovalShutdownHookTimeout

			if hookTimeout <= 0 {
				hookTimeout = DefaultRemovalShutdownTimeout
			}
		}

		if !waitFor(state.hooksDone, hookTimeout) {
			result = ErrShutdownTimeout
		}
	}

	host.waitSocketsClosed(shutdownSocketGrace)

	cleanupDone := make(chan struct{})

	go func() {
		host.finishShutdown(cancel)
		close(cleanupDone)
	}()

	waitFor(cleanupDone, shutdownProcessWait)

	// The waits run one after another, so the worst case is their sum. Cleanup has already stopped the server and
	// the log writer, so in practice both are done by now.
	if serverStarted() {
		waitFor(serverDone, serverShutdownWait)
	}

	waitFor(logsDone, shutdownLogWait)

	if shutdownResult != nil {
		shutdownResult <- result
	}

	if shutdownDone != nil {
		close(shutdownDone)
	}

	close(state.complete)
}

// waitFor reports whether done closed before the timeout.
func waitFor(done <-chan struct{}, timeout time.Duration) bool {
	timer := time.NewTimer(timeout)

	defer timer.Stop()

	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}
