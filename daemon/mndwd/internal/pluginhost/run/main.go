package run

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/luabind"
	"mndwd/internal/pluginhost/runner"
)

func mainWith(args []string, getenv func(string) (string, bool), ctx context.Context, stderr io.Writer) int {
	return mainWithExitOnShutdown(args, getenv, ctx, stderr, false)
}

func mainWithExitOnShutdown(args []string, getenv func(string) (string, bool), ctx context.Context, stderr io.Writer, exitOnShutdown bool) int {
	logWriter := stderr
	flags := flag.NewFlagSet("mndwd backend host", flag.ContinueOnError)

	flags.SetOutput(logWriter)

	flags.Usage = func() {
		_, _ = fmt.Fprintln(logWriter, "usage: mndwd backend host --lua <script> [script arguments...]")
	}
	luaScript := flags.String("lua", "", "")

	if err := flags.Parse(args); err != nil {
		return 2
	}

	if *luaScript == "" {
		flags.Usage()

		return 2
	}

	scriptArgs := flags.Args()

	socketPath, ok := getenv("MNDW_BACKEND_SOCKET")

	if !ok || socketPath == "" {
		_, _ = fmt.Fprintln(logWriter, "MNDW_BACKEND_SOCKET is required")

		return 1
	}

	protocol := 1

	if value, exists := getenv("MNDW_BACKEND_PROTOCOL"); exists && value != "" {
		parsed, err := strconv.Atoi(value)
		if err != nil {
			_, _ = fmt.Fprintf(logWriter, "MNDW_BACKEND_PROTOCOL is invalid: %v\n", err)

			return 1
		}

		protocol = parsed
	}

	pluginID, _ := getenv("MNDW_PLUGIN_ID")
	pluginDir, _ := getenv("MNDW_PLUGIN_DIR")
	dataDir, _ := getenv("MNDW_PLUGIN_DATA_DIR")
	runtimeDir, _ := getenv("MNDW_PLUGIN_RUNTIME_DIR")
	logProcessStarts, _ := getenv("MNDW_LUA_START_LOG")

	binding := luabind.New(luabind.Config{
		ScriptPath: *luaScript,
		Args:       append([]string(nil), scriptArgs...),
		PluginID:   pluginID,
		PluginDir:  pluginDir,
		DataDir:    dataDir,
		RuntimeDir: runtimeDir,
		Context:    ctx,
	})

	defer binding.Close()

	err := core.Run(ctx, core.Config{
		SocketPath:       socketPath,
		PluginID:         pluginID,
		ProtocolVersion:  protocol,
		PluginDir:        pluginDir,
		Args:             append([]string(nil), scriptArgs...),
		ExitOnShutdown:   exitOnShutdown,
		LogWriter:        logWriter,
		LogProcessStarts: logProcessStarts == "1",
		ProcessRunner:    runner.NewLocal(os.Environ()),
	}, binding)
	if err != nil {
		_, _ = fmt.Fprintln(logWriter, err)

		return 1
	}

	return 0
}
