package run

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/luabind"
	"mndwd/internal/pluginhost/services"
)

func childBaseEnvironment(lookup func(string) (string, bool)) []string {
	variables := []string{
		"PATH", "MNDW_PLUGIN_ID", "MNDW_PLUGIN_DIR", "MNDW_PLUGIN_DATA_DIR", "MNDW_PLUGIN_RUNTIME_DIR",
	}
	environment := make([]string, 0, len(variables))

	for _, name := range variables {
		if value, ok := lookup(name); ok {
			environment = append(environment, name+"="+value)
		}
	}

	return environment
}

// mainConfig is what a test sets to run the host in-process. Main sets all of it from the process.
type mainConfig struct {
	// lookup reads the host's environment; nil means an empty one.
	lookup func(string) (string, bool)
	// stderr takes the host's log lines; nil discards them.
	stderr io.Writer
	// shutdownDone, when non-nil, is closed after the host's bounded shutdown (core.Config.ShutdownDone).
	shutdownDone chan struct{}
	// shutdownResult receives the bounded shutdown outcome. Main supplies a buffered channel so it can also
	// report the outcome when a stuck event loop prevents mainWith from returning.
	shutdownResult chan error
	// readyTimeout bounds a native guest's start; zero means guest.DefaultReadyTimeout.
	readyTimeout time.Duration
	// removalShutdownTimeout shortens the remove-only timeout in tests; zero uses the production default.
	removalShutdownTimeout time.Duration
	// startLifeline starts the watcher of the test host's standard input; it runs only under --test.
	startLifeline func()
	// stdinClosed reports that the watcher saw the end of standard input. Only mainWithSignalStatus reads it.
	stdinClosed <-chan struct{}
}

func mainWith(ctx context.Context, args []string, config mainConfig) int {
	logWriter := config.stderr

	if logWriter == nil {
		logWriter = io.Discard
	}

	options, err := parseHostArguments(args, logWriter)
	if err != nil {
		return 2
	}

	if options.testMode && config.startLifeline != nil {
		config.startLifeline()
	}

	if (options.luaScript == "") == (options.guestBinary == "") {
		_, _ = fmt.Fprintln(logWriter, "usage: mndwd backend host [--test <scenario> --manifest <manifest>] (--lua <script> | --guest <binary>) [arguments...]")

		return 2
	}

	if options.testMode && options.testScenario == "" {
		_, _ = fmt.Fprintln(logWriter, "test scenario path is required")

		return 1
	}

	if options.testMode && options.manifestPath == "" {
		_, _ = fmt.Fprintln(logWriter, "--manifest is required under the test host")

		return 1
	}

	if options.testMode && options.execSet {
		_, _ = fmt.Fprintln(logWriter, "--exec is not available under the test host")

		return 1
	}

	remote, err := remoteRunnerFromEnvironment(options, config.lookup, logWriter)
	if err != nil {
		_, _ = fmt.Fprintln(logWriter, err)

		return 1
	}

	settings := hostSettings{
		readyTimeout:           config.readyTimeout,
		removalShutdownTimeout: config.removalShutdownTimeout,
		remote:                 remote,
	}

	if options.guestBinary != "" {
		host, buildErr := newNativeGuestHost(options, config.lookup, logWriter, settings)

		if buildErr != nil {
			_, _ = fmt.Fprintln(logWriter, buildErr)

			return 1
		}

		if runErr := host.run(ctx, config.shutdownDone); runErr != nil {
			_, _ = fmt.Fprintln(logWriter, runErr)

			if errors.Is(runErr, core.ErrShutdownTimeout) {
				if host.built.config.ReadShutdownReason() == core.ShutdownReasonRemove {
					return 124
				}

				return 0
			}

			return 1
		}

		return 0
	}

	built, err := buildHost(options, config.lookup, logWriter, settings)
	if err != nil {
		_, _ = fmt.Fprintln(logWriter, err)

		return 1
	}

	defer built.release()

	binding := luabind.New(luaConfig(ctx, options, built))

	defer binding.Close()

	coreConfig := built.config
	coreConfig.ShutdownDone = config.shutdownDone
	shutdownResult := config.shutdownResult

	if shutdownResult == nil {
		shutdownResult = make(chan error, 1)
	}

	coreConfig.ShutdownResult = shutdownResult
	coreConfig.RemovalShutdownHookTimeout = settings.removalShutdownTimeout
	err = core.Run(ctx, coreConfig, binding)
	var shutdownErr error

	if config.shutdownResult == nil {
		shutdownErr = receiveShutdownResult(shutdownResult)
	}

	if errors.Is(shutdownErr, core.ErrShutdownTimeout) {
		if built.config.ReadShutdownReason() != core.ShutdownReasonRemove {
			return 0
		}

		_, _ = fmt.Fprintln(logWriter, shutdownErr)

		return 124
	}

	if err != nil {
		if ctx.Err() != nil && errors.Is(err, context.Canceled) {
			return 0
		}

		_, _ = fmt.Fprintln(logWriter, err)

		return 1
	}

	if hookErr := binding.RemovalShutdownError(); hookErr != nil {
		_, _ = fmt.Fprintln(logWriter, hookErr)

		return 1
	}

	return 0
}

func removalShutdownTimeoutFromEnvironment(lookup func(string) (string, bool)) time.Duration {
	value, ok := lookup(services.RemovalShutdownHookTimeoutEnv)

	if !ok || value == "" {
		return 0
	}

	timeout, err := time.ParseDuration(value)
	if err != nil || timeout <= 0 {
		return 0
	}

	return timeout
}

func receiveShutdownResult(result <-chan error) error {
	select {
	case err := <-result:
		return err
	default:
		return nil
	}
}

func shutdownExitStatus(err error, lookup func(string) (string, bool)) int {
	if errors.Is(err, core.ErrShutdownTimeout) {
		if removalShutdownRequested(lookup) {
			return 124
		}

		return 0
	}

	if err != nil {
		return 1
	}

	return 0
}

func removalShutdownRequested(lookup func(string) (string, bool)) bool {
	path, ok := lookup(services.ShutdownReasonFileEnv)

	if !ok || path == "" {
		return false
	}

	data, err := os.ReadFile(path)
	if err != nil {
		return false
	}

	return core.ShutdownReason(strings.TrimSpace(string(data))) == core.ShutdownReasonRemove
}

// luaConfig is the binding's configuration. It shares the host's plugin scope with core, so core's shutdown ends what
// the binding starts in it.
func luaConfig(ctx context.Context, options hostOptions, built *builtHost) luabind.Config {
	return luabind.Config{
		ScriptPath:      options.luaScript,
		Args:            append([]string(nil), options.scriptArgs...),
		PluginID:        built.pluginID,
		PluginDir:       built.pluginDir,
		DataDir:         built.dataDir,
		RuntimeDir:      built.runtimeDir,
		Context:         ctx,
		Storage:         built.storage,
		RCI:             built.rci,
		History:         built.history,
		HistoryDeclared: len(built.declarations.History) > 0,
		Events:          built.events,
		GateService:     built.declarations.Gate,
		Routes:          built.declarations.Routes,
		PluginScope:     built.config.PluginScope,
	}
}
