package run

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strconv"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/guest"
	"mndwd/internal/pluginhost/luabind"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginhost/testhost"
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

func mainWith(args []string, getenv func(string) (string, bool), ctx context.Context, stderr io.Writer) int {
	return mainWithShutdownDone(args, getenv, ctx, stderr, nil)
}

func mainWithShutdownDone(args []string, getenv func(string) (string, bool), ctx context.Context, stderr io.Writer, shutdownDone chan struct{}) int {
	return mainWithReadyTimeout(args, getenv, ctx, stderr, shutdownDone, guest.DefaultReadyTimeout())
}

func mainWithReadyTimeout(args []string, getenv func(string) (string, bool), ctx context.Context, stderr io.Writer, shutdownDone chan struct{}, readyTimeout time.Duration) int {
	return mainWithReadyTimeoutAndLifeline(args, getenv, ctx, stderr, shutdownDone, readyTimeout, nil)
}

func mainWithReadyTimeoutAndLifeline(args []string, getenv func(string) (string, bool), ctx context.Context, stderr io.Writer, shutdownDone chan struct{}, readyTimeout time.Duration, startLifeline func()) int {
	logWriter := stderr
	flags := flag.NewFlagSet("mndwd backend host", flag.ContinueOnError)

	flags.SetOutput(logWriter)

	flags.Usage = func() {
		_, _ = fmt.Fprintln(logWriter, "usage: mndwd backend host [--test <scenario> --manifest <manifest>] (--lua <script> | --guest <binary>) [arguments...]")
	}
	luaScript := flags.String("lua", "", "")
	guestBinary := flags.String("guest", "", "")
	manifestPath := flags.String("manifest", "", "")
	testScenario := flags.String("test", "", "")
	execListValue := flags.String("exec", "", "")

	if err := flags.Parse(args); err != nil {
		return 2
	}

	testMode := false

	flags.Visit(func(parsed *flag.Flag) {
		if parsed.Name == "test" {
			testMode = true
		}
	})

	if testMode && startLifeline != nil {
		startLifeline()
	}

	if (*luaScript == "") == (*guestBinary == "") {
		flags.Usage()

		return 2
	}

	if testMode && *testScenario == "" {
		_, _ = fmt.Fprintln(logWriter, "test scenario path is required")

		return 1
	}

	if testMode && *manifestPath == "" {
		_, _ = fmt.Fprintln(logWriter, "--manifest is required under the test host")

		return 1
	}

	scriptArgs := flags.Args()
	var execList *string

	flags.Visit(func(parsed *flag.Flag) {
		if parsed.Name == "exec" {
			value := *execListValue
			execList = &value
		}
	})

	if testMode && execList != nil {
		_, _ = fmt.Fprintln(logWriter, "--exec is not available under the test host")

		return 1
	}

	if *guestBinary != "" {
		absoluteGuestBinary, err := filepath.Abs(*guestBinary)
		if err != nil {
			_, _ = fmt.Fprintf(logWriter, "resolve guest binary: %v\n", err)

			return 1
		}

		*guestBinary = absoluteGuestBinary
	}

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
	childBaseEnv := childBaseEnvironment(getenv)
	var rciSocketPath string

	if !testMode {
		rciSocketPath, _ = getenv("MNDW_RCI_SESSION_SOCKET")
	}

	logProcessStarts, _ := getenv("MNDW_LUA_START_LOG")
	declarationsValue, declarationsSet := getenv(services.DeclarationsEnv)
	var declarationsVariable *string

	if declarationsSet && !testMode {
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

	var execPolicy *services.ExecPolicy
	var processResolve func(program string) (string, error)

	backendDir, resolveErr := filepath.Abs(filepath.Join(pluginDir, "backend"))

	if resolveErr != nil {
		_, _ = fmt.Fprintf(logWriter, "resolve backend directory: %v\n", resolveErr)

		return 1
	}

	execPolicy, err = declarations.ExecPolicy(backendDir)
	if err != nil {
		_, _ = fmt.Fprintln(logWriter, err)

		return 1
	}

	processResolve = func(program string) (string, error) {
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

	var fakeClock *testhost.Clock
	var hostClock runner.Clock
	var processRunner runner.Runner
	var testControlPath string
	var testControlHandler http.Handler

	if testMode {
		fakeClock = testhost.NewClock()
		hostClock = fakeClock
		var scripted runner.Runner
		scripted, err = runner.NewScriptedFile(*testScenario, fakeClock)
		if err != nil {
			_, _ = fmt.Fprintln(logWriter, err)

			return 1
		}

		processRunner = &testProcessRunner{
			local:    runner.NewLocalIn(pluginDir, childBaseEnv),
			scripted: scripted,
			policy:   execPolicy,
		}

		testControlPath = testhost.ControlPath
		testControlHandler = testhost.ControlHandler(fakeClock)
	}

	var storage *services.Storage

	if err := declarations.Gate(services.ServiceStorage); err == nil {
		storage, err = services.NewStorage(dataDir)
		if err != nil {
			_, _ = fmt.Fprintln(logWriter, err)

			return 1
		}
	}

	rciConfig := services.RCIConfig{SocketPath: rciSocketPath, PluginID: pluginID}

	if testMode {
		rciConfig.UnsupportedMessage = "RCI is not available under the test host"
	}

	rci := services.NewRCI(rciConfig)

	defer rci.Close()

	if !testMode {
		processRunner = runner.NewLocalIn(pluginDir, childBaseEnv)
	}

	if *guestBinary != "" {
		guestProcess := guest.New(guest.Config{
			Path:         *guestBinary,
			Args:         append([]string(nil), scriptArgs...),
			PluginID:     pluginID,
			PluginDir:    pluginDir,
			DataDir:      dataDir,
			RuntimeDir:   runtimeDir,
			Storage:      storage,
			RCI:          rci,
			GateService:  declarations.Gate,
			HostClock:    testMode,
			Capabilities: declarations.Capabilities,
			Routes:       declarations.Routes,
			LogWriter:    logWriter,
			ReadyTimeout: readyTimeout,
		})
		runContext, cancel := context.WithCancel(ctx)

		defer cancel()

		guestProcess.SetFailureHandler(func(error) { cancel() })

		runErr := core.Run(runContext, core.Config{
			SocketPath:         socketPath,
			TestControlPath:    testControlPath,
			TestControlHandler: testControlHandler,
			PluginID:           pluginID,
			ProtocolVersion:    protocol,
			PluginDir:          pluginDir,
			Args:               append([]string(nil), scriptArgs...),
			ShutdownDone:       shutdownDone,
			LogWriter:          logWriter,
			ProcessRunner:      processRunner,
			ProcessResolve:     processResolve,
			Clock:              hostClock,
		}, guestProcess)
		_ = guestProcess.Close()

		if guestErr := guestProcess.Err(); guestErr != nil {
			if ctx.Err() != nil && errors.Is(guestErr, context.Canceled) {
				return 0
			}

			_, _ = fmt.Fprintln(logWriter, guestErr)

			return 1
		}

		if runErr != nil {
			if ctx.Err() != nil && errors.Is(runErr, context.Canceled) {
				return 0
			}

			_, _ = fmt.Fprintln(logWriter, runErr)

			return 1
		}

		return 0
	}

	pluginScope := core.NewScope()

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
		SocketPath:         socketPath,
		TestControlPath:    testControlPath,
		TestControlHandler: testControlHandler,
		PluginID:           pluginID,
		ProtocolVersion:    protocol,
		PluginDir:          pluginDir,
		Args:               append([]string(nil), scriptArgs...),
		ShutdownDone:       shutdownDone,
		LogWriter:          logWriter,
		LogProcessStarts:   logProcessStarts == "1",
		ProcessRunner:      processRunner,
		ProcessResolve:     processResolve,
		PluginScope:        pluginScope,
		Clock:              hostClock,
	}, binding)
	if err != nil {
		if ctx.Err() != nil && errors.Is(err, context.Canceled) {
			return 0
		}

		_, _ = fmt.Fprintln(logWriter, err)

		return 1
	}

	return 0
}
