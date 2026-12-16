package ttyd

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// shellPath is the PATH of ttyd, and so of the console's shell and of ndmc: Entware first, then the firmware's
// directories, as /opt/etc/profile gives a login shell. mndwd gives a plugin Entware's directories only, which would
// leave the shell without the firmware's tools and the ndmc console without ndmc. Its Entware part is mndwd's
// services.EntwarePath; a test there checks that this value starts with it.
const shellPath = "/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin:/usr/sbin:/usr/bin:/sbin:/bin"

const (
	processCommandWaitDelay = time.Second
	processStopGrace        = 2 * time.Second
	processKillWait         = processCommandWaitDelay + 100*time.Millisecond
	processStopTimeout      = processStopGrace + processKillWait
	// ProcessStopTimeout is the maximum time Process.Stop waits for one process.
	ProcessStopTimeout = processStopTimeout
)

// Console identifies one independent ttyd server. Each console owns its own
// process, socket and terminal command; starting one never stops another.
type Console string

const (
	ConsoleNDMC    Console = "ndmc"
	ConsoleEntware Console = "entware"
)

// ParseConsole validates a console name. The empty value and the legacy
// "router" name map to ndmc for backward compatibility.
func ParseConsole(value string) (Console, bool) {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "", "ndmc", "router":
		return ConsoleNDMC, true
	case "entware":
		return ConsoleEntware, true
	default:
		return "", false
	}
}

func (console Console) SocketName() string {
	if console == ConsoleEntware {
		return "ttyd-entware.sock"
	}

	return "ttyd-ndmc.sock"
}

func (console Console) terminalCommand() string {
	if console == ConsoleEntware {
		return "/opt/bin/sh"
	}

	return "ndmc"
}

type Process struct {
	getenv     func(string) string
	console    Console
	socketPath string
	mu         sync.Mutex
	command    *exec.Cmd
	done       chan error
	stderrTail *tailBuffer
	stopped    bool
	forwarder  *Forwarder
}

func New(getenv func(string) string, console Console, socketPath string) *Process {
	return &Process{getenv: getenv, console: console, socketPath: socketPath}
}

// forwardTo sets where ttyd's output lines go besides the tail buffer. Call it before Start.
func (process *Process) forwardTo(forwarder *Forwarder) { process.forwarder = forwarder }

func (process *Process) Start(ctx context.Context) error {
	if ctx == nil {
		return errors.New("ttyd start context is required")
	}

	if err := ctx.Err(); err != nil {
		return err
	}

	process.mu.Lock()

	defer process.mu.Unlock()

	process.clearExitedLocked()

	if err := ctx.Err(); err != nil {
		return err
	}

	if process.command != nil && process.command.Process != nil {
		return nil
	}

	if err := os.MkdirAll(filepath.Dir(process.socketPath), 0o700); err != nil {
		return err
	}

	if err := removeStaleSocket(process.socketPath); err != nil {
		return err
	}

	binary := process.getenv("MNDW_TTYD_BIN")

	if binary == "" {
		binary = "/opt/bin/ttyd"
	}

	command := exec.Command(
		binary,
		// Errors and warnings only: the default level adds libwebsockets notices for every terminal opened.
		"-d", "3",
		"-i", process.socketPath,
		"-W",
		process.console.terminalCommand(),
	)

	configure(command)

	command.Env = withPath(os.Environ(), shellPath)
	command.WaitDelay = processCommandWaitDelay
	stderrTail := newTailBuffer(stderrTailLines, stderrTailBytes)
	stdout, stderr := newOutputStream(stderrTail, process.forwarder), newOutputStream(stderrTail, process.forwarder)
	command.Stdout = stdout
	command.Stderr = stderr

	if err := command.Start(); err != nil {
		return err
	}

	done := make(chan error, 1)

	go func() {
		err := command.Wait()

		stdout.flush()
		stderr.flush()

		done <- err
	}()

	process.command = command
	process.done = done
	process.stderrTail = stderrTail
	process.stopped = false

	return nil
}

// Running reports whether the owned process is still alive. An exited process
// is forgotten so a later Start can launch a fresh one.
func (process *Process) Running() bool {
	process.mu.Lock()

	defer process.mu.Unlock()

	process.clearExitedLocked()

	return process.command != nil && process.command.Process != nil
}

func (process *Process) exitState() (running, stopped bool, stderr string) {
	process.mu.Lock()

	defer process.mu.Unlock()

	process.clearExitedLocked()

	running = process.command != nil && process.command.Process != nil
	stopped = process.stopped

	if process.stderrTail != nil {
		stderr = process.stderrTail.String()
	}

	return running, stopped, stderr
}

func (process *Process) SocketPath() string { return process.socketPath }

func (process *Process) StderrTail() string {
	process.mu.Lock()

	tail := process.stderrTail

	process.mu.Unlock()

	if tail == nil {
		return ""
	}

	return tail.String()
}

func (process *Process) Stopped() bool {
	process.mu.Lock()

	defer process.mu.Unlock()

	return process.stopped
}

func (process *Process) Stop(ctx context.Context) error {
	if ctx == nil {
		return errors.New("ttyd stop context is required")
	}

	process.mu.Lock()

	defer process.mu.Unlock()

	process.clearExitedLocked()

	var err error

	if process.command != nil && process.command.Process != nil {
		stopCtx, cancel := context.WithTimeout(ctx, ProcessStopTimeout)

		err = stopCommand(stopCtx, process.command, process.done, processStopGrace)

		cancel()
	}

	process.command = nil
	process.done = nil
	process.stopped = true

	if socketErr := removeStaleSocket(process.socketPath); socketErr != nil && err == nil {
		err = socketErr
	}

	return err
}

func removeStaleSocket(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return fmt.Errorf("inspect ttyd socket %q: %w", path, err)
	}

	if info.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("ttyd socket path %q is not a socket", path)
	}

	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove ttyd socket %q: %w", path, err)
	}

	return nil
}

func (process *Process) clearExitedLocked() {
	if process.command == nil || process.command.Process == nil || process.done == nil {
		return
	}

	select {
	case <-process.done:
		process.command = nil
		process.done = nil
	default:
	}
}

func stopCommand(ctx context.Context, command *exec.Cmd, done <-chan error, grace time.Duration) error {
	if command.Process == nil {
		return nil
	}

	_ = terminate(command.Process)

	timer := time.NewTimer(grace)

	defer timer.Stop()

	select {
	case err := <-done:
		return stoppedProcessError(command, err)
	case <-timer.C:
	case <-ctx.Done():
	}

	_ = kill(command.Process)

	select {
	case err := <-done:
		return stoppedProcessError(command, err)
	case <-ctx.Done():
		return ctx.Err()
	}
}

func stoppedProcessError(command *exec.Cmd, err error) error {
	if err != nil && command.ProcessState != nil {
		return nil
	}

	return err
}

// withPath returns environment with its PATH, if any, replaced by path.
func withPath(environment []string, path string) []string {
	result := make([]string, 0, len(environment)+1)

	for _, entry := range environment {
		if !strings.HasPrefix(entry, "PATH=") {
			result = append(result, entry)
		}
	}

	return append(result, "PATH="+path)
}
