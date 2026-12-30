package main

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/devicemode"
	"mndwd/internal/httpx"
	"mndwd/internal/mgmt"
	"mndwd/internal/rcisession"
	"mndwd/internal/rcisession/coordinator"
	"mndwd/internal/rcisession/enumeration"
	"mndwd/internal/rcisession/establisher"
	"mndwd/internal/rcisession/heartbeat"
	"mndwd/internal/rcisession/sessionmanager"
	rcisessionsocket "mndwd/internal/rcisession/socket"
	rcisessionstore "mndwd/internal/rcisession/store"
	"mndwd/internal/registry"
)

type rciSessionAssembly struct {
	start                func(func(coordinator.EnumerationResult))
	requestEnumeration   func()
	snapshotMembers      func(uint64) []enumeration.Member
	close                func()
	err                  error
	capabilityController mgmt.PersistentRCICapabilityController
	service              *rcisession.Service
	lifetime             context.Context
}

// assembleRCISession wires the persistent RCI session subsystem: it opens the
// encrypted store (falling back to a disabled store when that fails), builds the
// device HTTP client, service, socket reconciler, and coordinator, registers the
// RCI routes on accessMux, and returns cleanup plus a startup error when the
// service cannot be constructed.
func assembleRCISession(core daemonCore, accessMux *http.ServeMux, activationPoke func(), deferCoordinatorStart bool) rciSessionAssembly {
	cfg, store, logger := core.cfg, core.store, core.logger
	registration := rciSessionAssembly{close: func() {}}

	persistentStore, storeErr := rcisessionstore.Open(rcisessionstore.Config{
		CiphertextFile: cfg.RCISessionCiphertextFile(),
		KeyFile:        cfg.RCISessionKeyFile(),
	})

	if storeErr != nil {
		logger.Error("persistent RCI store unavailable", "reason", "store-open-failed", "error", storeErr)

		persistentStore = rcisessionstore.Disabled()
	}

	deviceClient, proxyClient, proxyTransport := newRCIHTTPClients(cfg.ExecTimeout)
	// The session keeps its own lifetime rather than core.lifetime: in-flight
	// requests still proxy through it while the HTTP server drains after the
	// shutdown signal, and components.Close stops it explicitly afterwards.
	lifetime, cancel := context.WithCancel(context.Background())
	manager := sessionmanager.New(sessionmanager.Options{Context: lifetime})
	detector := &rcisession.AuthModeDetector{Client: deviceClient, BaseURL: cfg.ControllerURL, Timeout: rciAuthModeProbeTimeout}
	sessionService, serviceErr := rcisession.NewService(rcisession.ServiceConfig{
		Store:            persistentStore,
		HTTPClient:       deviceClient,
		ProxyHTTPClient:  proxyClient,
		ControllerURL:    cfg.ControllerURL,
		MaxResponseBytes: cfg.RCIProxyMaxResponseBytes,
		OperationTimeout: cfg.RCIProxyOperationTimeout,
		Manager:          manager,
		EnabledStore:     store,
		AuthModeSource:   detector,
		DeviceFacts:      core.deviceFacts,
		Logger:           logger,
	})

	if serviceErr != nil {
		cancel()
		proxyTransport.CloseIdleConnections()

		registration.err = fmt.Errorf("persistent RCI service: %w", serviceErr)

		return registration
	}

	controllerTester := rcisession.ControllerHTTPTester{Client: deviceClient, Timeout: cfg.ExecTimeout, BaseURL: cfg.ControllerURL}

	rciMux := http.NewServeMux()

	rcisession.NewHandler(sessionService, controllerTester).Register(rciMux)
	accessMux.Handle("/api/mndw/rci-session/", rcisession.BodyLimit(4096)(rciMux))

	socketReconciler := rcisessionsocket.NewReconciler(rcisessionsocket.Config{
		Logger: logger,
	}, sessionService)

	sessionService.DetectAuthMode(core.lifetime)

	sessionCoordinator := coordinator.New(coordinator.Config{
		Registry:       core.reg,
		Store:          store,
		RuntimeRoot:    cfg.PluginRuntimeRoot,
		Service:        sessionService,
		Establisher:    establisher.Establisher{AuthURLer: sessionService, HTTPClient: deviceClient, MaxResponseBytes: cfg.RCIProxyMaxResponseBytes},
		Heartbeat:      heartbeat.Probe{Timeout: rciHeartbeatTimeout, MaxResponseBytes: cfg.RCIProxyMaxResponseBytes},
		Reconciler:     socketReconciler,
		Logger:         logger,
		Parent:         lifetime,
		ActivationPoke: activationPoke,
	})

	sessionCoordinator.RegisterActivationGates(core.activationGates)

	registration.start = func(onEnumeration func(coordinator.EnumerationResult)) {
		sessionCoordinator.SetEnumerationObserver(onEnumeration)
		sessionCoordinator.Start()
	}
	registration.requestEnumeration = sessionCoordinator.RequestEnumeration
	registration.snapshotMembers = sessionCoordinator.SnapshotMembers
	registration.close = func() {
		sessionCoordinator.Close()
		cancel()
		proxyTransport.CloseIdleConnections()
	}
	registration.capabilityController = sessionCoordinator
	registration.service = sessionService
	registration.lifetime = lifetime

	sessionCoordinator.Prepare()

	if !deferCoordinatorStart {
		registration.start(nil)
	}

	return registration
}

// newRCIHTTPClients isolates long proxy calls from the shared client used by control-plane requests.
func newRCIHTTPClients(execTimeout time.Duration) (*http.Client, *http.Client, *http.Transport) {
	deviceClient := &http.Client{
		Timeout:       execTimeout,
		CheckRedirect: httpx.NoRedirect,
	}
	proxyTransport := http.DefaultTransport.(*http.Transport).Clone()
	proxyTransport.DialContext = (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	proxyClient := &http.Client{Transport: proxyTransport, CheckRedirect: httpx.NoRedirect}

	return deviceClient, proxyClient, proxyTransport
}

// newDeviceFacts builds the store that says whether the device can be an MWS controller, and registers it as the
// mws-controller activation gate. The operator's cookie reads go to the device URL, like the device-hardware reads.
// Reads run on the daemon lifetime, so an aborted request or a coordinator poke does not cancel them.
func newDeviceFacts(cfg Config, logger *slog.Logger, gates *backend.ActivationGateRegistry, lifetime context.Context) *devicemode.Store {
	client := &http.Client{Timeout: deviceFactsReadTimeout, CheckRedirect: httpx.NoRedirect}
	facts := devicemode.NewStore(devicemode.Options{
		Context:    lifetime,
		Logger:     logger,
		CookieRead: devicemode.CookieReader(client, cfg.DeviceURL),
	})

	facts.RegisterActivationGates(gates)

	return facts
}

// reconcileOnDeviceFacts reconciles backends whenever a device fact is learned: a fact can open or close the
// mws-controller gate, and nothing else would start mwsd until the next poke.
func reconcileOnDeviceFacts(core daemonCore) {
	core.deviceFacts.Subscribe(reconcileBackends(core))
}

// sessionDeviceFacts returns the session service as the mgmt list's fact learner, or nil without a service: a nil
// *rcisession.Service must not become a non-nil interface.
func sessionDeviceFacts(service *rcisession.Service) mgmt.DeviceFactsLearner {
	if service == nil {
		return nil
	}

	return service
}

const deviceFactsReadTimeout = 5 * time.Second
const rciHeartbeatTimeout = 5 * time.Second
const rciAuthModeProbeTimeout = 5 * time.Second

// reconcileBackends returns the coordinator's synchronous activation poke.
// Supervisor.Start makes no controller-RCI call, so reconciliation cannot
// re-enter the coordinator while it handles a service mutation.
func reconcileBackends(core daemonCore) func() {
	return func() {
		reconcileBackendList(core.lifetime, core.runtime, core.reg)
	}
}

// reconcileBackendList reconciles the backend runtime against the registry's
// reconcile list. Startup and the activation poke both go through it, so the
// list is chosen here only. It keeps disabled and removal-pending plugins: the
// runtime reconciles a plugin missing from it as removed.
func reconcileBackendList(ctx context.Context, runtime *backend.Runtime, reg *registry.Registry) {
	runtime.ReconcileCurrent(ctx, reg.ReconcileBackendPlugins)
}
