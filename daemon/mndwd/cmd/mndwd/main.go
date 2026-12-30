// Command mndwd is the mndw device daemon.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata"

	rci "mndw.local/rci"
	"mndwd/internal/authz"
	"mndwd/internal/backend"
	"mndwd/internal/deviceinfo"
	"mndwd/internal/devicemode"
	"mndwd/internal/deviceproxy"
	"mndwd/internal/diagnostics"
	"mndwd/internal/events"
	"mndwd/internal/frontend"
	"mndwd/internal/httpx"
	"mndwd/internal/initd"
	"mndwd/internal/listen"
	daemonlogging "mndwd/internal/logging"
	"mndwd/internal/manifest"
	"mndwd/internal/menu"
	"mndwd/internal/mgmt"
	"mndwd/internal/opkg"
	"mndwd/internal/palette"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginrepo"
	"mndwd/internal/pluginstorage"
	"mndwd/internal/registry"
	"mndwd/internal/selfupdate"
	"mndwd/internal/state"
	"mndwd/internal/telemetry"
	historyapi "mndwd/internal/telemetry/history/api"
)

// version is stamped at build time via -ldflags "-X main.version=<v>" and
// single-sourced from the root package.json.
var version = "dev"

const telemetryShutdownTimeout = 30 * time.Second
const daemonBackendShutdownMargin = time.Second

var deviceProxyPrefixes = []string{"/rci", "/ci", "/auth"}

func main() {
	if handled, exitCode := dispatchBackend(os.Args[1:], backendDispatchEntries, os.Stderr, setBackendProcessName); handled {
		os.Exit(exitCode)
	}

	cfg, showVersion, err := parseFlags(os.Args[1:])
	if errors.Is(err, flag.ErrHelp) {
		return
	}

	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}

	if showVersion {
		fmt.Println("mndwd", version)

		return
	}

	if cfg.PrintPluginPackages {
		if err := printPluginPackages(cfg, os.Stdout, os.Stderr); err != nil {
			fmt.Fprintln(os.Stderr, "mndwd:", err)
			os.Exit(1)
		}

		return
	}

	if cfg.PrintRemovalScripts {
		if err := printRemovalScripts(cfg, os.Stdout); err != nil {
			fmt.Fprintln(os.Stderr, "mndwd:", err)
			os.Exit(1)
		}

		return
	}

	if cfg.RunRemovalScripts {
		// A closed terminal or Ctrl+C ends the script that is running, the way a canceled delete does.
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
		err := runRemovalScripts(ctx, cfg, backend.RemoveCommandConfig{}, os.Stdout, os.Stderr)

		stop()

		if errors.Is(err, errRemovalInterrupted) {
			fmt.Fprintln(os.Stderr, "mndwd:", err)
			os.Exit(130)
		}

		// mndw-cleanup tells the person what to do, so this ends without a line of its own.
		if errors.Is(err, errDataDirBusy) {
			os.Exit(exitDataDirBusy)
		}

		if err != nil {
			fmt.Fprintln(os.Stderr, "mndwd:", err)
			os.Exit(1)
		}

		return
	}

	if err := run(cfg); err != nil {
		fmt.Fprintln(os.Stderr, "mndwd:", err)
		os.Exit(1)
	}
}

func run(cfg Config) (err error) {
	level, _ := parseLevel(cfg.LogLevel)
	var fileLog *daemonlogging.RotatingFile
	var writer io.Writer = os.Stdout

	if cfg.LogFile != "" {
		openedLog, logErr := daemonlogging.OpenRotatingFile(cfg.LogFile, daemonlogging.DefaultLogFileLimit)
		fileLog = openedLog
		writer = fileLog

		if logErr != nil {
			fmt.Fprintln(os.Stderr, "mndwd: log file unavailable; writes will resume when it is writable")
		}
	}

	baseHandler := slog.NewTextHandler(writer, &slog.HandlerOptions{Level: level})
	repeatHandler := daemonlogging.NewRepeatHandler(baseHandler, daemonlogging.RepeatHandlerConfig{})

	logger := slog.New(repeatHandler)

	defer func() {
		if closeErr := repeatHandler.Close(); closeErr != nil {
			err = errors.Join(err, fmt.Errorf("flush logs: %w", closeErr))
		}

		if fileLog != nil {
			if closeErr := fileLog.Close(); closeErr != nil {
				err = errors.Join(err, fmt.Errorf("close log file: %w", closeErr))
			}
		}
	}()

	if cfg.Dev {
		logger.Warn("running in --dev mode: ALL session auth is bypassed — never use on a real device")
	}

	if cfg.CSP != "" && cfg.CSP != "enforce" {
		logger.Warn("the content security policy does not block scripts", "mode", cfg.CSP)
	}

	// Every writer of state.json holds this for its whole life, so a second daemon, or mndw-cleanup running the
	// removal scripts, cannot write the file at the same time.
	unlockDataDir, err := lockForServing(cfg.DataDir, logger)
	if err != nil {
		return fmt.Errorf("open state: %w", err)
	}

	defer unlockDataDir()

	store, err := state.Open(cfg.StateFile(), logger)
	if err != nil {
		return fmt.Errorf("open state: %w", err)
	}

	paletteStore, err := palette.Open(cfg.PaletteFile(), logger)
	if err != nil {
		return fmt.Errorf("open palette store: %w", err)
	}

	verifier := authz.New(cfg.DeviceURL, cfg.Dev, logger, authz.Options{})
	// The lifetime context is created before management wiring so service actions can
	// survive request cancellation but still stop when the daemon shuts down.
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)

	defer stop()

	c, err := assemble(cfg, store, paletteStore, verifier, logger, ctx)
	if err != nil {
		return err
	}

	// On the signal path serveWithDrain closes the components itself under the shared deadline it starts at
	// TERM. A serve failure or a startup failure before the signal has no init-script kill pressure, so the
	// deferred close runs those stages with their own full limits.
	closed := false

	defer func() {
		if closed {
			return
		}

		// No signal was involved, so every close path follows the same rule: the daemon-wide budget.
		shutdownCtx, cancel := context.WithTimeout(context.Background(), defaultShutdownBudget)

		closeErr := c.Close(shutdownCtx)

		cancel()

		if closeErr != nil {
			logger.Error("shutdown failed", "error", closeErr)

			if err == nil {
				err = closeErr
			}
		}
	}()

	var listener net.Listener

	if cfg.FrontDoorMode() {
		selection, selectErr := listen.Select(listen.Config{
			BindAddr:      cfg.FrontendListen,
			PersistPath:   filepath.Join(cfg.DataDir, "frontend-port"),
			SeedPath:      filepath.Join(cfg.DataDir, "lighttpd-port"),
			DefaultPort:   listen.DefaultPort,
			FallbackPorts: listen.DefaultFallbackPorts,
			RetryAttempts: 5,
			RetryDelay:    300 * time.Millisecond,
		})

		if selectErr != nil {
			return selectErr
		}

		listener = selection.Listener

		if selection.UsedFallback {
			logger.Warn("front door port busy, using fallback", "preferred", selection.PreferredPort, "port", selection.Port)
		}

		logger.Info("mndwd front door", "url", fmt.Sprintf("http://<device-ip>:%d/", selection.Port), "port", selection.Port)
	}

	if startErr := c.start(ctx); startErr != nil {
		return startErr
	}

	if c.telemetry != nil {
		go func() {
			if startErr := c.telemetry.StartWithRetry(ctx); startErr != nil && !errors.Is(startErr, context.Canceled) {
				logger.Error("telemetry startup stopped", "error", startErr)
			}
		}()
	}

	srv := &http.Server{
		Handler:           c.handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       defaultHTTPIdleTimeout,
	}

	if listener != nil {
		srv.Addr = listener.Addr().String()
	} else {
		srv.Addr = cfg.Listen
	}

	err = serveWithDrain(ctx, srv, listener, logger, func() {
		c.events.Stop("shutdown")
	}, defaultHTTPDrainTimeout, func(shutdownCtx context.Context) error {
		closed = true

		return c.Close(shutdownCtx)
	})

	return err
}

// components is the fully-wired daemon. Close releases everything assemble
// started, newest first.
type components struct {
	handler           http.Handler
	reg               *registry.Registry
	runtime           *backend.Runtime
	gateway           *backend.Gateway
	telemetry         *telemetry.Capability
	events            *eventLifecycle
	eventSockets      *pluginEventSockets
	clientLinks       *clientLinksAssembly
	reconcileBackends func(context.Context)
	recoverUpdates    func()
	cleanup           cleanupStack
}

// start reconciles the backends and starts the event stream, once, after the
// listener is selected and before it serves. Dependency installation is an
// explicit management operation. Startup only reconciles already-approved
// service manifests; it never runs opkg retries or executes plugin commands
// before the listener is available.
func (c *components) start(ctx context.Context) error {
	if c.recoverUpdates != nil {
		c.recoverUpdates()
	}

	// Sockets must exist before a session producer can wake backend reconciliation.
	c.eventSockets.ReconcileEventSockets()

	// Startup facts precede session and storage producers, which in turn precede the explicit backend reconciliation.
	if err := c.events.Start(ctx); err != nil {
		return err
	}

	c.reconcileBackends(ctx)
	c.clientLinks.start(ctx)

	return nil
}

// Close closes the event sockets (their subscribers get close code 1001), then stops events, client links, telemetry,
// the persistent RCI session, the backend runtime and, last, the history, in that order, each bounded by ctx (on a
// signal shutdown that is the daemon-wide deadline started at TERM). Only the runtime's shutdown error
// is returned; the others are logged by their closers.
func (c *components) Close(ctx context.Context) error {
	return c.cleanup.closeAll(ctx)
}

// historyShutdownReserve is what the history keeps of the shared shutdown deadline: it closes after the backends, so
// that what they write in their shutdown hook is stored, and waits up to 5 s for the clock anchor.
const historyShutdownReserve = 5 * time.Second

// backendShutdownContext bounds the backend stage by its own timeout, or by the shared shutdown deadline minus the
// history's reserve, whichever comes first, so the history keeps time to store what the backends write at their stop.
func backendShutdownContext(shutdownCtx context.Context, own time.Duration) (context.Context, context.CancelFunc) {
	if deadline, ok := shutdownCtx.Deadline(); ok {
		return context.WithDeadline(shutdownCtx, telemetryCloseDeadline(time.Now(), deadline, own, historyShutdownReserve))
	}

	return context.WithTimeout(shutdownCtx, own)
}

// telemetryCloseDeadline returns the deadline of the telemetry close: its own cap, or the shared shutdown
// deadline minus the backend's reserve, whichever comes first. The reserve guarantees the backend stage keeps
// its graceful-stop window even when the telemetry close is stuck.
func telemetryCloseDeadline(now, sharedDeadline time.Time, ownCap, backendReserve time.Duration) time.Time {
	own := now.Add(ownCap)
	reserved := sharedDeadline.Add(-backendReserve)

	if reserved.Before(own) {
		return reserved
	}

	return own
}

// telemetryCloseContext bounds the telemetry close by telemetryCloseDeadline when the shared context carries
// the daemon-wide deadline, and by the close's own cap otherwise.
func telemetryCloseContext(shutdownCtx context.Context, backendReserve time.Duration) (context.Context, context.CancelFunc) {
	if deadline, ok := shutdownCtx.Deadline(); ok {
		return context.WithDeadline(shutdownCtx, telemetryCloseDeadline(time.Now(), deadline, telemetryShutdownTimeout, backendReserve))
	}

	return context.WithTimeout(shutdownCtx, telemetryShutdownTimeout)
}

// closeTelemetry stops the telemetry pipeline within the shared shutdown
// deadline, shortened to keep the backend's reserve. Failures are logged, not
// returned, so a stuck flush never changes the daemon's exit status.
func closeTelemetry(capability *telemetry.Capability, logger *slog.Logger, shutdownCtx context.Context, backendReserve time.Duration) {
	if capability == nil {
		return
	}

	closeCtx, cancel := telemetryCloseContext(shutdownCtx, backendReserve)

	defer cancel()

	if err := capability.Close(closeCtx); err != nil {
		logger.Error("telemetry shutdown failed", "error", err)
	}
}

// daemonCore is the set of long-lived collaborators every route group shares.
type daemonCore struct {
	cfg             Config
	store           *state.Store
	reg             *registry.Registry
	runtime         *backend.Runtime
	activationGates *backend.ActivationGateRegistry
	// deviceFacts says whether the device can be an MWS controller (router mode and the mws firmware component).
	deviceFacts *devicemode.Store
	verifier    *authz.Verifier
	logger      *slog.Logger
	// lifetime is the daemon lifetime: canceled only at shutdown, never a request context.
	lifetime context.Context
}

// mgmtServices are the management-only collaborators registerMgmt needs on top
// of daemonCore.
type mgmtServices struct {
	opkg                 opkg.Manager
	selfUpdate           *selfupdate.Service
	service              initd.Manager
	capabilityController mgmt.PersistentRCICapabilityController
	telemetryController  mgmt.TelemetryController
	telemetrySession     mgmt.TelemetrySession
	deviceFacts          mgmt.DeviceFactsLearner
	events               *events.InternalPublisher
	eventSockets         mgmt.EventSocketReconciler
	repository           mgmt.RepositoryService
	history              *historyapi.Service
	pluginStorage        mgmt.PluginStorage
}

type accessAssembly struct {
	session     rciSessionAssembly
	telemetry   telemetryAssembly
	history     historyAssembly
	clientLinks *clientLinksAssembly
}

// assemble builds the fully-wired daemon. When startup fails it unwinds
// everything already built (newest first) before returning the error, so the
// caller never owns a half-started daemon. Kept separate from run so the
// integration tests drive the exact same wiring over httptest.
func assemble(cfg Config, store *state.Store, paletteStore *palette.Store, verifier *authz.Verifier, logger *slog.Logger, lifetime context.Context) (*components, error) {
	c, err := buildComponents(cfg, store, paletteStore, verifier, logger, lifetime)
	if err != nil {
		if closeErr := c.Close(context.Background()); closeErr != nil {
			logger.Error("cleanup after failed startup", "error", closeErr)
		}

		return nil, err
	}

	return c, nil
}

// resolveHostExecutable names the program that runs `backend host`: this daemon. The backend package has no
// default for it, so a plugin with a runtime never starts a test binary as its host.
func resolveHostExecutable(executable func() (string, error)) (string, error) {
	path, err := executable()
	if err != nil {
		return "", fmt.Errorf("find the host executable (the daemon's own path): %w", err)
	}

	if path == "" {
		return "", errors.New("find the host executable (the daemon's own path): the path is empty")
	}

	return path, nil
}

func daemonBackendShutdownTimeout(cfg Config) time.Duration {
	return cfg.ServiceStopTimeout + 2*cfg.FinalReapTimeout + daemonBackendShutdownMargin
}

func daemonBackendRuntimeConfig(
	cfg Config,
	getenv func(string) string,
	hostExecutable string,
	activationGates *backend.ActivationGateRegistry,
	logger *slog.Logger,
	lifetime context.Context,
) backend.RuntimeConfig {
	devExecSSH := ""
	childPath := ""

	if cfg.Dev {
		// The remote runner of `mndw dev --ssh`. Read only under --dev, so a device's daemon never passes it on.
		devExecSSH = getenv(services.DevExecSSHEnv)
		// Under --dev the plugin's children run on the developer's computer, which has no Entware: they keep the
		// developer's PATH. A device's daemon leaves it empty, and every plugin child gets Entware's directories only.
		childPath = getenv("PATH")
	}

	return backend.RuntimeConfig{
		DevExecSSH:      devExecSSH,
		ChildPath:       childPath,
		RuntimeRoot:     cfg.PluginRuntimeRoot,
		PluginDataRoot:  filepath.Join(cfg.DataDir, "plugin-data"),
		ActivationGates: activationGates,
		HostExecutable:  hostExecutable,
		HostGOMAXPROCS:  cfg.HostGOMAXPROCS,
		// A soft memory limit for measurements; unset by default and in no user document.
		HostMemoryLimit: getenv("MNDWD_HOST_GOMEMLIMIT"),
		Limits: backend.Limits{
			MaxConcurrentExecTotal:     cfg.MaxConcurrentExecTotal,
			MaxConcurrentExecPerPlugin: cfg.MaxConcurrentExecPerPlugin,
			MaxSupervisedServices:      cfg.MaxSupervisedServices,
		},
		Exec: backendExecConfig(cfg, logger),
		Supervisor: backend.SupervisorConfig{
			ReadinessTimeout:          cfg.ServiceHTTPTimeout,
			StopTimeout:               cfg.ServiceStopTimeout,
			FinalReapTimeout:          cfg.FinalReapTimeout,
			AllowSymlinkedBuiltinRoot: cfg.Dev,
			Logger:                    logger,
			LifetimeCtx:               lifetime,
		},
	}
}

// hostExecutable is os.Executable. A test replaces it to exercise a startup failure before any subsystem is built.
var hostExecutable = os.Executable

// buildComponents constructs every subsystem and mounts the route tree. It
// always returns non-nil components holding every closer registered so far,
// even with a startup error, so the caller decides whether to unwind them.
func buildComponents(cfg Config, store *state.Store, paletteStore *palette.Store, verifier *authz.Verifier, logger *slog.Logger, lifetime context.Context) (*components, error) {
	cfg = cfg.withDefaults()

	repositoryKeys, err := parseRepositoryKeyList(cfg.RepositoryKeys)
	if err != nil {
		return &components{}, fmt.Errorf("repository keys: %w", err)
	}

	activeRepository, _ := mgmt.ResolveRepository(store.Snapshot().Settings.Repository,
		pluginrepo.Repo{URL: cfg.RepositoryURL, Keys: repositoryKeys})

	var repository mgmt.RepositoryService
	openedRepository, err := pluginrepo.New(pluginrepo.Config{
		Dir: filepath.Join(cfg.DataDir, "repository"), RootsFile: cfg.RepositoryCAFile, ActiveRepo: activeRepository,
	})
	if err != nil {
		logger.Warn("plugin repository store unavailable", "error", err)
	} else {
		repository = openedRepository
	}

	// First, before anything is built that would need a cleanup.
	hostExecutablePath, err := resolveHostExecutable(hostExecutable)
	if err != nil {
		return &components{}, err
	}

	menuStore, err := menu.OpenWithIcons(cfg.MenuFile(), cfg.MenuIconsFile(), logger)
	if err != nil {
		return &components{}, fmt.Errorf("open menu store: %w", err)
	}

	eventBus := events.NewBus()
	normalizer := events.NewNormalizer(time.Now, nil)
	internalPublisher := events.NewInternalPublisher(eventBus, normalizer)
	ingestPublisher := events.NewDeduplicatingPublisher(eventBus, events.NewDeduplicator(time.Now))
	reg := registry.NewWithLogger(store, cfg.UserPluginsDir, cfg.BuiltinPluginsDir, logger)
	pluginStorageStore, err := pluginstorage.Open(cfg.PluginStorageDir(), func(name string) bool {
		plugin, ok := reg.Resolve(name)

		return ok && !plugin.RemovalPending
	}, logger)
	if err != nil {
		return &components{}, fmt.Errorf("open plugin shared storage: %w", err)
	}

	opkgPaths := opkg.Paths{
		StateDir:   cfg.SelfUpdateStateDir,
		PendingDir: filepath.Join(cfg.SelfUpdateStateDir, "pending"),
		LockPath:   filepath.Join(cfg.SelfUpdateStateDir, "self-update.lock"),
	}
	var opkgMgr opkg.SelfUpdateManager

	if cfg.Opkg == "stub" {
		opkgMgr = opkg.NewStub(logger)
	} else {
		opkgMgr = opkg.NewExecWithPaths(logger, opkgPaths)
	}

	selfUpdateService := selfupdate.New(selfupdate.Config{
		StateDir:       cfg.SelfUpdateStateDir,
		PackagedHelper: cfg.SelfUpdateHelper,
		RunningVersion: version,
		Logger:         logger,
	}, opkgMgr)
	serviceMgr := initd.New(cfg.Service, logger)
	activationGates := backend.NewActivationGateRegistry()
	deviceFacts := newDeviceFacts(cfg, logger, activationGates, lifetime)
	runtimeConfig := daemonBackendRuntimeConfig(cfg, os.Getenv, hostExecutablePath, activationGates, logger, lifetime)
	backendEvents := newBackendLifecyclePublisher(internalPublisher, reg)
	runtimeConfig.OnLifecycle = func(event backend.LifecycleEvent) {
		backendEvents.Publish(event)
	}
	runtime := backend.NewRuntime(runtimeConfig)

	var cleanup cleanupStack

	eventSockets := newPluginEventSockets(reg, cfg.PluginRuntimeRoot, eventBus, logger)

	mux := http.NewServeMux()
	intake := httpx.NewBodyIntake(httpx.DefaultBodyIntakeLimit)
	core := daemonCore{
		cfg:             cfg,
		store:           store,
		reg:             reg,
		runtime:         runtime,
		activationGates: activationGates,
		deviceFacts:     deviceFacts,
		verifier:        verifier,
		logger:          logger,
		lifetime:        lifetime,
	}

	reconcileOnDeviceFacts(core)

	hookLimit := func(*http.Request) httpx.BodyLimit {
		return httpx.BodyLimit{MaxBytes: events.MaxEventPayloadBytes * 4, Timeout: httpx.JSONBodyTimeout, TooLargeCode: httpx.CodeBodyTooLarge}
	}

	mux.Handle("POST /_internal/hook", intake.Middleware(logger, hookLimit, events.NewHookHandler(ingestPublisher, normalizer)))

	eventSessions := events.NewSessions()

	mux.Handle("GET /ws/events", verifier.Middleware(rejectWebSocketBody(logger, events.NewWebSocketHandler(eventBus, backend.ValidWebSocketOrigin, events.WithSessions(eventSessions, authz.SessionKey), events.WithSessionCheck(events.SessionCheckInterval, func(request *http.Request) bool { return verifier.Verdict(request) == authz.VerdictRefused })))))

	access := registerAccess(mux, core, intake, internalPublisher)
	var eventRCIClient *rci.Client
	var eventClientErr error

	if access.session.service != nil {
		eventRCIClient, eventClientErr = newControllerRCIClient(access.session.service.Do)
	}

	// History is registered first, so it closes last: a backend writes its last samples in its shutdown hook, and the
	// history socket must still answer while the runtime stops the backends. Telemetry feeds history and closes before it.
	cleanup.push("history", func(context.Context) error {
		return access.history.Close()
	})
	cleanup.push("backend runtime", func(ctx context.Context) error {
		shutdownCtx, cancel := backendShutdownContext(ctx, daemonBackendShutdownTimeout(cfg))

		defer cancel()

		return runtime.Shutdown(shutdownCtx)
	})
	cleanup.push("persistent RCI session", func(context.Context) error {
		access.session.close()

		return nil
	})
	cleanup.push("telemetry", func(ctx context.Context) error {
		closeTelemetry(access.telemetry.capability, logger, ctx, daemonBackendShutdownTimeout(cfg))

		return nil
	})

	cleanup.push("client links", access.clientLinks.close)

	mgmtMux, recoverUpdates := registerMgmt(mux, core, intake, mgmtServices{
		opkg:                 opkgMgr,
		selfUpdate:           selfUpdateService,
		service:              serviceMgr,
		capabilityController: access.session.capabilityController,
		telemetryController:  access.telemetry.controller,
		telemetrySession:     adaptTelemetrySession(access.session.service),
		deviceFacts:          sessionDeviceFacts(access.session.service),
		events:               internalPublisher,
		eventSockets:         eventSockets,
		repository:           repository,
		history:              access.history.service,
		pluginStorage:        pluginStorageStore,
	})
	deviceFetcher, deviceInfoErr := deviceinfo.NewHTTPFetcher(cfg.DeviceURL, logger, deviceinfo.FetcherOptions{})

	if deviceInfoErr == nil {
		deviceinfo.NewHandler(deviceinfo.NewStore(deviceFetcher, deviceinfo.StoreOptions{}), logger).RegisterProtected(mgmtMux)
	}

	registerPalette(mux, mgmtMux, paletteStore, logger)
	registerMenu(mgmtMux, menuStore, logger)
	registerPluginStorage(mgmtMux, pluginStorageStore, logger)

	gateway := registerPlugins(mux, core, intake)
	frontDoorErr := registerFrontDoor(mux, cfg, logger, verifier, eventSessions, reg)

	var routed http.Handler = mux

	if cfg.FrontDoorMode() {
		routed = frontend.TraversalGuard(mux)
	}

	eventLife := &eventLifecycle{
		bus:                eventBus,
		normalizer:         normalizer,
		internal:           internalPublisher,
		ingest:             ingestPublisher,
		selfUpdate:         selfUpdateService,
		selfUpdateStateDir: cfg.SelfUpdateStateDir,
		dataDir:            cfg.DataDir,
		rciClient:          eventRCIClient,
		session:            access.session.service,
		logger:             logger,
		startSession:       access.session.start,
		requestEnumeration: access.session.requestEnumeration,
		snapshotMembers:    access.session.snapshotMembers,
	}

	cleanup.push("events", func(context.Context) error {
		eventLife.Close()

		return nil
	})
	// Closed first: subscribers get close code 1001 while the bus and the backend runtime are still up.
	cleanup.push("event sockets", func(context.Context) error {
		eventSockets.Close()

		return nil
	})

	startupErr := errors.Join(access.session.err, access.telemetry.err, eventClientErr, frontDoorErr, deviceInfoErr)

	return &components{
		handler: httpx.ArmBodyDeadline(
			httpx.ContentSecurityPolicyHandler(httpx.NoCORSHandler(httpx.LogMiddleware(logger, routed)), cfg.CSP),
			httpx.JSONBodyTimeout,
		),
		reg:          reg,
		runtime:      runtime,
		gateway:      gateway,
		telemetry:    access.telemetry.capability,
		events:       eventLife,
		eventSockets: eventSockets,
		clientLinks:  access.clientLinks,
		reconcileBackends: func(ctx context.Context) {
			reconcileBackendList(ctx, runtime, reg)
		},
		recoverUpdates: recoverUpdates,
		cleanup:        cleanup,
	}, startupErr
}

func backendExecConfig(cfg Config, logger *slog.Logger) backend.ExecRunnerConfig {
	return backend.ExecRunnerConfig{
		Timeout:        cfg.ExecTimeout,
		MaxBodyBytes:   cfg.MaxRequestBytes,
		MaxOutputBytes: cfg.MaxOutputBytes,
		Logger:         logger,
		Dev:            cfg.Dev,
	}
}

func registerFrontDoor(mux *http.ServeMux, cfg Config, logger *slog.Logger, verifier *authz.Verifier, eventSessions *events.Sessions, reg *registry.Registry) error {
	if !cfg.FrontDoorMode() {
		return nil
	}

	proxy, err := deviceproxy.New(cfg.DeviceURL, logger)
	if err != nil {
		return fmt.Errorf("device proxy: %w", err)
	}

	proxyIntake := httpx.NewBodyIntake(httpx.DefaultBodyIntakeLimit)

	registerDeviceProxyRoutes(logger, mux, endSessionOnLogout(proxy, verifier, eventSessions), proxyIntake, httpx.JSONBodyTimeout)

	apiReserved := http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		http.NotFound(writer, request)
	})

	for _, prefix := range []string{"/api", "/ws"} {
		mux.Handle(prefix, apiReserved)
		mux.Handle(prefix+"/", apiReserved)
	}

	handler, err := frontend.NewWithCSP(cfg.FrontendDir, cfg.UserPluginsDir, cfg.CSP, func(name string) bool {
		plugin, exists := reg.Resolve(name)

		return exists && plugin.BackendServable() == nil
	})
	if err != nil {
		return fmt.Errorf("frontend handler: %w", err)
	}

	handler.Register(mux, verifier.Middleware)

	return nil
}

func registerDeviceProxyRoutes(logger *slog.Logger, mux *http.ServeMux, proxy http.Handler, intake *httpx.BodyIntake, timeout time.Duration) {
	proxyHandler := intake.Middleware(logger, func(request *http.Request) httpx.BodyLimit {
		return deviceProxyBodyLimit(request, timeout)
	}, proxy)

	for _, prefix := range deviceProxyPrefixes {
		mux.Handle(prefix, proxyHandler)
		mux.Handle(prefix+"/", proxyHandler)
	}
}

func deviceProxyBodyLimit(request *http.Request, timeout time.Duration) httpx.BodyLimit {
	maxBytes := int64(1 << 20)

	for _, prefix := range []string{"/auth", "/ci"} {
		if request.URL.Path == prefix || strings.HasPrefix(request.URL.Path, prefix+"/") {
			maxBytes = 16 << 10

			break
		}
	}

	return httpx.BodyLimit{MaxBytes: maxBytes, Timeout: timeout, TooLargeCode: httpx.CodeBodyTooLarge}
}

func rejectWebSocketBody(logger *slog.Logger, next http.Handler) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.ContentLength != 0 {
			writer.Header().Set("Connection", "close")
			httpx.WriteError(writer, logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "websocket requests must not have a body"))

			return
		}

		next.ServeHTTP(writer, request)
	})
}

// registerMgmt mounts the session-gated management surface and returns its mux so
// other session-gated routes (e.g. protected palette) can share the gate.
func registerMgmt(mux *http.ServeMux, core daemonCore, intake *httpx.BodyIntake, services mgmtServices) (*http.ServeMux, func()) {
	repositoryKeys, _ := parseRepositoryKeyList(core.cfg.RepositoryKeys)
	mgmtHandler := mgmt.New(mgmt.Config{
		StagingDir:                        core.cfg.StagingDir(),
		UserPluginsDir:                    core.cfg.UserPluginsDir,
		MaxUploadBytes:                    maxUploadBytes,
		Runtime:                           core.runtime,
		PluginSource:                      core.reg,
		Store:                             core.store,
		OpkgManager:                       services.opkg,
		ServiceManager:                    services.service,
		Logger:                            core.logger,
		PersistentRCICapabilityController: services.capabilityController,
		ActivationGates:                   core.activationGates,
		ServiceActionRoot:                 core.lifetime,
		SelfUpdate:                        services.selfUpdate,
		TelemetryController:               services.telemetryController,
		TelemetrySession:                  services.telemetrySession,
		History:                           services.history,
		DeviceFacts:                       services.deviceFacts,
		EventPublisher:                    services.events,
		EventSockets:                      services.eventSockets,
		RepositoryService:                 services.repository,
		PluginStorage:                     services.pluginStorage,
		DefaultRepository:                 pluginrepo.Repo{URL: core.cfg.RepositoryURL, Keys: repositoryKeys},
		DaemonVersion:                     version,
	})

	mgmtMux := http.NewServeMux()

	mgmtHandler.Register(mgmtMux)
	mux.Handle("/api/mgmt/", core.verifier.Middleware(intake.Middleware(core.logger, mgmt.BodyLimitForRequest(maxUploadBytes), mgmtMux)))

	return mgmtMux, mgmtHandler.RecoverPendingUpdates
}

// registerAccess mounts the consent/diagnostics surface and assembles the
// persistent RCI session and telemetry subsystems.
func registerAccess(
	mux *http.ServeMux,
	core daemonCore,
	intake *httpx.BodyIntake,
	publisher *events.InternalPublisher,
) accessAssembly {
	accessMux := http.NewServeMux()

	diagnostics.New(diagnostics.Config{
		LogFile:      core.cfg.DiagnosticsLogFile,
		CrashLogFile: core.cfg.DiagnosticsCrashLogFile,
		Plugins:      func() []diagnostics.Plugin { return diagnosticsPlugins(core.reg, core.runtime) },
	}).Register(accessMux)

	session := assembleRCISession(core, accessMux, reconcileBackends(core), true)
	history := assembleHistory(core, accessMux)
	telemetry := assembleTelemetry(core, accessMux, session, telemetry.NewCapability, history.publishView)
	clientLinks := assembleClientLinks(core, accessMux, session, publisher)

	// Keep the route mounted in dev so the host exercises the same consent contract;
	// the verifier still bypasses only session validation when core.cfg.Dev is true.
	accessLimit := func(*http.Request) httpx.BodyLimit {
		return httpx.BodyLimit{MaxBytes: httpx.MaxJSONBodyBytes, Timeout: httpx.JSONBodyTimeout, TooLargeCode: httpx.CodeBodyTooLarge}
	}

	mux.Handle("/api/mndw/", core.verifier.Middleware(intake.Middleware(core.logger, accessLimit, accessMux)))

	return accessAssembly{session: session, telemetry: telemetry, history: history, clientLinks: clientLinks}
}

// registerPalette mounts the public palette route and its session-gated counterpart.
func registerPalette(mux *http.ServeMux, mgmtMux *http.ServeMux, paletteStore *palette.Store, logger *slog.Logger) {
	paletteHandler := palette.NewHandler(paletteStore, logger)

	paletteHandler.RegisterPublic(mux)
	paletteHandler.RegisterProtected(mgmtMux)
}

// registerMenu mounts the session-gated menu and icon library routes.
func registerMenu(mgmtMux *http.ServeMux, menuStore *menu.Store, logger *slog.Logger) {
	menu.NewHandler(menuStore, logger).RegisterProtected(mgmtMux)
}

// registerPluginStorage mounts shared plugin data on the authenticated management mux.
func registerPluginStorage(mgmtMux *http.ServeMux, store *pluginstorage.Store, logger *slog.Logger) {
	pluginstorage.NewHandler(store, logger).RegisterProtected(mgmtMux)
}

// registerPlugins mounts the single manifest backend gateway.
func registerPlugins(mux *http.ServeMux, core daemonCore, intake *httpx.BodyIntake) *backend.Gateway {
	gateway := backend.NewGateway(backend.GatewayConfig{
		BodyIntake:                intake,
		MaxRequestBytes:           core.cfg.MaxRequestBytes,
		ServiceHTTPTimeout:        core.cfg.ServiceHTTPTimeout,
		AllowSymlinkedBuiltinRoot: core.cfg.Dev,
		ActivationGates:           core.activationGates,
	}, core.reg, core.verifier, core.runtime, core.logger)

	gateway.Register(mux)

	return gateway
}

func diagnosticsPlugins(reg *registry.Registry, runtime *backend.Runtime) []diagnostics.Plugin {
	plugins := make([]diagnostics.Plugin, 0)

	for _, plugin := range reg.AllBackendPlugins() {
		if plugin.Manifest == nil || plugin.Manifest.Backend.Kind != manifest.BackendKindService {
			continue
		}

		pluginID := plugin.Name
		entry := diagnostics.Plugin{ID: pluginID}

		if runtime != nil {
			entry.Supervisor = func() diagnostics.SupervisorDiagnostics {
				status := runtime.Status(pluginID)

				return diagnostics.SupervisorDiagnostics{
					State:               string(status.State),
					RestartCount:        status.RestartCount,
					ConsecutiveFailures: status.ConsecutiveFailures,
					LastExit:            status.LastExit,
					LastError:           status.LastError,
					RecentStderr:        status.RecentStderr,
				}
			}
			entry.Live = func(ctx context.Context) ([]byte, error) {
				return runtime.LiveDiagnostics(ctx, pluginID)
			}
		}

		plugins = append(plugins, entry)
	}

	sort.Slice(plugins, func(left, right int) bool { return plugins[left].ID < plugins[right].ID })

	return plugins
}

// serveWithDrain serves until the lifetime context ends, then drains HTTP and runs the remaining shutdown
// stages through closeComponents. On the signal path it starts the one daemon-wide shutdown deadline, uses it
// to bound the drain, and hands the same deadline to closeComponents, so every later stage takes what is left
// of the budget instead of its own full limit. A serve failure returns without closing; the caller closes with
// the ordinary per-stage limits.
func serveWithDrain(
	ctx context.Context,
	srv *http.Server,
	listener net.Listener,
	logger *slog.Logger,
	onShutdown func(),
	drainTimeout time.Duration,
	closeComponents func(context.Context) error,
) error {
	if drainTimeout <= 0 {
		drainTimeout = defaultHTTPDrainTimeout
	}

	errCh := make(chan error, 1)

	go func() {
		logger.Info("mndwd listening", "addr", srv.Addr, "version", version)

		var serveErr error

		if listener != nil {
			serveErr = srv.Serve(listener)
		} else {
			serveErr = srv.ListenAndServe()
		}

		if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			errCh <- serveErr

			return
		}

		errCh <- nil
	}()

	select {
	case err := <-errCh:
		return err
	case <-ctx.Done():
		logger.Info("shutdown signal received, draining")

		shutdownCtx, cancel := context.WithTimeout(context.Background(), defaultShutdownBudget)

		defer cancel()

		if onShutdown != nil {
			onShutdown()
		}

		drainCtx, drainCancel := context.WithTimeout(shutdownCtx, drainTimeout)

		defer drainCancel()

		drainErr := srv.Shutdown(drainCtx)

		return errors.Join(drainErr, closeComponents(shutdownCtx))
	}
}
