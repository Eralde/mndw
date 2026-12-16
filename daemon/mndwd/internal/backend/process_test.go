package backend

import (
	"context"
	"errors"
	"testing"
	"time"
)

type delayedDeadlineContext struct {
	deadline time.Time
	done     chan struct{}
}

func (c delayedDeadlineContext) Deadline() (time.Time, bool) {
	return c.deadline, true
}

func (c delayedDeadlineContext) Done() <-chan struct{} {
	return c.done
}

func (delayedDeadlineContext) Err() error {
	return nil
}

func (delayedDeadlineContext) Value(any) any {
	return nil
}

func TestWaitForProcessExitHasBoundedFinalReap(t *testing.T) {
	done := make(chan struct{})
	started := time.Now()

	if waitForProcessExit(done, 10*time.Millisecond) {
		t.Fatal("waitForProcessExit reported an exit for an open channel")
	}

	if elapsed := time.Since(started); elapsed > 500*time.Millisecond {
		t.Fatalf("waitForProcessExit took %s", elapsed)
	}
}

func TestProcessExitResultIsBroadcastToStopAndObserver(t *testing.T) {
	wantErr := errors.New("service exited")
	exit := newProcessExit()
	exit.err = wantErr

	close(exit.done)

	if !waitForProcessExit(exit.done, time.Second) {
		t.Fatal("stop path did not observe process exit")
	}

	if err := exit.wait(); !errors.Is(err, wantErr) {
		t.Fatalf("observer error = %v, want %v", err, wantErr)
	}
}

func TestWaitForProcessExitContextHonorsElapsedDeadlineBeforeCancellation(t *testing.T) {
	ctx := delayedDeadlineContext{
		deadline: time.Now().Add(-time.Second),
		done:     make(chan struct{}),
	}

	exited, err := waitForProcessExitContext(ctx, make(chan struct{}), time.Second)

	if exited {
		t.Fatal("waitForProcessExitContext reported an exit for an open channel")
	}

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("waitForProcessExitContext error = %v, want deadline exceeded", err)
	}
}
