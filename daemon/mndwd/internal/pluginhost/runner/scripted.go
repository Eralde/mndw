package runner

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Scripted starts fake processes described by scenario files. It never starts an OS process.
type Scripted struct {
	scenarios map[string]Scenario
	clock     Clock
	nextPID   atomic.Int64
}

// NewScripted reads scenario files and returns a runner that replays them on clock.
func NewScripted(directory string, clock Clock) (*Scripted, error) {
	scenarios, err := ReadScenarios(directory)
	if err != nil {
		return nil, err
	}

	return newScripted(scenarios, clock), nil
}

// NewScriptedFile reads one scenario file for a test host.
func NewScriptedFile(path string, clock Clock) (*Scripted, error) {
	scenario, err := readScenario(path)
	if err != nil {
		return nil, err
	}

	return newScripted(map[string]Scenario{scenario.Program: scenario}, clock), nil
}

func newScripted(scenarios map[string]Scenario, clock Clock) *Scripted {
	if clock == nil {
		clock = NewRealClock()
	}

	return &Scripted{scenarios: scenarios, clock: clock}
}

// Start returns a fake process for program, or an OS-style not-found error when no scenario matches.
func (scripted *Scripted) Start(program Program) (Process, error) {
	if strings.TrimSpace(program.Path) == "" {
		return nil, errors.New("runner: program path is required")
	}

	name := program.Argv0

	if name == "" {
		name = program.Path
	}

	name = filepath.Base(name)

	scenario, ok := scripted.scenarios[name]

	if !ok {
		return nil, fmt.Errorf("%w: %s", os.ErrNotExist, name)
	}

	if scenario.StartDelayMs > 0 {
		timer := time.NewTimer(time.Duration(scenario.StartDelayMs) * time.Millisecond)

		<-timer.C
	}

	if scenario.NotFound {
		return nil, fmt.Errorf("%w: %s", os.ErrNotExist, name)
	}

	stdout, stdoutWriter, err := os.Pipe()
	if err != nil {
		return nil, err
	}

	stderr, stderrWriter, err := os.Pipe()
	if err != nil {
		_ = stdout.Close()
		_ = stdoutWriter.Close()

		return nil, err
	}

	process := &scriptedProcess{
		pid:          int(scripted.nextPID.Add(1)),
		stdout:       stdout,
		stderr:       stderr,
		stdoutWriter: stdoutWriter,
		stderrWriter: stderrWriter,
		stop:         make(chan struct{}),
		done:         make(chan struct{}),
	}
	timers := make([]Timer, 0, len(scenario.Output)+1)
	var scheduled time.Duration

	for _, output := range scenario.Output {
		scheduled += time.Duration(output.AfterMs) * time.Millisecond
		timers = append(timers, scripted.clock.NewTimer(scheduled))
	}

	if scenario.Exit != nil {
		scheduled += time.Duration(scenario.Exit.AfterMs) * time.Millisecond
		timers = append(timers, scripted.clock.NewTimer(scheduled))
	}

	go process.run(scenario, timers)

	return process, nil
}

type scriptedProcess struct {
	pid          int
	stdout       *os.File
	stderr       *os.File
	stdoutWriter *os.File
	stderrWriter *os.File
	stop         chan struct{}
	done         chan struct{}
	finishOnce   sync.Once
	closeOnce    sync.Once
	exitMu       sync.Mutex
	exit         Exit
	closeErr     error
}

// PID returns the per-runner positive process identifier.
func (process *scriptedProcess) PID() int { return process.pid }

func (process *scriptedProcess) Stdout() *os.File { return process.stdout }

func (process *scriptedProcess) Stderr() *os.File { return process.stderr }

func (process *scriptedProcess) Wait() Exit {
	<-process.done

	process.exitMu.Lock()

	defer process.exitMu.Unlock()

	return process.exit
}

func (process *scriptedProcess) Signal(signal Signal) error {
	var number int

	switch signal {
	case SignalTerm:
		number = 15
	case SignalKill:
		number = 9
	default:
		return fmt.Errorf("runner: unsupported scripted signal %q", signal)
	}

	select {
	case <-process.done:
		return nil
	default:
		process.finish(Exit{Signal: number})

		return nil
	}
}

func (process *scriptedProcess) Close() error {
	process.closeOnce.Do(func() {
		process.closeErr = errors.Join(process.stdout.Close(), process.stderr.Close())
	})

	return process.closeErr
}

func (process *scriptedProcess) run(scenario Scenario, timers []Timer) {
	defer func() {
		for _, timer := range timers {
			timer.Stop()
		}
	}()

	if len(scenario.Output) == 0 && scenario.Exit == nil {
		<-process.stop

		return
	}

	timerIndex := 0

	for _, output := range scenario.Output {
		if !process.waitTimer(timers[timerIndex]) {
			return
		}

		timerIndex++

		if output.Stdout != "" {
			if _, err := io.WriteString(process.stdoutWriter, output.Stdout); err != nil {
				process.finish(Exit{Code: 1, Err: err})

				return
			}
		}

		if output.Stderr != "" {
			if _, err := io.WriteString(process.stderrWriter, output.Stderr); err != nil {
				process.finish(Exit{Code: 1, Err: err})

				return
			}
		}
	}

	if scenario.Exit == nil {
		<-process.stop

		return
	}

	if !process.waitTimer(timers[timerIndex]) {
		return
	}

	process.finish(Exit{Code: scenario.Exit.Code})
}

func (process *scriptedProcess) waitTimer(timer Timer) bool {
	select {
	case <-timer.C():
		return true
	case <-process.stop:
		return false
	}
}

func (process *scriptedProcess) finish(exit Exit) {
	process.finishOnce.Do(func() {
		_ = process.stdoutWriter.Close()
		_ = process.stderrWriter.Close()

		close(process.stop)

		process.exitMu.Lock()

		process.exit = exit

		process.exitMu.Unlock()

		close(process.done)
	})
}
