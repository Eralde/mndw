package sharedhost

import (
	"fmt"
	"io"
	"sync"
	"time"

	"mndwd/internal/pluginhost/control"
)

// ExitError is the Wait result of a guest that did not exit with code 0.
type ExitError struct {
	Code   int
	Signal string
}

func (e *ExitError) Error() string {
	if e.Signal != "" {
		return "guest ended by signal: " + e.Signal
	}

	return fmt.Sprintf("guest exited with code %d", e.Code)
}

type loadResult struct {
	pid    int
	reason string
	err    error
}

// Handle is one plugin's guest in the shared host. Its methods are the
// supervisor's process interface.
type Handle struct {
	id     string
	stderr io.Writer
	host   *host
	pid    int
	loaded chan loadResult

	mu        sync.Mutex
	exited    bool
	err       error
	killTimer *time.Timer

	done      chan struct{}
	closeOnce sync.Once
}

// Pid is the guest's process id, the one the plugin's lease names.
func (h *Handle) Pid() int {
	return h.pid
}

// HostPid is the session leader that loaded this guest.
func (h *Handle) HostPid() int {
	if h == nil || h.host == nil || h.host.cmd == nil || h.host.cmd.Process == nil {
		return 0
	}

	return h.host.cmd.Process.Pid
}

// Wait blocks until the guest is gone and returns how it ended: nil for exit
// code 0, an *ExitError, or an error wrapping ErrHostGone when the host died.
// It may be called any number of times and from any goroutine.
func (h *Handle) Wait() error {
	<-h.done

	return h.err
}

// Terminate asks the guest to shut down (the control protocol's unload). It
// does nothing once the guest has exited.
func (h *Handle) Terminate() error {
	return h.order(control.Unload{Plugin: h.id}, false)
}

// Kill ends the guest at once. It does nothing once the guest has exited.
//
// Only the host can kill its guest. A host that does not answer within
// StopTimeout is itself killed, which ends every guest in it: Wait then
// returns an error wrapping ErrHostGone.
func (h *Handle) Kill() error {
	return h.order(control.Kill{Plugin: h.id}, true)
}

// order sends under the lock that marks the exit. Orders carry only the plugin
// id, and a plugin that restarts gets the same id: a late order would hit the
// new copy, so none may be sent after the old handle has seen its exit.
func (h *Handle) order(message control.Message, escalate bool) error {
	h.mu.Lock()

	defer h.mu.Unlock()

	if h.exited {
		return nil
	}

	if err := h.host.conn.Send(message); err != nil {
		return err
	}

	// The timer holds this one host: killing a process that is already reaped
	// sends no signal, so it cannot reach a later host.
	if escalate && h.killTimer == nil {
		h.killTimer = time.AfterFunc(h.host.m.cfg.StopTimeout, h.host.kill)
	}

	return nil
}

// markExited records how the guest ended. The first call wins.
func (h *Handle) markExited(err error) {
	h.mu.Lock()

	defer h.mu.Unlock()

	if !h.exited {
		h.exited = true
		h.err = err

		if h.killTimer != nil {
			h.killTimer.Stop()
		}
	}
}

// release lets Wait return. It comes after the handle has left the host's
// table, so a restart of the same plugin finds the id free.
func (h *Handle) release() {
	h.closeOnce.Do(func() { close(h.done) })
}

func (h *Handle) deliver(result loadResult) {
	select {
	case h.loaded <- result:
	default:
	}
}
