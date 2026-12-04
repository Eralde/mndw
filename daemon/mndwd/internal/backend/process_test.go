package backend

import (
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func TestCompleteServiceLeaseRequiresGuestSession(t *testing.T) {
	var lease ServiceLease

	if err := json.Unmarshal([]byte(`{"bootId":"boot","pid":10,"pgid":10,"startTimeTicks":1,"executablePath":"/service","guest":true}`), &lease); err != nil {
		t.Fatal(err)
	}

	if completeServiceLease(lease) {
		t.Fatal("guest lease without a positive sessionId was accepted")
	}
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
