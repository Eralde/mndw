package core

import (
	"context"
	"net/http"
	"sync"
	"time"
)

const (
	shutdownHookTimeout    = 5 * time.Second
	shutdownLoopTimeout    = 1500 * time.Millisecond
	shutdownInterruptGrace = 200 * time.Millisecond
	shutdownSocketWait     = time.Second
	shutdownLogWait        = 500 * time.Millisecond
	shutdownProcessWait    = shutdownTimeout + pipeIdleLimit + shutdownLogWait
	serverShutdownGrace    = 150 * time.Millisecond
	serverShutdownWait     = 500 * time.Millisecond
)

type shutdownGuest interface {
	Shutdown()
	ShutdownDone() <-chan struct{}
}

type requestCanceler interface {
	CancelRequests()
}

type guestInterruptor interface {
	Interrupt()
}

type runShutdownPhase uint8

const (
	runShutdownRunning runShutdownPhase = iota
	runShutdownRequested
	runShutdownHooksRunning
	runShutdownHooksDone
	runShutdownComplete
)

type runShutdownState struct {
	mu              sync.Mutex
	phase           runShutdownPhase
	request         chan struct{}
	loopReady       chan struct{}
	hooksStarted    chan struct{}
	hooksDone       chan struct{}
	complete        chan struct{}
	loopReadyClosed bool
}

func newRunShutdownState() *runShutdownState {
	return &runShutdownState{
		request:      make(chan struct{}),
		loopReady:    make(chan struct{}),
		hooksStarted: make(chan struct{}),
		hooksDone:    make(chan struct{}),
		complete:     make(chan struct{}),
	}
}

func (state *runShutdownState) requestShutdown(begin func()) bool {
	state.mu.Lock()

	defer state.mu.Unlock()

	if state.phase != runShutdownRunning {
		return false
	}

	state.phase = runShutdownRequested

	if begin != nil {
		begin()
	}

	close(state.request)

	return true
}

func (state *runShutdownState) markLoopReady() {
	state.mu.Lock()

	defer state.mu.Unlock()

	if state.loopReadyClosed {
		return
	}

	state.loopReadyClosed = true

	close(state.loopReady)
}

func (state *runShutdownState) startHooks(beforeStarted func()) bool {
	state.mu.Lock()

	defer state.mu.Unlock()

	if state.phase != runShutdownRequested || !state.loopReadyClosed {
		return false
	}

	if beforeStarted != nil {
		beforeStarted()
	}

	state.phase = runShutdownHooksRunning

	close(state.hooksStarted)

	return true
}

func (state *runShutdownState) skipHooks() {
	if state.startHooks(nil) {
		state.finishHooks()
	}
}

func (state *runShutdownState) finishHooks() bool {
	state.mu.Lock()

	defer state.mu.Unlock()

	if state.phase != runShutdownHooksRunning {
		return false
	}

	state.phase = runShutdownHooksDone

	close(state.hooksDone)

	return true
}

func (state *runShutdownState) signalComplete() bool {
	state.mu.Lock()

	defer state.mu.Unlock()

	select {
	case <-state.complete:
		return false
	default:
	}

	close(state.complete)

	return true
}

func (state *runShutdownState) markComplete() bool {
	state.mu.Lock()

	defer state.mu.Unlock()

	if state.phase == runShutdownRunning || state.phase == runShutdownComplete {
		return false
	}

	// This records that Run observed completion; the channel remains the synchronization signal.
	state.phase = runShutdownComplete

	return true
}

func (state *runShutdownState) interruptIfLoopStuck(interruptor guestInterruptor) {
	timer := time.NewTimer(shutdownInterruptGrace)

	defer timer.Stop()

	select {
	case <-state.loopReady:
		return
	case <-timer.C:
	}

	state.mu.Lock()

	defer state.mu.Unlock()

	select {
	case <-state.loopReady:
		return
	default:
		interruptor.Interrupt()
	}
}

func (host *Host) beginShutdown() {
	if host.stopping.Swap(true) {
		return
	}

	host.refuseRequests()

	host.socketMu.Lock()

	sockets := make([]*socketConn, 0, len(host.sockets))

	for _, socket := range host.sockets {
		sockets = append(sockets, socket)
	}

	host.socketMu.Unlock()

	for _, socket := range sockets {
		host.CloseSocket(socket.handle, 1012, "mndw updating")
	}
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

func (host *Host) hasOpenSockets() bool {
	host.socketMu.Lock()

	defer host.socketMu.Unlock()

	return len(host.sockets) != 0
}

func (host *Host) closeRemainingSocketsNow() {
	host.socketMu.Lock()

	sockets := make([]*socketConn, 0, len(host.sockets))

	for _, socket := range host.sockets {
		sockets = append(sockets, socket)
	}

	host.socketMu.Unlock()

	for _, socket := range sockets {
		socket.closeNow()
	}
}

func (host *Host) startShutdownHooks(guest Guest, state *runShutdownState) {
	shutdown, ok := guest.(shutdownGuest)

	if !state.startHooks(func() {
		if canceler, ok := guest.(requestCanceler); ok {
			canceler.CancelRequests()
		}

		if ok {
			host.shutdownHooksActive.Store(true)
		}
	}) {
		return
	}

	if !ok {
		state.finishHooks()

		return
	}

	shutdown.Shutdown()

	done := shutdown.ShutdownDone()

	if done == nil {
		state.finishHooks()

		return
	}

	go func() {
		<-done
		state.finishHooks()
	}()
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

func runShutdownCoordinator(host *Host, shutdown *runShutdownState, serverStarted func() bool, serverDone <-chan struct{}, logsDone <-chan struct{}, cancel context.CancelFunc, shutdownDone chan struct{}) {
	<-shutdown.request

	loopTimer := time.NewTimer(shutdownLoopTimeout)

	select {
	case <-shutdown.loopReady:
		if !loopTimer.Stop() {
			<-loopTimer.C
		}

		socketTimer := time.NewTimer(shutdownSocketWait)

		select {
		case <-shutdown.hooksStarted:
			if !socketTimer.Stop() {
				<-socketTimer.C
			}

			waitShutdownHooks(shutdown.hooksDone)
		case <-socketTimer.C:
			host.closeRemainingSocketsNow()

			hookStartTimer := time.NewTimer(shutdownLoopTimeout)

			select {
			case <-shutdown.hooksStarted:
				hookStartTimer.Stop()
				waitShutdownHooks(shutdown.hooksDone)
			case <-hookStartTimer.C:
			}
		}
	case <-shutdown.hooksStarted:
		if !loopTimer.Stop() {
			<-loopTimer.C
		}

		waitShutdownHooks(shutdown.hooksDone)
	case <-loopTimer.C:
	}

	cleanupDone := make(chan struct{})

	go func() {
		host.finishShutdown(cancel)
		close(cleanupDone)
	}()

	serverFinished := !serverStarted()
	logsFinished := false
	cleanupFinished := false
	serverDoneCase := serverDone
	logsDoneCase := logsDone
	cleanupDoneCase := (<-chan struct{})(cleanupDone)
	serverTimer := time.NewTimer(serverShutdownWait)
	logTimer := time.NewTimer(shutdownLogWait)
	cleanupTimer := time.NewTimer(shutdownProcessWait)

	for !serverFinished || !logsFinished || !cleanupFinished {
		select {
		case <-serverDoneCase:
			serverFinished = true
			serverDoneCase = nil
		case <-logsDoneCase:
			logsFinished = true
			logsDoneCase = nil
		case <-cleanupDoneCase:
			cleanupFinished = true
			cleanupDoneCase = nil
		case <-serverTimer.C:
			serverFinished = true
		case <-logTimer.C:
			logsFinished = true
		case <-cleanupTimer.C:
			cleanupFinished = true
		}
	}

	serverTimer.Stop()
	logTimer.Stop()
	cleanupTimer.Stop()

	if shutdownDone != nil {
		close(shutdownDone)
	}

	shutdown.signalComplete()
}

func waitShutdownHooks(done <-chan struct{}) {
	timer := time.NewTimer(shutdownHookTimeout)

	defer timer.Stop()

	select {
	case <-done:
	case <-timer.C:
	}
}

func waitForShutdownDone(done <-chan struct{}) {
	timer := time.NewTimer(shutdownLogWait)

	defer timer.Stop()

	select {
	case <-done:
	case <-timer.C:
	}
}
