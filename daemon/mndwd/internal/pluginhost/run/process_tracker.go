package run

import (
	"errors"
	"sync"
	"sync/atomic"
	"time"

	"mndwd/internal/pluginhost/runner"
)

const processGroupPollInterval = 500 * time.Millisecond

type trackedRunner struct {
	base     runner.Runner
	mu       sync.Mutex
	active   map[int]*trackedProcess
	stopped  atomic.Bool
	pollStop chan struct{}
	pollDone chan struct{}
}

type trackedProcess struct {
	runner.Process
	tracker *trackedRunner
	once    sync.Once
	exit    runner.Exit
	reaped  bool
}

func newTrackedRunner(base runner.Runner) *trackedRunner {
	return &trackedRunner{base: base, active: make(map[int]*trackedProcess)}
}

func (tracked *trackedRunner) Start(program runner.Program) (runner.Process, error) {
	if tracked.stopped.Load() {
		return nil, errors.New("process runner is stopping")
	}

	process, err := tracked.base.Start(program)
	if err != nil {
		return nil, err
	}

	started := &trackedProcess{Process: process, tracker: tracked}

	tracked.mu.Lock()

	stopped := tracked.stopped.Load()

	if !stopped {
		tracked.active[process.PID()] = started
	}

	tracked.mu.Unlock()

	if stopped {
		_ = process.Signal(runner.SignalKill)
	}

	return started, nil
}

func (process *trackedProcess) Wait() runner.Exit {
	process.once.Do(func() {
		process.exit = process.Process.Wait()

		process.tracker.mu.Lock()

		pid := process.PID()

		if !processGroupExists(pid) || process.tracker.stopped.Load() {
			delete(process.tracker.active, pid)
		} else {
			process.reaped = true

			process.tracker.startPollLocked()
		}

		process.tracker.mu.Unlock()
	})

	return process.exit
}

func (tracked *trackedRunner) startPollLocked() {
	if tracked.pollStop != nil || tracked.stopped.Load() {
		return
	}

	stop := make(chan struct{})
	done := make(chan struct{})
	tracked.pollStop = stop
	tracked.pollDone = done

	go tracked.pollKeptGroups(stop, done)
}

func (tracked *trackedRunner) pollKeptGroups(stop <-chan struct{}, done chan struct{}) {
	ticker := time.NewTicker(processGroupPollInterval)

	defer ticker.Stop()

	defer func() {
		tracked.mu.Lock()

		if tracked.pollDone == done {
			tracked.pollStop = nil
			tracked.pollDone = nil
		}

		close(done)
		tracked.mu.Unlock()
	}()

	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
		}

		tracked.mu.Lock()

		if tracked.stopped.Load() {
			tracked.mu.Unlock()

			return
		}

		kept := false

		for pid, process := range tracked.active {
			if !process.reaped {
				continue
			}

			if !processGroupExists(pid) {
				delete(tracked.active, pid)

				continue
			}

			kept = true
		}

		if !kept {
			if tracked.pollDone == done {
				tracked.pollStop = nil
				tracked.pollDone = nil
			}

			tracked.mu.Unlock()

			return
		}

		tracked.mu.Unlock()
	}
}

func (tracked *trackedRunner) KillLive() {
	tracked.stopped.Store(true)
	tracked.mu.Lock()

	processes := make([]*trackedProcess, 0, len(tracked.active))

	for _, process := range tracked.active {
		processes = append(processes, process)
	}

	stop := tracked.pollStop
	done := tracked.pollDone
	tracked.pollStop = nil
	tracked.pollDone = nil
	tracked.active = make(map[int]*trackedProcess)

	if stop != nil {
		close(stop)
	}

	tracked.mu.Unlock()

	for _, process := range processes {
		_ = process.Signal(runner.SignalKill)
	}

	if done != nil {
		<-done
	}
}
