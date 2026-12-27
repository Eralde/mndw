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

	"mndwd/internal/pluginhost/core"
)

const (
	// forcedExitGrace is how long Main may take to return by itself once core's shutdown is complete.
	forcedExitGrace = 100 * time.Millisecond
	// forcedExitResultWait is how long the forced exit then waits for a result or for Main. It bounds the host's
	// worst case after TERM at core's shutdown plus forcedExitGrace plus this wait.
	forcedExitResultWait = time.Second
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
	shutdownResult := make(chan error, 1)
	mainDone := make(chan struct{})

	// Wait for core's cleanup; the event loop may be stuck in guest code.
	go func() {
		select {
		case <-ctx.Done():
			select {
			case <-shutdownDone:
				// Give Main time to report stdin EOF and return its status before forcing shutdown.
				timer := time.NewTimer(forcedExitGrace)

				defer timer.Stop()

				select {
				case <-mainDone:
					return
				case <-timer.C:
					if status, forced := forcedExitStatus(shutdownResult, mainDone, forcedExitResultWait, os.LookupEnv); forced {
						os.Exit(status)
					}
				}
			case <-mainDone:
				return
			}
		case <-mainDone:
		}
	}()

	status := mainWithSignalStatus(ctx, args, mainConfig{
		lookup:                 os.LookupEnv,
		stderr:                 os.Stderr,
		shutdownDone:           shutdownDone,
		shutdownResult:         shutdownResult,
		removalShutdownTimeout: removalShutdownTimeoutFromEnvironment(os.LookupEnv),
		startLifeline:          startLifeline,
		stdinClosed:            stdinClosed,
	})

	select {
	case shutdownErr := <-shutdownResult:
		if shutdownErr != nil {
			status = shutdownExitStatus(shutdownErr, os.LookupEnv)
		}
	default:
	}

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

func mainWithSignalStatus(ctx context.Context, args []string, config mainConfig) int {
	status := mainWith(ctx, args, config)

	if ctx.Err() != nil {
		if config.stdinClosed != nil {
			select {
			case <-config.stdinClosed:
				return status
			default:
			}
		}

		if config.shutdownDone != nil {
			select {
			case <-config.shutdownDone:
				return status
			default:
			}
		}

		return 0
	}

	return status
}

// forcedExitStatus decides the status of a host whose Main did not return after core's shutdown. A Lua host has
// core's result waiting in the channel; a native host never sends one here (it keeps its own), so the wait is
// bounded: a host that returns within it ends through Main with its real status (forced is false), and a host that
// does not is ended with 124 for a removal and 0 for any other reason, as for a shutdown that timed out.
func forcedExitStatus(
	shutdownResult <-chan error,
	mainDone <-chan struct{},
	wait time.Duration,
	lookup func(string) (string, bool),
) (int, bool) {
	timer := time.NewTimer(wait)

	defer timer.Stop()

	select {
	case err := <-shutdownResult:
		return shutdownExitStatus(err, lookup), true
	case <-mainDone:
		return 0, false
	case <-timer.C:
		return shutdownExitStatus(core.ErrShutdownTimeout, lookup), true
	}
}
