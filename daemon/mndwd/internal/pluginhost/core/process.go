package core

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"

	"mndwd/internal/pluginhost/runner"
)

const (
	defaultProcessLine = 64 << 10
	maxProcessLine     = 1 << 20
	processReadChunk   = 32 << 10
	// DefaultCaptureStderrBytes is the default amount of stderr retained for a capture.
	DefaultCaptureStderrBytes = 4 << 10
	pipeIdleLimit             = 500 * time.Millisecond
	defaultCaptureTimeout     = 30 * time.Second
	// DefaultCaptureStdoutBytes is the default maximum captured stdout size.
	DefaultCaptureStdoutBytes = 64 << 10
	maxCaptureOutput          = 1 << 20
	processStdoutLines        = "lines"
	processStdoutBytes        = "bytes"
	processStdoutDiscard      = "discard"
)

const stderrTailSize = DefaultCaptureStderrBytes

type managedProcess struct {
	host         *Host
	handle       Handle
	process      runner.Process
	scope        *Scope
	stdout       *os.File
	stdoutReader *bufio.Reader
	stderr       *os.File

	readRequests     chan struct{}
	discard          chan struct{}
	discardOnce      sync.Once
	discarding       atomic.Bool
	stdoutDone       chan struct{}
	stderrDone       chan struct{}
	cmdDone          chan struct{}
	waitOnce         sync.Once
	waitMu           sync.Mutex
	exitMu           sync.Mutex
	stopOnce         sync.Once
	permitOnce       sync.Once
	descriptorOnce   sync.Once
	releaseMu        sync.Mutex
	startMu          sync.Mutex
	scopeRelease     func()
	wasReleased      bool
	stopRequested    bool
	permit           func()
	descriptorPermit func()

	stderrTail   *tailBuffer
	maxLineBytes int
	stdoutMode   string
	droppedLines atomic.Int64

	readMu      sync.Mutex
	pendingRead bool
	outputEnded bool
	pendingWait bool
	exit        processExit
	exitReady   bool
}

type tailBuffer struct {
	data  []byte
	limit int
}

func (buffer *tailBuffer) Write(value []byte) (int, error) {
	limit := buffer.limit

	if limit <= 0 {
		limit = stderrTailSize
	}

	if len(value) >= limit {
		buffer.data = append(buffer.data[:0], value[len(value)-limit:]...)

		return len(value), nil
	}

	if over := len(buffer.data) + len(value) - limit; over > 0 {
		copy(buffer.data, buffer.data[over:])

		buffer.data = buffer.data[:len(buffer.data)-over]
	}

	buffer.data = append(buffer.data, value...)

	return len(value), nil
}

func (buffer *tailBuffer) Bytes() []byte {
	return append([]byte(nil), buffer.data...)
}

// StartProcess starts a child without waiting for it to exit.
func (host *Host) StartProcess(spec ProcessSpec) (Handle, error) {
	if spec.Path == "" {
		return 0, &ProcessError{Code: ErrorBadRequest, Message: "process path is required"}
	}

	if spec.Timeout < 0 || spec.MaxLineBytes < 0 || spec.MaxLineBytes > maxProcessLine {
		return 0, &ProcessError{Code: ErrorBadRequest, Message: "process limits are invalid"}
	}

	if spec.MaxLineBytes == 0 {
		spec.MaxLineBytes = defaultProcessLine
	}

	if spec.Stdout == "" {
		spec.Stdout = processStdoutLines
	}

	if spec.Stdout != processStdoutLines && spec.Stdout != processStdoutBytes && spec.Stdout != processStdoutDiscard {
		return 0, &ProcessError{Code: ErrorBadRequest, Message: "stdout mode must be lines, bytes or discard"}
	}

	if host.stopping.Load() {
		return 0, &ProcessError{Code: ErrorClosed, Message: "host is shutting down"}
	}

	limiter, processRunner, scope, err := host.processSettings(spec.Scope)
	if err != nil {
		return 0, err
	}

	programPath, err := host.admitProgram(spec.Path)
	if err != nil {
		return 0, err
	}

	permit, err := limiter.AcquireProcess()
	if err != nil {
		return 0, err
	}

	descriptorPermit, err := limiter.AcquireDescriptors(2)
	if err != nil {
		permit()

		return 0, err
	}

	process := &managedProcess{
		host:             host,
		handle:           host.newHandle(),
		scope:            scope,
		readRequests:     make(chan struct{}, 1),
		discard:          make(chan struct{}, 1),
		stdoutDone:       make(chan struct{}),
		stderrDone:       make(chan struct{}),
		cmdDone:          make(chan struct{}),
		stderrTail:       &tailBuffer{},
		permit:           permit,
		descriptorPermit: descriptorPermit,
		maxLineBytes:     spec.MaxLineBytes,
		stdoutMode:       spec.Stdout,
	}
	scopeRelease, accepted := scope.Add(process.stopFromScope)

	if !accepted {
		permit()
		process.releaseDescriptors()

		return 0, &ProcessError{Code: ErrorClosed, Message: "process scope is closing"}
	}

	process.setScopeRelease(scopeRelease)

	var startedAt time.Time

	if host.logProcessStarts {
		startedAt = time.Now()
	}

	child, startErr := processRunner.Start(runner.Program{
		Path:     programPath,
		Argv0:    spec.Path,
		Args:     append([]string(nil), spec.Args...),
		Env:      append([]string(nil), spec.Env...),
		PluginID: host.config.PluginID,
	})

	if host.logProcessStarts {
		_, _ = fmt.Fprintf(host.config.LogWriter, "mndw-lua: start %s %dus\n", spec.Path, time.Since(startedAt).Microseconds())
	}

	if startErr != nil {
		process.releaseScope()
		permit()
		process.releaseDescriptors()

		return 0, processStartError(startErr)
	}

	process.startMu.Lock()

	process.process = child
	process.stdout = child.Stdout()
	process.stdoutReader = bufio.NewReader(child.Stdout())
	process.stderr = child.Stderr()
	stopRequested := process.stopRequested

	process.startMu.Unlock()

	host.processMu.Lock()

	if host.processes == nil {
		host.processes = make(map[Handle]*managedProcess)
	}

	host.processes[process.handle] = process

	host.processMu.Unlock()

	go process.readStdout()

	go process.readStderr()

	go process.releaseDescriptorsWhenPipesClose()

	go process.waitChild()

	if spec.Timeout > 0 {
		timeoutTimer := host.clock().NewTimer(spec.Timeout)

		go process.enforceTimeout(timeoutTimer)
	}

	if stopRequested || host.stopping.Load() {
		process.stopFromScope()
	}

	return process.handle, nil
}

// ProcessPID returns the child pid while its process handle remains available.
func (host *Host) ProcessPID(handle Handle) (int, bool) {
	process := host.process(handle)

	if process == nil {
		return 0, false
	}

	process.startMu.Lock()

	child := process.process

	process.startMu.Unlock()

	if child == nil {
		return 0, false
	}

	return child.PID(), true
}

func (host *Host) processSettings(scope *Scope) (*Limiter, runner.Runner, *Scope, error) {
	if host.stopping.Load() {
		return nil, nil, nil, &ProcessError{Code: ErrorClosed, Message: "host is shutting down"}
	}

	if scope == nil {
		scope = host.config.PluginScope
	}

	if scope == nil {
		return nil, nil, nil, &ProcessError{Code: ErrorInternal, Message: "process defaults are not initialized"}
	}

	if host.config.Limiter == nil || host.config.ProcessRunner == nil {
		return nil, nil, nil, &ProcessError{Code: ErrorInternal, Message: "process defaults are not initialized"}
	}

	return host.config.Limiter, host.config.ProcessRunner, scope, nil
}

func (host *Host) admitProgram(path string) (string, error) {
	programPath := path

	if host.config.ProcessResolve != nil {
		resolvedPath, err := host.config.ProcessResolve(path)
		if err != nil {
			return "", processAdmissionError(err)
		}

		programPath = resolvedPath
	}

	return programPath, nil
}

func processAdmissionError(err error) error {
	var processError *ProcessError

	if errors.As(err, &processError) {
		return processError
	}

	return &ProcessError{Code: ErrorNotPermitted, Message: "process is not permitted", Cause: err}
}

func processDefaults(config Config) Config {
	if config.Limiter == nil {
		config.Limiter = NewLimiter(DefaultProcessLimit, DefaultDescriptorLimit)
	}

	if config.ProcessRunner == nil {
		config.ProcessRunner = runner.NewLocal(nil)
	}

	if config.PluginScope == nil {
		config.PluginScope = NewScope()
	}

	return config
}

func processStartError(err error) error {
	code := ErrorInternal

	switch {
	case errors.Is(err, os.ErrNotExist), errors.Is(err, exec.ErrNotFound):
		code = ErrorNotFound
	case errors.Is(err, os.ErrPermission):
		code = ErrorPermission
	case errors.Is(err, runner.ErrLimit):
		code = ErrorLimit
	}

	return &ProcessError{Code: code, Cause: err}
}

// Capture runs a bounded process to completion, keeping stdout and stderr separate.
func (host *Host) Capture(ctx context.Context, spec CaptureSpec) (CaptureResult, error) {
	if ctx == nil {
		return CaptureResult{}, &ProcessError{Code: ErrorBadRequest, Message: "capture context is required"}
	}

	if ctx.Err() != nil {
		return CaptureResult{}, &ProcessError{Code: ErrorCanceled, Message: string(ErrorCanceled), Cause: ctx.Err()}
	}

	if spec.Path == "" {
		return CaptureResult{}, &ProcessError{Code: ErrorBadRequest, Message: "process path is required"}
	}

	if spec.Timeout < 0 || spec.MaxStdoutBytes < 0 || spec.MaxStderrBytes < 0 {
		return CaptureResult{}, &ProcessError{Code: ErrorBadRequest, Message: "capture limits cannot be negative"}
	}

	if spec.Timeout == 0 {
		spec.Timeout = defaultCaptureTimeout
	}

	if spec.MaxStdoutBytes == 0 {
		spec.MaxStdoutBytes = DefaultCaptureStdoutBytes
	}

	if spec.MaxStderrBytes == 0 {
		spec.MaxStderrBytes = DefaultCaptureStderrBytes
	}

	if spec.MaxStdoutBytes > maxCaptureOutput || spec.MaxStderrBytes > maxCaptureOutput {
		return CaptureResult{}, &ProcessError{Code: ErrorBadRequest, Message: "capture output limit exceeds 1 MiB"}
	}

	limiter, processRunner, scope, err := host.processSettings(spec.Scope)
	if err != nil {
		return CaptureResult{}, err
	}

	programPath, err := host.admitProgram(spec.Path)
	if err != nil {
		return CaptureResult{}, err
	}

	permit, err := limiter.AcquireProcess()
	if err != nil {
		return CaptureResult{}, err
	}

	descriptorPermit, err := limiter.AcquireDescriptors(2)
	if err != nil {
		permit()

		return CaptureResult{}, err
	}

	defer descriptorPermit()

	captureContext, cancel := context.WithCancel(ctx)

	defer cancel()

	timeoutTimer := host.clock().NewTimer(spec.Timeout)

	defer timeoutTimer.Stop()

	stopScopeCancel := context.AfterFunc(scope.Context(), cancel)

	defer stopScopeCancel()

	var child runner.Process
	var childMu sync.Mutex
	stopRequested := false
	var stopOnce sync.Once
	stop := func() {
		childMu.Lock()

		if child == nil {
			stopRequested = true

			childMu.Unlock()

			return
		}

		runningChild := child

		childMu.Unlock()

		stopOnce.Do(func() {
			_ = runningChild.Signal(runner.SignalTerm)

			go func() {
				timer := time.NewTimer(host.processStopGrace())

				defer timer.Stop()

				<-timer.C

				_ = runningChild.Signal(runner.SignalKill)
			}()
		})
	}
	scopeRelease, accepted := scope.Add(stop)

	if !accepted {
		permit()

		return CaptureResult{}, &ProcessError{Code: ErrorClosed, Message: "process scope is closing"}
	}

	startedChild, startErr := processRunner.Start(runner.Program{
		Path:     programPath,
		Argv0:    spec.Path,
		Args:     append([]string(nil), spec.Args...),
		Env:      append([]string(nil), spec.Env...),
		PluginID: host.config.PluginID,
	})

	if startErr != nil {
		scopeRelease()
		permit()

		return CaptureResult{}, processStartError(startErr)
	}

	defer func() { _ = startedChild.Close() }()

	childMu.Lock()

	child = startedChild
	stopWasRequested := stopRequested

	childMu.Unlock()

	if stopWasRequested || captureContext.Err() != nil {
		stop()
	}

	stdoutResult := make(chan captureStream, 1)
	stderrResult := make(chan captureStream, 1)
	exitResult := make(chan runner.Exit, 1)
	stdoutDone := make(chan struct{})
	stderrDone := make(chan struct{})
	tail := &tailBuffer{limit: int(spec.MaxStderrBytes)}

	go func() {
		defer close(stdoutDone)

		defer func() { _ = child.Stdout().Close() }()

		data, readErr := io.ReadAll(io.LimitReader(child.Stdout(), spec.MaxStdoutBytes+1))
		overLimit := int64(len(data)) > spec.MaxStdoutBytes

		if overLimit {
			_ = child.Stdout().Close()
		}

		stdoutResult <- captureStream{data: data, err: readErr, overLimit: overLimit}
	}()

	go func() {
		defer close(stderrDone)

		defer func() { _ = child.Stderr().Close() }()

		_, readErr := io.Copy(tail, child.Stderr())
		stderrResult <- captureStream{err: readErr}
	}()

	go func() {
		exit := child.Wait()
		deadline := time.Now().Add(host.pipeIdleLimit())
		_ = child.Stdout().SetReadDeadline(deadline)
		_ = child.Stderr().SetReadDeadline(deadline)

		permit()

		exitResult <- exit
	}()

	var result CaptureResult
	var stdout captureStream
	var stderr captureStream
	var exit runner.Exit
	contextEnded := false
	contextDone := captureContext.Done()
	timeoutDone := timeoutTimer.C()
	timeoutReached := false
	gotStdout, gotStderr, gotExit := false, false, false

	for !gotStdout || !gotStderr || !gotExit {
		select {
		case stdout = <-stdoutResult:
			gotStdout = true

			if stdout.overLimit {
				stop()
			}
		case stderr = <-stderrResult:
			gotStderr = true
		case exit = <-exitResult:
			gotExit = true
			contextDone = nil
			timeoutDone = nil
		case <-contextDone:
			contextDone = nil
			timeoutDone = nil
			contextEnded = true

			stop()
		case <-timeoutDone:
			timeoutDone = nil
			contextDone = nil
			contextEnded = true
			timeoutReached = true

			cancel()

			stop()
		}
	}

	<-stdoutDone
	<-stderrDone

	result = CaptureResult{Stdout: stdout.data, Stderr: tail.Bytes(), ExitCode: exit.Code, Signal: exit.Signal}

	scopeRelease()

	if stdout.overLimit {
		return result, &ProcessError{Code: ErrorOutputLimit, Message: "captured stdout exceeded its limit", Stderr: result.Stderr}
	}

	if contextEnded {
		code := ErrorCanceled
		cause := captureContext.Err()

		if timeoutReached {
			code = ErrorTimeout
			cause = context.DeadlineExceeded
		} else if errors.Is(captureContext.Err(), context.DeadlineExceeded) {
			code = ErrorTimeout
			cause = context.DeadlineExceeded
		}

		return result, &ProcessError{Code: code, Message: string(code), Stderr: result.Stderr, Cause: cause}
	}

	if stdout.err != nil && !errors.Is(stdout.err, os.ErrDeadlineExceeded) {
		return result, &ProcessError{Code: ErrorInternal, Cause: stdout.err, Stderr: result.Stderr}
	}

	if stderr.err != nil && !errors.Is(stderr.err, os.ErrDeadlineExceeded) {
		return result, &ProcessError{Code: ErrorInternal, Cause: stderr.err, Stderr: result.Stderr}
	}

	return result, nil
}

type captureStream struct {
	data      []byte
	err       error
	overLimit bool
}

func (host *Host) processStopGrace() time.Duration {
	if host.config.ProcessStopGrace > 0 {
		return host.config.ProcessStopGrace
	}

	return 2 * time.Second
}

func (host *Host) pipeIdleLimit() time.Duration {
	if host.config.PipeIdleLimit > 0 {
		return host.config.PipeIdleLimit
	}

	return pipeIdleLimit
}

func (process *managedProcess) setScopeRelease(release func()) {
	process.releaseMu.Lock()

	if process.wasReleased {
		process.releaseMu.Unlock()
		release()

		return
	}

	process.scopeRelease = release

	process.releaseMu.Unlock()
}

func (process *managedProcess) releaseScope() {
	process.releaseMu.Lock()

	process.wasReleased = true
	release := process.scopeRelease
	process.scopeRelease = nil

	process.releaseMu.Unlock()

	if release != nil {
		release()
	}
}

func (process *managedProcess) releasePermit() {
	process.permitOnce.Do(func() {
		if process.permit != nil {
			process.permit()
		}
	})
}

func (process *managedProcess) releaseDescriptors() {
	process.descriptorOnce.Do(func() {
		if process.descriptorPermit != nil {
			process.descriptorPermit()
		}
	})
}

func (process *managedProcess) releaseDescriptorsWhenPipesClose() {
	<-process.stdoutDone
	<-process.stderrDone
	process.releaseDescriptors()
}

func (process *managedProcess) stopFromScope() {
	process.setReason(ProcessReasonCanceled)

	if process.host.stopping.Load() {
		// Host shutdown stops every process together in stopProcesses. Avoid
		// waiting for each child's grace period serially from Scope.End.
		return
	}

	process.startMu.Lock()

	if process.process == nil {
		process.stopRequested = true

		process.startMu.Unlock()

		return
	}

	process.startMu.Unlock()

	process.requestDiscard()

	if !process.host.Wait(process.handle) {
		process.beginWait()
	}

	process.stop(process.host.processStopGrace())
}

func (process *managedProcess) enforceTimeout(timer runner.Timer) {
	defer timer.Stop()

	select {
	case <-process.cmdDone:
		return
	case <-process.host.ctx.Done():
		return
	case <-timer.C():
		process.setReason(ProcessReasonTimeout)
		process.requestDiscard()

		if !process.host.Wait(process.handle) {
			process.beginWait()
		}

		process.stop(process.host.processStopGrace())
	}
}

func (process *managedProcess) setReason(reason ProcessReason) {
	process.exitMu.Lock()

	if !process.exitReady && process.exit.reason == "" {
		process.exit.reason = reason
	}

	process.exitMu.Unlock()
}

func (process *managedProcess) stop(grace time.Duration) bool {
	stopped := false

	if grace < 0 {
		grace = 0
	}

	process.stopOnce.Do(func() {
		process.startMu.Lock()

		child := process.process

		process.startMu.Unlock()

		if child == nil {
			return
		}

		if grace == 0 {
			stopped = child.Signal(runner.SignalKill) == nil

			return
		}

		if child.Signal(runner.SignalTerm) != nil {
			return
		}

		stopped = true

		go func() {
			timer := time.NewTimer(grace)

			defer timer.Stop()

			<-timer.C

			_ = child.Signal(runner.SignalKill)
		}()
	})

	return stopped
}

// StopProcess sends TERM to the process group and KILL after grace if it remains.
func (host *Host) StopProcess(handle Handle, grace time.Duration) bool {
	process := host.process(handle)

	if process == nil {
		return false
	}

	process.requestDiscard()
	process.setReason(ProcessReasonCanceled)
	host.Wait(handle)

	return process.stop(grace)
}

// CountDroppedLine counts a line the guest dropped for the plugin budget; the process's exit reports it.
func (host *Host) CountDroppedLine(handle Handle) {
	if process := host.process(handle); process != nil {
		process.droppedLines.Add(1)
	}
}

// ReadLine requests one complete stdout line from a process.
func (host *Host) ReadLine(handle Handle) bool {
	process := host.process(handle)

	if process == nil || process.stdoutMode != processStdoutLines {
		return false
	}

	return process.requestRead(host)
}

// ReadBytes requests one bounded stdout chunk from a bytes-mode process.
func (host *Host) ReadBytes(handle Handle) bool {
	process := host.process(handle)

	if process == nil || process.stdoutMode != processStdoutBytes {
		return false
	}

	return process.requestRead(host)
}
func (process *managedProcess) requestRead(host *Host) bool {
	process.readMu.Lock()

	defer process.readMu.Unlock()

	if process.pendingRead || process.outputEnded || process.discarding.Load() || host.stopping.Load() {
		return false
	}

	process.pendingRead = true

	select {
	case process.readRequests <- struct{}{}:
		return true
	default:
		process.pendingRead = false

		return false
	}
}

// Kill sends SIGKILL to a running process and reports whether the signal was sent.
// A successful call must be followed by Wait to release the process handle and pipe resources.
func (host *Host) Kill(handle Handle) bool {
	process := host.process(handle)

	if process == nil {
		return false
	}

	process.setReason(ProcessReasonCanceled)

	return process.kill()
}

// SignalProcess sends one supported signal without adding a grace-period signal.
func (host *Host) SignalProcess(handle Handle, signal runner.Signal) bool {
	if signal != runner.SignalTerm && signal != runner.SignalKill {
		return false
	}

	process := host.process(handle)

	if process == nil {
		return false
	}

	return process.sendSignal(signal)
}

// Wait requests process exit details and drains stdout so the child cannot block on an unread pipe.
// Call Wait after Kill even when the binding will discard the resulting process events.
func (host *Host) Wait(handle Handle) bool {
	process := host.process(handle)

	if process == nil || host.stopping.Load() {
		return false
	}

	return process.beginWait()
}

func (process *managedProcess) beginWait() bool {
	process.waitMu.Lock()

	defer process.waitMu.Unlock()

	if process.pendingWait {
		return false
	}

	process.pendingWait = true

	process.requestDiscard()

	process.waitOnce.Do(func() {
		go process.emitExitWhenReady()
	})

	return true
}

func (host *Host) process(handle Handle) *managedProcess {
	host.processMu.Lock()

	defer host.processMu.Unlock()

	return host.processes[handle]
}

func (process *managedProcess) kill() bool {
	return process.sendSignal(runner.SignalKill)
}

func (process *managedProcess) sendSignal(signal runner.Signal) bool {
	process.startMu.Lock()

	child := process.process

	process.startMu.Unlock()

	return child != nil && child.Signal(signal) == nil
}

func (process *managedProcess) requestDiscard() {
	process.discarding.Store(true)
	process.discardOnce.Do(func() {
		select {
		case process.discard <- struct{}{}:
		default:
		}
	})
}

func (process *managedProcess) readStdout() {
	defer close(process.stdoutDone)

	defer process.stdout.Close()

	discarding := process.stdoutMode == processStdoutDiscard
	readRequested := false

	for {
		if process.discarding.Load() {
			discarding = true
		}

		if !discarding && !readRequested {
			select {
			case <-process.readRequests:
				readRequested = true
			case <-process.discard:
				discarding = true
			case <-process.host.ctx.Done():
				return
			}
		}

		if discarding {
			process.drainStdout()
			process.host.send(internalEvent{kind: internalProcessEnd, handle: process.handle})

			return
		}

		if process.stdoutMode == processStdoutBytes {
			chunk := make([]byte, processReadChunk)
			count, err := process.stdoutReader.Read(chunk)

			if count > 0 {
				if !process.host.send(internalEvent{kind: internalProcessBytes, handle: process.handle, data: chunk[:count]}) {
					return
				}

				readRequested = false

				continue
			}

			if err != nil {
				process.host.send(internalEvent{kind: internalProcessEnd, handle: process.handle})

				return
			}

			continue
		}

		line, complete, err := process.readCompleteLine()
		if err != nil || !complete {
			process.host.send(internalEvent{kind: internalProcessEnd, handle: process.handle})

			return
		}

		if discarding || process.discarding.Load() {
			discarding = true

			continue
		}

		if line == nil {
			process.droppedLines.Add(1)

			continue
		}

		if !process.host.send(internalEvent{kind: internalProcessLine, handle: process.handle, line: string(line)}) {
			return
		}

		readRequested = false
	}
}

func (process *managedProcess) readCompleteLine() ([]byte, bool, error) {
	return readCompleteLineWithLimit(process.stdoutReader, process.maxLineBytes, func() {
		process.setReadDeadline(process.stdout)
	})
}

func readCompleteLine(reader *bufio.Reader, beforeRead func()) ([]byte, bool, error) {
	return readCompleteLineWithLimit(reader, defaultProcessLine, beforeRead)
}

func readCompleteLineWithLimit(reader *bufio.Reader, maxLineBytes int, beforeRead func()) ([]byte, bool, error) {
	line := make([]byte, 0, 256)
	tooLong := false
	hasBytes := false

	for {
		if beforeRead != nil {
			beforeRead()
		}

		fragment, err := reader.ReadSlice('\n')
		terminated := err == nil

		if terminated {
			fragment = fragment[:len(fragment)-1]
		}

		hasBytes = hasBytes || len(fragment) > 0

		if !tooLong {
			if len(line)+len(fragment) > maxLineBytes+1 {
				tooLong = true
			} else {
				line = append(line, fragment...)
			}
		}

		complete := terminated || (errors.Is(err, io.EOF) && hasBytes)

		if complete {
			if tooLong {
				return nil, true, nil
			}

			if len(line) > 0 && line[len(line)-1] == '\r' {
				line = line[:len(line)-1]
			}

			if len(line) > maxLineBytes {
				return nil, true, nil
			}

			return line, true, nil
		}

		if !errors.Is(err, bufio.ErrBufferFull) {
			return nil, false, err
		}
	}
}

func (process *managedProcess) drainStdout() {
	var chunk [32 << 10]byte

	for {
		select {
		case <-process.host.ctx.Done():
			return
		default:
		}

		process.setReadDeadline(process.stdout)

		_, err := process.stdout.Read(chunk[:])
		if err != nil {
			return
		}
	}
}

func (process *managedProcess) readStderr() {
	defer close(process.stderrDone)

	defer process.stderr.Close()

	chunk := make([]byte, 4096)

	for {
		process.setReadDeadline(process.stderr)

		count, err := process.stderr.Read(chunk)

		if count > 0 {
			_, _ = process.stderrTail.Write(chunk[:count])
		}

		if err != nil {
			if process.childExited() {
				if timeout, ok := err.(interface{ Timeout() bool }); ok && timeout.Timeout() {
					return
				}
			}

			if !errors.Is(err, os.ErrDeadlineExceeded) {
				return
			}
		}
	}
}

func (process *managedProcess) waitChild() {
	exit := process.process.Wait()

	process.exitMu.Lock()

	process.exit.code = exit.Code
	process.exit.signal = exit.Signal
	process.exit.err = exit.Err
	process.exitReady = true

	if process.exit.reason == "" {
		process.exit.reason = ProcessReasonExit
	}

	process.exitMu.Unlock()
	close(process.cmdDone)
	process.releasePermit()

	deadline := time.Now().Add(process.host.pipeIdleLimit())
	_ = process.stdout.SetReadDeadline(deadline)
	_ = process.stderr.SetReadDeadline(deadline)
}

func (process *managedProcess) setReadDeadline(pipe *os.File) {
	if process.childExited() {
		_ = pipe.SetReadDeadline(time.Now().Add(process.host.pipeIdleLimit()))

		return
	}

	_ = pipe.SetReadDeadline(time.Time{})

	if process.childExited() {
		_ = pipe.SetReadDeadline(time.Now().Add(process.host.pipeIdleLimit()))
	}
}

func (process *managedProcess) childExited() bool {
	select {
	case <-process.cmdDone:
		return true
	default:
		return false
	}
}

func (process *managedProcess) emitExitWhenReady() {
	<-process.cmdDone
	<-process.stdoutDone
	<-process.stderrDone
	process.releaseDescriptors()

	_ = process.process.Close()

	process.exitMu.Lock()

	exit := process.exit

	process.exitMu.Unlock()

	exit.stderr = process.stderrTail.Bytes()
	exit.dropped = int(process.droppedLines.Load())

	process.host.send(internalEvent{kind: internalProcessExited, handle: process.handle, exit: exit})
	process.releaseScope()
}

func (process *managedProcess) takeWait() bool {
	process.waitMu.Lock()

	defer process.waitMu.Unlock()

	if !process.pendingWait {
		return false
	}

	process.pendingWait = false

	return true
}

func (host *Host) stopProcesses(timeout time.Duration) {
	host.processMu.Lock()

	processes := make([]*managedProcess, 0, len(host.processes))

	for _, process := range host.processes {
		processes = append(processes, process)
	}

	host.processMu.Unlock()

	if host.config.PluginScope != nil {
		host.config.PluginScope.End()
	}

	for _, process := range processes {
		process.scope.End()
	}

	for _, process := range processes {
		process.requestDiscard()
		process.beginWait()
		process.stop(timeout)
	}

	deadline := time.NewTimer(timeout)

	defer deadline.Stop()

	for index, process := range processes {
		for _, done := range []<-chan struct{}{process.cmdDone, process.stdoutDone, process.stderrDone} {
			select {
			case <-done:
			case <-deadline.C:
				for _, remaining := range processes[index:] {
					_ = remaining.process.Signal(runner.SignalKill)
				}

				killDeadline := time.NewTimer(host.pipeIdleLimit())

				defer killDeadline.Stop()

				for _, remaining := range processes[index:] {
					for _, remainingDone := range []<-chan struct{}{remaining.cmdDone, remaining.stdoutDone, remaining.stderrDone} {
						select {
						case <-remainingDone:
						case <-killDeadline.C:
							return
						}
					}
				}

				return
			}
		}
	}
}

var _ io.Writer = (*tailBuffer)(nil)
