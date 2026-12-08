package run

import (
	"context"
	"errors"
	"fmt"
	"io"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/luabind"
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
	// readyTimeout bounds a native guest's start; zero means guest.DefaultReadyTimeout.
	readyTimeout time.Duration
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

	settings := hostSettings{readyTimeout: config.readyTimeout, remote: remote}

	if options.guestBinary != "" {
		host, buildErr := newNativeGuestHost(options, config.lookup, logWriter, settings)

		if buildErr != nil {
			_, _ = fmt.Fprintln(logWriter, buildErr)

			return 1
		}

		if runErr := host.run(ctx, config.shutdownDone); runErr != nil {
			_, _ = fmt.Fprintln(logWriter, runErr)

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
	err = core.Run(ctx, coreConfig, binding)
	if err != nil {
		if ctx.Err() != nil && errors.Is(err, context.Canceled) {
			return 0
		}

		_, _ = fmt.Fprintln(logWriter, err)

		return 1
	}

	return 0
}

// luaConfig is the binding's configuration. It shares the host's plugin scope with core, so core's shutdown ends what
// the binding starts in it.
func luaConfig(ctx context.Context, options hostOptions, built *builtHost) luabind.Config {
	return luabind.Config{
		ScriptPath:  options.luaScript,
		Args:        append([]string(nil), options.scriptArgs...),
		PluginID:    built.pluginID,
		PluginDir:   built.pluginDir,
		DataDir:     built.dataDir,
		RuntimeDir:  built.runtimeDir,
		Context:     ctx,
		Storage:     built.storage,
		RCI:         built.rci,
		GateService: built.declarations.Gate,
		Routes:      built.declarations.Routes,
		PluginScope: built.config.PluginScope,
	}
}
