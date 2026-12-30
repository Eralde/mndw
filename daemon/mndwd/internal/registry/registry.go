// Package registry resolves an installed plugin by name into its validated
// manifest, on-disk directory, and approval/enabled gate state.
package registry

import (
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/pluginrename"
	"mndwd/internal/state"
)

// Plugin is a resolved plugin ready to serve backend traffic.
type Plugin struct {
	// Name is the plugin's manifest name (also its dir name).
	Name string
	// Dir is the absolute directory the plugin's files live in.
	Dir string
	// Manifest is the re-validated manifest, the source of endpoint/ws routes.
	// The registry can return the same value to concurrent callers, so callers
	// must treat it as read-only.
	Manifest *manifest.Manifest
	// ManifestJSON is the normalized source JSON for builtins persisted to state.
	// The registry can return the same bytes to concurrent callers, so callers
	// must treat them as read-only.
	ManifestJSON []byte
	// Source is builtin or user (state.Source*).
	Source state.Source
	// Approval and Enabled are the runtime gate; only approved+enabled plugins serve.
	Approval state.Approval
	Enabled  bool
	// RemovalPending is the durable crash-recovery tombstone for cleanup.
	RemovalPending bool
	// UpdateRecoveryFailed blocks backend traffic while an applying journal remains unrepaired.
	UpdateRecoveryFailed bool
}

// BackendServable reports whether the plugin's backend may serve traffic: it
// must be approved, enabled, and clear of failed update recovery. It returns nil
// when servable, or the matching APIError.
func (p *Plugin) BackendServable() *httpx.APIError {
	if p.UpdateRecoveryFailed {
		return httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendBlocked,
			"plugin update recovery failed; delete the plugin to restore availability")
	}

	if p.Approval != state.ApprovalApproved {
		return httpx.NewError(http.StatusForbidden, httpx.CodeNotApproved, "plugin backend is not approved")
	}

	if !p.Enabled {
		return httpx.NewError(http.StatusForbidden, httpx.CodeDisabled, "plugin backend is disabled")
	}

	return nil
}

// Registry resolves plugin names against live state plus the builtin plugin dir.
type Registry struct {
	store      *state.Store
	userDir    string
	builtinDir string
	logger     *slog.Logger

	// Both caches are keyed by plugin name. User entries belong to one store
	// revision and are dropped when a later revision is seen; builtin entries are
	// valid while the manifest file keeps the same metadata. A packaged builtin
	// can carry mtime 0 and an unchanged size across a version bump, so the inode
	// and ctime join the key; an upgrade restarts the daemon and empties the cache,
	// which covers a same-inode rewrite within one ctime tick.
	mu            sync.Mutex
	usersRevision uint64
	users         map[string]*manifest.Manifest
	builtin       map[string]builtinManifestEntry

	removalMu sync.RWMutex
	removals  map[string]removalEntry
}

type removalEntry struct {
	count  int
	plugin *Plugin
	grants PersistentRCIGrants
}

// PersistentRCIGrants is the RCI access snapshot retained while a delete is running.
type PersistentRCIGrants struct {
	CanRead  bool
	CanWrite bool
}

type builtinManifestEntry struct {
	modTime     time.Time
	size        int64
	identity    fileIdentity
	identitySet bool
	manifest    *manifest.Manifest
	// manifestJSON is shared with callers and must stay read-only.
	manifestJSON []byte
}

// NewWithLogger constructs a Registry with a logger for builtin
// manifest validation warnings.
func NewWithLogger(store *state.Store, userDir, builtinDir string, logger *slog.Logger) *Registry {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	return &Registry{
		store:      store,
		userDir:    userDir,
		builtinDir: builtinDir,
		logger:     logger,
		users:      make(map[string]*manifest.Manifest),
		builtin:    make(map[string]builtinManifestEntry),
		removals:   make(map[string]removalEntry),
	}
}

// Resolve returns the named plugin, or false if no such plugin is installed. User
// plugins come from state (their exact validated manifest bytes); builtins always
// use their shipped manifest and use state only for the enabled flag. A stored user
// manifest that no longer validates is treated as not found: a manifest this mndwd refuses (a later release holds it to
// a stricter rule, or the state file was edited) must not open a backend route. The management list still names such
// a plugin, from its record, so it can be deleted. A name from a request path may contain separators
// or dot-dot after percent-decoding; only a single path element can name a plugin.
func (r *Registry) Resolve(name string) (*Plugin, bool) {
	if !singlePathElement(name) {
		return nil, false
	}

	if rec, ok, revision := r.store.GetWithRevision(name); ok {
		if rec.Source == state.SourceBuiltin {
			return r.resolveBuiltin(name, rec.Enabled && !rec.RemovalPending)
		}

		m, ok := r.userManifest(name, revision, rec.Manifest)

		if !ok {
			return nil, false
		}

		return &Plugin{
			Name:           name,
			Dir:            pluginDir(r.userDir, rec),
			Manifest:       m,
			Source:         rec.Source,
			Approval:       rec.Approval,
			Enabled:        rec.Enabled && !rec.RemovalPending,
			RemovalPending: rec.RemovalPending,
			UpdateRecoveryFailed: rec.PendingUpdate != nil &&
				rec.PendingUpdate.Phase == state.PendingUpdatePhaseApplying,
		}, true
	}

	return r.resolveBuiltin(name, true)
}

// singlePathElement reports whether name can name a plugin directory directly
// under the user or builtin root. Request paths are percent-decoded before
// PathValue, so separators and dot-dot must not reach filepath.Join.
func singlePathElement(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, `/\`)
}

// userManifest returns the validated form of a stored manifest. Validation is the
// expensive part of Resolve, so a result is reused until the store revision
// advances. A mutation replaces the whole cache: stale entries for removed or
// changed plugins are dropped instead of lingering for the process lifetime.
// Enabled, approval and directory stay out of the cache: they come from the
// record on every call.
func (r *Registry) userManifest(name string, revision uint64, data []byte) (*manifest.Manifest, bool) {
	r.mu.Lock()
	r.resetUsers(revision)

	m, cached := r.users[name]

	r.mu.Unlock()

	if cached {
		return m, true
	}

	m, err := manifest.Validate(data)
	if err != nil {
		return nil, false
	}

	r.mu.Lock()
	r.resetUsers(revision)

	r.users[name] = m

	r.mu.Unlock()

	return m, true
}

// resetUsers drops the validated user manifests unless they already belong to
// revision. The caller must hold r.mu.
func (r *Registry) resetUsers(revision uint64) {
	if r.usersRevision == revision {
		return
	}

	r.usersRevision = revision
	r.users = make(map[string]*manifest.Manifest)
}

// resolveBuiltin reads a builtin manifest through the cache. Packaged manifests
// can carry mtime 0 and keep the same size across a version bump, so the cache key
// also includes the inode and ctime; tar cannot set ctime and an atomic replacement
// changes the inode. An upgrade restarts the daemon and empties the cache, which
// covers a same-inode rewrite within one ctime tick.
func (r *Registry) resolveBuiltin(name string, enabled bool) (*Plugin, bool) {
	if !singlePathElement(name) || pluginrename.IsOldName(name) {
		return nil, false
	}

	if r.builtinDir == "" {
		return nil, false
	}

	dir := filepath.Join(r.builtinDir, name)
	manifestPath := filepath.Join(dir, "manifest.json")

	info, err := os.Stat(manifestPath)
	if err != nil {
		r.forgetBuiltin(name)

		return nil, false
	}

	r.mu.Lock()

	entry, cached := r.builtin[name]

	r.mu.Unlock()

	if !cached || !entry.matches(info) {
		entry, cached = r.loadBuiltin(name, manifestPath, info)

		if !cached {
			return nil, false
		}
	}

	// A directory alias or symlink can point at another plugin's manifest. Only
	// the name inside the manifest may answer for it, so an alias never gets a
	// cache entry and never serves.
	if entry.manifest == nil || entry.manifest.Name != name {
		r.forgetBuiltin(name)

		return nil, false
	}

	return &Plugin{
		Name:         name,
		Dir:          dir,
		Manifest:     entry.manifest,
		ManifestJSON: entry.manifestJSON,
		Source:       state.SourceBuiltin,
		Approval:     state.ApprovalApproved,
		Enabled:      enabled,
	}, true
}

// matches reports whether info describes the same version of the file that the
// entry was built from. When the platform cannot expose an inode and ctime, the
// modification time and size are the whole key.
func (e builtinManifestEntry) matches(info fs.FileInfo) bool {
	if !e.modTime.Equal(info.ModTime()) || e.size != info.Size() {
		return false
	}

	identity, ok := fileIdentityOf(info)

	if !ok || !e.identitySet {
		return true
	}

	return e.identity == identity
}

// loadBuiltin reads and validates a builtin manifest that is not in the cache or
// whose file metadata changed. The stat happens before the read so a rewrite
// during the read leaves metadata that disagrees with the stored bytes; the next
// Resolve then validates again instead of trusting the stale entry.
func (r *Registry) loadBuiltin(name, manifestPath string, info fs.FileInfo) (builtinManifestEntry, bool) {
	data, err := os.ReadFile(manifestPath)
	if err != nil {
		r.forgetBuiltin(name)

		return builtinManifestEntry{}, false
	}

	m, manifestJSON, err := manifest.ValidateCanonical(data)
	if err != nil {
		r.forgetBuiltin(name)

		return builtinManifestEntry{}, false
	}

	if m.Name != name {
		r.forgetBuiltin(name)

		return builtinManifestEntry{}, false
	}

	identity, identitySet := fileIdentityOf(info)

	entry := builtinManifestEntry{
		modTime:      info.ModTime(),
		size:         info.Size(),
		identity:     identity,
		identitySet:  identitySet,
		manifest:     m,
		manifestJSON: manifestJSON,
	}

	r.mu.Lock()

	r.builtin[name] = entry

	r.mu.Unlock()

	return entry, true
}

func (r *Registry) forgetBuiltin(name string) {
	r.mu.Lock()
	delete(r.builtin, name)
	r.mu.Unlock()
}

func pluginDir(userDir string, record *state.Plugin) string {
	defaultDir := filepath.Join(userDir, record.Name)

	if record.ActiveVersionDir == "" || !filepath.IsAbs(record.ActiveVersionDir) {
		return defaultDir
	}

	rel, err := filepath.Rel(userDir, record.ActiveVersionDir)
	if err != nil || !filepath.IsLocal(rel) {
		return defaultDir
	}

	return record.ActiveVersionDir
}

// ListBuiltins returns every valid builtin plugin and reports an
// unreadable builtin directory. Missing directories remain an empty result.
func (r *Registry) ListBuiltins() ([]*Plugin, error) {
	if r.builtinDir == "" {
		return nil, nil
	}

	entries, err := os.ReadDir(r.builtinDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}

		return nil, err
	}

	var plugins []*Plugin

	for _, entry := range entries {
		name := entry.Name()

		if pluginrename.IsOldName(name) {
			continue
		}

		pluginDir := filepath.Join(r.builtinDir, name)
		info, statErr := os.Stat(pluginDir)

		if statErr != nil || !info.IsDir() {
			continue
		}

		data, readErr := os.ReadFile(filepath.Join(pluginDir, "manifest.json"))

		if readErr != nil {
			continue
		}

		m, manifestJSON, verr := manifest.ValidateCanonical(data)

		if verr != nil {
			r.logger.Warn("builtin plugin has invalid manifest, skipping", "plugin", name, "error", verr)

			continue
		}

		enabled := true

		if record, exists := r.store.Get(name); exists && record.Source == state.SourceBuiltin {
			enabled = record.Enabled && !record.RemovalPending
		}

		plugins = append(plugins, &Plugin{
			Name:         name,
			Dir:          pluginDir,
			Manifest:     m,
			ManifestJSON: manifestJSON,
			Source:       state.SourceBuiltin,
			Approval:     state.ApprovalApproved,
			Enabled:      enabled,
		})
	}

	return plugins, nil
}

// AllBackendPlugins returns active plugins with backend capabilities. State
// records reserve names before approval filtering so state remains authoritative
// over same-name builtins. It is the list for socket bindings, activation facts and
// diagnostics; the backend runtime reconciles against ReconcileBackendPlugins.
func (r *Registry) AllBackendPlugins() []*Plugin {
	return r.backendPlugins(false)
}

// BeginRemoval retains the plugin and its current persistent-RCI grants while its delete is in flight.
func (r *Registry) BeginRemoval(name string) {
	r.removalMu.Lock()

	defer r.removalMu.Unlock()

	if entry, ok := r.removals[name]; ok {
		entry.count++
		r.removals[name] = entry

		return
	}

	plugin, _ := r.Resolve(name)
	entry := removalEntry{count: 1, plugin: plugin}
	entry.grants = PersistentRCIGrants{
		CanRead:  r.store.HasCapabilityGrant(name, manifest.PersistentRCISessionReadCapability),
		CanWrite: r.store.HasCapabilityGrant(name, manifest.PersistentRCISessionWriteCapability),
	}
	entry.grants.CanRead = entry.grants.CanRead || entry.grants.CanWrite
	r.removals[name] = entry
}

// EndRemoval releases the temporary plugin and grant snapshot after delete finishes.
func (r *Registry) EndRemoval(name string) {
	r.removalMu.Lock()

	defer r.removalMu.Unlock()

	entry, ok := r.removals[name]

	if !ok {
		return
	}

	if entry.count > 1 {
		entry.count--
		r.removals[name] = entry

		return
	}

	delete(r.removals, name)
}

// PersistentRCIGrantsForRemoval returns the pre-delete grants while a removal snapshot is active.
func (r *Registry) PersistentRCIGrantsForRemoval(name string) (PersistentRCIGrants, bool) {
	r.removalMu.RLock()

	defer r.removalMu.RUnlock()

	entry, ok := r.removals[name]

	return entry.grants, ok
}

// PersistentRCIBackendPlugins includes active plugins and snapshots held for in-flight deletes.
func (r *Registry) PersistentRCIBackendPlugins() []*Plugin {
	plugins := r.AllBackendPlugins()
	seen := make(map[string]struct{}, len(plugins))

	for _, plugin := range plugins {
		seen[plugin.Name] = struct{}{}
	}

	r.removalMu.RLock()

	removed := make([]*Plugin, 0, len(r.removals))

	for name, entry := range r.removals {
		if entry.plugin == nil || entry.plugin.Manifest.Backend.Kind == manifest.BackendKindNone {
			continue
		}

		if _, ok := seen[name]; ok {
			continue
		}

		removed = append(removed, entry.plugin)
	}

	r.removalMu.RUnlock()

	slices.SortFunc(removed, func(left, right *Plugin) int { return strings.Compare(left.Name, right.Name) })

	return append(plugins, removed...)
}

// ReconcileBackendPlugins is the list the backend runtime reconciles against:
// every approved plugin with a backend, a disabled or removal-pending one
// included (Enabled false, RemovalPending kept). The runtime reads a plugin that
// is missing from its list as removed and refuses to start it again until it is
// installed anew, so a plugin that is only disabled must stay in this list.
func (r *Registry) ReconcileBackendPlugins() []*Plugin {
	return r.backendPlugins(true)
}

func (r *Registry) backendPlugins(withInactive bool) []*Plugin {
	snapshot := r.store.Snapshot()
	reserved := make(map[string]struct{}, len(snapshot.Plugins))
	userNames := make([]string, 0, len(snapshot.Plugins))

	for name := range snapshot.Plugins {
		reserved[name] = struct{}{}
		userNames = append(userNames, name)
	}

	slices.Sort(userNames)

	plugins := make([]*Plugin, 0)

	for _, name := range userNames {
		record := snapshot.Plugins[name]
		recoveryFailed := record != nil && record.PendingUpdate != nil &&
			record.PendingUpdate.Phase == state.PendingUpdatePhaseApplying

		if record == nil || record.Approval != state.ApprovalApproved || ((!record.Enabled || recoveryFailed) && !withInactive) {
			continue
		}

		plugin, ok := r.Resolve(name)

		if !ok || plugin.Manifest.Backend.Kind == manifest.BackendKindNone {
			continue
		}

		if recoveryFailed {
			plugin.Enabled = false
		}

		plugins = append(plugins, plugin)
	}

	builtins, _ := r.ListBuiltins()

	slices.SortFunc(builtins, func(left, right *Plugin) int { return strings.Compare(left.Name, right.Name) })

	for _, plugin := range builtins {
		if _, exists := reserved[plugin.Name]; exists || (!plugin.Enabled && !withInactive) ||
			plugin.Manifest.Backend.Kind == manifest.BackendKindNone {
			continue
		}

		plugins = append(plugins, plugin)
	}

	return plugins
}
