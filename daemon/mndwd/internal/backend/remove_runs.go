package backend

import (
	"context"
	"errors"
	"fmt"
	"sync"
)

// errRuntimeStopping is the reason a removal script does not start once the runtime has begun to shut down.
var errRuntimeStopping = errors.New("mndwd is stopping")

// removeRuns tracks the removal scripts that are running, so that Shutdown can end them and wait until they are gone.
// A script has its own session and survives the daemon, so a stop that did not wait would leave it running.
type removeRuns struct {
	lock     sync.Mutex
	stopping bool
	running  map[*removeRun]struct{}
}

type removeRun struct {
	runs   *removeRuns
	cancel context.CancelFunc
	done   chan struct{}
}

// begin registers a run and returns the context the runner works under: it ends with ctx or when Shutdown ends the
// run. After Shutdown has begun, no run is admitted.
func (t *removeRuns) begin(ctx context.Context) (context.Context, *removeRun, error) {
	t.lock.Lock()

	defer t.lock.Unlock()

	if t.stopping {
		return nil, nil, errRuntimeStopping
	}

	runCtx, cancel := context.WithCancel(ctx)
	run := &removeRun{runs: t, cancel: cancel, done: make(chan struct{})}

	if t.running == nil {
		t.running = make(map[*removeRun]struct{})
	}

	t.running[run] = struct{}{}

	return runCtx, run, nil
}

func (run *removeRun) end() {
	run.runs.lock.Lock()

	delete(run.runs.running, run)

	run.runs.lock.Unlock()

	run.cancel()

	close(run.done)
}

// stop refuses new runs and cancels the running ones. The runner then ends each script the way it does at its time
// limit: TERM, a grace, KILL for the whole group. The returned runs are waited for with wait.
func (t *removeRuns) stop() []*removeRun {
	t.lock.Lock()

	defer t.lock.Unlock()

	t.stopping = true

	runs := make([]*removeRun, 0, len(t.running))

	for run := range t.running {
		run.cancel()

		runs = append(runs, run)
	}

	return runs
}

// waitRemoveRuns waits until every run has ended, or reports an error when ctx ends first.
func waitRemoveRuns(ctx context.Context, runs []*removeRun) error {
	for index, run := range runs {
		select {
		case <-run.done:
		case <-ctx.Done():
			return fmt.Errorf("%w: %d removal script(s) still ending", ctx.Err(), len(runs)-index)
		}
	}

	return nil
}
