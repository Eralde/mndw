//go:build !windows

package run

import (
	"context"
	"os"
	"os/signal"
	"syscall"
)

// Main runs one Lua backend script and returns its process exit status.
func Main(args []string) int {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)

	defer stop()

	return mainWithExitOnShutdown(args, os.LookupEnv, ctx, os.Stderr, true)
}
