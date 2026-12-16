package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"testing"
	"time"
)

// TestServeWithDrainStartsTheShutdownDeadlineAtTERM pins the shared budget wiring: when the lifetime context
// ends, the close callback receives a context whose deadline is the whole daemon-wide budget from the signal,
// so every later shutdown stage runs under the remainder of that one deadline.
func TestServeWithDrainStartsTheShutdownDeadlineAtTERM(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}

	defer listener.Close()

	srv := &http.Server{Handler: http.NotFoundHandler()}
	lifetime, stop := context.WithCancel(context.Background())

	defer stop()

	var gotDeadline time.Time
	closeComponents := func(ctx context.Context) error {
		deadline, ok := ctx.Deadline()

		if !ok {
			t.Fatal("shutdown context has no deadline")
		}

		gotDeadline = deadline

		return nil
	}

	stop() // the TERM

	err = serveWithDrain(lifetime, srv, listener, slog.New(slog.DiscardHandler), nil, defaultHTTPDrainTimeout, closeComponents)
	if err != nil {
		t.Fatal(err)
	}

	remaining := time.Until(gotDeadline)

	if remaining < defaultShutdownBudget-100*time.Millisecond || remaining > defaultShutdownBudget+100*time.Millisecond {
		t.Fatalf("shutdown deadline left %s, want ≈ %s from the signal", remaining, defaultShutdownBudget)
	}
}

// TestServeWithDrainClosesUnderTheSharedDeadlineAfterADrainTimeout pins the worst path: when the drain runs
// out of time, the close chain still runs under the shared deadline (not the stages' own full limits), and the
// drain error reaches the caller.
func TestServeWithDrainClosesUnderTheSharedDeadlineAfterADrainTimeout(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}

	defer listener.Close()

	requestStarted := make(chan struct{})
	release := make(chan struct{})
	srv := &http.Server{
		Handler: http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			select {
			case <-requestStarted:
			default:
				close(requestStarted)
			}

			<-release
		}),
	}

	clientDone := make(chan error, 1)

	go func() {
		response, getErr := http.Get("http://" + listener.Addr().String() + "/")

		if getErr != nil {
			clientDone <- getErr

			return
		}

		response.Body.Close()

		clientDone <- nil
	}()

	var gotDeadline time.Time
	closeComponents := func(ctx context.Context) error {
		deadline, ok := ctx.Deadline()

		if !ok {
			t.Fatal("shutdown context has no deadline")
		}

		gotDeadline = deadline

		return nil
	}

	lifetime, stop := context.WithCancel(context.Background())

	defer stop()

	serveErr := make(chan error, 1)

	go func() {
		serveErr <- serveWithDrain(lifetime, srv, listener, slog.New(slog.DiscardHandler), nil, 20*time.Millisecond, closeComponents)
	}()

	select {
	case <-requestStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("request did not reach the handler")
	}

	stop() // the TERM; the in-flight request holds the drain past its 20 ms cap

	err = <-serveErr

	close(release)

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("serveWithDrain error = %v, want it to wrap context.DeadlineExceeded", err)
	}

	remaining := time.Until(gotDeadline)

	if remaining < defaultShutdownBudget-100*time.Millisecond || remaining > defaultShutdownBudget+100*time.Millisecond {
		t.Fatalf("shutdown deadline left %s, want ≈ %s from the signal", remaining, defaultShutdownBudget)
	}

	<-clientDone
}
