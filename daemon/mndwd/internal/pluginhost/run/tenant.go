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

type framedHost struct {
	guest              *guest.Guest
	rci                *services.RCI
	config             core.Config
	processes          *trackedRunner
	releaseDescriptors func()
	closeOnce          sync.Once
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

func newFramedHost(options hostOptions, lookup func(string) (string, bool), logs shared.TenantLogs, settings hostSettings) (*framedHost, error) {
	if lookup == nil {
		lookup = func(string) (string, bool) { return "", false }
	}

	if options.guestBinary == "" {
		return nil, errors.New("--guest is required for a framed host")
	}

	guestBinary, err := filepath.Abs(options.guestBinary)
	if err != nil {
		return nil, fmt.Errorf("resolve guest binary: %w", err)
	}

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
	var fakeClock *testhost.Clock
	var hostClock runner.Clock
	var processRunner runner.Runner
	testControlPath := ""
	var testControlHandler http.Handler

	if options.testMode {
		fakeClock = testhost.NewClock()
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

	rci := services.NewRCI(rciConfig)
	var releaseDescriptors func()
	closeOnError := func() {
		rci.Close()

		if releaseDescriptors != nil {
			releaseDescriptors()
		}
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
	releaseDescriptors, err = limiter.AcquireDescriptors(4)
	if err != nil {
		closeOnError()

		return nil, fmt.Errorf("reserve host descriptors: %w", err)
	}

	readyTimeout := settings.readyTimeout

	if readyTimeout <= 0 {
		readyTimeout = guest.DefaultReadyTimeout()
	}

	guestProcess := guest.New(guest.Config{
		Path:         guestBinary,
		Args:         append([]string(nil), options.scriptArgs...),
		PluginID:     pluginID,
		PluginDir:    pluginDir,
		DataDir:      dataDir,
		RuntimeDir:   runtimeDir,
		Storage:      storage,
		RCI:          rci,
		GateService:  declarations.Gate,
		HostClock:    options.testMode,
		Capabilities: declarations.Capabilities,
		Routes:       declarations.Routes,
		LogWriter:    logs.Guest,
		ReadyTimeout: readyTimeout,
	})
	tracked := newTrackedRunner(processRunner)

	return &framedHost{
		guest:              guestProcess,
		rci:                rci,
		processes:          tracked,
		releaseDescriptors: releaseDescriptors,
		config: core.Config{
			SocketPath:         socketPath,
			TestControlPath:    testControlPath,
			TestControlHandler: testControlHandler,
			PluginID:           pluginID,
			ProtocolVersion:    protocol,
			PluginDir:          pluginDir,
			Args:               append([]string(nil), options.scriptArgs...),
			LogWriter:          logs.Host,
			ProcessRunner:      tracked,
			ProcessResolve:     processResolve,
			Limiter:            limiter,
			Clock:              hostClock,
		},
	}, nil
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
	host, err := newFramedHost(options, lookup, logs, hostSettings{})
	if err != nil {
		return nil, err
	}

	return &tenant{host: host}, nil
}

func (host *framedHost) run(ctx context.Context, shutdownDone chan struct{}, binding core.Guest) error {
	defer host.close()

	if binding == nil {
		binding = host.guest
	}

	runContext, cancel := context.WithCancel(ctx)

	defer cancel()

	host.guest.SetFailureHandler(func(error) { cancel() })

	host.config.ShutdownDone = shutdownDone
	runErr := core.Run(runContext, host.config, binding)
	_ = host.guest.Close()

	host.processes.KillLive()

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

func (host *framedHost) close() {
	host.closeOnce.Do(func() {
		_ = host.guest.Close()

		host.processes.KillLive()
		host.rci.Close()

		if host.releaseDescriptors != nil {
			host.releaseDescriptors()
		}
	})
}

type tenant struct {
	host   *framedHost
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
	tenant.host.processes.KillLive()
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
