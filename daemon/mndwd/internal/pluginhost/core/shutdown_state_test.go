package core

import "testing"

func shutdownPhaseName(phase runShutdownPhase) string {
	switch phase {
	case runShutdownRunning:
		return "running"
	case runShutdownRequested:
		return "shutdown requested"
	case runShutdownHooksRunning:
		return "hooks running"
	case runShutdownHooksDone:
		return "hooks done"
	case runShutdownComplete:
		return "complete"
	default:
		return "unknown"
	}
}

func TestRunShutdownStatePhases(t *testing.T) {
	state := newRunShutdownState()
	assertPhase := func(want runShutdownPhase) {
		t.Helper()

		if state.phase != want {
			t.Fatalf("shutdown phase = %s, want %s", shutdownPhaseName(state.phase), shutdownPhaseName(want))
		}
	}

	assertPhase(runShutdownRunning)

	if state.startHooks(nil) {
		t.Fatal("started hooks before shutdown was requested")
	}

	if !state.requestShutdown(nil) {
		t.Fatal("first shutdown request was ignored")
	}

	assertPhase(runShutdownRequested)

	if state.requestShutdown(nil) {
		t.Fatal("repeated shutdown request was accepted")
	}

	assertPhase(runShutdownRequested)

	if state.startHooks(nil) {
		t.Fatal("started hooks before the run loop observed shutdown")
	}

	state.markLoopReady()

	if !state.startHooks(nil) {
		t.Fatal("did not start hooks after the run loop observed shutdown")
	}

	assertPhase(runShutdownHooksRunning)

	if state.requestShutdown(nil) || state.startHooks(nil) {
		t.Fatal("hooks-running phase accepted another request or hook start")
	}

	assertPhase(runShutdownHooksRunning)

	if !state.finishHooks() {
		t.Fatal("did not finish hooks")
	}

	assertPhase(runShutdownHooksDone)

	if state.finishHooks() || state.startHooks(nil) || state.requestShutdown(nil) {
		t.Fatal("hooks-done phase accepted another shutdown transition")
	}

	assertPhase(runShutdownHooksDone)

	if !state.signalComplete() || !state.markComplete() {
		t.Fatal("did not complete shutdown")
	}

	assertPhase(runShutdownComplete)

	if state.signalComplete() || state.markComplete() || state.requestShutdown(nil) || state.startHooks(nil) {
		t.Fatal("complete phase accepted another shutdown transition")
	}

	assertPhase(runShutdownComplete)
}

func TestRunShutdownPhaseNames(t *testing.T) {
	tests := []struct {
		phase runShutdownPhase
		want  string
	}{
		{phase: runShutdownRunning, want: "running"},
		{phase: runShutdownRequested, want: "shutdown requested"},
		{phase: runShutdownHooksRunning, want: "hooks running"},
		{phase: runShutdownHooksDone, want: "hooks done"},
		{phase: runShutdownComplete, want: "complete"},
	}

	for _, test := range tests {
		if got := shutdownPhaseName(test.phase); got != test.want {
			t.Errorf("phase string = %q, want %q", got, test.want)
		}
	}
}

func TestRunShutdownStateLoopReadyBeforeRequest(t *testing.T) {
	state := newRunShutdownState()

	state.markLoopReady()

	if state.startHooks(nil) {
		t.Fatal("started hooks before shutdown was requested")
	}

	if !state.requestShutdown(nil) {
		t.Fatal("shutdown request was ignored after the loop became ready")
	}

	if !state.startHooks(nil) {
		t.Fatal("did not start hooks after shutdown was requested and the loop was ready")
	}
}

func TestRunShutdownStateSkipHooks(t *testing.T) {
	state := newRunShutdownState()

	state.requestShutdown(nil)
	state.markLoopReady()
	state.skipHooks()

	assertClosed := func(name string, channel <-chan struct{}) {
		t.Helper()

		select {
		case <-channel:
		default:
			t.Fatalf("%s was not closed", name)
		}
	}

	assertClosed("hooks started", state.hooksStarted)
	assertClosed("hooks done", state.hooksDone)

	if state.phase != runShutdownHooksDone {
		t.Fatalf("shutdown phase = %s, want %s", shutdownPhaseName(state.phase), shutdownPhaseName(runShutdownHooksDone))
	}
}

func TestRunShutdownStateFinishHooksAfterComplete(t *testing.T) {
	state := newRunShutdownState()

	state.requestShutdown(nil)
	state.markLoopReady()

	if !state.startHooks(nil) {
		t.Fatal("did not start hooks")
	}

	if !state.signalComplete() || !state.markComplete() {
		t.Fatal("did not complete shutdown while hooks were still running")
	}

	if state.finishHooks() {
		t.Fatal("finished hooks after the coordinator had completed shutdown")
	}

	if state.phase != runShutdownComplete {
		t.Fatalf("shutdown phase = %s, want %s", shutdownPhaseName(state.phase), shutdownPhaseName(runShutdownComplete))
	}
}
