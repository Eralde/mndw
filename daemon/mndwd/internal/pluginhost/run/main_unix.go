//go:build !windows

package run

import (
	"context"
	"io"
	"os"
	"os/signal"
	"syscall"
)

// Main runs one Lua backend script and returns its process exit status.
func Main(args []string) int {
	setOomScoreAdj()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)

	defer stop()

	shutdownDone := make(chan struct{})
	mainDone := make(chan struct{})

	// Wait for core's cleanup; the event loop may be stuck in guest code.
	go func() {
		select {
		case <-ctx.Done():
			select {
			case <-shutdownDone:
				os.Exit(0)
			case <-mainDone:
				return
			}
		case <-mainDone:
		}
	}()

	status := mainWithSignalStatus(args, os.LookupEnv, ctx, os.Stderr, shutdownDone)

	close(mainDone)

	return status
}

func mainWithSignalStatus(args []string, getenv func(string) (string, bool), ctx context.Context, stderr io.Writer, shutdownDone chan struct{}) int {
	status := mainWithShutdownDone(args, getenv, ctx, stderr, shutdownDone)

	if ctx.Err() != nil {
		return 0
	}

	return status
}
