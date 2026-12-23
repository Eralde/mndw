// Package run provides the mws-page backend entry point shared by the standalone
// cmd/mwsd binary and mndwd's "mndwd backend mwsd" command.
package run

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"mws-page/internal/config"
	"mws-page/internal/httpapi"
	"mws-page/internal/service"
)

// options are the seams tests use; the zero value is production behavior.
type options struct {
	// runService replaces the service's Run loop.
	runService func(ctx context.Context)
	// stopWait bounds how long run waits for the service loop after the server stops.
	stopWait time.Duration
}

// Main runs the backend and returns the process exit code. args excludes the program name.
func Main(args []string) int {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)

	defer stop()

	return run(ctx, args, os.Getenv, os.Stderr, options{})
}

// serviceStopWait is how long run waits for the service loop after the server stops. It comes after the server's own
// shutdown (at most 10 s), so the whole stop stays inside the 15 s the daemon gives a backend.
const serviceStopWait = 2 * time.Second

// run reports a failure as one stderr line and returns 1. The daemon keeps that line in the plugin's recent stderr,
// where a Go stack trace would fill the whole ring.
func run(ctx context.Context, args []string, getenv func(string) string, stderr io.Writer, opts options) int {
	cfg, err := config.Parse(args, getenv)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "configuration: %v\n", err)

		return 1
	}

	mwsd := service.New(cfg)

	server, err := httpapi.New(mwsd)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "start: %v\n", err)

		return 1
	}

	runService := opts.runService

	if runService == nil {
		runService = mwsd.Run
	}

	stopWait := opts.stopWait

	if stopWait <= 0 {
		stopWait = serviceStopWait
	}

	serviceCtx, cancelService := context.WithCancel(ctx)
	serviceDone := make(chan struct{})

	go func() {
		defer close(serviceDone)

		runService(serviceCtx)
	}()

	code := 0

	if err := server.Run(ctx); err != nil {
		_, _ = fmt.Fprintf(stderr, "serve: %v\n", err)

		code = 1
	}

	// The service client holds a session socket to the daemon; let it close that connection before the process exits.
	cancelService()

	timer := time.NewTimer(stopWait)

	defer timer.Stop()

	select {
	case <-serviceDone:
	case <-timer.C:
		_, _ = fmt.Fprintf(stderr, "service did not stop within %s\n", stopWait)

		code = 1
	}

	if err := mwsd.FlushHistory(); err != nil {
		_, _ = fmt.Fprintf(stderr, "parent history flush: %v\n", err)
		code = 1
	}

	return code
}
