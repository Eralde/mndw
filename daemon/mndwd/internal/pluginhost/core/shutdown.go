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

func (host *Host) startShutdownHooks(guest Guest, started chan<- struct{}, finished chan<- struct{}) {
	if canceler, ok := guest.(requestCanceler); ok {
		canceler.CancelRequests()
	}

	shutdown, ok := guest.(shutdownGuest)

	if !ok {
		close(started)
		close(finished)

		return
	}

	host.shutdownHooksActive.Store(true)
	close(started)
	shutdown.Shutdown()

	done := shutdown.ShutdownDone()

	if done == nil {
		close(finished)

		return
	}

	go func() {
		<-done
		close(finished)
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

func runShutdownCoordinator(host *Host, request <-chan struct{}, loopReady <-chan struct{}, hooksStarted <-chan struct{}, hooksDone <-chan struct{}, serverStarted func() bool, serverDone <-chan struct{}, logsDone <-chan struct{}, cancel context.CancelFunc, shutdownDone chan struct{}, complete chan<- struct{}) {
	<-request

	loopTimer := time.NewTimer(shutdownLoopTimeout)

	select {
	case <-loopReady:
		if !loopTimer.Stop() {
			<-loopTimer.C
		}

		socketTimer := time.NewTimer(shutdownSocketWait)

		select {
		case <-hooksStarted:
			if !socketTimer.Stop() {
				<-socketTimer.C
			}

			waitShutdownHooks(hooksDone)
		case <-socketTimer.C:
			host.closeRemainingSocketsNow()

			hookStartTimer := time.NewTimer(shutdownLoopTimeout)

			select {
			case <-hooksStarted:
				hookStartTimer.Stop()
				waitShutdownHooks(hooksDone)
			case <-hookStartTimer.C:
			}
		}
	case <-hooksStarted:
		if !loopTimer.Stop() {
			<-loopTimer.C
		}

		waitShutdownHooks(hooksDone)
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

	close(complete)
}

func interruptIfLoopStuck(loopReady <-chan struct{}, interruptor guestInterruptor, loopReadyMu *sync.Mutex) {
	timer := time.NewTimer(shutdownInterruptGrace)

	defer timer.Stop()

	select {
	case <-loopReady:
		return
	case <-timer.C:
	}

	loopReadyMu.Lock()

	defer loopReadyMu.Unlock()

	select {
	case <-loopReady:
		return
	default:
		interruptor.Interrupt()
	}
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
