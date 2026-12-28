package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"

	"mndwd/internal/backend"
	daemonlogging "mndwd/internal/logging"
	"mndwd/internal/mgmt"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// errRemovalInterrupted is what runRemovalScripts returns when a signal stopped it. main ends with status 130, the
// shell's code for an interrupt, so mndw-cleanup can tell it from a refusal and stop too.
var errRemovalInterrupted = errors.New("interrupted: run mndw-cleanup again to run the remaining scripts")

// exitDataDirBusy is the status of --run-removal-scripts when a daemon or another run holds the data directory. It
// is not 1, so that mndw-cleanup can stop before it removes anything, and not 130.
const exitDataDirBusy = 3

// printRemovalScripts writes the name of each plugin whose removal script runRemovalScripts would run, one per line.
// It only reads state.json, so it needs no lock and can run beside a daemon.
func printRemovalScripts(cfg Config, stdout io.Writer) error {
	snapshot, err := state.ReadOnly(cfg.StateFile())
	if err != nil {
		return fmt.Errorf("read plugin state: %w", err)
	}

	for _, name := range mgmt.RemovalScriptPlugins(snapshot) {
		if _, err := fmt.Fprintln(stdout, name); err != nil {
			return fmt.Errorf("write removal scripts: %w", err)
		}
	}

	return nil
}

// runRemovalScripts runs the removal scripts of the approved user plugins, as a delete would, and writes one
// "<plugin> <done|failed|timeout>" line for each as soon as its script ends. It is for a cleanup of the whole
// installation, so it needs the daemon to be stopped: it holds the data directory lock for as long as it runs, and
// refuses with errDataDirBusy when the daemon or another run holds it, also when there is no script to run, so that
// the caller never removes the data under a process that uses it. It reads before it writes, so a missing, damaged
// or newer state file, or no plugin with a script, leaves every file untouched, and without a script it creates no
// file. limits replaces the default time limits; tests pass tens of milliseconds.
func runRemovalScripts(
	ctx context.Context,
	cfg Config,
	limits backend.RemoveCommandConfig,
	stdout io.Writer,
	stderr io.Writer,
) error {
	snapshot, err := state.ReadOnly(cfg.StateFile())
	if err != nil {
		return fmt.Errorf("read plugin state: %w", err)
	}

	kind := lockIfPresent
	scripts := len(mgmt.RemovalScriptPlugins(snapshot)) > 0

	if scripts {
		kind = lockForRun
	}

	unlock, err := lockDataDir(cfg.DataDir, kind)
	if err != nil {
		return err
	}

	defer unlock()

	if !scripts {
		return nil
	}

	logger, closeLog := maintenanceLogger(cfg, stderr)

	defer closeLog()

	store, err := state.Open(cfg.StateFile(), logger)
	if err != nil {
		return fmt.Errorf("open state: %w", err)
	}

	runtimeConfig := daemonBackendRuntimeConfig(cfg, os.Getenv, "", nil, logger, ctx)
	runtimeConfig.RemoveCommand = limits

	handler := mgmt.New(mgmt.Config{
		StagingDir:     cfg.StagingDir(),
		UserPluginsDir: cfg.UserPluginsDir,
		Runtime:        backend.NewRuntime(runtimeConfig),
		PluginSource:   registry.NewWithLogger(store, cfg.UserPluginsDir, cfg.BuiltinPluginsDir, logger),
		Store:          store,
		Logger:         logger,
		DaemonVersion:  version,
	})

	var writeErr error

	handler.RunRemovalScripts(ctx, func(result mgmt.RemovalScriptResult) {
		if _, err := fmt.Fprintf(stdout, "%s %s\n", result.Plugin, result.Status); err != nil && writeErr == nil {
			writeErr = fmt.Errorf("write removal script results: %w", err)
		}
	})

	if ctx.Err() != nil {
		return errRemovalInterrupted
	}

	return writeErr
}

// maintenanceLogger writes to --log-file when it opens, like the daemon, and to stderr otherwise. The closer flushes.
func maintenanceLogger(cfg Config, stderr io.Writer) (*slog.Logger, func()) {
	level, _ := parseLevel(cfg.LogLevel)
	writer := stderr
	closers := []func(){}

	if cfg.LogFile != "" {
		if fileLog, err := daemonlogging.OpenRotatingFile(cfg.LogFile, daemonlogging.DefaultLogFileLimit); err == nil {
			writer = fileLog

			closers = append(closers, func() { _ = fileLog.Close() })
		}
	}

	handler := daemonlogging.NewRepeatHandler(slog.NewTextHandler(writer, &slog.HandlerOptions{Level: level}),
		daemonlogging.RepeatHandlerConfig{})

	return slog.New(handler), func() {
		_ = handler.Close()

		for _, closeFn := range closers {
			closeFn()
		}
	}
}
