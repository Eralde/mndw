// Package mgmt implements the /api/mgmt/* management API:
// upload, approve/deny, enable/disable, delete, the list view,
// and the /api/mgmt/opkg/* package-manager endpoints.
//
// The whole surface is session-gated by the authz middleware wired in cmd/mndwd.
// approval explicitly installs declared packages; the backend runtime owns service
// processes and request-scoped command execution.
package mgmt

import (
	"archive/zip"
	"cmp"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/initd"
	"mndwd/internal/manifest"
	"mndwd/internal/opkg"
	"mndwd/internal/pluginnotice"
	"mndwd/internal/pluginrename"
	"mndwd/internal/pluginrepo"
	"mndwd/internal/registry"
	"mndwd/internal/selfupdate"
	"mndwd/internal/state"
	historyapi "mndwd/internal/telemetry/history/api"
)

// opkgTimeout bounds an opkg operation (install can pull over a slow link). Operations
// run on a background-derived context so a client disconnect never aborts a partial
// package install.
const opkgTimeout = backend.DefaultOpkgTimeout
const serviceStatusTimeout = 3 * time.Second
const serviceActionTimeout = 30 * time.Second
const uploadBodyTimeout = 120 * time.Second

// PluginSource is the one source the management API uses for plugins: Resolve finds one by the name a request
// carries, and ListBuiltins supplies the shipped ones for the merged list. Satisfied by *registry.Registry.
type PluginSource interface {
	ListBuiltins() ([]*registry.Plugin, error)
	Resolve(string) (*registry.Plugin, bool)
}

// ManagementEventPublisher publishes the event topics produced by management
// operations. Implementations own serialization and bus delivery.
type ManagementEventPublisher interface {
	PublishPluginInstalled(contractEvents.PluginInstalledPayload) error
	PublishPluginApproved(contractEvents.PluginApprovedPayload) error
	PublishPluginRemoved(contractEvents.PluginRemovedPayload) error
	PublishTelemetryGatheringChanged(contractEvents.TelemetryGatheringChangedPayload) error
}

// EventSocketReconciler brings the per-plugin event sockets in line with the plugins that may hold one. Management
// calls it after every change that can open or close a socket or change what it grants.
type EventSocketReconciler interface {
	ReconcileEventSockets()
}

// PluginRuntime exposes the runtime operations used by management handlers.
type PluginRuntime interface {
	ExecuteLifecycle(string, backend.Operation, backend.Intent, func(context.Context, backend.LifecycleControl) error) error
	ExecuteDeleteLifecycle(string, bool, func(context.Context, backend.LifecycleControl) error) error
	BlocksTraffic(string) bool
	IsMaintenance(string) bool
	Status(string) backend.RuntimeStatus
	Limits() backend.RuntimeLimitsSnapshot
	SupportsProtocol(int) bool
	MissingHost(map[string]int) []backend.MissingService
	// PluginDataDir returns the plugin's durable data directory, or ok=false when the runtime has
	// none or the name is not a valid plugin name.
	PluginDataDir(string) (string, bool)
	// WaitExecIdle waits, bounded, for the plugin's running exec calls and reports whether none remain.
	WaitExecIdle(context.Context, string) bool
	// RunRemoveCommand runs a plugin's removal script once and reports how it ended; it never returns an error.
	RunRemoveCommand(context.Context, backend.RemoveCommandSpec) backend.RemoveCommandResult
}

// SelfUpdateService exposes the update operations used by management handlers.
type SelfUpdateService interface {
	Status() (selfupdate.Status, error)
	Check(context.Context) (selfupdate.CheckResult, error)
	BeginUpdate(context.Context) (selfupdate.Accepted, error)
	BeginRevert(context.Context) (selfupdate.Accepted, error)
}

// Config carries the dependencies and settings used by the management API.
type Config struct {
	Store          StateStore
	OpkgManager    opkg.Manager
	ServiceManager initd.Manager
	// PluginSource resolves request names and lists the builtins for the merged list.
	PluginSource PluginSource
	Logger       *slog.Logger
	// StagingDir holds uploaded-but-unapproved plugins.
	StagingDir string
	// UserPluginsDir holds approved user plugins, served statically.
	UserPluginsDir string
	// MaxUploadBytes caps the request body of an upload (design: 10 MB).
	MaxUploadBytes int64
	// Platform is what uploaded backend binaries must match; zero fields mean runtime.GOOS / runtime.GOARCH.
	Platform Platform
	// Runtime controls manifest exec/service lifecycle.
	Runtime PluginRuntime
	// PersistentRCICapabilityController owns grant-triggered socket reconciliation.
	PersistentRCICapabilityController PersistentRCICapabilityController
	// EventSockets reconciles the plugins' event sockets after a lifecycle change; nil leaves them alone.
	EventSockets EventSocketReconciler
	// ActivationGates evaluates the unmet activation prerequisites reported on list entries; nil reports none.
	ActivationGates *backend.ActivationGateRegistry
	// DeviceFacts learns, with the operator's cookie, whether the device can be an MWS controller before the list
	// reports device-condition blockers; nil skips it.
	DeviceFacts DeviceFactsLearner
	// ServiceActionRoot is the daemon lifetime: canceled only at shutdown, never a request context.
	ServiceActionRoot    context.Context
	ServiceActionTimeout time.Duration
	SelfUpdate           SelfUpdateService
	TelemetryController  TelemetryController
	TelemetrySession     TelemetrySession
	EventPublisher       ManagementEventPublisher
	RepositoryService    RepositoryService
	DefaultRepository    pluginrepo.Repo
	DaemonVersion        string
	RepositoryTarget     string
	History              *historyapi.Service
	PluginStorage        PluginStorage
}

// PluginStorage removes shared data after a plugin is deleted without keepData.
type PluginStorage interface {
	Remove(string) error
}

// Handler serves the management API over a shared state store.
type Handler struct {
	plugins    *pluginsAPI
	telemetry  *telemetryAPI
	opkg       *opkgAPI
	selfUpdate *selfUpdateAPI
	service    *serviceAPI
	history    *historyAPI
}

// DeviceFactsLearner reads the device facts the activation gates depend on (device mode, firmware components) while
// they are still unknown.
type DeviceFactsLearner interface {
	LearnDeviceFactsWithCookie(ctx context.Context, cookie string)
}

type pluginsAPI struct {
	stagingDir           string
	userPluginsDir       string
	maxUploadBytes       int64
	platform             Platform
	store                StateStore
	actionRoot           context.Context
	opkg                 opkg.Manager
	pluginSource         PluginSource
	runtime              PluginRuntime
	capabilityController PersistentRCICapabilityController
	history              *historyapi.Service
	eventSockets         EventSocketReconciler
	activationGates      *backend.ActivationGateRegistry
	deviceFacts          DeviceFactsLearner
	logger               *slog.Logger
	events               managementPublisher
	removeAll            func(string) error
	extractZip           func(*zip.Reader, string) error
	newTimer             func(time.Duration) <-chan time.Time
	removalWatchdog      time.Duration
	names                *nameCache
	nameLocks            *pluginNameLocks
	repository           RepositoryService
	pluginStorage        PluginStorage
	repositoryDefault    pluginrepo.Repo
	daemonVersion        string
	repositoryTarget     string
	repositoryMu         sync.Mutex
	repositoryGeneration uint64
}

func (h *pluginsAPI) eventLabel(name string) string {
	if plugin, exists := h.pluginSource.Resolve(name); exists && plugin != nil {
		return pluginnotice.LabelForManifest(name, plugin.Dir, plugin.Manifest)
	}

	if plugin, exists := h.store.Get(name); exists {
		pluginManifest, err := manifest.Validate(plugin.Manifest)
		if err == nil {
			dir := h.userPluginsDir

			if plugin.Approval == state.ApprovalPending {
				dir = h.stagingDir
			}

			return pluginnotice.LabelForManifest(name, filepath.Join(dir, name), pluginManifest)
		}
	}

	return pluginnotice.LabelForManifest(name, "", nil)
}

// reconcileSockets runs after a change that can move a plugin's sockets: the persistent RCI socket and the event
// socket. The event sockets do not depend on the RCI capability controller, which is nil when the session service
// could not be built.
func (h *pluginsAPI) reconcileSockets(plugin, reason string) {
	h.reconcileCapability(plugin, reason)
	h.reconcileEventSockets()
}

func (h *pluginsAPI) reconcileEventSockets() {
	if h.eventSockets == nil {
		return
	}

	h.eventSockets.ReconcileEventSockets()
}

type pluginNameLocks struct {
	mu   sync.Mutex
	held map[string]struct{}
}

func (l *pluginNameLocks) tryLock(name string) bool {
	l.mu.Lock()

	defer l.mu.Unlock()

	if _, exists := l.held[name]; exists {
		return false
	}

	l.held[name] = struct{}{}

	return true
}

func (l *pluginNameLocks) unlock(name string) {
	l.mu.Lock()

	defer l.mu.Unlock()

	delete(l.held, name)
}

type telemetryAPI struct {
	store      StateStore
	history    *historyapi.Service
	logger     *slog.Logger
	controller TelemetryController
	session    TelemetrySession
	events     managementPublisher
	actionRoot context.Context
	mu         sync.Mutex
}

type opkgAPI struct {
	manager    opkg.Manager
	logger     *slog.Logger
	actionRoot context.Context
}

type selfUpdateAPI struct {
	service    SelfUpdateService
	logger     *slog.Logger
	actionRoot context.Context
}

type serviceAPI struct {
	manager       initd.Manager
	logger        *slog.Logger
	actionRoot    context.Context
	actionTimeout time.Duration
}

type managementPublisher struct {
	publisher ManagementEventPublisher
	logger    *slog.Logger
}

func (p managementPublisher) publish(topic string, publish func(ManagementEventPublisher) error) {
	if p.publisher == nil {
		return
	}

	if err := publish(p.publisher); err != nil {
		p.logger.Warn("internal event publish failed", "topic", topic, "error", err)
	}
}

// New constructs a management Handler.
func New(cfg Config) *Handler {
	if cfg.Runtime == nil {
		panic("mgmt: Config.Runtime is required")
	}

	if cfg.PluginSource == nil {
		panic("mgmt: Config.PluginSource is required")
	}

	if cfg.ServiceActionRoot == nil {
		cfg.ServiceActionRoot = context.Background()
	}

	if cfg.ServiceActionTimeout <= 0 {
		cfg.ServiceActionTimeout = serviceActionTimeout
	}

	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.DiscardHandler)
	}

	platform := cfg.Platform

	if platform.GOOS == "" {
		platform.GOOS = runtime.GOOS
	}

	if platform.GOARCH == "" {
		platform.GOARCH = runtime.GOARCH
	}

	if cfg.DaemonVersion == "" {
		cfg.DaemonVersion = "dev"
	}

	if cfg.RepositoryTarget == "" {
		cfg.RepositoryTarget = repositoryTargetForGOARCH(platform.GOARCH)
	}

	logger := cfg.Logger
	publisher := managementPublisher{publisher: cfg.EventPublisher, logger: logger}
	repositoryService := cfg.RepositoryService

	if service, ok := repositoryService.(*pluginrepo.Service); ok && service == nil {
		repositoryService = nil
	}

	handler := &Handler{
		plugins: &pluginsAPI{
			stagingDir:           cfg.StagingDir,
			userPluginsDir:       cfg.UserPluginsDir,
			maxUploadBytes:       cfg.MaxUploadBytes,
			platform:             platform,
			store:                cfg.Store,
			actionRoot:           cfg.ServiceActionRoot,
			opkg:                 cfg.OpkgManager,
			pluginSource:         cfg.PluginSource,
			runtime:              cfg.Runtime,
			capabilityController: cfg.PersistentRCICapabilityController,
			history:              cfg.History,
			eventSockets:         cfg.EventSockets,
			activationGates:      cfg.ActivationGates,
			deviceFacts:          cfg.DeviceFacts,
			logger:               logger,
			events:               publisher,
			removeAll:            os.RemoveAll,
			extractZip:           extractZip,
			newTimer:             time.After,
			removalWatchdog:      30 * time.Second,
			names:                newNameCache(),
			nameLocks:            &pluginNameLocks{held: make(map[string]struct{})},
			repository:           repositoryService,
			pluginStorage:        cfg.PluginStorage,
			repositoryDefault:    cfg.DefaultRepository,
			daemonVersion:        cfg.DaemonVersion,
			repositoryTarget:     cfg.RepositoryTarget,
		},
		telemetry: &telemetryAPI{
			store:      cfg.Store,
			history:    cfg.History,
			logger:     logger,
			controller: cfg.TelemetryController,
			session:    cfg.TelemetrySession,
			events:     publisher,
			actionRoot: cfg.ServiceActionRoot,
		},
		opkg:       &opkgAPI{manager: cfg.OpkgManager, logger: logger, actionRoot: cfg.ServiceActionRoot},
		selfUpdate: &selfUpdateAPI{service: cfg.SelfUpdate, logger: logger, actionRoot: cfg.ServiceActionRoot},
		service: &serviceAPI{
			manager:       cfg.ServiceManager,
			logger:        logger,
			actionRoot:    cfg.ServiceActionRoot,
			actionTimeout: cfg.ServiceActionTimeout,
		},
	}

	if cfg.History != nil {
		handler.history = &historyAPI{
			store:     cfg.Store,
			history:   cfg.History,
			logger:    logger,
			nameLocks: handler.plugins.nameLocks,
		}
	}

	handler.telemetry.watchSessionLoss(cfg.ServiceActionRoot)

	return handler
}

// Register wires the management routes onto mux. Method-qualified patterns give a
// 405 for the wrong verb for free (Go 1.22+ ServeMux).
func (h *Handler) Register(mux *http.ServeMux) {
	h.plugins.register(mux)
	h.telemetry.register(mux)
	h.opkg.register(mux)
	h.selfUpdate.register(mux)
	h.service.register(mux)

	if h.history != nil {
		h.history.register(mux)
	}
}

func (h *pluginsAPI) register(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/mgmt/upload", h.handleUpload)
	mux.HandleFunc("GET /api/mgmt/repository", h.handleRepositoryStatus)
	mux.HandleFunc("POST /api/mgmt/repository/settings", h.handleRepositorySettings)
	mux.HandleFunc("POST /api/mgmt/repository/refresh", h.handleRepositoryRefresh)
	mux.HandleFunc("GET /api/mgmt/repository/catalog", h.handleRepositoryCatalog)
	mux.HandleFunc("POST /api/mgmt/repository/install", h.handleRepositoryInstall)
	mux.HandleFunc("GET /api/mgmt/list", h.handleList)
	mux.HandleFunc("POST /api/mgmt/approve", h.handleApprove)
	mux.HandleFunc("POST /api/mgmt/deny", h.handleDeny)
	mux.HandleFunc("POST /api/mgmt/enable", h.handleEnable)
	mux.HandleFunc("POST /api/mgmt/disable", h.handleDisable)
	mux.HandleFunc("POST /api/mgmt/delete", h.handleDelete)
	mux.HandleFunc("GET /api/mgmt/delete-packages/{name}", h.handleDeletePackages)
	mux.HandleFunc("POST /api/mgmt/restart", h.handleRestart)
	mux.HandleFunc("GET /api/mgmt/runtime", h.handleRuntime)
	mux.HandleFunc("POST /api/mgmt/capability", h.handleCapability)
}

// opkgContext returns a daemon-lifetime-derived context bounded by opkgTimeout,
// so a client disconnect cannot abort a partial package operation while daemon
// shutdown still cancels it.
func opkgContext(root context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(root, opkgTimeout)
}

// ActivationBlocker is one unmet activation prerequisite of an approved service backend: the
// backend will not start (or serve) until it is resolved. Reason and Prerequisite values are pinned by
// contracts/mgmt/fixtures/enums.json.
type ActivationBlocker struct {
	Capability   string                      `json:"capability"`
	Reason       backend.BlockerReason       `json:"reason"`
	Prerequisite backend.BlockerPrerequisite `json:"prerequisite,omitempty"`
}

// WidgetView is the page's optional dashboard tile declaration in the management list.
type WidgetView struct {
	Size manifest.Size `json:"size"`
}

// ListEntry is one plugin as surfaced by the list. It merges manifest display
// fields with runtime state and the client-facing backend descriptor. Names holds the
// manifest label, description and removal note translated into each declared locale whose catalog
// has them, so the host shows a plugin that does not run without a catalog request.
// Icon is the manifest's relative path to the plugin's SVG icon; the host builds the URL itself, as for the entry.
// Stylesheet says whether the plugin ships an index.css, so the host asks for it only then; a client that finds the
// field absent (an older mndwd) asks for the file as before.
type ListEntry struct {
	Name             string                      `json:"name"`
	Type             string                      `json:"type"`
	Version          string                      `json:"version"`
	Label            string                      `json:"label"`
	Description      string                      `json:"description,omitempty"`
	RemovalNote      string                      `json:"removalNote,omitempty"`
	Names            map[string]PluginName       `json:"names,omitempty"`
	Entry            string                      `json:"entry"`
	Icon             string                      `json:"icon,omitempty"`
	Stylesheet       *bool                       `json:"stylesheet,omitempty"`
	Source           state.Source                `json:"source"`
	Approval         state.Approval              `json:"approval"`
	InstallDigest    string                      `json:"installDigest,omitempty"`
	Enabled          bool                        `json:"enabled"`
	InstalledAt      string                      `json:"installedAt,omitempty"`
	Origin           *state.PluginOrigin         `json:"origin,omitempty"`
	Capabilities     []string                    `json:"capabilities,omitempty"`
	CapabilityGrants map[string]bool             `json:"capabilityGrants,omitempty"`
	RenamedFrom      []string                    `json:"renamedFrom,omitempty"`
	Size             *manifest.Size              `json:"size,omitempty"`
	Route            string                      `json:"route,omitempty"`
	Frame            *bool                       `json:"frame,omitempty"`
	Widget           *WidgetView                 `json:"widget,omitempty"`
	I18n             *manifest.I18n              `json:"i18n,omitempty"`
	Backend          *manifest.BackendDescriptor `json:"backend"`
	Review           *manifest.ApprovalReview    `json:"review,omitempty"`
	Runtime          *backend.RuntimeStatusView  `json:"runtime,omitempty"`
	PendingUpdate    *pendingUpdateView          `json:"pendingUpdate,omitempty"`
	// ActivationBlockers lists the unmet activation prerequisites of an approved service backend, whatever its runtime
	// state: all of them while it is enabled, only the device conditions (router-mode, mws-component, device-mode)
	// while it is disabled.
	ActivationBlockers []ActivationBlocker `json:"activationBlockers,omitempty"`
	Lock               *PluginLock         `json:"lock,omitempty"`
	// RepositoryUpdate is the newer version the stored repository index offers an approved plugin installed from the
	// active repository; Withdrawn says the repository withdrew the installed version. Both come from the stored
	// index, without a network request.
	RepositoryUpdate *repositoryUpdateView `json:"repositoryUpdate,omitempty"`
	Withdrawn        *withdrawnView        `json:"withdrawn,omitempty"`
}

func (h *pluginsAPI) handleList(w http.ResponseWriter, r *http.Request) {
	if h.deviceFacts != nil {
		h.deviceFacts.LearnDeviceFactsWithCookie(r.Context(), r.Header.Get("Cookie"))
	}

	entries, refused, err := h.buildListWithRefused()
	if err != nil {
		httpx.WriteError(w, h.logger, err)

		return
	}

	body := map[string]any{"plugins": entries}

	// The key is absent when nothing is refused, so a list from a healthy device reads as before.
	if len(refused) > 0 {
		body["refused"] = refused
	}

	httpx.WriteJSON(w, h.logger, http.StatusOK, body)
}

// buildList merges uploaded plugins (from state) with builtin plugins (scanned from
// disk) into a single, name-sorted view. Builtin manifests always come from disk;
// state supplies their persisted enabled flag.
func (h *pluginsAPI) buildList() ([]ListEntry, *httpx.APIError) {
	entries, _, err := h.buildListWithRefused()

	return entries, err
}

// buildListWithRefused is buildList plus the installed plugins whose stored manifest this mndwd refuses. Those have
// no list entry (nothing about them can run or be shown from a manifest that is not trusted), so they come back as
// their own small records, built from the state record only.
func (h *pluginsAPI) buildListWithRefused() ([]ListEntry, []RefusedEntry, *httpx.APIError) {
	snap := h.store.Snapshot()
	builtinPlugins, err := h.pluginSource.ListBuiltins()
	if err != nil {
		return nil, nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "cannot read builtin plugins dir")
	}

	builtinsByName := make(map[string]*registry.Plugin, len(builtinPlugins))
	builtinNames := make(map[string]struct{}, len(builtinPlugins))

	for _, plugin := range builtinPlugins {
		builtinsByName[plugin.Name] = plugin
		builtinNames[plugin.Name] = struct{}{}
	}

	entries := make([]ListEntry, 0, len(snap.Plugins))
	refused := []RefusedEntry{}
	repositoryData := h.repositoryListData(builtinNames)

	for _, p := range snap.Plugins {
		if p.Source == state.SourceBuiltin {
			plugin, exists := builtinsByName[p.Name]

			if !exists {
				continue
			}

			entries = append(entries, h.entryFrom(plugin.Manifest, state.SourceBuiltin, state.ApprovalApproved, plugin.Enabled, plugin.Dir, p.InstalledAt))

			continue
		}

		m, err := manifest.Validate(p.Manifest)
		if err != nil {
			// The manifest was accepted when the plugin was installed, so this mndwd now holds it to stricter rules
			// (or the state file was edited). The plugin does not start; the list still names it, with the reason,
			// so the person can delete it. One such record never fails the rest of the list.
			h.logger.Error("stored manifest failed re-validation", "plugin", p.Name, "error", err)

			refused = append(refused, refusedEntryFrom(p, err))

			continue
		}

		dir := filepath.Join(h.userPluginsDir, p.Name)

		if p.Approval == state.ApprovalPending {
			dir = installStagePath(h.stagingDir, p)
		}

		entry := h.entryFromWithOptions(m, p.Source, p.Origin, p.Approval, p.Enabled, dir, p.InstalledAt, p.Name, true)

		if p.Approval == state.ApprovalPending && validInstallDigest(p.InstallDigest) {
			entry.InstallDigest = p.InstallDigest
		}

		repositoryData.annotate(&entry, p)

		if p.Approval == state.ApprovalApproved && !p.RemovalPending && p.PendingUpdate != nil &&
			p.PendingUpdate.Phase == state.PendingUpdatePhaseStaged {
			stagedManifest, err := manifest.Validate(p.PendingUpdate.Manifest)
			if err != nil {
				h.logger.Error("staged update manifest failed re-validation", "plugin", p.Name, "error", err)
			} else {
				stagedDir := filepath.Join(h.stagingDir, updateStageName(p.Name, p.PendingUpdate.Digest))
				stagedSource := state.SourceUpload

				if p.PendingUpdate.Origin != nil {
					stagedSource = state.SourceRegistry
				}

				entry.PendingUpdate = &pendingUpdateView{
					Digest: p.PendingUpdate.Digest, Version: p.PendingUpdate.Version,
					UploadedAt: p.PendingUpdate.UploadedAt.UTC().Format(time.RFC3339Nano), Size: p.PendingUpdate.Size,
					NeedsApproval: pendingChanges(p.PendingUpdate).NeedsApproval,
					Changes:       pendingChanges(p.PendingUpdate),
					Entry: h.entryFromWithOptions(stagedManifest, stagedSource, p.PendingUpdate.Origin, p.Approval, p.Enabled,
						stagedDir, time.Time{}, updateNameCacheKey(p.Name), false),
				}
			}
		}

		entries = append(entries, entry)
	}

	for _, plugin := range builtinPlugins {
		if _, exists := snap.Plugins[plugin.Name]; exists {
			continue
		}

		entries = append(entries, h.entryFrom(plugin.Manifest, state.SourceBuiltin, state.ApprovalApproved, true, plugin.Dir, time.Time{}))
	}

	slices.SortFunc(entries, func(left, right ListEntry) int { return cmp.Compare(left.Name, right.Name) })

	listed := make(map[string]bool, len(entries))

	for _, entry := range entries {
		listed[entry.Name] = true

		if entry.PendingUpdate != nil {
			listed[updateNameCacheKey(entry.Name)] = true
		}
	}

	h.names.retain(listed)

	slices.SortFunc(refused, func(left, right RefusedEntry) int { return cmp.Compare(left.Name, right.Name) })

	return entries, refused, nil
}

// entryFrom projects a validated manifest plus runtime state into a ListEntry.
func (h *pluginsAPI) entryFrom(m *manifest.Manifest, source state.Source, approval state.Approval, enabled bool, dir string, installedAt time.Time) ListEntry {
	var origin *state.PluginOrigin

	if source == state.SourceRegistry && h.store != nil {
		if plugin, exists := h.store.Get(m.Name); exists {
			origin = plugin.Origin
		}
	}

	return h.entryFromWithOptions(m, source, origin, approval, enabled, dir, installedAt, m.Name, true)
}

func updateNameCacheKey(name string) string {
	return name + "\x00pending-update"
}

func (h *pluginsAPI) entryFromWithOptions(
	m *manifest.Manifest,
	source state.Source,
	origin *state.PluginOrigin,
	approval state.Approval,
	enabled bool,
	dir string,
	installedAt time.Time,
	cacheKey string,
	installedState bool,
) ListEntry {
	e := ListEntry{
		Name:        m.Name,
		Type:        string(m.Type),
		Version:     m.Version,
		Label:       m.Label,
		Description: m.Description,
		RemovalNote: m.RemovalNote,
		Entry:       m.Entry,
		Icon:        m.Icon,
		Source:      source,
		Origin:      clonePluginOrigin(origin),
		Approval:    approval,
		Enabled:     enabled,
		Route:       m.Route,
		Backend:     manifest.Descriptor(m),
		Review:      manifest.Review(m),
		Lock:        readPluginLock(dir),
	}

	hasStylesheet := pluginHasFile(dir, "index.css")
	e.Stylesheet = &hasStylesheet

	if source == state.SourceBuiltin {
		e.RenamedFrom = pluginrename.OldNames(m.Name)
	}

	if m.Type == manifest.TypeWidget {
		size := m.Size
		e.Size = &size
	}

	if m.Type == manifest.TypePage && m.Widget != nil {
		e.Widget = &WidgetView{Size: m.Widget.Size}
	}

	if m.Type == manifest.TypePage && !m.Frame {
		frame := false
		e.Frame = &frame
	}

	if m.I18n.DefaultLocale != "" {
		i18n := m.I18n
		e.I18n = &i18n
		e.Names = h.names.lookup(h.logger, e.Name, cacheKey, dir, m, installedAt)
	}

	if !installedAt.IsZero() {
		e.InstalledAt = installedAt.UTC().Format(time.RFC3339Nano)
	}

	for _, capability := range m.Capabilities {
		if e.Capabilities == nil {
			e.Capabilities = make([]string, 0, len(m.Capabilities))
		}

		e.Capabilities = append(e.Capabilities, capability)

		if !manifest.IsPersistentRCICapability(capability) {
			continue
		}

		if installedState && h.store.HasCapabilityGrant(e.Name, capability) {
			if e.CapabilityGrants == nil {
				e.CapabilityGrants = make(map[string]bool)
			}

			e.CapabilityGrants[capability] = true
		}
	}

	if installedState && approval == state.ApprovalApproved {
		if h.activationGates != nil {
			for _, blocker := range h.activationGates.EvaluateManifest(e.Name, m) {
				// A disabled entry carries only what the device sets, so its row can say why it cannot be enabled.
				if !enabled && !blocker.DeviceCondition() {
					continue
				}

				e.ActivationBlockers = append(e.ActivationBlockers, ActivationBlocker{
					Capability:   blocker.Capability,
					Reason:       blocker.Reason,
					Prerequisite: blocker.Prerequisite,
				})
			}
		}
	}

	if installedState && m.Backend.Kind != manifest.BackendKindNone {
		status := h.runtime.Status(e.Name)
		view := h.projectRuntimeStatus(m, approval, enabled, status, len(e.ActivationBlockers) > 0)
		e.Runtime = &view
	}

	return e
}

func (h *pluginsAPI) projectRuntimeStatus(
	m *manifest.Manifest,
	approval state.Approval,
	enabled bool,
	status backend.RuntimeStatus,
	blocked bool,
) backend.RuntimeStatusView {
	view := backend.ProjectRuntimeStatus(status)

	switch {
	case approval != state.ApprovalApproved:
		view.State = backend.BackendStateNotApproved
	case !enabled:
		view.State = backend.BackendStateDisabled
	case blocked:
		view.State = backend.BackendStateBlocked
	case h.runtime.IsMaintenance(m.Name):
		view.State = backend.BackendStateMaintenance
	case m.Backend.Kind == manifest.BackendKindExec:
		view.State = backend.BackendStateReady
	case m.Backend.Kind != manifest.BackendKindService:
		view.State = backend.BackendStateUnavailable
	case status.Compatible != nil && !*status.Compatible:
		view.State = backend.BackendStateIncompatible
	case m.Backend.ProtocolVersion <= 0 || !h.runtime.SupportsProtocol(m.Backend.ProtocolVersion):
		view.State = backend.BackendStateIncompatible
	case len(h.runtime.MissingHost(m.Backend.HostServices)) > 0:
		view.State = backend.BackendStateIncompatible
	}

	if view.State != backend.BackendStateUnavailable {
		view.Reason = ""
	}

	return view
}

// nameRequest is the shared body of approve/deny/delete. KeepData is read by delete only: the
// operator chooses to keep the plugin's data folder instead of the default, which removes it.
type nameRequest struct {
	Name           string   `json:"name"`
	Update         string   `json:"update,omitempty"`
	Install        string   `json:"install,omitempty"`
	KeepData       bool     `json:"keepData,omitempty"`
	DeleteHistory  *bool    `json:"deleteHistory,omitempty"`
	DeletePackages bool     `json:"deletePackages,omitempty"`
	Packages       []string `json:"packages,omitempty"`
}

// decodeName reads and lightly validates the {name} body common to the lifecycle
// endpoints.
func decodeName(_ http.ResponseWriter, r *http.Request) (string, *httpx.APIError) {
	req, apiErr := decodeNameRequest(r)

	if apiErr != nil {
		return "", apiErr
	}

	return req.Name, nil
}

func decodeNameRequest(r *http.Request) (nameRequest, *httpx.APIError) {
	var req nameRequest

	defer func() {
		_ = r.Body.Close()
	}()

	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		return nameRequest{}, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "request body must be JSON with a name field")
	}

	if req.Name == "" {
		return nameRequest{}, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "name is required")
	}

	return req, nil
}
