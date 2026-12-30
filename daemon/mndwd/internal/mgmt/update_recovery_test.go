package mgmt

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"mndwd/internal/opkg"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

type mutateCountingStore struct {
	StateStore
	mutations int
}

func (s *mutateCountingStore) Mutate(mutate func(*state.State) error) error {
	s.mutations++

	return s.StateStore.Mutate(mutate)
}

type alwaysFailStateStore struct {
	StateStore
	mutations int
}

func (s *alwaysFailStateStore) Mutate(func(*state.State) error) error {
	s.mutations++

	return errors.New("injected persistent state write failure")
}

func newUpdateRecoveryHandler(t *testing.T) (*Handler, *state.Store, Config) {
	t.Helper()

	root := t.TempDir()
	cfg := Config{
		StagingDir:     filepath.Join(root, "staging"),
		UserPluginsDir: filepath.Join(root, "user-plugins"),
		MaxUploadBytes: 10 << 20,
		Runtime:        passthroughRuntime{},
		OpkgManager:    opkg.NewStub(discardLogger()),
		Logger:         discardLogger(),
	}
	store, err := state.Open(filepath.Join(root, "data", "state.json"))
	if err != nil {
		t.Fatalf("open recovery state: %v", err)
	}

	cfg.Store = store
	cfg.PluginSource = registry.NewWithLogger(store, cfg.UserPluginsDir, filepath.Join(root, "builtin"), discardLogger())

	return New(cfg), store, cfg
}

func recoveryManifest(name, version string) []byte {
	return []byte(`{"manifestVersion":1,"name":"` + name + `","version":"` + version +
		`","type":"widget","label":"` + name + `","entry":"index.js","size":{"w":4,"h":3}}`)
}

func recoveryBackendManifest(name, version string) []byte {
	manifestJSON := strings.Replace(serviceBackendManifest, `"name": "svc"`, `"name": "`+name+`"`, 1)
	manifestJSON = strings.Replace(manifestJSON, `"version": "1.0.0"`, `"version": "`+version+`"`, 1)

	return []byte(manifestJSON)
}

func seedRecoveryPlugin(t *testing.T, store *state.Store, cfg Config, name, version string, pending *state.PendingUpdate, removalPending bool) {
	t.Helper()

	manifestJSON := recoveryManifest(name, version)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins[name] = &state.Plugin{
			Name: name, Source: state.SourceUpload, Type: "widget", Version: version, Label: name,
			Approval: state.ApprovalApproved, Enabled: true, RemovalPending: removalPending,
			Manifest: json.RawMessage(manifestJSON), PendingUpdate: pending,
		}

		return nil
	}); err != nil {
		t.Fatalf("seed recovery record %s: %v", name, err)
	}

	if err := os.MkdirAll(filepath.Join(cfg.UserPluginsDir, name), 0o755); err != nil {
		t.Fatalf("create active plugin directory: %v", err)
	}
}

func writeRecoveryFile(t *testing.T, directory, contents string) {
	t.Helper()

	if err := os.MkdirAll(directory, 0o755); err != nil {
		t.Fatalf("create recovery directory %s: %v", directory, err)
	}

	if err := os.WriteFile(filepath.Join(directory, "index.js"), []byte(contents), 0o644); err != nil {
		t.Fatalf("write recovery file: %v", err)
	}
}

func TestUpdateRecoveryRestoresPriorFilesAtEveryForwardAndRollbackSwapCrashPoint(t *testing.T) {
	for _, testCase := range []struct {
		name          string
		backup        bool
		active        string
		staged        bool
		recordVersion string
		pending       bool
		wantActive    string
	}{
		{name: "before first move", active: "old", staged: true, recordVersion: "1.0.0", pending: true, wantActive: "old"},
		{name: "between moves", backup: true, staged: true, recordVersion: "1.0.0", pending: true, wantActive: "old"},
		{name: "after both moves", backup: true, active: "new", recordVersion: "1.0.0", pending: true, wantActive: "old"},
		{name: "after record write", backup: true, active: "new", recordVersion: "2.0.0", wantActive: "new"},
		{name: "rollback after failed tree moved aside", backup: true, staged: true, recordVersion: "1.0.0", pending: true, wantActive: "old"},
		{name: "rollback after prior tree restored", active: "old", staged: true, recordVersion: "1.0.0", pending: true, wantActive: "old"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			handler, store, cfg := newUpdateRecoveryHandler(t)
			pending := (*state.PendingUpdate)(nil)

			if testCase.pending {
				pending = &state.PendingUpdate{
					Digest:  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
					Version: "2.0.0", Manifest: json.RawMessage(recoveryManifest("svc", "2.0.0")),
					Phase: state.PendingUpdatePhaseApplying,
				}
			}

			seedRecoveryPlugin(t, store, cfg, "svc", testCase.recordVersion, pending, false)

			activeDir := filepath.Join(cfg.UserPluginsDir, "svc")
			backupDir := filepath.Join(cfg.UserPluginsDir, "svc.previous-1.0.0")
			stagedDir := filepath.Join(cfg.StagingDir, updateStageName("svc", "0123456789abcdef"))

			if testCase.active != "" {
				writeRecoveryFile(t, activeDir, testCase.active)
			}

			if testCase.backup {
				writeRecoveryFile(t, backupDir, "old")
			}

			if testCase.staged {
				writeRecoveryFile(t, stagedDir, "new")
			}

			if testCase.recordVersion == "2.0.0" {
				if err := store.Mutate(func(st *state.State) error {
					record := st.Plugins["svc"]
					record.Manifest = json.RawMessage(recoveryManifest("svc", "2.0.0"))
					record.Version = "2.0.0"
					record.PendingUpdate = nil

					return nil
				}); err != nil {
					t.Fatalf("seed post-write record: %v", err)
				}
			}

			handler.RecoverPendingUpdates()

			record, _ := store.Get("svc")

			if record.PendingUpdate != nil || record.Version != testCase.recordVersion {
				t.Fatalf("record after recovery = %+v", record)
			}

			contents, err := os.ReadFile(filepath.Join(activeDir, "index.js"))
			if err != nil || string(contents) != testCase.wantActive {
				t.Fatalf("active files after recovery = %q, %v; want %q", contents, err, testCase.wantActive)
			}

			if _, err := os.Stat(backupDir); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("backup after recovery = %v, want removed", err)
			}

			if _, err := os.Stat(stagedDir); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("staged directory after recovery = %v, want removed", err)
			}
		})
	}
}

func TestUpdateRecoverySkipsRemovalPendingPluginCleanup(t *testing.T) {
	handler, store, cfg := newUpdateRecoveryHandler(t)
	pending := &state.PendingUpdate{
		Digest:  "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
		Version: "2.0.0", Manifest: json.RawMessage(recoveryManifest("svc", "2.0.0")),
		Phase: state.PendingUpdatePhaseApplying,
	}

	seedRecoveryPlugin(t, store, cfg, "svc", "1.0.0", pending, true)

	activeDir := filepath.Join(cfg.UserPluginsDir, "svc")
	backupDir := filepath.Join(cfg.UserPluginsDir, "svc.previous-1.0.0")
	stagedDir := filepath.Join(cfg.StagingDir, updateStageName("svc", pending.Digest))

	writeRecoveryFile(t, activeDir, "new")
	writeRecoveryFile(t, backupDir, "old")
	writeRecoveryFile(t, stagedDir, "staged")

	if err := store.SetCapabilityGrant("svc", "persistent-rci-session:write", true); err != nil {
		t.Fatal(err)
	}

	handler.RecoverPendingUpdates()

	record, _ := store.Get("svc")
	active, activeErr := os.ReadFile(filepath.Join(activeDir, "index.js"))

	// The marker stays: the delete repairs the folder first, because the removal script runs from it.
	if record.PendingUpdate == nil || record.PendingUpdate.Phase != state.PendingUpdatePhaseApplying ||
		activeErr != nil || string(active) != "new" {
		t.Fatalf("removal-pending state/active files = %+v, %q, %v", record, active, activeErr)
	}

	if _, err := os.Stat(backupDir); err != nil {
		t.Fatalf("removal-pending backup was cleaned before delete: %v", err)
	}

	if _, err := os.Stat(stagedDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("removal-pending staged update = %v, want removed", err)
	}

	if !store.HasCapabilityGrant("svc", "persistent-rci-session:write") {
		t.Fatal("recovery purged grants for a removal-pending plugin")
	}
}

func TestUpdateRecoveryKeepsTheInstalledOriginUntilTheUpdateIsCommitted(t *testing.T) {
	handler, store, cfg := newUpdateRecoveryHandler(t)
	installedOrigin := &state.PluginOrigin{
		KeyID: "0123456789abcdef", AuthorID: "a-installed", SHA256: strings.Repeat("a", 64),
	}
	pendingOrigin := &state.PluginOrigin{
		KeyID: "fedcba9876543210", AuthorID: "a-pending", SHA256: strings.Repeat("b", 64),
	}
	pending := &state.PendingUpdate{
		Digest:  "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
		Version: "2.0.0", Manifest: json.RawMessage(recoveryManifest("svc", "2.0.0")),
		Phase: state.PendingUpdatePhaseApplying, Origin: pendingOrigin,
	}

	seedRecoveryPlugin(t, store, cfg, "svc", "1.0.0", pending, false)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].Source = state.SourceRegistry
		st.Plugins["svc"].Origin = installedOrigin

		return nil
	}); err != nil {
		t.Fatalf("set installed origin: %v", err)
	}

	activeDir := filepath.Join(cfg.UserPluginsDir, "svc")
	backupDir := filepath.Join(cfg.UserPluginsDir, "svc.previous-1.0.0")
	stagedDir := filepath.Join(cfg.StagingDir, updateStageName("svc", pending.Digest))

	writeRecoveryFile(t, activeDir, "new")
	writeRecoveryFile(t, backupDir, "old")
	writeRecoveryFile(t, stagedDir, "staged")

	handler.RecoverPendingUpdates()

	record, _ := store.Get("svc")

	if record.PendingUpdate != nil || record.Source != state.SourceRegistry || !reflect.DeepEqual(record.Origin, installedOrigin) {
		t.Fatalf("record after interrupted update recovery = %+v", record)
	}
}

func TestUpdateRecoveryClearsMissingStageAndRemovesOrphansAndStaleGrants(t *testing.T) {
	handler, store, cfg := newUpdateRecoveryHandler(t)
	pending := &state.PendingUpdate{
		Digest:  "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
		Version: "2.0.0", Manifest: json.RawMessage(recoveryManifest("svc", "2.0.0")),
		Phase: state.PendingUpdatePhaseStaged,
	}

	seedRecoveryPlugin(t, store, cfg, "svc", "1.0.0", pending, false)

	activeDir := filepath.Join(cfg.UserPluginsDir, "svc")

	writeRecoveryFile(t, activeDir, "old")

	orphan := filepath.Join(cfg.StagingDir, "orphan.update-aabbccdd")
	temporaryOrphan := filepath.Join(cfg.StagingDir, "svc.update-aabbccdd.tmp")

	writeRecoveryFile(t, orphan, "orphan")
	writeRecoveryFile(t, temporaryOrphan, "temporary")

	if err := store.SetCapabilityGrant("svc", "persistent-rci-session:write", true); err != nil {
		t.Fatal(err)
	}

	countingStore := &mutateCountingStore{StateStore: store}
	handler.plugins.store = countingStore

	handler.RecoverPendingUpdates()

	record, _ := store.Get("svc")

	if record.PendingUpdate != nil {
		t.Fatalf("pending update without a folder was retained: %+v", record.PendingUpdate)
	}

	if _, err := os.Stat(orphan); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("orphaned staged folder = %v, want removed", err)
	}

	if _, err := os.Stat(temporaryOrphan); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temporary staged folder = %v, want removed", err)
	}

	if store.HasCapabilityGrant("svc", "persistent-rci-session:write") {
		t.Fatal("recovery kept a grant not declared by the installed manifest")
	}

	if countingStore.mutations != 1 {
		t.Fatalf("recovery state writes = %d, want one combined mutation", countingStore.mutations)
	}

	handler.RecoverPendingUpdates()

	if countingStore.mutations != 1 {
		t.Fatalf("clean recovery repeated a state write: %d total", countingStore.mutations)
	}
}

func TestFirstInstallRecoveryKeepsItsDigestStageAndReturnsInterruptedFiles(t *testing.T) {
	handler, store, cfg := newUpdateRecoveryHandler(t)
	keptDigest := strings.Repeat("a", 64)
	movedDigest := strings.Repeat("b", 64)
	removingDigest := strings.Repeat("d", 64)
	foreignDigest := strings.Repeat("e", 64)
	orphanDigest := strings.Repeat("c", 64)

	if err := store.Mutate(func(st *state.State) error {
		for name, digest := range map[string]string{
			"kept": keptDigest, "moved": movedDigest, "removing": removingDigest, "foreign": foreignDigest,
		} {
			st.Plugins[name] = &state.Plugin{
				Name: name, Source: state.SourceUpload, Type: "widget", Version: "1.0.0", Label: name,
				Approval: state.ApprovalPending, InstallDigest: digest,
				Manifest: json.RawMessage(recoveryManifest(name, "1.0.0")),
			}
		}

		st.Plugins["removing"].RemovalPending = true

		return nil
	}); err != nil {
		t.Fatalf("seed first-install records: %v", err)
	}

	keptStage := filepath.Join(cfg.StagingDir, installStageName("kept", keptDigest))
	removingStage := filepath.Join(cfg.StagingDir, installStageName("removing", removingDigest))
	foreignStage := filepath.Join(cfg.StagingDir, installStageName("foreign", foreignDigest))

	writeRecoveryFile(t, keptStage, "kept")
	writeRecoveryFile(t, removingStage, "removing")
	writeRecoveryFile(t, foreignStage, "staged")
	writeRecoveryFile(t, filepath.Join(cfg.UserPluginsDir, "moved"), "moved")
	writeRecoveryFile(t, filepath.Join(cfg.UserPluginsDir, "foreign"), "foreign active")
	writeRecoveryFile(t, filepath.Join(cfg.StagingDir, installStageName("orphan", orphanDigest)), "orphan")

	handler.RecoverPendingUpdates()

	if got, err := os.ReadFile(filepath.Join(keptStage, "index.js")); err != nil || string(got) != "kept" {
		t.Fatalf("matching stage after recovery = %q, %v; want kept", got, err)
	}

	if got, err := os.ReadFile(filepath.Join(removingStage, "index.js")); err != nil || string(got) != "removing" {
		t.Fatalf("removal-pending stage after recovery = %q, %v; want removing", got, err)
	}

	if got, err := os.ReadFile(filepath.Join(foreignStage, "index.js")); err != nil || string(got) != "staged" {
		t.Fatalf("matching stage with a foreign active folder = %q, %v; want staged", got, err)
	}

	if got, err := os.ReadFile(filepath.Join(cfg.UserPluginsDir, "foreign", "index.js")); err != nil || string(got) != "foreign active" {
		t.Fatalf("active folder beside matching stage = %q, %v; want foreign active", got, err)
	}

	movedStage := filepath.Join(cfg.StagingDir, installStageName("moved", movedDigest))

	if got, err := os.ReadFile(filepath.Join(movedStage, "index.js")); err != nil || string(got) != "moved" {
		t.Fatalf("recovered stage = %q, %v; want moved", got, err)
	}

	if _, err := os.Stat(filepath.Join(cfg.UserPluginsDir, "moved")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("interrupted active directory after recovery = %v, want absent", err)
	}

	if _, err := os.Stat(filepath.Join(cfg.StagingDir, installStageName("orphan", orphanDigest))); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("orphan stage after recovery = %v, want absent", err)
	}
}

func TestUpdateRecoveryKeepsAValidStagedUpdate(t *testing.T) {
	handler, store, cfg := newUpdateRecoveryHandler(t)
	pending := &state.PendingUpdate{
		Digest:  "fedcba0987654321fedcba0987654321fedcba0987654321fedcba0987654321",
		Version: "2.0.0", Manifest: json.RawMessage(recoveryManifest("svc", "2.0.0")),
		Phase: state.PendingUpdatePhaseStaged,
	}

	seedRecoveryPlugin(t, store, cfg, "svc", "1.0.0", pending, false)

	activeDir := filepath.Join(cfg.UserPluginsDir, "svc")
	stagedDir := filepath.Join(cfg.StagingDir, updateStageName("svc", pending.Digest))

	writeRecoveryFile(t, activeDir, "old")
	writeRecoveryFile(t, stagedDir, "new")

	countingStore := &mutateCountingStore{StateStore: store}
	handler.plugins.store = countingStore

	handler.RecoverPendingUpdates()

	record, _ := store.Get("svc")
	staged, err := os.ReadFile(filepath.Join(stagedDir, "index.js"))
	active, activeErr := os.ReadFile(filepath.Join(activeDir, "index.js"))

	if record.PendingUpdate == nil || record.PendingUpdate.Digest != pending.Digest ||
		err != nil || string(staged) != "new" || activeErr != nil || string(active) != "old" {
		t.Fatalf("valid staged update after recovery: record=%+v staged=%q/%v active=%q/%v", record, staged, err, active, activeErr)
	}

	if countingStore.mutations != 0 {
		t.Fatalf("clean staged recovery wrote state %d times, want no writes", countingStore.mutations)
	}
}

func TestUpdateRecoveryContinuesAfterUnrepairablePluginAndKeepsItDisabled(t *testing.T) {
	handler, store, cfg := newUpdateRecoveryHandler(t)
	var logBuffer bytes.Buffer
	handler.plugins.logger = slog.New(slog.NewTextHandler(&logBuffer, nil))
	brokenPending := &state.PendingUpdate{
		Digest:  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		Version: "2.0.0", Manifest: json.RawMessage(recoveryBackendManifest("a-broken", "2.0.0")),
		Phase: state.PendingUpdatePhaseApplying,
	}

	seedRecoveryPlugin(t, store, cfg, "a-broken", "1.0.0", brokenPending, false)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["a-broken"].Manifest = json.RawMessage(recoveryBackendManifest("a-broken", "1.0.0"))

		return nil
	}); err != nil {
		t.Fatalf("set broken service manifest: %v", err)
	}

	brokenActive := filepath.Join(cfg.UserPluginsDir, "a-broken")

	if err := os.RemoveAll(brokenActive); err != nil {
		t.Fatalf("remove broken active directory: %v", err)
	}

	goodPending := &state.PendingUpdate{
		Digest:  "fedcba0987654321fedcba0987654321fedcba0987654321fedcba0987654321",
		Version: "2.0.0", Manifest: json.RawMessage(recoveryManifest("b-good", "2.0.0")),
		Phase: state.PendingUpdatePhaseApplying,
	}

	seedRecoveryPlugin(t, store, cfg, "b-good", "1.0.0", goodPending, false)

	goodActive := filepath.Join(cfg.UserPluginsDir, "b-good")
	goodBackup := filepath.Join(cfg.UserPluginsDir, "b-good.previous-1.0.0")

	writeRecoveryFile(t, goodActive, "new")
	writeRecoveryFile(t, goodBackup, "old")

	brokenTmp := filepath.Join(cfg.StagingDir, "a-broken.update-ffff.tmp")

	writeRecoveryFile(t, brokenTmp, "partial")
	handler.RecoverPendingUpdates()

	broken, _ := store.Get("a-broken")
	good, _ := store.Get("b-good")
	goodContents, err := os.ReadFile(filepath.Join(goodActive, "index.js"))
	if broken.PendingUpdate == nil || broken.PendingUpdate.Phase != state.PendingUpdatePhaseApplying ||
		good.PendingUpdate != nil || err != nil || string(goodContents) != "old" {
		t.Fatalf("per-plugin recovery results: broken=%+v good=%+v files=%q/%v", broken, good, goodContents, err)
	}

	plugins := handler.plugins.pluginSource.(*registry.Registry).ReconcileBackendPlugins()

	if len(plugins) != 1 || plugins[0].Name != "a-broken" || plugins[0].Enabled {
		t.Fatalf("backend reconcile list after failed recovery = %+v, want disabled a-broken", plugins)
	}

	if !strings.Contains(logBuffer.String(), "a-broken") || !strings.Contains(logBuffer.String(), brokenActive) {
		t.Fatalf("recovery error log does not include plugin and path: %s", logBuffer.String())
	}

	if _, err := os.Stat(brokenTmp); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temporary orphan after per-plugin recovery = %v, want removed", err)
	}
}

func TestUpdateRecoveryStoreWriteFailureKeepsRepairedRecordsBlocked(t *testing.T) {
	handler, store, cfg := newUpdateRecoveryHandler(t)
	var logBuffer bytes.Buffer
	handler.plugins.logger = slog.New(slog.NewTextHandler(&logBuffer, nil))
	firstPending := &state.PendingUpdate{
		Digest:  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		Version: "2.0.0", Manifest: json.RawMessage(recoveryBackendManifest("a-first", "2.0.0")),
		Phase: state.PendingUpdatePhaseApplying,
	}
	secondPending := &state.PendingUpdate{
		Digest:  "fedcba0987654321fedcba0987654321fedcba0987654321fedcba0987654321",
		Version: "2.0.0", Manifest: json.RawMessage(recoveryBackendManifest("b-second", "2.0.0")),
		Phase: state.PendingUpdatePhaseApplying,
	}

	seedRecoveryPlugin(t, store, cfg, "a-first", "1.0.0", firstPending, false)
	seedRecoveryPlugin(t, store, cfg, "b-second", "1.0.0", secondPending, false)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["a-first"].Manifest = json.RawMessage(recoveryBackendManifest("a-first", "1.0.0"))
		st.Plugins["b-second"].Manifest = json.RawMessage(recoveryBackendManifest("b-second", "1.0.0"))

		return nil
	}); err != nil {
		t.Fatalf("set service manifests: %v", err)
	}

	for _, name := range []string{"a-first", "b-second"} {
		writeRecoveryFile(t, filepath.Join(cfg.UserPluginsDir, name), "new")
		writeRecoveryFile(t, filepath.Join(cfg.UserPluginsDir, name+".previous-1.0.0"), "old")
	}

	faultStore := &alwaysFailStateStore{StateStore: store}
	handler.plugins.store = faultStore

	handler.RecoverPendingUpdates()

	for _, name := range []string{"a-first", "b-second"} {
		record, _ := store.Get(name)
		contents, err := os.ReadFile(filepath.Join(cfg.UserPluginsDir, name, "index.js"))
		if record.PendingUpdate == nil || record.PendingUpdate.Phase != state.PendingUpdatePhaseApplying || err != nil || string(contents) != "old" {
			t.Fatalf("plugin %q after failed recovery write = %+v files=%q/%v", name, record, contents, err)
		}
	}

	if faultStore.mutations != 1 {
		t.Fatalf("recovery attempted %d state writes, want one combined write", faultStore.mutations)
	}

	plugins := handler.plugins.pluginSource.(*registry.Registry).ReconcileBackendPlugins()

	if len(plugins) != 2 || plugins[0].Enabled || plugins[1].Enabled {
		t.Fatalf("reconcile list after state write failure = %+v, want both disabled", plugins)
	}

	if !strings.Contains(logBuffer.String(), "level=ERROR") || !strings.Contains(logBuffer.String(), "a-first") ||
		!strings.Contains(logBuffer.String(), "b-second") {
		t.Fatalf("failed recovery write logs do not name each plugin: %s", logBuffer.String())
	}
}
