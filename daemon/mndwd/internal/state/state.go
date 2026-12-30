// Package state owns state.json: the single durable record of installed plugins,
// their approval/enable status, and the security audit trail. It is held in memory
// behind a mutex and persisted atomically (tmp + rename) so a crash mid-write can
// never corrupt the last good state.
package state

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"time"
	"unicode/utf8"

	"mndwd/internal/fsutil"
	"mndwd/internal/pluginrename"
)

// schemaVersion is the first released state format. Older pre-alpha state is
// deliberately not field-migrated: it is preserved as a backup and plugins are
// reinstalled with an explicit provenance.
const schemaVersion = 1

// MaxAuditEntries bounds the persisted security audit trail.
const MaxAuditEntries = 256

var renameBackupFile = os.Rename

// Approval is a plugin backend's approval status. Plugins without a backend are installed
// directly as approved because they expose no executable server-side code.
type Approval string

const (
	ApprovalPending  Approval = "pending"
	ApprovalApproved Approval = "approved"
)

// Source identifies whether a plugin came from the builtin package, an upload, or a verified repository.
type Source string

const (
	SourceBuiltin  Source = "builtin"
	SourceRegistry Source = "registry"
	SourceUpload   Source = "upload"
)

// PluginOrigin records the signed repository identity and archive digest for a repository install.
type PluginOrigin struct {
	KeyID    string `json:"keyId"`
	AuthorID string `json:"authorId"`
	// AuthorName is the author's display name from the signed index. It is shown to the user only; the device does
	// not verify authorship by it. Records written before the field existed have none.
	AuthorName string `json:"authorName,omitempty"`
	SHA256     string `json:"sha256"`
}

// MaxAuthorNameRunes caps PluginOrigin.AuthorName so one index cannot grow the state file.
const MaxAuthorNameRunes = 64

// Plugin is one plugin's durable record. Manifest holds the exact validated
// manifest bytes so descriptors can be rebuilt without re-reading the plugin dir;
// the denormalized display fields are conveniences for the list API.
//
// RemovalCleanup is the state of the plugin's removal script during a delete: "started" before it runs, then its
// result ("done", "failed" or "timeout"). A repeated delete, or a cleanup of the whole installation, that finds any
// value does not run the script again. A mark counts while the plugin is being deleted (RemovalPending) or stays off.
// It goes when the plugin is used again: at the start of mndwd for an enabled plugin that is not RemovalPending,
// before the backends start, and when the plugin is enabled. It is not cleared by an update, and it goes with the
// record.
type Plugin struct {
	Name             string          `json:"name"`
	Source           Source          `json:"source"`
	Type             string          `json:"type"`
	Version          string          `json:"version"`
	Label            string          `json:"label"`
	Approval         Approval        `json:"approval"`
	InstallDigest    string          `json:"installDigest,omitempty"`
	Enabled          bool            `json:"enabled"`
	RemovalPending   bool            `json:"removalPending,omitempty"`
	RemovalCleanup   string          `json:"removalCleanup,omitempty"`
	Manifest         json.RawMessage `json:"manifest"`
	InstalledAt      time.Time       `json:"installedAt"`
	InstalledVersion string          `json:"installedVersion,omitempty"`
	ActiveVersion    string          `json:"activeVersion,omitempty"`
	ActiveVersionDir string          `json:"activeVersionDir,omitempty"`
	Origin           *PluginOrigin   `json:"origin,omitempty"`
	PendingUpdate    *PendingUpdate  `json:"pendingUpdate,omitempty"`
}

// PendingUpdate records an archive staged for an installed plugin and the durable phase needed to recover an
// interrupted swap.
type PendingUpdate struct {
	Digest     string          `json:"digest"`
	Version    string          `json:"version"`
	Manifest   json.RawMessage `json:"manifest"`
	UploadedAt time.Time       `json:"uploadedAt"`
	Size       int64           `json:"size"`
	Changes    json.RawMessage `json:"changes,omitempty"`
	Phase      string          `json:"phase"`
	Origin     *PluginOrigin   `json:"origin,omitempty"`
}

const (
	PendingUpdatePhaseStaged   = "staged"
	PendingUpdatePhaseApplying = "applying"
)

// AuditEntry is one durable, security-relevant state change.
type AuditEntry struct {
	Time   time.Time `json:"time"`
	Action string    `json:"action"`
	Plugin string    `json:"plugin"`
	Detail string    `json:"detail,omitempty"`
}

// State is the whole persisted document.
type State struct {
	Version          int                        `json:"version"`
	Plugins          map[string]*Plugin         `json:"plugins"`
	CapabilityGrants map[string]map[string]bool `json:"capabilityGrants,omitempty"`
	Settings         Settings                   `json:"settings,omitempty"`
	Audit            []AuditEntry               `json:"audit"`
}

type Settings struct {
	BackgroundTelemetry bool                `json:"backgroundTelemetry"`
	PersistentRCI       *bool               `json:"persistentRci,omitempty"`
	Repository          *RepositorySettings `json:"repository,omitempty"`
	HistoryLimitBytes   int64               `json:"historyLimitBytes,omitempty"`
}

// RepositorySettings overrides the compiled repository address and optionally its public key. An empty key uses the
// daemon's compiled default keys.
type RepositorySettings struct {
	URL       string `json:"url"`
	PublicKey string `json:"publicKey,omitempty"`
}

// Store is the concurrency-safe, atomically-persisted owner of a State.
type Store struct {
	path     string
	mu       sync.Mutex
	state    *State
	revision uint64
}

// Open loads the store at path, creating the parent directory and an empty state
// if none exists. A corrupt state.json is preserved with a timestamped backup
// before fresh empty state is written.
func Open(path string, loggers ...*slog.Logger) (*Store, error) {
	logger := slog.Default()

	if len(loggers) > 0 && loggers[0] != nil {
		logger = loggers[0]
	}

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, fmt.Errorf("create state dir: %w", err)
	}

	st, err := load(path, logger)
	if err != nil {
		return nil, err
	}

	migrateRenamedBuiltins(st)

	store := &Store{path: path, state: st}

	// Persist immediately so a fresh install lands a valid file on disk.
	if err := store.persist(st); err != nil {
		return nil, err
	}

	return store, nil
}

func migrateRenamedBuiltins(st *State) {
	for _, rename := range pluginrename.All() {
		plugin, hasOldPlugin := st.Plugins[rename.From]

		if hasOldPlugin && plugin.Source != SourceBuiltin {
			continue
		}

		if hasOldPlugin {
			if _, targetExists := st.Plugins[rename.To]; !targetExists {
				plugin.Name = rename.To
				plugin.Manifest = refreshBuiltinManifestName(plugin.Manifest, rename.To)
				st.Plugins[rename.To] = plugin
			}

			delete(st.Plugins, rename.From)
		}

		oldGrants, hasOldGrants := st.CapabilityGrants[rename.From]

		if !hasOldGrants {
			continue
		}

		newGrants := st.CapabilityGrants[rename.To]

		if newGrants == nil {
			st.CapabilityGrants[rename.To] = oldGrants
		} else {
			for capability, enabled := range oldGrants {
				if _, exists := newGrants[capability]; !exists {
					newGrants[capability] = enabled
				}
			}
		}

		delete(st.CapabilityGrants, rename.From)
	}
}

func refreshBuiltinManifestName(raw json.RawMessage, newName string) json.RawMessage {
	var storedManifest map[string]json.RawMessage

	if err := json.Unmarshal(raw, &storedManifest); err != nil || storedManifest == nil {
		return raw
	}

	encodedName, err := json.Marshal(newName)
	if err != nil {
		return raw
	}

	storedManifest["name"] = encodedName

	refreshed, err := json.Marshal(storedManifest)
	if err != nil {
		return raw
	}

	return refreshed
}

// ReadOnly loads a state snapshot without creating directories, recovering
// corrupt data, or persisting an empty state when the file is absent.
func ReadOnly(path string) (*State, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return emptyState(), nil
		}

		return nil, fmt.Errorf("read state: %w", err)
	}

	if len(data) == 0 {
		return emptyState(), nil
	}

	var st State

	if err := json.Unmarshal(data, &st); err != nil {
		return nil, fmt.Errorf("decode state: %w", err)
	}

	dropInvalidPluginOrigins(&st, slog.Default())
	dropInvalidInstallDigests(&st, slog.Default())

	if !validState(&st) {
		return nil, fmt.Errorf("decode state: unsupported or invalid state")
	}

	if st.Plugins == nil {
		st.Plugins = map[string]*Plugin{}
	}

	return &st, nil
}

func load(path string, logger *slog.Logger) (*State, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return emptyState(), nil
		}

		return nil, fmt.Errorf("read state: %w", err)
	}

	if len(data) == 0 {
		return emptyState(), nil
	}

	var st State

	if err := json.Unmarshal(data, &st); err != nil {
		if err := backupCorruptState(path, logger); err != nil {
			return nil, err
		}

		return emptyState(), nil
	}

	dropInvalidPluginOrigins(&st, logger)
	dropInvalidInstallDigests(&st, logger)

	if !validState(&st) {
		// A structurally valid but unsupported state is just as unsafe to
		// reinterpret as corrupt JSON. Preserve it before starting empty.
		if err := backupCorruptState(path, logger); err != nil {
			return nil, err
		}

		return emptyState(), nil
	}

	if st.Plugins == nil {
		st.Plugins = map[string]*Plugin{}
	}

	dropInvalidPendingUpdates(&st, logger)

	return &st, nil
}

func backupCorruptState(path string, logger *slog.Logger) error {
	backupPath, err := fsutil.UniqueBackupPath(path, time.Now())
	if err != nil {
		return fmt.Errorf("choose corrupt state backup path: %w", err)
	}

	if err := renameBackupFile(path, backupPath); err != nil {
		return fmt.Errorf("preserve corrupt state as %s: %w", backupPath, err)
	}

	logger.Warn("corrupt state backed up", "path", backupPath)

	return nil
}

func validState(st *State) bool {
	if st.Version != schemaVersion {
		return false
	}

	for name, plugin := range st.Plugins {
		if plugin == nil || plugin.Name != name || plugin.Manifest == nil || len(plugin.Manifest) == 0 {
			return false
		}

		if err := validatePluginBase(name, plugin); err != nil {
			return false
		}
	}

	return true
}

func dropInvalidPluginOrigins(st *State, logger *slog.Logger) {
	for name, plugin := range st.Plugins {
		if plugin == nil || plugin.Origin == nil || (plugin.Source == SourceRegistry && validOrigin(plugin.Origin)) {
			continue
		}

		plugin.Source = SourceRegistry
		plugin.Origin = nil

		logger.Warn("invalid plugin origin dropped from state", "plugin", name)
	}
}

func dropInvalidInstallDigests(st *State, logger *slog.Logger) {
	for name, plugin := range st.Plugins {
		if plugin == nil || plugin.InstallDigest == "" {
			continue
		}

		if plugin.Source == SourceBuiltin || plugin.Approval != ApprovalPending {
			plugin.InstallDigest = ""

			logger.Warn("invalid install digest dropped from state", "plugin", name)

			continue
		}

		if !validLowerHex(plugin.InstallDigest, 64) {
			// Keep the marker so this record cannot fall back to name-only approval; deny can still remove it.
			logger.Warn("invalid pending install digest retained for denial", "plugin", name)
		}
	}
}

func validApproval(a Approval) bool {
	return a == ApprovalPending || a == ApprovalApproved
}

func validSource(s Source) bool {
	return s == SourceBuiltin || s == SourceRegistry || s == SourceUpload
}

// validatePlugin enforces the durable approval invariant: known source and
// approval values, and enabled implying approved. pending+enabled is invalid.
func validatePlugin(name string, p *Plugin) error {
	if err := validatePluginBase(name, p); err != nil {
		return err
	}

	if p.Origin != nil && (p.Source != SourceRegistry || !validOrigin(p.Origin)) {
		return fmt.Errorf("plugin %q: origin requires a registry source and valid origin", name)
	}

	if p.InstallDigest != "" && (p.Source == SourceBuiltin || p.Approval != ApprovalPending) {
		return fmt.Errorf("plugin %q: install digest requires a pending user plugin", name)
	}

	if p.PendingUpdate != nil && (p.Source == SourceBuiltin || p.Approval != ApprovalApproved) {
		return fmt.Errorf("plugin %q: pending update requires an approved user plugin", name)
	}

	if p.PendingUpdate != nil && p.PendingUpdate.Origin != nil && !validOrigin(p.PendingUpdate.Origin) {
		return fmt.Errorf("plugin %q: pending update has an invalid origin", name)
	}

	if p.PendingUpdate != nil && p.PendingUpdate.Phase != PendingUpdatePhaseStaged && p.PendingUpdate.Phase != PendingUpdatePhaseApplying {
		return fmt.Errorf("plugin %q: invalid pending update phase %q", name, p.PendingUpdate.Phase)
	}

	return nil
}

func validatePluginBase(name string, p *Plugin) error {
	if p == nil {
		return fmt.Errorf("plugin %q: nil record", name)
	}

	if !validSource(p.Source) {
		return fmt.Errorf("plugin %q: invalid source %q", name, p.Source)
	}

	if !validApproval(p.Approval) {
		return fmt.Errorf("plugin %q: invalid approval %q", name, p.Approval)
	}

	if p.Enabled && p.Approval != ApprovalApproved {
		return fmt.Errorf("plugin %q: enabled requires approved", name)
	}

	return nil
}

func validOrigin(origin *PluginOrigin) bool {
	if origin == nil || !validLowerHex(origin.KeyID, 16) || !validAuthorID(origin.AuthorID) {
		return false
	}

	if utf8.RuneCountInString(origin.AuthorName) > MaxAuthorNameRunes {
		return false
	}

	return validLowerHex(origin.SHA256, 64)
}

func validAuthorID(value string) bool {
	for position, char := range value {
		if char >= 'a' && char <= 'z' || char >= '0' && char <= '9' || position > 0 && char == '-' {
			continue
		}

		return false
	}

	return value != ""
}

func validLowerHex(value string, length int) bool {
	if len(value) != length {
		return false
	}

	for _, char := range value {
		if (char < '0' || char > '9') && (char < 'a' || char > 'f') {
			return false
		}
	}

	return true
}

func dropInvalidPendingUpdates(st *State, logger *slog.Logger) {
	for name, plugin := range st.Plugins {
		if plugin.PendingUpdate == nil {
			continue
		}

		if plugin.Source != SourceBuiltin && plugin.Approval == ApprovalApproved &&
			(plugin.PendingUpdate.Phase == PendingUpdatePhaseStaged || plugin.PendingUpdate.Phase == PendingUpdatePhaseApplying) &&
			(plugin.PendingUpdate.Origin == nil || validOrigin(plugin.PendingUpdate.Origin)) {
			continue
		}

		plugin.PendingUpdate = nil

		logger.Warn("invalid pending update dropped from state", "plugin", name)
	}
}

func emptyState() *State {
	return &State{
		Version: schemaVersion,
		Plugins: map[string]*Plugin{},
		Audit:   []AuditEntry{},
	}
}

// Snapshot returns a deep copy of the current state, safe to read and mutate
// without affecting the store.
func (s *Store) Snapshot() *State {
	s.mu.Lock()

	defer s.mu.Unlock()

	return clone(s.state)
}

// Get returns a copy of the named plugin's record and whether it exists.
func (s *Store) Get(name string) (*Plugin, bool) {
	s.mu.Lock()

	defer s.mu.Unlock()

	p, ok := s.state.Plugins[name]

	if !ok {
		return nil, false
	}

	return clonePlugin(p), true
}

// GetWithRevision returns a copy of the named plugin's record together with the
// revision the store was at. The revision advances after every successful Mutate,
// so a caller caching data derived from the record can compare revisions on a
// later read and know whether the record may have changed in between.
func (s *Store) GetWithRevision(name string) (*Plugin, bool, uint64) {
	s.mu.Lock()

	defer s.mu.Unlock()

	p, ok := s.state.Plugins[name]

	if !ok {
		return nil, false, s.revision
	}

	return clonePlugin(p), true, s.revision
}

// HasCapabilityGrant reports the authoritative value of a plugin capability grant. Missing
// plugins, capabilities, and nil maps all mean false.
func (s *Store) HasCapabilityGrant(plugin, capability string) bool {
	s.mu.Lock()

	defer s.mu.Unlock()

	return s.state.CapabilityGrants[plugin][capability]
}

// PersistentRCIEnabled reports the durable switch and whether it was explicitly set.
func (s *Store) PersistentRCIEnabled() (enabled bool, set bool) {
	s.mu.Lock()

	defer s.mu.Unlock()

	if s.state.Settings.PersistentRCI == nil {
		return false, false
	}

	return *s.state.Settings.PersistentRCI, true
}

// SetPersistentRCIEnabled persists the RCI session switch and its audit event atomically.
func (s *Store) SetPersistentRCIEnabled(enabled bool) error {
	return s.Mutate(func(st *State) error {
		value := enabled
		st.Settings.PersistentRCI = &value
		action := "persistent-rci-disable"

		if enabled {
			action = "persistent-rci-enable"
		}

		st.AppendAudit(action, "", "")

		return nil
	})
}

// SetCapabilityGrant persists one explicit capability grant and its audit event atomically.
func (s *Store) SetCapabilityGrant(plugin, capability string, enabled bool) error {
	return s.Mutate(func(st *State) error {
		if st.CapabilityGrants == nil {
			st.CapabilityGrants = make(map[string]map[string]bool)
		}

		if st.CapabilityGrants[plugin] == nil {
			st.CapabilityGrants[plugin] = make(map[string]bool)
		}

		st.CapabilityGrants[plugin][capability] = enabled
		action := "capability-disable"

		if enabled {
			action = "capability-enable"
		}

		st.AppendAudit(action, plugin, "capability="+capability)

		return nil
	})
}

// Mutate is the single mutation primitive. It clones the current state, applies fn
// (which may append audit entries), persists the result atomically, and only then
// swaps it in as the live state. If persistence fails the live state is left
// untouched, keeping memory and disk in agreement.
func (s *Store) Mutate(fn func(*State) error) error {
	s.mu.Lock()

	defer s.mu.Unlock()

	next := clone(s.state)

	if err := fn(next); err != nil {
		return err
	}

	for name, plugin := range next.Plugins {
		if err := validatePlugin(name, plugin); err != nil {
			return err
		}
	}

	if err := s.persist(next); err != nil {
		return err
	}

	s.state = next
	s.revision++

	return nil
}

// AppendAudit appends an audit entry stamped with the current time. Call inside a
// Mutate fn so it is persisted with the rest of the change.
func (st *State) AppendAudit(action, plugin, detail string) {
	st.Audit = append(st.Audit, AuditEntry{
		Time:   time.Now().UTC(),
		Action: action,
		Plugin: plugin,
		Detail: detail,
	})

	if len(st.Audit) > MaxAuditEntries {
		st.Audit = st.Audit[len(st.Audit)-MaxAuditEntries:]
	}
}

// persist atomically writes st to disk (tmp file in the same dir, fsync, rename).
func (s *Store) persist(st *State) error {
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal state: %w", err)
	}

	if err := fsutil.WriteFileAtomic(s.path, data, 0o600); err != nil {
		return fmt.Errorf("persist state: %w", err)
	}

	return nil
}

// clone deep-copies a State via JSON round-trip — correct for this small,
// plain-data document and immune to shared-map/slice aliasing bugs.
func clone(st *State) *State {
	data, err := json.Marshal(st)
	if err != nil {
		// State came from our own structs; marshaling cannot realistically fail.
		panic(fmt.Sprintf("state: clone marshal failed: %v", err))
	}

	var out State

	if err := json.Unmarshal(data, &out); err != nil {
		panic(fmt.Sprintf("state: clone unmarshal failed: %v", err))
	}

	if out.Plugins == nil {
		out.Plugins = map[string]*Plugin{}
	}

	if out.Audit == nil {
		out.Audit = []AuditEntry{}
	}

	return &out
}

func clonePlugin(p *Plugin) *Plugin {
	cp := *p
	cp.Origin = cloneOrigin(p.Origin)

	if p.Manifest != nil {
		cp.Manifest = append(json.RawMessage(nil), p.Manifest...)
	}

	if p.PendingUpdate != nil {
		pending := *p.PendingUpdate
		pending.Manifest = append(json.RawMessage(nil), p.PendingUpdate.Manifest...)
		pending.Changes = append(json.RawMessage(nil), p.PendingUpdate.Changes...)
		pending.Origin = cloneOrigin(p.PendingUpdate.Origin)
		cp.PendingUpdate = &pending
	}

	return &cp
}

func cloneOrigin(origin *PluginOrigin) *PluginOrigin {
	if origin == nil {
		return nil
	}

	cloned := *origin

	return &cloned
}
