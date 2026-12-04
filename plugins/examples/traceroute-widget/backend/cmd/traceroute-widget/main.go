// Command traceroute-widget is the standalone traceroute-widget backend binary. It parses the traceroute path and run
// timeout, then serves the trace API on the daemon-provided Unix socket.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"traceroute-widget/internal/httpapi"
	"traceroute-widget/internal/trace"
)

func main() {
	flags := flag.NewFlagSet("traceroute-widget", flag.ContinueOnError)

	flags.SetOutput(io.Discard)

	traceroutePath := flags.String("traceroute", "traceroute", "traceroute program path")
	runTimeoutSeconds := flags.Int64("run-timeout", 90, "maximum run time in whole seconds")

	if err := flags.Parse(os.Args[1:]); err != nil {
		fmt.Fprintf(os.Stderr, "traceroute-widget: %s\n", err)
		os.Exit(2)
	}

	if *runTimeoutSeconds < 1 {
		fmt.Fprintln(os.Stderr, "traceroute-widget: run-timeout must be a whole number of seconds greater than zero")
		os.Exit(2)
	}

	program := trace.ResolveProgram(*traceroutePath, os.Getenv("MNDW_PLUGIN_DIR"))
	manager := trace.NewManager(trace.Config{
		Program:    program,
		RunTimeout: time.Duration(*runTimeoutSeconds) * time.Second,
	})
	server, err := httpapi.New(manager, httpapi.Options{
		SocketPath: os.Getenv("MNDW_BACKEND_SOCKET"),
		PluginID:   os.Getenv("MNDW_PLUGIN_ID"),
		StatusPath: "/proc/self/status",
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "traceroute-widget: %s\n", err)
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)

	defer stop()

	err = server.Run(ctx)

	stop()

	if err != nil {
		fmt.Fprintf(os.Stderr, "traceroute-widget: %s\n", err)
		os.Exit(1)
	}
}
