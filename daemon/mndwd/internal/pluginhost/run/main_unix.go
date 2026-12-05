//go:build !windows

package run

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"mndwd/internal/pluginhost/guest"
)

// Main runs one Lua backend script and returns its process exit status.
func Main(args []string) int {
	setOomScoreAdj()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)

	defer stop()

	stdinClosed := make(chan struct{})
	startLifeline := func() {
		go func() {
			_, _ = io.Copy(io.Discard, os.Stdin)

			close(stdinClosed)
			stop()
		}()
	}

	shutdownDone := make(chan struct{})
	mainDone := make(chan struct{})

	// Wait for core's cleanup; the event loop may be stuck in guest code.
	go func() {
		select {
		case <-ctx.Done():
			select {
			case <-shutdownDone:
				// Give Main time to report stdin EOF and return its status before forcing shutdown.
				timer := time.NewTimer(100 * time.Millisecond)

				defer timer.Stop()

				select {
				case <-mainDone:
					return
				case <-timer.C:
					os.Exit(0)
				}
			case <-mainDone:
				return
			}
		case <-mainDone:
		}
	}()

	status := mainWithSignalStatusAndLifeline(args, os.LookupEnv, ctx, os.Stderr, shutdownDone, startLifeline, stdinClosed)

	select {
	case <-stdinClosed:
		if status == 0 {
			_, _ = fmt.Fprintln(os.Stderr, "test host: stdin closed, stopping")
		}
	default:
	}

	close(mainDone)

	return status
}

func mainWithSignalStatus(args []string, getenv func(string) (string, bool), ctx context.Context, stderr io.Writer, shutdownDone chan struct{}) int {
	return mainWithSignalStatusAndLifeline(args, getenv, ctx, stderr, shutdownDone, nil, nil)
}

func mainWithSignalStatusAndLifeline(args []string, getenv func(string) (string, bool), ctx context.Context, stderr io.Writer, shutdownDone chan struct{}, startLifeline func(), stdinClosed <-chan struct{}) int {
	status := mainWithReadyTimeoutAndLifeline(args, getenv, ctx, stderr, shutdownDone, guest.DefaultReadyTimeout(), startLifeline)

	if ctx.Err() != nil {
		if stdinClosed != nil {
			select {
			case <-stdinClosed:
				return status
			default:
			}
		}

		return 0
	}

	return status
}
