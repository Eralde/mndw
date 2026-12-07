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
	"sync"
	"sync/atomic"
	"time"

	"mndwd/internal/pluginhost/control"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/guest"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginhost/shared"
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
	luaSet       bool
	testSet      bool
	manifestSet  bool
	execSet      bool
}

type hostSettings struct {
	readyTimeout    time.Duration
	processLimit    int
	descriptorLimit int
}

// builtHost is what both runtimes get from buildHost: the plugin's paths and declarations, its services and the
// core configuration. A native guest's host adds the process and the descriptors it holds.
type builtHost struct {
	pluginID           string
	pluginDir          string
	dataDir            string
	runtimeDir         string
	declarations       services.Declarations
	storage            *services.Storage
	rci                *services.RCI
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
		case "lua":
			options.luaSet = true
		case "test":
			options.testMode = true
			options.testSet = true
		case "manifest":
			options.manifestSet = true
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
// a native guest alike (options.guestBinary tells them apart). It takes no runner from outside and reads no
// MNDW_DEV_EXEC_SSH: the daemon's remote runner never reaches a host built here.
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

	if !options.testMode {
		rciSocketPath, _ = lookup("MNDW_RCI_SESSION_SOCKET")
	}

	declarationsValue, declarationsSet := lookup(services.DeclarationsEnv)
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
	var processRunner runner.Runner
	testControlPath := ""
	var testControlHandler http.Handler

	if options.testMode {
		fakeClock := testhost.NewClock()
		hostClock = fakeClock
		scripted, scriptErr := runner.NewScriptedFile(options.testScenario, fakeClock)

		if scriptErr != nil {
			return nil, scriptErr
		}

		processRunner = &testProcessRunner{
			local:    runner.NewLocalIn(pluginDir, childBaseEnv),
			scripted: scripted,
			policy:   execPolicy,
		}
		testControlPath = testhost.ControlPath
		testControlHandler = testhost.ControlHandler(fakeClock)
	} else {
		processRunner = runner.NewLocalIn(pluginDir, childBaseEnv)
	}

	var storage *services.Storage

	if err := declarations.Gate(services.ServiceStorage); err == nil {
		storage, err = services.NewStorage(dataDir)
		if err != nil {
			return nil, err
		}
	}

	rciConfig := services.RCIConfig{SocketPath: rciSocketPath, PluginID: pluginID}

	if options.testMode {
		rciConfig.UnsupportedMessage = "RCI is not available under the test host"
	}

	built := &builtHost{
		pluginID:     pluginID,
		pluginDir:    pluginDir,
		dataDir:      dataDir,
		runtimeDir:   runtimeDir,
		declarations: declarations,
		storage:      storage,
		rci:          services.NewRCI(rciConfig),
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
		TestControlPath:    testControlPath,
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
	}

	if !nativeGuest {
		startLog, _ := lookup("MNDW_LUA_START_LOG")
		built.config.LogProcessStarts = startLog == "1"

		return built, nil
	}

	release, err := limiter.AcquireDescriptors(4)
	if err != nil {
		built.rci.Close()

		return nil, fmt.Errorf("reserve host descriptors: %w", err)
	}

	built.releaseDescriptors = release
	built.processes = newTrackedRunner(processRunner)
	built.config.ProcessRunner = built.processes

	return built, nil
}

// release gives back what buildHost took, once the host has stopped.
func (built *builtHost) release() {
	built.rci.Close()

	if built.releaseDescriptors != nil {
		built.releaseDescriptors()
	}
}

func newNativeGuestHost(options hostOptions, lookup func(string) (string, bool), logs shared.TenantLogs, settings hostSettings) (*nativeGuestHost, error) {
	if options.guestBinary == "" {
		return nil, errors.New("--guest is required for a native-guest host")
	}

	guestBinary, err := filepath.Abs(options.guestBinary)
	if err != nil {
		return nil, fmt.Errorf("resolve guest binary: %w", err)
	}

	built, err := buildHost(options, lookup, logs.Host, settings)
	if err != nil {
		return nil, err
	}

	readyTimeout := settings.readyTimeout

	if readyTimeout <= 0 {
		readyTimeout = guest.DefaultReadyTimeout()
	}

	guestProcess := guest.New(guest.Config{
		Path:         guestBinary,
		Args:         append([]string(nil), options.scriptArgs...),
		PluginID:     built.pluginID,
		PluginDir:    built.pluginDir,
		DataDir:      built.dataDir,
		RuntimeDir:   built.runtimeDir,
		Storage:      built.storage,
		RCI:          built.rci,
		GateService:  built.declarations.Gate,
		HostClock:    options.testMode,
		Capabilities: built.declarations.Capabilities,
		Routes:       built.declarations.Routes,
		LogWriter:    logs.Guest,
		ReadyTimeout: readyTimeout,
	})

	return &nativeGuestHost{built: built, guest: guestProcess}, nil
}

func NewTenant(load control.Load, logs shared.TenantLogs) (shared.Tenant, error) {
	options, err := parseHostArguments(load.Args, logs.Host)
	if err != nil {
		return nil, fmt.Errorf("host arguments: %w", err)
	}

	for _, hostOnly := range []struct {
		present bool
		name    string
	}{{options.luaSet, "--lua"}, {options.testSet, "--test"}, {options.manifestSet, "--manifest"}, {options.execSet, "--exec"}} {
		if hostOnly.present {
			return nil, fmt.Errorf("%s is not available in a shared host", hostOnly.name)
		}
	}

	if options.guestBinary == "" {
		return nil, errors.New("--guest is required in a shared host")
	}

	lookup := func(name string) (string, bool) {
		value, ok := load.Env[name]

		return value, ok
	}
	host, err := newNativeGuestHost(options, lookup, logs, hostSettings{})
	if err != nil {
		return nil, err
	}

	return &tenant{host: host}, nil
}

func (host *nativeGuestHost) run(ctx context.Context, shutdownDone chan struct{}, binding core.Guest) error {
	defer host.close()

	if binding == nil {
		binding = host.guest
	}

	runContext, cancel := context.WithCancel(ctx)

	defer cancel()

	host.guest.SetFailureHandler(func(error) { cancel() })

	config := host.built.config
	config.ShutdownDone = shutdownDone
	runErr := core.Run(runContext, config, binding)
	_ = host.guest.Close()

	host.built.processes.KillLive()

	if guestErr := host.guest.Err(); guestErr != nil {
		if ctx.Err() != nil && errors.Is(guestErr, context.Canceled) {
			return nil
		}

		return guestErr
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

type tenant struct {
	host   *nativeGuestHost
	mu     sync.Mutex
	cancel context.CancelFunc
	killed atomic.Bool
}

type tenantBinding struct {
	*guest.Guest
	ctx    context.Context
	tenant *tenant
	loaded func(int)
}

func (binding *tenantBinding) Load(host *core.Host) error {
	if binding.ctx.Err() != nil || binding.tenant.killed.Load() {
		return context.Canceled
	}

	if err := binding.Guest.Load(host); err != nil {
		return err
	}

	if binding.ctx.Err() != nil || binding.tenant.killed.Load() {
		return context.Canceled
	}

	binding.loaded(binding.Guest.PID())

	return nil
}

func (tenant *tenant) Run(ctx context.Context, loaded func(int)) error {
	runContext, cancel := context.WithCancel(ctx)

	tenant.mu.Lock()

	tenant.cancel = cancel

	tenant.mu.Unlock()

	defer cancel()

	if tenant.killed.Load() {
		tenant.host.close()

		return nil
	}

	binding := &tenantBinding{Guest: tenant.host.guest, ctx: runContext, tenant: tenant, loaded: loaded}

	return tenant.host.run(runContext, nil, binding)
}

func (tenant *tenant) Kill() {
	tenant.killed.Store(true)
	tenant.host.built.processes.KillLive()
	tenant.host.guest.Kill()
	tenant.mu.Lock()

	cancel := tenant.cancel

	tenant.mu.Unlock()

	if cancel != nil {
		cancel()
	}
}

func (tenant *tenant) Exit() (int, string) {
	return guestExitStatus(tenant.host.guest.ProcessState())
}
