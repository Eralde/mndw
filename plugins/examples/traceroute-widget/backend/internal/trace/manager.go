// Package trace manages traceroute runs for the widget: it validates targets, starts the system traceroute, parses hop
// lines, and streams results within a timeout. The HTTP API starts and stops its runs.
package trace

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	StatusCompleted = "completed"
	StatusStopped   = "stopped"
	StatusTimeout   = "timeout"
	StatusFailed    = "failed"

	maxOutputLineBytes = 64 * 1024
	maxMessageBytes    = 200
	processWaitDelay   = 500 * time.Millisecond
)

var (
	ErrBusy        = errors.New("two runs are already active")
	ErrMissingTool = errors.New("the traceroute program cannot be started")
)

type Config struct {
	Program      string
	RunTimeout   time.Duration
	TickInterval time.Duration
}

type Request struct {
	Host    string
	MaxHops int
}

// Result is published through Snapshot and Done; callers must not modify the returned hops.
type Result struct {
	Host       string `json:"host"`
	Status     string `json:"status"`
	DurationMs int64  `json:"durationMs"`
	Hops       []Hop  `json:"hops"`
	Message    string `json:"message,omitempty"`
}

type Snapshot struct {
	ActiveRuns int
	TotalRuns  int
	Last       *Result
}

type Started struct {
	Host    string
	MaxHops int
}

type Tick struct{ Elapsed time.Duration }

type Done struct{ Result Result }

type Manager struct {
	mu           sync.Mutex
	config       Config
	active       map[*Run]struct{}
	totalRuns    int
	last         *Result
	shuttingDown bool
}

type Run struct {
	manager  *Manager
	request  Request
	emit     func(event any)
	done     chan struct{}
	stop     chan struct{}
	stopOnce sync.Once
}

type lineWriter struct {
	onLine  func(line string, whole bool)
	pending []byte
	cut     bool
}

func NewManager(config Config) *Manager {
	if config.TickInterval == 0 {
		config.TickInterval = time.Second
	}

	return &Manager{config: config, active: make(map[*Run]struct{})}
}

// Start reserves one of the service's two slots before starting the program.
func (manager *Manager) Start(request Request, emit func(event any)) (*Run, error) {
	run := &Run{
		manager: manager,
		request: request,
		emit:    emit,
		done:    make(chan struct{}),
		stop:    make(chan struct{}),
	}

	manager.mu.Lock()

	if manager.shuttingDown || len(manager.active) >= 2 {
		manager.mu.Unlock()

		return nil, ErrBusy
	}

	manager.active[run] = struct{}{}

	manager.mu.Unlock()

	command := exec.Command(manager.config.Program, "-n", "-q", "2", "-w", "1", "-m", strconv.Itoa(request.MaxHops), request.Host)
	command.WaitDelay = processWaitDelay
	lines := make(chan string)
	stdout := &lineWriter{onLine: func(line string, whole bool) {
		if whole {
			lines <- line
		}
	}}
	lastStderr := ""
	stderr := &lineWriter{onLine: func(line string, _ bool) {
		if message := strings.TrimSpace(line); message != "" {
			lastStderr = message
		}
	}}
	command.Stdout = stdout
	command.Stderr = stderr

	if err := command.Start(); err != nil {
		manager.mu.Lock()
		delete(manager.active, run)
		manager.mu.Unlock()
		close(run.done)

		return nil, ErrMissingTool
	}

	manager.mu.Lock()

	manager.totalRuns++

	manager.mu.Unlock()

	go func() {
		_ = command.Wait()

		if len(stderr.pending) != 0 {
			stderr.onLine(strings.TrimSuffix(string(stderr.pending), "\r"), !stderr.cut)
		}

		stdout.pending = nil

		close(lines)
	}()

	go run.execute(command, lines, &lastStderr)

	return run, nil
}

func (run *Run) Stop() {
	run.stopOnce.Do(func() {
		close(run.stop)
	})
}

func (run *Run) Done() <-chan struct{} {
	return run.done
}

func (manager *Manager) Snapshot() Snapshot {
	manager.mu.Lock()

	defer manager.mu.Unlock()

	var last *Result

	if manager.last != nil {
		copy := *manager.last
		last = &copy
	}

	return Snapshot{ActiveRuns: len(manager.active), TotalRuns: manager.totalRuns, Last: last}
}

func (manager *Manager) Shutdown() {
	manager.mu.Lock()

	manager.shuttingDown = true
	runs := make([]*Run, 0, len(manager.active))

	for run := range manager.active {
		runs = append(runs, run)
	}

	manager.mu.Unlock()

	for _, run := range runs {
		run.Stop()
	}

	for _, run := range runs {
		<-run.Done()
	}
}

func (run *Run) execute(command *exec.Cmd, lines <-chan string, lastStderr *string) {
	startedAt := time.Now()

	run.emit(Started{Host: run.request.Host, MaxHops: run.request.MaxHops})

	ticker := time.NewTicker(run.manager.config.TickInterval)
	timeout := time.NewTimer(run.manager.config.RunTimeout)
	stopChannel := run.stop
	stopStatus := ""
	hops := make([]Hop, 0)
	kill := func(status string) {
		ticker.Stop()
		timeout.Stop()

		stopChannel = nil

		if command.Process.Kill() == nil {
			stopStatus = status
		}
	}

	for {
		select {
		case line, ok := <-lines:
			if !ok {
				ticker.Stop()
				timeout.Stop()
				run.finish(startedAt, command.ProcessState, stopStatus, *lastStderr, hops)

				return
			}

			if stopStatus != "" {
				continue
			}

			if hop, ok := ParseLine(line); ok {
				hops = append(hops, hop)

				run.emit(hop)
			}
		case <-ticker.C:
			run.emit(Tick{Elapsed: time.Since(startedAt)})
		case <-timeout.C:
			kill(StatusTimeout)
		case <-stopChannel:
			kill(StatusStopped)
		}
	}
}

func (run *Run) finish(startedAt time.Time, processState *os.ProcessState, stopStatus, stderrLine string, hops []Hop) {
	status := stopStatus
	message := ""

	if status == "" {
		if processState.Success() {
			status = StatusCompleted
		} else {
			status = StatusFailed
			message = truncateMessage(stderrLine, maxMessageBytes)

			if message == "" {
				message = "exit code " + strconv.Itoa(exitCode(processState))
			}
		}
	}

	result := Result{
		Host:       run.request.Host,
		Status:     status,
		DurationMs: time.Since(startedAt).Milliseconds(),
		Hops:       hops,
		Message:    message,
	}

	run.manager.mu.Lock()
	delete(run.manager.active, run)

	copy := result
	run.manager.last = &copy

	run.manager.mu.Unlock()
	close(run.done)
	run.emit(Done{Result: result})
}

func (writer *lineWriter) Write(data []byte) (int, error) {
	written := len(data)

	for len(data) != 0 {
		newline := bytes.IndexByte(data, '\n')
		chunk := data

		if newline >= 0 {
			chunk = data[:newline]
		}

		if room := maxOutputLineBytes - len(writer.pending); len(chunk) > room {
			chunk, writer.cut = chunk[:room], true
		}

		writer.pending = append(writer.pending, chunk...)

		if newline < 0 {
			break
		}

		writer.onLine(strings.TrimSuffix(string(writer.pending), "\r"), !writer.cut)

		writer.pending, writer.cut = writer.pending[:0], false
		data = data[newline+1:]
	}

	return written, nil
}

func truncateMessage(message string, maxBytes int) string {
	message = strings.ToValidUTF8(message, "�")

	if len(message) <= maxBytes {
		return message
	}

	message = message[:maxBytes]

	for !utf8.ValidString(message) {
		message = message[:len(message)-1]
	}

	return message
}

func exitCode(state *os.ProcessState) int {
	if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
		return 128 + int(status.Signal())
	}

	return state.ExitCode()
}
