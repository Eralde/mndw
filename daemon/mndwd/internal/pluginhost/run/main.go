package run

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/guest"
	"mndwd/internal/pluginhost/luabind"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
)

func mainWith(args []string, getenv func(string) (string, bool), ctx context.Context, stderr io.Writer) int {
	return mainWithShutdownDone(args, getenv, ctx, stderr, nil)
}

func mainWithShutdownDone(args []string, getenv func(string) (string, bool), ctx context.Context, stderr io.Writer, shutdownDone chan struct{}) int {
	return mainWithReadyTimeout(args, getenv, ctx, stderr, shutdownDone, guest.DefaultReadyTimeout())
}

func mainWithReadyTimeout(args []string, getenv func(string) (string, bool), ctx context.Context, stderr io.Writer, shutdownDone chan struct{}, readyTimeout time.Duration) int {
	logWriter := stderr
	flags := flag.NewFlagSet("mndwd backend host", flag.ContinueOnError)

	flags.SetOutput(logWriter)

	flags.Usage = func() {
		_, _ = fmt.Fprintln(logWriter, "usage: mndwd backend host (--lua <script> | --guest <binary>) [arguments...]")
	}
	luaScript := flags.String("lua", "", "")
	guestBinary := flags.String("guest", "", "")
	manifestPath := flags.String("manifest", "", "")
	execListValue := flags.String("exec", "", "")

	if err := flags.Parse(args); err != nil {
		return 2
	}

	if (*luaScript == "") == (*guestBinary == "") {
		flags.Usage()

		return 2
	}

	scriptArgs := flags.Args()
	var execList *string

	flags.Visit(func(parsed *flag.Flag) {
		if parsed.Name == "exec" {
			value := *execListValue
			execList = &value
		}
	})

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
	rciSocketPath, _ := getenv("MNDW_RCI_SESSION_SOCKET")
	logProcessStarts, _ := getenv("MNDW_LUA_START_LOG")
	declarationsValue, declarationsSet := getenv(services.DeclarationsEnv)
	var declarationsVariable *string

	if declarationsSet {
		declarationsVariable = &declarationsValue
	}

	declarations, err := services.Load(services.Source{
		Variable:     declarationsVariable,
		ManifestPath: *manifestPath,
		ExecList:     execList,
		PluginDir:    pluginDir,
	})
	if err != nil {
		_, _ = fmt.Fprintln(logWriter, err)

		return 1
	}

	if *guestBinary != "" {
		guestProcess := guest.New(guest.Config{
			Path:         *guestBinary,
			Args:         append([]string(nil), scriptArgs...),
			PluginID:     pluginID,
			PluginDir:    pluginDir,
			DataDir:      dataDir,
			Capabilities: declarations.Capabilities,
			Routes:       declarations.Routes,
			LogWriter:    logWriter,
			ReadyTimeout: readyTimeout,
		})
		runContext, cancel := context.WithCancel(ctx)

		defer cancel()

		guestProcess.SetFailureHandler(func(error) { cancel() })

		runErr := core.Run(runContext, core.Config{
			SocketPath:      socketPath,
			PluginID:        pluginID,
			ProtocolVersion: protocol,
			PluginDir:       pluginDir,
			Args:            append([]string(nil), scriptArgs...),
			ShutdownDone:    shutdownDone,
			LogWriter:       logWriter,
		}, guestProcess)
		_ = guestProcess.Close()

		if guestErr := guestProcess.Err(); guestErr != nil {
			_, _ = fmt.Fprintln(logWriter, guestErr)

			return 1
		}

		if runErr != nil {
			_, _ = fmt.Fprintln(logWriter, runErr)

			return 1
		}

		return 0
	}

	backendDir, err := filepath.Abs(filepath.Join(pluginDir, "backend"))
	if err != nil {
		_, _ = fmt.Fprintf(logWriter, "resolve backend directory: %v\n", err)

		return 1
	}

	execPolicy, err := declarations.ExecPolicy(backendDir)
	if err != nil {
		_, _ = fmt.Fprintln(logWriter, err)

		return 1
	}

	var storage *services.Storage

	if err := declarations.Gate(services.ServiceStorage); err == nil {
		storage, err = services.NewStorage(dataDir)
		if err != nil {
			_, _ = fmt.Fprintln(logWriter, err)

			return 1
		}
	}

	rci := services.NewRCI(services.RCIConfig{SocketPath: rciSocketPath, PluginID: pluginID})

	defer rci.Close()

	pluginScope := core.NewScope()
	processResolve := func(program string) (string, error) {
		resolved, resolveErr := execPolicy.Resolve(program)

		if resolveErr != nil {
			return "", &core.ProcessError{
				Code:    core.ErrorCode(services.CodeOf(resolveErr)),
				Message: resolveErr.Error(),
				Cause:   resolveErr,
			}
		}

		return resolved, nil
	}

	binding := luabind.New(luabind.Config{
		ScriptPath:  *luaScript,
		Args:        append([]string(nil), scriptArgs...),
		PluginID:    pluginID,
		PluginDir:   pluginDir,
		DataDir:     dataDir,
		RuntimeDir:  runtimeDir,
		Context:     ctx,
		Storage:     storage,
		RCI:         rci,
		GateService: declarations.Gate,
		Routes:      declarations.Routes,
		PluginScope: pluginScope,
	})

	defer binding.Close()

	err = core.Run(ctx, core.Config{
		SocketPath:       socketPath,
		PluginID:         pluginID,
		ProtocolVersion:  protocol,
		PluginDir:        pluginDir,
		Args:             append([]string(nil), scriptArgs...),
		ShutdownDone:     shutdownDone,
		LogWriter:        logWriter,
		LogProcessStarts: logProcessStarts == "1",
		ProcessRunner:    runner.NewLocal(os.Environ()),
		ProcessResolve:   processResolve,
		PluginScope:      pluginScope,
	}, binding)
	if err != nil {
		_, _ = fmt.Fprintln(logWriter, err)

		return 1
	}

	return 0
}
