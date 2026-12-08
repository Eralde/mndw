package core

import "testing"

func TestRunShutdownStateBeginsOnce(t *testing.T) {
	state := newRunShutdownState()
	begun := 0

	if !state.requestShutdown(func() { begun++ }) {
		t.Fatal("first shutdown request was ignored")
	}

	if state.requestShutdown(func() { begun++ }) {
		t.Fatal("repeated shutdown request was accepted")
	}

	if begun != 1 {
		t.Fatalf("shutdown began %d times, want once", begun)
	}

	select {
	case <-state.request:
	default:
		t.Fatal("request channel was not closed")
	}
}

func TestRunShutdownStateSkipHooks(t *testing.T) {
	state := newRunShutdownState()

	state.requestShutdown(nil)
	state.skipHooks()

	for name, channel := range map[string]<-chan struct{}{"hooks started": state.hooksStarted, "hooks done": state.hooksDone} {
		select {
		case <-channel:
		default:
			t.Errorf("%s was not closed", name)
		}
	}
}
