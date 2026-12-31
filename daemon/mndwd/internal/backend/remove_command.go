package backend

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"time"
)

// RemoveCommandConfig sets the limits of a plugin's removal script. A zero field takes its default, so a test passes
// tens of milliseconds instead of waiting for the production values.
type RemoveCommandConfig struct {
	// Timeout is how long the script runs before it gets TERM.
	Timeout time.Duration
	// KillGrace is how long a script that got TERM may take to exit before the whole group gets KILL.
	KillGrace time.Duration
	// ReapTimeout bounds the sweep of the script's session and the wait for the process after KILL.
	ReapTimeout time.Duration
	// OutputWaitDelay bounds waiting for the output of a leftover background process after the script has exited.
	OutputWaitDelay time.Duration
}

func (config RemoveCommandConfig) withDefaults() RemoveCommandConfig {
	if config.Timeout <= 0 {
		config.Timeout = DefaultRemoveCommandTimeout
	}

	if config.KillGrace <= 0 {
		config.KillGrace = DefaultRemoveCommandKillGrace
	}

	if config.ReapTimeout <= 0 {
		config.ReapTimeout = DefaultFinalReapTimeout
	}

	if config.OutputWaitDelay <= 0 {
		config.OutputWaitDelay = DefaultExecOutputWaitDelay
	}

	return config
}

// RemoveCommandSpec names the script of one plugin. Dir is the installed plugin directory and Command the path
// below it, both taken from the daemon's own record of the approved plugin, never from the plugin's files.
type RemoveCommandSpec struct {
	PluginID string
	Dir      string
	Command  string
}

// RemoveCommandResult is what mndwd saw of one run. Status is done, failed or timeout. ExitCode is -1 when the
// script did not exit by itself (it never started, or a signal ended it).
type RemoveCommandResult struct {
	Status   CleanupStatus
	ExitCode int
	Elapsed  time.Duration
	Err      error
	// Started is false when the script never started: the command failed its check, or the delete was canceled.
	Started bool
	// OutputCut is set when a background process kept the output open after the script exited, and the wait for it
	// ended at OutputWaitDelay.
	OutputCut bool
}

// RunRemoveCommand runs the script the plugin declared for its deletion, once, and waits for it. It never fails the
// caller: every problem is a Status. The script starts like a service (its own session, the plugin's directory as
// working directory, no stdin) with the same small environment as every plugin child and no session socket or
// credential. The command is validated again right before the start, because the plugin folder is the plugin's own
// and can have changed since the approval. Runtime.Shutdown ends a running script and waits for it; once it has
// begun, no script starts.
func (r *Runtime) RunRemoveCommand(ctx context.Context, spec RemoveCommandSpec) RemoveCommandResult {
	config := r.removeCommand.withDefaults()
	started := time.Now()
	logger := r.logger

	if logger == nil {
		logger = slog.Default()
	}

	runCtx, run, err := r.removeRuns.begin(ctx)
	if err != nil {
		logger.Warn("plugin removal script did not start", "plugin", spec.PluginID, "error", err)

		return RemoveCommandResult{Status: CleanupFailed, ExitCode: -1, Err: err}
	}

	defer run.end()

	result := r.runRemoveCommand(runCtx, spec, config, logger)
	result.Elapsed = time.Since(started)

	if !result.Started {
		return result
	}

	logger.Info("plugin removal script finished",
		"plugin", spec.PluginID,
		"outcome", result.Status,
		"exitCode", result.ExitCode,
		"elapsed", result.Elapsed,
		"outputCut", result.OutputCut,
		"error", result.Err,
	)

	return result
}

func (r *Runtime) runRemoveCommand(
	ctx context.Context,
	spec RemoveCommandSpec,
	config RemoveCommandConfig,
	logger *slog.Logger,
) RemoveCommandResult {
	failed := func(err error) RemoveCommandResult {
		logger.Warn("plugin removal script did not start", "plugin", spec.PluginID, "error", err)

		return RemoveCommandResult{Status: CleanupFailed, ExitCode: -1, Err: err}
	}

	validated, err := ValidateCommand(spec.Dir, spec.Command)
	if err != nil {
		return failed(err)
	}

	paths, err := NewRuntimePaths(r.runtimeRoot, spec.PluginID)
	if err != nil {
		return failed(err)
	}

	if err := paths.Ensure(); err != nil {
		return failed(err)
	}

	// The plugin is being deleted and nothing else uses this folder. Only an empty one goes, so a file the script left
	// there stays for whoever reads it.
	defer func() { _ = os.Remove(paths.PluginDir) }()

	command := exec.Command(validated.Path)

	configureServiceCommand(command)

	command.Dir = spec.Dir
	command.Env = BuildChildEnvironment(EnvironmentSpec{
		Path:             r.childPath,
		PluginID:         spec.PluginID,
		PluginDir:        spec.Dir,
		PluginDataDir:    serviceDataDir(r.pluginDataRoot, ServiceSpec{PluginID: spec.PluginID, Dir: spec.Dir}),
		PluginRuntimeDir: paths.PluginDir,
	})

	// One ring takes both streams, so the log shows the lines in the order the script wrote them.
	output := NewStderrRing(4<<10, 64)
	command.Stdout = output
	command.Stderr = output
	command.WaitDelay = config.OutputWaitDelay

	if err := ctx.Err(); err != nil {
		return failed(err)
	}

	if err := command.Start(); err != nil {
		return failed(err)
	}

	process := newExecProcess(command, config.ReapTimeout, logger)
	exited := make(chan error, 1)

	go func() {
		exited <- process.Wait()
	}()

	result := waitForRemoveCommand(ctx, process, exited, config)
	result.Started = true

	logRemoveCommandOutput(logger, spec.PluginID, output)

	return result
}

func waitForRemoveCommand(
	ctx context.Context,
	process *execProcess,
	exited <-chan error,
	config RemoveCommandConfig,
) RemoveCommandResult {
	limit := time.NewTimer(config.Timeout)

	defer limit.Stop()

	select {
	case err := <-exited:
		return removeCommandExit(process.command, err)
	case <-limit.C:
		endRemoveCommand(process, exited, config)

		return RemoveCommandResult{
			Status:   CleanupTimeout,
			ExitCode: -1,
			Err:      fmt.Errorf("%w: removal script ran longer than %s", context.DeadlineExceeded, config.Timeout),
		}
	case <-ctx.Done():
		endRemoveCommand(process, exited, config)

		return RemoveCommandResult{Status: CleanupFailed, ExitCode: -1, Err: ctx.Err()}
	}
}

// endRemoveCommand asks the script's group to stop, and kills it when it has not exited after the grace. The wait
// after KILL is bounded too, so a process that cannot be killed never holds the delete.
func endRemoveCommand(process *execProcess, exited <-chan error, config RemoveCommandConfig) {
	_ = process.Terminate()

	grace := time.NewTimer(config.KillGrace)

	defer grace.Stop()

	select {
	case waitErr := <-exited:
		_ = waitErr // How the process ended does not matter here, only that it did.
		// The leader is gone. Members of its group that ignored TERM are killed by the sweep of its session.
		return
	case <-grace.C:
	}

	_ = process.Kill()

	reap := time.NewTimer(config.ReapTimeout)

	defer reap.Stop()

	select {
	case waitErr := <-exited:
		_ = waitErr // How the process ended does not matter here, only that it did.
	case <-reap.C:
	}
}

func removeCommandExit(command *exec.Cmd, err error) RemoveCommandResult {
	// A background process that still holds the output after a good exit does not make the run fail: the script
	// finished. Its output is cut, which exec routes do the same.
	if err == nil {
		return RemoveCommandResult{Status: CleanupDone}
	}

	if errors.Is(err, exec.ErrWaitDelay) {
		return RemoveCommandResult{Status: CleanupDone, OutputCut: true}
	}

	exitCode := -1

	if command.ProcessState != nil {
		exitCode = command.ProcessState.ExitCode()
	}

	return RemoveCommandResult{Status: CleanupFailed, ExitCode: exitCode, Err: err}
}

func logRemoveCommandOutput(logger *slog.Logger, pluginID string, output *StderrRing) {
	for _, line := range redactStderrLines(output.Lines()) {
		logger.Info("plugin removal script output", "plugin", pluginID, "line", line)
	}
}
