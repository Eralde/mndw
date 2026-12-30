package backend

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// RuntimeLimitsSnapshot is the public, command-free capacity view used by
// management and diagnostics. It intentionally contains no process identity or
// socket information.
type RuntimeLimitsSnapshot struct {
	MaxConcurrentExecTotal     int   `json:"maxConcurrentExecTotal"`
	MaxConcurrentExecPerPlugin int   `json:"maxConcurrentExecPerPlugin"`
	MaxSupervisedServices      int   `json:"maxSupervisedServices"`
	CurrentExec                int   `json:"currentExec"`
	ReservedServices           int   `json:"reservedServices"`
	SupportedServiceProtocols  []int `json:"supportedServiceProtocols"`
}

type RuntimeConfig struct {
	RuntimeRoot               string
	PluginDataRoot            string
	Limits                    Limits
	SupportedServiceProtocols []int
	ActivationGates           *ActivationGateRegistry
	Exec                      ExecRunnerConfig
	Supervisor                SupervisorConfig
	OnLifecycle               LifecycleObserver
	// HostExecutable runs `backend host` for a plugin with a runtime. No default: cmd/mndwd sets it.
	HostExecutable string
	// HostMemoryLimit is GOMEMLIMIT for every host process the daemon starts. Empty sets none.
	HostMemoryLimit string
	// HostGOMAXPROCS is GOMAXPROCS for every host process the daemon starts. Zero sets none.
	HostGOMAXPROCS int
	// DevExecSSH is the value of MNDW_DEV_EXEC_SSH for every host process the daemon starts: the remote runner's
	// target and control socket. Empty sets none. cmd/mndwd fills it only under --dev; this package does not know the flag.
	DevExecSSH string
	// ChildPath is the PATH of every plugin child: host processes, services and exec routes. Empty means
	// services.EntwarePath, a device's. cmd/mndwd sets the developer's PATH under --dev, where children run on the
	// developer's computer; a plugin never sets it.
	ChildPath string
	// RemoveCommand sets the limits of a plugin's removal script. Zero fields take the defaults.
	RemoveCommand RemoveCommandConfig
}

type LifecycleEvent struct {
	Plugin string
	State  LifecycleState
	Reason LifecycleReason
	Error  string
}

type LifecycleObserver func(LifecycleEvent)

type runtimeTestHooks struct {
	// beforeReconcileRemove lets a test hold a reconcile removal run after it begins, before it stops anything.
	// Production leaves it nil.
	beforeReconcileRemove func(context.Context, string)
}

// Runtime owns request-scoped exec admission and the supervised-service
// runtime that enforces each subsystem's configured capacity.
type Runtime struct {
	exec              *ExecRunner
	supervisor        *Supervisor
	limits            Limits
	protocols         []int
	now               func() time.Time
	logger            *slog.Logger
	runtimeRoot       string
	pluginDataRoot    string
	activationGates   *ActivationGateRegistry
	lifecycleObserver LifecycleObserver
	hooks             runtimeTestHooks
	removeCommand     RemoveCommandConfig
	removeRuns        removeRuns
	childPath         string
}

func (config RuntimeConfig) withDefaults() RuntimeConfig {
	if config.RuntimeRoot == "" {
		config.RuntimeRoot = "/opt/tmp/mndw/plugin-runtime"
	}

	config.Limits = config.Limits.WithDefaults()

	if len(config.SupportedServiceProtocols) == 0 {
		config.SupportedServiceProtocols = []int{1}
	}

	if config.ActivationGates == nil {
		config.ActivationGates = NewActivationGateRegistry()
	}

	if config.OnLifecycle == nil {
		config.OnLifecycle = func(LifecycleEvent) {}
	}

	config.Supervisor.OnFailure = func(pluginID string, failureText string) {
		config.OnLifecycle(LifecycleEvent{
			Plugin: pluginID, State: LifecycleStopped, Reason: LifecycleReasonFailed, Error: failureText,
		})
	}

	config.Exec.Limits = config.Limits
	config.Exec.RuntimeRoot = config.RuntimeRoot
	config.Exec.PluginDataRoot = config.PluginDataRoot

	if config.ChildPath != "" {
		config.Exec.ChildPath = config.ChildPath
	}

	config.Exec = config.Exec.withDefaults()

	if config.Supervisor.RuntimeRoot == "" {
		config.Supervisor.RuntimeRoot = config.RuntimeRoot
	}

	config.Supervisor.PluginDataRoot = config.PluginDataRoot

	if config.HostExecutable != "" {
		config.Supervisor.HostExecutable = config.HostExecutable
	}

	if config.HostMemoryLimit != "" {
		config.Supervisor.HostMemoryLimit = config.HostMemoryLimit
	}

	config.Supervisor.HostGOMAXPROCS = config.HostGOMAXPROCS

	if config.DevExecSSH != "" {
		config.Supervisor.DevExecSSH = config.DevExecSSH
	}

	if config.ChildPath != "" {
		config.Supervisor.ChildPath = config.ChildPath
	}

	config.Supervisor.Limits = config.Limits
	config.Supervisor.SupportedProtocols = slices.Clone(config.SupportedServiceProtocols)
	config.Supervisor = config.Supervisor.withDefaults()

	return config
}

func NewRuntime(config RuntimeConfig) *Runtime {
	config = config.withDefaults()

	recoverStaleRuntimeRoot(config.RuntimeRoot, config.Supervisor.FinalReapTimeout, config.Supervisor.Logger)

	admission := NewAdmission(config.Limits)
	supervisor := newSupervisor(config.Supervisor, admission)

	runtime := &Runtime{
		exec:              newExecRunner(config.Exec, admission),
		supervisor:        supervisor,
		limits:            config.Limits,
		protocols:         slices.Clone(config.SupportedServiceProtocols),
		now:               supervisor.now,
		logger:            config.Supervisor.Logger,
		runtimeRoot:       config.RuntimeRoot,
		pluginDataRoot:    config.PluginDataRoot,
		activationGates:   config.ActivationGates,
		lifecycleObserver: config.OnLifecycle,
		removeCommand:     config.RemoveCommand,
		childPath:         config.Exec.ChildPath,
	}
	runtime.supervisor.startDesired = runtime.executeDesiredStartup

	return runtime
}

// ReconcileCurrent retries if a lifecycle run other than reconcile removal terminalizes before the list is applied.
// A nil context or list skips reconciliation.
func (r *Runtime) ReconcileCurrent(ctx context.Context, list func() []*registry.Plugin) {
	if list == nil {
		return
	}

	for ctx.Err() == nil {
		epoch := r.supervisor.reconcileEpochSnapshot()
		plugins := list()

		specs := r.specsFor(plugins)

		if r.reconcile(ctx, specs, epoch) {
			return
		}
	}
}

func (r *Runtime) specsFor(plugins []*registry.Plugin) []ServiceSpec {
	specs := make([]ServiceSpec, 0, len(plugins))

	for _, plugin := range plugins {
		if spec, ok := r.serviceSpec(plugin); ok {
			specs = append(specs, spec)
		}
	}

	return specs
}

func (r *Runtime) reconcile(ctx context.Context, specs []ServiceSpec, epoch uint64) bool {
	specsByID := make(map[string]ServiceSpec, len(specs))

	for _, spec := range specs {
		specsByID[spec.PluginID] = spec
	}

	plan, current := r.supervisor.reconcileAtEpoch(ctx, specs, epoch)

	if !current {
		return false
	}

	r.supervisor.runEffects(plan.effects)

	for _, pluginID := range plan.startIDs {
		spec, exists := specsByID[pluginID]

		if exists {
			r.supervisor.launchDesiredStartup(spec)
		}
	}

	for _, pluginID := range plan.stopIDs {
		go r.executeReconcileStop(pluginID, false)
	}

	for _, pluginID := range plan.removeIDs {
		go r.executeReconcileStop(pluginID, true)
	}

	return true
}

func (r *Runtime) executeDesiredStartup(spec ServiceSpec) {
	outcome := r.supervisor.beginDesiredStartup(spec)
	err := r.executeLifecycleOutcome(spec.PluginID, OpStarting,
		func(_ context.Context, _ LifecycleControl) error {
			return r.supervisor.startDesiredService(outcome.token, spec)
		}, outcome)

	if err != nil && !errors.Is(err, errSuperseded) && !errors.Is(err, ErrLifecycleConflict) {
		r.logger.Warn("service retry deferred", "plugin", spec.PluginID, "error", err)
	}
}

func (r *Runtime) executeReconcileStop(pluginID string, remove bool) {
	op := OpStopping
	intent := IntentStop

	if remove {
		op = OpRemoving
		intent = IntentRemove
	}

	err := r.ExecuteLifecycle(pluginID, op, intent,
		func(ctx context.Context, control LifecycleControl) error {
			if remove && r.hooks.beforeReconcileRemove != nil {
				r.hooks.beforeReconcileRemove(ctx, pluginID)
			}

			if !remove {
				lifecycleControl, ok := control.(*lifecycleControl)

				if !ok {
					return errors.New("reconcile stop received an unexpected lifecycle control")
				}

				return lifecycleControl.stopServiceWithReason(core.ShutdownReasonReconcile)
			}

			return control.StopService()
		})

	if err != nil && !errors.Is(err, errSuperseded) && !errors.Is(err, ErrLifecycleConflict) {
		r.logger.Warn("service stop deferred", "plugin", pluginID, "error", err)
	}
}

func (r *Runtime) Status(pluginID string) RuntimeStatus {
	return r.supervisor.Status(pluginID)
}

// PluginDataDir returns the durable data directory of pluginID: the configured data root joined with
// the ID. ok is false when no data root is configured (the data then lives inside the plugin's own
// directory) or the ID is not a valid plugin name, so callers never remove data they cannot own.
func (r *Runtime) PluginDataDir(pluginID string) (string, bool) {
	if r.pluginDataRoot == "" || !validPluginID(pluginID) {
		return "", false
	}

	return filepath.Join(r.pluginDataRoot, pluginID), true
}

func (r *Runtime) Limits() RuntimeLimitsSnapshot {
	execTotal, _ := r.supervisor.admission.Snapshot()
	services := r.supervisor.reservedServiceCount()

	return RuntimeLimitsSnapshot{
		MaxConcurrentExecTotal:     r.limits.MaxConcurrentExecTotal,
		MaxConcurrentExecPerPlugin: r.limits.MaxConcurrentExecPerPlugin,
		MaxSupervisedServices:      r.limits.MaxSupervisedServices,
		CurrentExec:                execTotal,
		ReservedServices:           services,
		SupportedServiceProtocols:  slices.Clone(r.protocols),
	}
}

func (r *Runtime) BeginPlatformMaintenance(ctx context.Context) error {
	r.supervisor.beginPlatformMaintenance()

	return r.supervisor.stopAll(ctx, core.ShutdownReasonStop)
}

func (r *Runtime) Shutdown(ctx context.Context) error {
	r.supervisor.beginPlatformMaintenance()

	// A removal script runs in its own session and would outlive the daemon, so it is ended here, at the same time
	// as the services, and waited for within the same limit. With no script running this adds nothing.
	scripts := r.removeRuns.stop()
	pluginIDs := r.supervisor.runningPluginIDs()
	err := r.supervisor.stopAll(ctx, core.ShutdownReasonStop)
	if err == nil {
		for _, pluginID := range pluginIDs {
			r.lifecycleObserver(LifecycleEvent{Plugin: pluginID, State: LifecycleStopped, Reason: LifecycleReasonShutdown})
		}
	}

	if scriptErr := waitRemoveRuns(ctx, scripts); scriptErr != nil {
		err = errors.Join(err, scriptErr)
	}

	return err
}
func (r *Runtime) serviceSpec(plugin *registry.Plugin) (ServiceSpec, bool) {
	spec, ok := serviceSpec(plugin, r.activationGates)

	if !ok {
		return ServiceSpec{}, false
	}

	spec.RCISessionSocket = persistentRCISocket(r.runtimeRoot, plugin)
	spec.HistorySocket = historySocket(r.runtimeRoot, plugin)

	spec.EventsSocket = eventsSocket(r.runtimeRoot, plugin)

	return spec, true
}

// eventsSocket is the private event socket path of a plugin with an events: grant, empty for any other plugin.
func eventsSocket(runtimeRoot string, plugin *registry.Plugin) string {
	for _, capability := range plugin.Manifest.Capabilities {
		if !strings.HasPrefix(capability, "events:") {
			continue
		}

		paths, err := NewRuntimePaths(runtimeRoot, plugin.Name)
		if err != nil {
			return ""
		}

		return paths.EventsSocket
	}

	return ""
}

func (r *Runtime) Now() time.Time { return r.now() }

func (r *Runtime) SocketPath(pluginID string) (string, bool) {
	return r.supervisor.SocketPath(pluginID)
}

func (r *Runtime) SupportsProtocol(protocol int) bool {
	return r.supervisor.SupportsProtocol(protocol)
}

// MissingHost lists what a hosted plugin's declarations ask for beyond this mndwd's host. Empty means compatible.
func (r *Runtime) MissingHost(hostServices map[string]int) []MissingService {
	return r.supervisor.MissingHost(hostServices)
}

func (r *Runtime) SupportedProtocols() []int {
	return r.supervisor.SupportedProtocols()
}

func (r *Runtime) TryAcquireExec(pluginID string) (*Reservation, bool) {
	if r.exec == nil {
		return nil, false
	}

	return r.exec.admission.TryAcquireExec(pluginID)
}

// WaitExecIdle waits for the exec calls pluginID already runs, so a delete does not race their writes into the
// plugin's data folder. It gives up after one exec timeout plus the kill grace and output wait delay, the longest
// a call can run, and reports whether the plugin is idle. The caller holds the plugin's traffic gate, so no new
// call starts.
func (r *Runtime) WaitExecIdle(ctx context.Context, pluginID string) bool {
	if r.exec == nil {
		return true
	}

	ctx, cancel := context.WithTimeout(ctx, r.exec.cfg.Timeout+r.exec.cfg.KillGrace+r.exec.cfg.OutputWaitDelay)

	defer cancel()

	return r.exec.admission.WaitExecIdle(ctx, pluginID)
}

func (r *Runtime) ServeExec(ctx context.Context, request ExecRequest, writer http.ResponseWriter, reservation *Reservation) *httpx.APIError {
	request.RuntimeDir = runtimeDir(r.exec, request.PluginID)

	return r.exec.ServeReserved(ctx, request, writer, reservation)
}

func runtimeDir(runner *ExecRunner, pluginID string) string {
	if runner == nil || runner.cfg.RuntimeRoot == "" {
		return ""
	}

	paths, err := NewRuntimePaths(runner.cfg.RuntimeRoot, pluginID)
	if err != nil {
		return ""
	}

	if err := paths.Ensure(); err != nil {
		return ""
	}

	return paths.PluginDir
}

// LiveDiagnostics exposes only the bounded service callback used by support
// diagnostics; service paths and process identity stay inside the backend.
func (r *Runtime) LiveDiagnostics(ctx context.Context, pluginID string) ([]byte, error) {
	return r.supervisor.LiveDiagnostics(ctx, pluginID)
}

func serviceSpec(plugin *registry.Plugin, gates *ActivationGateRegistry) (ServiceSpec, bool) {
	if plugin == nil || plugin.Manifest == nil || plugin.Manifest.Backend.Kind == manifest.BackendKindNone {
		return ServiceSpec{}, false
	}

	backend := plugin.Manifest.Backend

	if backend.Kind != manifest.BackendKindService || backend.Command == "" {
		return ServiceSpec{}, false
	}

	enabled := plugin.Enabled && plugin.Approval == state.ApprovalApproved && !plugin.RemovalPending

	if enabled && gates != nil {
		enabled = gates.Satisfied(plugin.Name, plugin.Manifest.Capabilities)
	}

	spec := ServiceSpec{
		PluginID:        plugin.Name,
		Dir:             plugin.Dir,
		Command:         backend.Command,
		Args:            slices.Clone(backend.Args),
		ProtocolVersion: backend.ProtocolVersion,
		Builtin:         plugin.Source == state.SourceBuiltin,
		Enabled:         enabled,
		RemovalPending:  plugin.RemovalPending,
	}

	// The host fields belong to hosted plugins alone. Native-standalone services keep the same process launch path
	// as a service with no runtime; copying routes or capabilities there would change restart behavior.
	if backend.Runtime == runtimeLua || backend.Runtime == runtimeNativeGuest {
		spec.Runtime = backend.Runtime
		spec.HostServices = services.WithCore(backend.HostServices)
		spec.Capabilities = slices.Clone(plugin.Manifest.Capabilities)
		spec.Routes = slices.Clone(backend.Routes)
	}

	return spec, true
}

func persistentRCISocket(runtimeRoot string, plugin *registry.Plugin) string {
	if plugin == nil || plugin.Manifest == nil {
		return ""
	}

	for _, capability := range plugin.Manifest.Capabilities {
		if manifest.IsPersistentRCICapability(capability) {
			paths, err := NewRuntimePaths(runtimeRoot, plugin.Name)
			if err == nil {
				return paths.RCISessionSocket
			}
		}
	}

	return ""
}

func historySocket(runtimeRoot string, plugin *registry.Plugin) string {
	if plugin == nil || plugin.Manifest == nil || len(plugin.Manifest.History.Series) == 0 {
		return ""
	}

	paths, err := NewRuntimePaths(runtimeRoot, plugin.Name)
	if err != nil {
		return ""
	}

	return paths.HistorySocket
}
