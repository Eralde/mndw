package run

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/guest"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginhost/testhost"
)

type hostOptions struct {
	luaScript    string
	guestBinary  string
	manifestPath string
	testScenario string
	scriptArgs   []string
	execList     *string
	testMode     bool
	execSet      bool
}

type hostSettings struct {
	// remote runs the plugin's system programs somewhere else (the dev daemon's remote runner); nil runs them here.
	remote                 runner.Runner
	readyTimeout           time.Duration
	removalShutdownTimeout time.Duration
	processLimit           int
	descriptorLimit        int
}

// builtHost holds one plugin's paths, declarations, services and core configuration. A native guest host adds its
// child process and descriptors.
type builtHost struct {
	pluginID           string
	pluginDir          string
	dataDir            string
	runtimeDir         string
	declarations       services.Declarations
	storage            *services.Storage
	rci                *services.RCI
	history            services.HistoryService
	events             services.EventsService
	config             core.Config
	processes          *trackedRunner
	releaseDescriptors func()
}

type nativeGuestHost struct {
	built     *builtHost
	guest     *guest.Guest
	closeOnce sync.Once
}

func parseHostArguments(args []string, output io.Writer) (hostOptions, error) {
	options := hostOptions{}

	if output == nil {
		output = io.Discard
	}

	flags := flag.NewFlagSet("mndwd backend host", flag.ContinueOnError)

	flags.SetOutput(output)

	flags.Usage = func() {
		_, _ = fmt.Fprintln(output, "usage: mndwd backend host [--test <scenario> --manifest <manifest>] (--lua <script> | --guest <binary>) [arguments...]")
	}

	flags.StringVar(&options.luaScript, "lua", "", "")
	flags.StringVar(&options.guestBinary, "guest", "", "")
	flags.StringVar(&options.manifestPath, "manifest", "", "")
	flags.StringVar(&options.testScenario, "test", "", "")

	var execList string

	flags.StringVar(&execList, "exec", "", "")

	if err := flags.Parse(args); err != nil {
		return hostOptions{}, err
	}

	flags.Visit(func(parsed *flag.Flag) {
		switch parsed.Name {
		case "test":
			options.testMode = true
		case "exec":
			options.execSet = true
			value := execList
			options.execList = &value
		}
	})

	options.scriptArgs = append([]string(nil), flags.Args()...)

	return options, nil
}

// buildHost builds the host value of one plugin from its parsed options and its environment, for a Lua script and for
// a native guest alike (options.guestBinary tells them apart). It reads no MNDW_DEV_EXEC_SSH itself: the caller that
// reads the host's environment chooses the remote runner and passes it in settings.remote. With one, the plugin's
// own files still run here and every other program goes to it; the tracker of a native guest wraps the local side only.
func buildHost(options hostOptions, lookup func(string) (string, bool), logWriter io.Writer, settings hostSettings) (*builtHost, error) {
	if lookup == nil {
		lookup = func(string) (string, bool) { return "", false }
	}

	nativeGuest := options.guestBinary != ""
	socketPath, ok := lookup("MNDW_BACKEND_SOCKET")

	if !ok || socketPath == "" {
		return nil, errors.New("MNDW_BACKEND_SOCKET is required")
	}

	protocol := 1

	if value, exists := lookup("MNDW_BACKEND_PROTOCOL"); exists && value != "" {
		parsed, parseErr := strconv.Atoi(value)

		if parseErr != nil {
			return nil, fmt.Errorf("MNDW_BACKEND_PROTOCOL is invalid: %w", parseErr)
		}

		protocol = parsed
	}

	pluginID, _ := lookup("MNDW_PLUGIN_ID")
	pluginDir, _ := lookup("MNDW_PLUGIN_DIR")
	dataDir, _ := lookup("MNDW_PLUGIN_DATA_DIR")
	runtimeDir, _ := lookup("MNDW_PLUGIN_RUNTIME_DIR")
	childBaseEnv := childBaseEnvironment(lookup)
	rciSocketPath := ""
	historySocketPath := ""
	eventsSocketPath := ""

	if !options.testMode {
		rciSocketPath, _ = lookup("MNDW_RCI_SESSION_SOCKET")
		historySocketPath, _ = lookup(services.HistorySocketEnv)
		eventsSocketPath, _ = lookup("MNDW_EVENTS_SOCKET")
	}

	declarationsValue, declarationsSet := lookup(services.DeclarationsEnv)
	shutdownReasonFile, _ := lookup(services.ShutdownReasonFileEnv)
	var declarationsVariable *string

	if declarationsSet && !options.testMode {
		declarationsVariable = &declarationsValue
	}

	declarations, err := services.Load(services.Source{
		Variable:     declarationsVariable,
		ManifestPath: options.manifestPath,
		ExecList:     options.execList,
		PluginDir:    pluginDir,
	})
	if err != nil {
		return nil, err
	}

	backendDir, err := filepath.Abs(filepath.Join(pluginDir, "backend"))
	if err != nil {
		return nil, fmt.Errorf("resolve backend directory: %w", err)
	}

	execPolicy, err := declarations.ExecPolicy(backendDir)
	if err != nil {
		return nil, err
	}

	processResolve := func(program string) (string, error) {
		resolved, resolveErr := execPolicy.Resolve(program)

		if resolveErr != nil {
			return "", &core.ProcessError{Code: core.ErrorCode(services.CodeOf(resolveErr)), Message: resolveErr.Error(), Cause: resolveErr}
		}

		return resolved, nil
	}
	var hostClock runner.Clock
	var fakeClock *testhost.Clock
	var processRunner runner.Runner
	var testControlPaths []string
	var testControlHandler http.Handler

	if options.testMode {
		fakeClock = testhost.NewClock()
		hostClock = fakeClock
		scripted, scriptErr := runner.NewScriptedFile(options.testScenario, fakeClock)

		if scriptErr != nil {
			return nil, scriptErr
		}

		processRunner = &splitRunner{
			own:    runner.NewLocalIn(pluginDir, childBaseEnv),
			other:  scripted,
			policy: execPolicy,
		}
		testControlPaths = []string{testhost.ControlPath, testhost.EventsControlPath}
		testControlHandler = testhost.ControlHandler(fakeClock)
	} else {
		processRunner = runner.NewLocalIn(pluginDir, childBaseEnv)
	}

	var storage *services.Storage
	var eventService services.EventsService
	var testEvents *testhost.Events

	if gateErr := declarations.Gate(services.ServiceStorage); gateErr == nil {
		storage, err = services.NewStorage(dataDir)
		if err != nil {
			return nil, err
		}
	}

	rciConfig := services.RCIConfig{SocketPath: rciSocketPath, PluginID: pluginID}
	var history services.HistoryService

	if options.testMode {
		rciConfig.UnsupportedMessage = "RCI is not available under the test host"
	}

	if gateErr := declarations.Gate(services.ServiceHistory); gateErr == nil {
		if options.testMode {
			if len(declarations.History) > 0 {
				history, err = testhost.NewHistory(pluginID, declarations.History, fakeClock.Now)
				if err != nil {
					return nil, fmt.Errorf("start test history: %w", err)
				}
			}
		} else if historySocketPath != "" {
			history = services.NewHistory(services.HistoryConfig{SocketPath: historySocketPath})
		}
	}

	if gateErr := declarations.Gate(services.ServiceEvents); gateErr == nil {
		if options.testMode {
			testEvents, err = testhost.NewEvents(pluginID, declarations.Capabilities, options.testScenario, fakeClock)
			if err != nil {
				return nil, fmt.Errorf("start test events: %w", err)
			}

			eventService = testEvents
			testControlHandler = testhost.ControlHandler(fakeClock, testEvents.ControlHandler())
		} else {
			eventService = services.NewEvents(services.EventsConfig{
				SocketPath:   eventsSocketPath,
				Capabilities: declarations.Capabilities,
			})
		}
	}

	built := &builtHost{
		pluginID:     pluginID,
		pluginDir:    pluginDir,
		dataDir:      dataDir,
		runtimeDir:   runtimeDir,
		declarations: declarations,
		storage:      storage,
		rci:          services.NewRCI(rciConfig),
		history:      history,
		events:       eventService,
	}
	processLimit := settings.processLimit

	if processLimit <= 0 {
		processLimit = core.DefaultProcessLimit
	}

	descriptorLimit := settings.descriptorLimit

	if descriptorLimit <= 0 {
		descriptorLimit = core.DefaultDescriptorLimit
	}

	limiter := core.NewLimiter(processLimit, descriptorLimit)
	built.config = core.Config{
		SocketPath:         socketPath,
		TestControlPaths:   testControlPaths,
		TestControlHandler: testControlHandler,
		PluginID:           pluginID,
		ProtocolVersion:    protocol,
		PluginDir:          pluginDir,
		Args:               append([]string(nil), options.scriptArgs...),
		LogWriter:          logWriter,
		ProcessRunner:      processRunner,
		ProcessResolve:     processResolve,
		Limiter:            limiter,
		PluginScope:        core.NewScope(),
		Clock:              hostClock,
		ReadShutdownReason: func() core.ShutdownReason {
			contents, readErr := os.ReadFile(shutdownReasonFile)

			if readErr != nil {
				return core.ShutdownReasonStop
			}

			reason := core.ShutdownReason(strings.TrimSpace(string(contents)))

			if !reason.Valid() {
				return core.ShutdownReasonStop
			}

			return reason
		},
		RemovalShutdownHookTimeout: settings.removalShutdownTimeout,
	}

	withRemote := func(local runner.Runner) runner.Runner {
		if settings.remote == nil || options.testMode {
			return local
		}

		return &splitRunner{own: local, other: settings.remote, policy: execPolicy}
	}

	built.config.ProcessRunner = withRemote(processRunner)

	if !nativeGuest {
		startLog, _ := lookup("MNDW_LUA_START_LOG")
		built.config.LogProcessStarts = startLog == "1"

		return built, nil
	}

	release, err := limiter.AcquireDescriptors(4)
	if err != nil {
		_ = built.rci.Close()

		return nil, fmt.Errorf("reserve host descriptors: %w", err)
	}

	built.releaseDescriptors = release
	built.processes = newTrackedRunner(processRunner)
	built.config.ProcessRunner = withRemote(built.processes)

	return built, nil
}

// release gives back what buildHost took, once the host has stopped.
func (built *builtHost) release() {
	_ = built.rci.Close()

	if built.history != nil {
		_ = built.history.Close()
	}

	if closer, ok := built.events.(interface{ Close() error }); ok {
		_ = closer.Close()
	}

	if built.releaseDescriptors != nil {
		built.releaseDescriptors()
	}
}

func newNativeGuestHost(options hostOptions, lookup func(string) (string, bool), logWriter io.Writer, settings hostSettings) (*nativeGuestHost, error) {
	if options.guestBinary == "" {
		return nil, errors.New("--guest is required for a native-guest host")
	}

	guestBinary, err := filepath.Abs(options.guestBinary)
	if err != nil {
		return nil, fmt.Errorf("resolve guest binary: %w", err)
	}

	built, err := buildHost(options, lookup, logWriter, settings)
	if err != nil {
		return nil, err
	}

	searchPath, _ := lookup("PATH")
	readyTimeout := settings.readyTimeout

	if readyTimeout <= 0 {
		readyTimeout = guest.DefaultReadyTimeout()
	}

	guestProcess := guest.New(guest.Config{
		Path:                   guestBinary,
		Args:                   append([]string(nil), options.scriptArgs...),
		PluginID:               built.pluginID,
		PluginDir:              built.pluginDir,
		DataDir:                built.dataDir,
		RuntimeDir:             built.runtimeDir,
		SearchPath:             searchPath,
		Storage:                built.storage,
		RCI:                    built.rci,
		History:                built.history,
		HistoryDeclared:        len(built.declarations.History) > 0,
		Events:                 built.events,
		GateService:            built.declarations.Gate,
		Capabilities:           built.declarations.Capabilities,
		Routes:                 built.declarations.Routes,
		LogWriter:              logWriter,
		ReadyTimeout:           readyTimeout,
		RemovalShutdownTimeout: settings.removalShutdownTimeout,
	})

	return &nativeGuestHost{built: built, guest: guestProcess}, nil
}

func (host *nativeGuestHost) run(ctx context.Context, shutdownDone chan struct{}) error {
	defer host.close()

	runContext, cancel := context.WithCancel(ctx)

	defer cancel()

	host.guest.SetFailureHandler(func(error) { cancel() })

	config := host.built.config
	config.ShutdownDone = shutdownDone
	shutdownResult := make(chan error, 1)
	config.ShutdownResult = shutdownResult
	runErr := core.Run(runContext, config, host.guest)
	shutdownErr := receiveShutdownResult(shutdownResult)
	_ = host.guest.Close()

	host.built.processes.KillLive()

	if guestErr := host.guest.Err(); guestErr != nil {
		if ctx.Err() != nil && errors.Is(guestErr, context.Canceled) {
			return nil
		}

		return guestErr
	}

	if errors.Is(shutdownErr, core.ErrShutdownTimeout) || host.guest.ShutdownTimedOut() {
		return core.ErrShutdownTimeout
	}

	if guestErr := host.guest.RemovalShutdownError(); guestErr != nil {
		return fmt.Errorf("native guest removal cleanup failed: %w", guestErr)
	}

	if ctx.Err() != nil && errors.Is(runErr, context.Canceled) {
		return nil
	}

	return runErr
}

func (host *nativeGuestHost) close() {
	host.closeOnce.Do(func() {
		_ = host.guest.Close()

		host.built.processes.KillLive()
		host.built.release()
	})
}
