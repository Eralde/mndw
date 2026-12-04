package sharedhost

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"time"

	"mndwd/internal/pluginhost/control"
)

// host is one shared host process and its control connection.
type host struct {
	m    *Manager
	cmd  *exec.Cmd
	raw  *net.UnixConn
	conn *control.Conn

	ready         chan struct{} // closed after the handshake, or when it failed
	startErr      error         // set before ready closes
	procDone      chan struct{} // closed when the process is reaped
	procErr       error         // set before procDone closes
	done          chan struct{} // closed when every handle is finished
	beforeReceive func()        // test seam; nil in production
	afterHello    func()        // test seam; nil in production

	// Guarded by the manager's mutex.
	handles  map[string]*Handle
	stopping bool
	dead     bool
}

// newCommand builds the host's command. Its environment is built, not
// inherited: whatever the daemon holds (the remote runner's setting, every
// MNDWD_* variable) stays with the daemon, and a plugin's own variables come
// in its load.
func newCommand(executable string, cfg Config, control *os.File) *exec.Cmd {
	command := exec.Command(executable, cfg.Args...)

	command.Env = []string{"PATH=" + cfg.Path}

	if cfg.HostMemoryLimit != "" {
		command.Env = append(command.Env, "GOMEMLIMIT="+cfg.HostMemoryLimit)
	}

	command.ExtraFiles = []*os.File{control}
	command.Stderr = cfg.HostStderr
	command.WaitDelay = cfg.StopTimeout

	detach(command)

	return command
}

func (h *host) waitProcess() {
	h.procErr = h.cmd.Wait()

	close(h.procDone)

	// The host's end is closed, so the reader gets EOF after its queued frames.
	// Bound the wait if a descendant inherited the control socket.
	_ = h.raw.SetReadDeadline(time.Now().Add(time.Second))
}

// run owns the connection's read side for the life of the host.
func (h *host) run() {
	h.startErr = h.handshake()

	if h.startErr == nil {
		// handshake clears its hello deadline; restore the drain bound if the process exited during it.
		select {
		case <-h.procDone:
			_ = h.raw.SetReadDeadline(time.Now().Add(time.Second))
		default:
		}
	}

	close(h.ready)

	cause := h.startErr

	if cause == nil {
		if h.beforeReceive != nil {
			h.beforeReceive()
		}

		cause = h.receive()
	}

	// From here the host is on its way out. A Load that finds it must wait for
	// its end and start a new one, not send to a dying process.
	h.m.mu.Lock()

	h.stopping = true

	h.m.mu.Unlock()

	// A host that dropped the connection but still runs cannot be controlled.
	h.kill()

	<-h.procDone

	if h.procErr != nil {
		cause = h.procErr
	}

	h.m.hostGone(h, cause)
}

func (h *host) handshake() error {
	if err := h.raw.SetReadDeadline(time.Now().Add(h.m.cfg.HelloTimeout)); err != nil {
		return err
	}

	if err := h.conn.ExpectHello(); err != nil {
		return fmt.Errorf("wait for the shared host's hello: %w", err)
	}

	if h.afterHello != nil {
		h.afterHello()
	}

	if err := h.raw.SetReadDeadline(time.Time{}); err != nil {
		return err
	}

	if err := h.conn.Send(control.Hello{Version: control.Version}); err != nil {
		return fmt.Errorf("answer the shared host's hello: %w", err)
	}

	if lease := h.m.cfg.WriteLease; lease != nil {
		if err := lease(h.cmd.Process.Pid); err != nil {
			return fmt.Errorf("write the shared host's lease: %w", err)
		}
	}

	return nil
}

func (h *host) receive() error {
	for {
		message, err := h.conn.Receive()
		if err != nil {
			return err
		}

		switch message := message.(type) {
		case control.Loaded:
			h.m.loaded(h, message)
		case control.Exited:
			h.m.exited(h, message)
		case control.Log:
			h.m.logLine(h, message)
		default:
			return fmt.Errorf("unexpected %T from the shared host", message)
		}
	}
}
