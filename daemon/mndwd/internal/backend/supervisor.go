package backend

import (
	"context"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"time"

	"mndwd/internal/manifest"
)

type ServiceSpec struct {
	PluginID         string
	Dir              string
	Command          string
	Args             []string
	ProtocolVersion  int
	RCISessionSocket string
	HistorySocket    string
	EventsSocket     string
	Builtin          bool
	Enabled          bool
	RemovalPending   bool

	// The host fields. Runtime is embedded-lua or native-guest for a hosted plugin and empty for native-standalone.
	// The rest is what the host reads from its environment: declarations. They are filled for a hosted plugin only
	// (see serviceSpec), so a plain service keeps its restart rules.
	Runtime      string
	HostServices map[string]int
	Capabilities []string
	Routes       []manifest.BackendRoute
}

// effect is work the caller runs after Supervisor.mu is released.
type effect interface {
	run(*Supervisor)
}

// runEffects runs effects in order and must never be called with Supervisor.mu held.
func (s *Supervisor) runEffects(effects []effect) {
	for _, current := range effects {
		current.run(s)
	}
}

func (s ServiceSpec) Equal(other ServiceSpec) bool {
	return s.PluginID == other.PluginID &&
		s.Dir == other.Dir &&
		s.Command == other.Command &&
		slices.Equal(s.Args, other.Args) &&
		s.ProtocolVersion == other.ProtocolVersion &&
		s.RCISessionSocket == other.RCISessionSocket &&
		s.HistorySocket == other.HistorySocket &&
		s.EventsSocket == other.EventsSocket &&
		s.Builtin == other.Builtin &&
		s.Enabled == other.Enabled &&
		s.RemovalPending == other.RemovalPending &&
		s.Runtime == other.Runtime &&
		maps.Equal(s.HostServices, other.HostServices) &&
		slices.Equal(s.Capabilities, other.Capabilities) &&
		slices.EqualFunc(s.Routes, other.Routes, routeEqual)
}

func routeEqual(left, right manifest.BackendRoute) bool {
	return left.ID == right.ID &&
		left.Transport == right.Transport &&
		left.Method == right.Method &&
		left.Path == right.Path &&
		left.Access == right.Access &&
		left.Command == right.Command &&
		left.MaxBodyBytes == right.MaxBodyBytes &&
		left.MaxMessageBytes == right.MaxMessageBytes &&
		slices.Equal(left.Protocols, right.Protocols)
}

type SupervisorConfig struct {
	RuntimeRoot                  string
	PluginDataRoot               string
	AllowSymlinkedBuiltinRoot    bool
	Limits                       Limits
	SupportedProtocols           []int
	ReadinessTimeout             time.Duration
	DiagnosticsTimeout           time.Duration
	StopTimeout                  time.Duration
	RemovalStopTimeout           time.Duration
	StandaloneRemovalStopTimeout time.Duration
	RemovalShutdownHookTimeout   time.Duration
	FinalReapTimeout             time.Duration
	Logger                       *slog.Logger
	Now                          func() time.Time
	// LifetimeCtx is the daemon lifetime: canceled only at shutdown, never a request context.
	LifetimeCtx context.Context
	// HostExecutable is the program that runs `backend host` for a plugin with a runtime. There is no default:
	// the daemon's main sets it, and a launch that needs a host fails while it is empty. A test binary that
	// defaulted to itself would start itself as a host.
	HostExecutable string
	// HostMemoryLimit is the value of GOMEMLIMIT for a host process. Empty sets none.
	HostMemoryLimit string
	// HostGOMAXPROCS is the value of GOMAXPROCS for a host process. Zero sets none.
	HostGOMAXPROCS int
	// DevExecSSH is the value of MNDW_DEV_EXEC_SSH for a host process. Empty sets none.
	DevExecSSH string
	// ChildPath is the PATH of a service or host process. Empty means defaultChildPath, Entware's directories.
	ChildPath string
	// HostTable is what the host offers a hosted plugin. The zero value means the host's own table; a test sets
	// a different one to meet a plugin that needs more or less.
	HostTable HostTable
	OnFailure func(pluginID string, failureText string)
}

// testHooks are the points where a test of this package watches or holds the supervisor. Production leaves every
// field nil.
type testHooks struct {
	// beforeUnlock runs at every unlock, with s.mu still held, so it can read the state the unlock publishes.
	beforeUnlock func()
	// beforeRegistration runs after a launch, before the process is registered.
	beforeRegistration func()
	// retryCallbackStarting marks a retry callback before it locks; retryCallbackDone marks its end.
	retryCallbackStarting func(string)
	retryCallbackDone     func(string)
}

// supervisorCreated, when set, sees each new supervisor before it is shared. Only tests set it.
var supervisorCreated func(*Supervisor)

type Supervisor struct {
	mu                  sync.Mutex
	cfg                 SupervisorConfig
	admission           *Admission
	reservedServices    int
	plugins             map[string]*pluginRecord
	nextGen             uint64
	reconcileEpoch      uint64
	nextProcessID       uint64
	lifetimeCtx         context.Context
	now                 func() time.Time
	startDesired        func(ServiceSpec)
	launchServiceFunc   func(context.Context, ServiceSpec, RuntimePaths, ValidatedCommand) (serviceProcess, *StderrRing, error)
	waitProcessFunc     func(serviceProcess) error
	hooks               testHooks
	platformMaintenance bool
	startups            int
	startupsIdle        chan struct{}
	shuttingDown        bool
}

func (s *Supervisor) unlock() {
	if s.hooks.beforeUnlock != nil {
		s.hooks.beforeUnlock()
	}

	s.mu.Unlock()
}

func (cfg SupervisorConfig) withDefaults() SupervisorConfig {
	cfg.Limits = cfg.Limits.WithDefaults()

	if cfg.ChildPath == "" {
		cfg.ChildPath = defaultChildPath
	}

	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.DiscardHandler)
	}

	if cfg.ReadinessTimeout <= 0 {
		cfg.ReadinessTimeout = DefaultServiceHTTPTimeout
	}

	if cfg.StopTimeout <= 0 {
		cfg.StopTimeout = DefaultStandaloneStopTimeout
	}

	if cfg.RemovalStopTimeout <= 0 {
		cfg.RemovalStopTimeout = DefaultRemovalStopTimeout
	}

	if cfg.StandaloneRemovalStopTimeout <= 0 {
		cfg.StandaloneRemovalStopTimeout = DefaultStandaloneRemovalStopTimeout
	}

	if cfg.DiagnosticsTimeout <= 0 {
		cfg.DiagnosticsTimeout = 2 * time.Second
	}

	if cfg.FinalReapTimeout <= 0 {
		cfg.FinalReapTimeout = DefaultFinalReapTimeout
	}

	if cfg.Now == nil {
		cfg.Now = time.Now
	}

	if cfg.LifetimeCtx == nil {
		cfg.LifetimeCtx = context.Background()
	}

	if cfg.HostTable.isZero() {
		cfg.HostTable = defaultHostTable()
	}

	return cfg
}

func newSupervisor(cfg SupervisorConfig, admission *Admission) *Supervisor {
	cfg = cfg.withDefaults()

	supervisor := &Supervisor{
		cfg:         cfg,
		admission:   admission,
		plugins:     make(map[string]*pluginRecord),
		lifetimeCtx: cfg.LifetimeCtx,
		now:         cfg.Now,
	}
	supervisor.launchServiceFunc = supervisor.launchService
	supervisor.waitProcessFunc = func(process serviceProcess) error {
		return process.Wait()
	}

	if supervisorCreated != nil {
		supervisorCreated(supervisor)
	}

	if supervisor.lifetimeCtx.Done() != nil {
		context.AfterFunc(supervisor.lifetimeCtx, func() {
			supervisor.mu.Lock()

			supervisor.shuttingDown = true

			supervisor.clearDesiredLocked()

			supervisor.stopRetryTimersLocked()
			supervisor.unlock()
		})
	}

	return supervisor
}

func (s *Supervisor) reservedServiceCount() int {
	s.mu.Lock()

	defer s.unlock()

	return s.reservedServices
}

func (s *Supervisor) runningPluginIDs() []string {
	s.mu.Lock()

	defer s.unlock()

	pluginIDs := make([]string, 0, len(s.plugins))

	for pluginID, record := range s.plugins {
		if record.service != nil {
			pluginIDs = append(pluginIDs, pluginID)
		}
	}

	slices.Sort(pluginIDs)

	return pluginIDs
}

func (s *Supervisor) Status(pluginID string) RuntimeStatus {
	s.mu.Lock()

	if record := s.serviceRecordLocked(pluginID); record != nil {
		status := record.service.status
		recentStderr := record.service.recentStderr

		s.unlock()

		if recentStderr != nil {
			status.RecentStderr = redactStderrLines(recentStderr.Lines())
		}

		return status
	}

	s.unlock()

	return RuntimeStatus{State: StateStopped}
}

func (s *Supervisor) SocketPath(pluginID string) (string, bool) {
	s.mu.Lock()

	record := s.serviceRecordLocked(pluginID)

	if record == nil {
		s.unlock()

		return "", false
	}

	socketPath := record.service.paths.BackendSocket

	s.unlock()

	return socketPath, true
}

// compatibleSpec says whether the daemon can run the spec: it speaks the protocol, and a hosted plugin's declared
// host service versions are all met. The start path, the reservation rules and the status read this one answer.
func (s *Supervisor) compatibleSpec(spec ServiceSpec) bool {
	return s.supportedProtocol(spec.ProtocolVersion) && len(s.missingHost(spec.HostServices)) == 0
}

func (s *Supervisor) missingHost(hostServices map[string]int) []MissingService {
	return s.cfg.HostTable.missing(hostServices)
}

// MissingHost lists what a hosted plugin's declarations ask for beyond this host's table. Empty means compatible.
func (s *Supervisor) MissingHost(hostServices map[string]int) []MissingService {
	return s.missingHost(hostServices)
}

// stampCompatibilityLocked writes the compatibility fields of the status for a spec.
func (s *Supervisor) stampCompatibilityLocked(record *pluginRecord, spec ServiceSpec) {
	compatible := s.compatibleSpec(spec)

	record.service.status.RequiredProtocol = spec.ProtocolVersion
	record.service.status.SupportedProtocols = slices.Clone(s.cfg.SupportedProtocols)
	record.service.status.Compatible = &compatible
	record.service.status.Missing = s.missingHost(spec.HostServices)
}

func (s *Supervisor) incompatibleError(spec ServiceSpec) error {
	if !s.supportedProtocol(spec.ProtocolVersion) {
		return fmt.Errorf("unsupported service protocol %d", spec.ProtocolVersion)
	}

	return fmt.Errorf("host does not offer what the plugin declares: %s", describeMissing(s.missingHost(spec.HostServices)))
}

func (s *Supervisor) supportedProtocol(protocol int) bool {
	return supportsProtocol(protocol, s.cfg.SupportedProtocols)
}

func supportsProtocol(required int, supported []int) bool {
	return slices.Contains(supported, required) || (len(supported) == 0 && required == 1)
}

// SupportsProtocol reports exact membership in daemon-supported protocol versions.
func (s *Supervisor) SupportsProtocol(protocol int) bool {
	s.mu.Lock()

	defer s.unlock()

	return s.supportedProtocol(protocol)
}

func (s *Supervisor) SupportedProtocols() []int {
	s.mu.Lock()

	defer s.unlock()

	return append([]int{}, s.cfg.SupportedProtocols...)
}

func ptrTime(value time.Time) *time.Time { return &value }
