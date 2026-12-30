package state

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func newStore(t *testing.T) (*Store, string) {
	t.Helper()

	path := filepath.Join(t.TempDir(), "sub", "state.json")
	store, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	return store, path
}

func stateBackupPaths(t *testing.T, path string) []string {
	t.Helper()

	paths, err := filepath.Glob(path + ".bak-*")
	if err != nil {
		t.Fatalf("list state backups: %v", err)
	}

	return paths
}

func oneStateBackup(t *testing.T, path string) string {
	t.Helper()

	paths := stateBackupPaths(t, path)

	if len(paths) != 1 {
		t.Fatalf("state backup count = %d, want one (%#v)", len(paths), paths)
	}

	return paths[0]
}

func TestNewStateUsesSchemaVersionOne(t *testing.T) {
	store, _ := newStore(t)

	if got := store.Snapshot().Version; got != 1 {
		t.Fatalf("state version = %d, want 1", got)
	}
}

func TestOpenCreatesEmptyStateFile(t *testing.T) {
	store, path := newStore(t)

	if _, err := os.Stat(path); err != nil {
		t.Fatalf("expected state file created on Open: %v", err)
	}

	snap := store.Snapshot()

	if snap.Version != schemaVersion {
		t.Errorf("version = %d, want %d", snap.Version, schemaVersion)
	}

	if len(snap.Plugins) != 0 {
		t.Errorf("expected no plugins, got %d", len(snap.Plugins))
	}

	if store.HasCapabilityGrant("demo", "persistent-rci-session") {
		t.Error("absent grant should default to false")
	}
}

func TestOpenMigratesRenamedBuiltinAndCapabilityGrantsOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	original := `{"version":1,"plugins":{"cpu-temp-widget":{"name":"cpu-temp-widget","source":"builtin","approval":"approved","enabled":false,"version":"0.1.5","label":"Old label","manifest":{"manifestVersion":1,"name":"cpu-temp-widget","version":"0.1.5","type":"widget","label":"Old label"}}},"capabilityGrants":{"cpu-temp-widget":{"persistent-rci-session:read":true,"persistent-rci-session:write":false},"temperature-widget":{"persistent-rci-session:read":false}},"audit":[]}`

	if err := os.WriteFile(path, []byte(original), 0o600); err != nil {
		t.Fatalf("seed state: %v", err)
	}

	firstOpen, err := Open(path)
	if err != nil {
		t.Fatalf("first Open: %v", err)
	}

	snapshot := firstOpen.Snapshot()

	if _, exists := snapshot.Plugins["cpu-temp-widget"]; exists {
		t.Fatal("old builtin record remains after migration")
	}

	plugin := snapshot.Plugins["temperature-widget"]

	if plugin == nil || plugin.Name != "temperature-widget" || plugin.Enabled ||
		plugin.Version != "0.1.5" || plugin.Label != "Old label" {
		t.Fatalf("renamed builtin = %+v, want identity moved and other metadata retained", plugin)
	}

	var refreshedManifest struct {
		Name    string `json:"name"`
		Version string `json:"version"`
		Label   string `json:"label"`
	}

	if decodeErr := json.Unmarshal(plugin.Manifest, &refreshedManifest); decodeErr != nil {
		t.Fatalf("decode refreshed builtin manifest: %v", decodeErr)
	}

	if refreshedManifest.Name != "temperature-widget" || refreshedManifest.Version != "0.1.5" ||
		refreshedManifest.Label != "Old label" {
		t.Fatalf("refreshed manifest = %+v, want name-only update", refreshedManifest)
	}

	grants := snapshot.CapabilityGrants["temperature-widget"]
	readGrant, hasReadGrant := grants["persistent-rci-session:read"]
	writeGrant, hasWriteGrant := grants["persistent-rci-session:write"]

	if !hasReadGrant || readGrant || !hasWriteGrant || writeGrant {
		t.Fatalf("merged grants = %#v, want destination read=false and old write=false present", grants)
	}

	if _, exists := snapshot.CapabilityGrants["cpu-temp-widget"]; exists {
		t.Fatal("old capability grant map remains after migration")
	}

	afterFirstOpen, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read migrated state: %v", err)
	}

	secondOpen, err := Open(path)
	if err != nil {
		t.Fatalf("second Open: %v", err)
	}

	afterSecondOpen, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read state after second Open: %v", err)
	}

	if !bytes.Equal(afterSecondOpen, afterFirstOpen) {
		t.Fatalf("second Open changed state:\nfirst:  %s\nsecond: %s", afterFirstOpen, afterSecondOpen)
	}

	if got := secondOpen.Snapshot().Plugins["temperature-widget"]; got == nil || got.Enabled {
		t.Fatalf("second-open plugin = %+v, want same disabled record", got)
	}
}

func TestOpenDoesNotMoveGrantsForRenamedUserPlugin(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	original := `{"version":1,"plugins":{"cpu-temp-widget":{"name":"cpu-temp-widget","source":"upload","approval":"approved","enabled":true,"manifest":{"manifestVersion":1,"name":"cpu-temp-widget"}}},"capabilityGrants":{"cpu-temp-widget":{"persistent-rci-session:read":true}},"audit":[]}`

	if err := os.WriteFile(path, []byte(original), 0o600); err != nil {
		t.Fatalf("seed state: %v", err)
	}

	store, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	snapshot := store.Snapshot()

	if plugin := snapshot.Plugins["cpu-temp-widget"]; plugin == nil || plugin.Source != SourceUpload {
		t.Fatalf("old-name user plugin = %+v, want record preserved", plugin)
	}

	if _, exists := snapshot.CapabilityGrants["temperature-widget"]; exists {
		t.Fatalf("user plugin grants moved to new builtin name: %#v", snapshot.CapabilityGrants["temperature-widget"])
	}

	if !snapshot.CapabilityGrants["cpu-temp-widget"]["persistent-rci-session:read"] {
		t.Fatal("old-name user plugin grant was not kept")
	}
}

func TestOpenKeepsNewBuiltinRecordWhenBothRenameNamesExist(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	original := `{"version":1,"plugins":{"cpu-temp-widget":{"name":"cpu-temp-widget","source":"builtin","approval":"approved","enabled":false,"manifest":{"manifestVersion":1,"name":"cpu-temp-widget"}},"temperature-widget":{"name":"temperature-widget","source":"builtin","approval":"approved","enabled":true,"manifest":{"manifestVersion":1,"name":"temperature-widget"}}},"capabilityGrants":{"cpu-temp-widget":{"persistent-rci-session:read":true},"temperature-widget":{"persistent-rci-session:read":false}},"audit":[]}`

	if err := os.WriteFile(path, []byte(original), 0o600); err != nil {
		t.Fatalf("seed state: %v", err)
	}

	store, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	snapshot := store.Snapshot()

	if _, exists := snapshot.Plugins["cpu-temp-widget"]; exists {
		t.Fatal("old builtin record remains after migration")
	}

	if plugin := snapshot.Plugins["temperature-widget"]; plugin == nil || !plugin.Enabled {
		t.Fatalf("new builtin record = %+v, want existing enabled record to win", plugin)
	}

	if snapshot.CapabilityGrants["temperature-widget"]["persistent-rci-session:read"] {
		t.Fatal("old grant overwrote an existing new-name grant")
	}
}

func TestReadOnlyLoadsStateWithoutChangingFilesystem(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	data := []byte(`{"version":1,"plugins":{},"audit":[]}`)

	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}

	st, err := ReadOnly(path)
	if err != nil {
		t.Fatalf("ReadOnly: %v", err)
	}

	if st.Version != schemaVersion || len(st.Plugins) != 0 {
		t.Fatalf("ReadOnly state = %+v, want empty schema version %d", st, schemaVersion)
	}

	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read state after ReadOnly: %v", err)
	}

	if !bytes.Equal(after, data) {
		t.Fatalf("ReadOnly changed state: got %q, want %q", after, data)
	}

	if backups := stateBackupPaths(t, path); len(backups) != 0 {
		t.Fatalf("ReadOnly created state backups: %v", backups)
	}
}

func TestReadOnlyMissingStateDoesNotCreateAnything(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing", "state.json")

	st, err := ReadOnly(path)
	if err != nil {
		t.Fatalf("ReadOnly missing state: %v", err)
	}

	if st.Version != schemaVersion || len(st.Plugins) != 0 {
		t.Fatalf("missing state = %+v, want empty schema version %d", st, schemaVersion)
	}

	if _, err := os.Stat(filepath.Dir(path)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ReadOnly created parent directory: stat error = %v", err)
	}
}

func TestReadOnlyCorruptStateReturnsErrorWithoutBackup(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	data := []byte("not json")

	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := ReadOnly(path); err == nil {
		t.Fatal("ReadOnly corrupt state succeeded, want error")
	}

	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read corrupt state after ReadOnly: %v", err)
	}

	if !bytes.Equal(after, data) {
		t.Fatalf("ReadOnly changed corrupt state: got %q, want %q", after, data)
	}

	if backups := stateBackupPaths(t, path); len(backups) != 0 {
		t.Fatalf("ReadOnly created state backups: %v", backups)
	}
}

// Pre-0.3 state kept grants under permissionGrants; that key is now ignored like
// any unknown key, so such a file loads with no grants and is not backed up.
func TestOpenIgnoresPre03PermissionGrants(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	old := `{"version":1,"plugins":{},"permissionGrants":{"demo":{"persistent-rci-session:read":true}},"audit":[]}`

	if err := os.WriteFile(path, []byte(old), 0o600); err != nil {
		t.Fatalf("seed pre-0.3 state: %v", err)
	}

	store, err := Open(path)
	if err != nil {
		t.Fatalf("Open pre-0.3 state: %v", err)
	}

	if grants := store.Snapshot().CapabilityGrants; len(grants) != 0 {
		t.Fatalf("CapabilityGrants = %v, want none", grants)
	}

	if backups := stateBackupPaths(t, path); len(backups) != 0 {
		t.Fatalf("state backups = %#v, want none", backups)
	}
}

func TestAppendAuditKeepsNewestEntries(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	store, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}

	for i := range MaxAuditEntries + 44 {
		if err := store.Mutate(func(st *State) error {
			st.AppendAudit("test", "", fmt.Sprintf("i=%d", i))

			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}

	audit := reopened.Snapshot().Audit

	if len(audit) != MaxAuditEntries || audit[0].Detail != "i=44" || audit[len(audit)-1].Detail != fmt.Sprintf("i=%d", MaxAuditEntries+43) {
		t.Fatalf("audit len=%d first=%q last=%q", len(audit), audit[0].Detail, audit[len(audit)-1].Detail)
	}
}

func TestOpenAcceptsOversizedAudit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	st := State{Version: schemaVersion, Plugins: map[string]*Plugin{}, Audit: make([]AuditEntry, MaxAuditEntries+10)}

	for i := range st.Audit {
		st.Audit[i] = AuditEntry{Action: "seed", Detail: fmt.Sprintf("i=%d", i)}
	}

	data, err := json.Marshal(st)
	if err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}

	store, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}

	if got := len(store.Snapshot().Audit); got != MaxAuditEntries+10 {
		t.Fatalf("audit entries on open = %d, want %d", got, MaxAuditEntries+10)
	}

	if err := store.SetPersistentRCIEnabled(true); err != nil {
		t.Fatal(err)
	}

	audit := store.Snapshot().Audit

	if len(audit) != MaxAuditEntries || audit[len(audit)-1].Action != "persistent-rci-enable" {
		t.Fatalf("audit after mutation len=%d last=%+v", len(audit), audit[len(audit)-1])
	}
}

func TestPersistentRCIEnabledUnsetByDefault(t *testing.T) {
	store, _ := newStore(t)

	enabled, set := store.PersistentRCIEnabled()

	if enabled || set {
		t.Fatalf("PersistentRCIEnabled() = (%t, %t), want (false, false)", enabled, set)
	}
}

func TestSetPersistentRCIEnabledPersistsAndAudits(t *testing.T) {
	store, path := newStore(t)

	if err := store.SetPersistentRCIEnabled(true); err != nil {
		t.Fatalf("enable persistent RCI: %v", err)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}

	if enabled, set := reopened.PersistentRCIEnabled(); !enabled || !set {
		t.Fatalf("enabled PersistentRCIEnabled() = (%t, %t), want (true, true)", enabled, set)
	}

	if got := reopened.Snapshot().Audit; len(got) != 1 || got[0].Action != "persistent-rci-enable" || got[0].Plugin != "" {
		t.Fatalf("enable audit = %+v", got)
	}

	if err := reopened.SetPersistentRCIEnabled(false); err != nil {
		t.Fatalf("disable persistent RCI: %v", err)
	}

	if enabled, set := reopened.PersistentRCIEnabled(); enabled || !set {
		t.Fatalf("disabled PersistentRCIEnabled() = (%t, %t), want (false, true)", enabled, set)
	}

	if got := reopened.Snapshot().Audit; len(got) != 2 || got[1].Action != "persistent-rci-disable" || got[1].Plugin != "" {
		t.Fatalf("disable audit = %+v", got)
	}
}

func TestPersistentRCIEnabledReadsStateWithoutField(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	legacy := `{"version":1,"plugins":{},"settings":{"backgroundTelemetry":true},"audit":[]}`

	if err := os.WriteFile(path, []byte(legacy), 0o600); err != nil {
		t.Fatalf("seed state: %v", err)
	}

	store, err := Open(path)
	if err != nil {
		t.Fatalf("open state: %v", err)
	}

	if enabled, set := store.PersistentRCIEnabled(); enabled || set {
		t.Fatalf("PersistentRCIEnabled() = (%t, %t), want (false, false)", enabled, set)
	}

	if !store.Snapshot().Settings.BackgroundTelemetry {
		t.Fatal("backgroundTelemetry was lost")
	}

	if backups := stateBackupPaths(t, path); len(backups) != 0 {
		t.Fatalf("state backups = %#v, want none", backups)
	}
}

func TestSetCapabilityGrantPersistsAndAudits(t *testing.T) {
	store, path := newStore(t)

	if err := store.SetCapabilityGrant("demo", "persistent-rci-session", true); err != nil {
		t.Fatalf("enable grant: %v", err)
	}

	if !store.HasCapabilityGrant("demo", "persistent-rci-session") {
		t.Fatal("enabled grant not visible")
	}

	snap := store.Snapshot()

	if len(snap.Audit) != 1 || snap.Audit[0].Action != "capability-enable" || snap.Audit[0].Plugin != "demo" {
		t.Fatalf("enable audit = %+v", snap.Audit)
	}

	if snap.Audit[0].Detail != "capability=persistent-rci-session" {
		t.Fatalf("enable audit detail = %q", snap.Audit[0].Detail)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}

	if !reopened.HasCapabilityGrant("demo", "persistent-rci-session") {
		t.Fatal("enabled grant did not reload")
	}

	if err := reopened.SetCapabilityGrant("demo", "persistent-rci-session", false); err != nil {
		t.Fatalf("disable grant: %v", err)
	}

	if reopened.HasCapabilityGrant("demo", "persistent-rci-session") {
		t.Fatal("disabled grant remains enabled")
	}

	if got := len(reopened.Snapshot().Audit); got != 2 {
		t.Fatalf("audit count = %d, want 2", got)
	}

	if got := reopened.Snapshot().Audit[1]; got.Action != "capability-disable" || got.Detail != "capability=persistent-rci-session" {
		t.Fatalf("disable audit = %+v", got)
	}
}

func TestGrantSnapshotIsDeepCopied(t *testing.T) {
	store, _ := newStore(t)

	if err := store.SetCapabilityGrant("demo", "persistent-rci-session", true); err != nil {
		t.Fatalf("set grant: %v", err)
	}

	snap := store.Snapshot()
	snap.CapabilityGrants["demo"]["persistent-rci-session"] = false

	if !store.HasCapabilityGrant("demo", "persistent-rci-session") {
		t.Fatal("snapshot mutation changed live grant")
	}
}

func TestMutatePersistsAndReloads(t *testing.T) {
	store, path := newStore(t)

	err := store.Mutate(func(st *State) error {
		st.Plugins["demo"] = &Plugin{
			Name:     "demo",
			Source:   SourceUpload,
			Type:     "widget",
			Approval: ApprovalPending,
			Manifest: json.RawMessage(`{}`),
		}

		st.AppendAudit("upload", "demo", "10240 bytes")

		return nil
	})
	if err != nil {
		t.Fatalf("Mutate: %v", err)
	}

	// A fresh Open must observe the persisted change.
	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}

	snap := reopened.Snapshot()

	if p, ok := snap.Plugins["demo"]; !ok || p.Approval != ApprovalPending {
		t.Fatalf("persisted plugin not reloaded correctly: %+v", snap.Plugins)
	}

	if len(snap.Audit) != 1 || snap.Audit[0].Action != "upload" {
		t.Fatalf("audit not persisted: %+v", snap.Audit)
	}
}

func TestMutateErrorLeavesStateUntouched(t *testing.T) {
	store, path := newStore(t)

	wantErr := errSentinel("boom")
	err := store.Mutate(func(st *State) error {
		st.Plugins["ghost"] = &Plugin{Name: "ghost"}

		return wantErr
	})
	if err != wantErr {
		t.Fatalf("expected sentinel error, got %v", err)
	}

	// Neither memory nor disk should carry the aborted change.
	if _, ok := store.Get("ghost"); ok {
		t.Error("aborted mutation leaked into live state")
	}

	data, _ := os.ReadFile(path)
	var onDisk State
	_ = json.Unmarshal(data, &onDisk)

	if _, ok := onDisk.Plugins["ghost"]; ok {
		t.Error("aborted mutation leaked to disk")
	}
}

func TestGetWithRevisionAdvancesOnlyOnCommittedMutation(t *testing.T) {
	store, _ := newStore(t)

	if _, ok, initial := store.GetWithRevision("svc"); ok {
		t.Fatalf("missing plugin reported present at revision %d", initial)
	}

	commit := func() uint64 {
		t.Helper()

		if err := store.Mutate(func(st *State) error {
			st.Plugins["svc"] = &Plugin{
				Name: "svc", Source: SourceUpload, Approval: ApprovalApproved, Enabled: true,
				Manifest: json.RawMessage(`{"manifestVersion":1}`),
			}

			return nil
		}); err != nil {
			t.Fatalf("Mutate: %v", err)
		}

		_, ok, revision := store.GetWithRevision("svc")

		if !ok {
			t.Fatal("committed plugin missing")
		}

		return revision
	}

	first := commit()

	if err := store.Mutate(func(*State) error { return errSentinel("abort") }); err == nil {
		t.Fatal("Mutate accepted an erroring change")
	}

	if _, _, revision := store.GetWithRevision("svc"); revision != first {
		t.Fatalf("revision = %d after rejected mutation, want %d", revision, first)
	}

	if second := commit(); second <= first {
		t.Fatalf("revision = %d after second commit, want above %d", second, first)
	}
}

// TestCorruptStateRecovered is the crash-safety property: a garbled state.json
// (e.g. a write torn by power loss) must be backed up before startup proceeds
// from empty state.
func TestCorruptStateRecovered(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")

	if err := os.WriteFile(path, []byte("{ this is not json"), 0o644); err != nil {
		t.Fatalf("seed corrupt file: %v", err)
	}

	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	store, err := Open(path, logger)
	if err != nil {
		t.Fatalf("Open on corrupt state should recover, got: %v", err)
	}

	if len(store.Snapshot().Plugins) != 0 {
		t.Error("expected empty state after recovery")
	}

	backups := stateBackupPaths(t, path)

	if len(backups) != 1 {
		t.Fatalf("state backups = %#v, want one timestamped backup", backups)
	}

	backup, err := os.ReadFile(backups[0])
	if err != nil {
		t.Fatalf("read state backup: %v", err)
	}

	if string(backup) != "{ this is not json" {
		t.Fatalf("state backup = %q, want original corrupt bytes", backup)
	}

	if !strings.Contains(logs.String(), "corrupt state backed up") || !strings.Contains(logs.String(), backups[0]) {
		t.Errorf("backup warning = %q, want supplied logger to record backup path", logs.String())
	}
}

func TestOpenKeepsEarlierCorruptStateBackup(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	first := []byte("first corrupt state")

	if err := os.WriteFile(path, first, 0o600); err != nil {
		t.Fatalf("seed first corrupt state: %v", err)
	}

	if _, err := Open(path); err != nil {
		t.Fatalf("open first corrupt state: %v", err)
	}

	second := []byte("second corrupt state")

	if err := os.WriteFile(path, second, 0o600); err != nil {
		t.Fatalf("seed second corrupt state: %v", err)
	}

	if _, err := Open(path); err != nil {
		t.Fatalf("open second corrupt state: %v", err)
	}

	backups := stateBackupPaths(t, path)

	if len(backups) != 2 {
		t.Fatalf("state backup count = %d, want 2 (%#v)", len(backups), backups)
	}

	got := make(map[string]bool, len(backups))

	for _, backupPath := range backups {
		data, err := os.ReadFile(backupPath)
		if err != nil {
			t.Fatalf("read state backup %q: %v", backupPath, err)
		}

		got[string(data)] = true
	}

	if !got[string(first)] || !got[string(second)] {
		t.Fatalf("state backup contents = %#v, want both original corrupt files", got)
	}
}

func TestOpenReturnsErrorWhenCorruptStateCannotBeBackedUp(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	original := []byte("corrupt state that must stay in place")

	if err := os.WriteFile(path, original, 0o600); err != nil {
		t.Fatalf("seed corrupt state: %v", err)
	}

	wantErr := errors.New("backup rename failed")
	previousRename := renameBackupFile
	renameBackupFile = func(_, _ string) error { return wantErr }

	defer func() { renameBackupFile = previousRename }()

	if _, err := Open(path); !errors.Is(err, wantErr) {
		t.Fatalf("Open error = %v, want backup error %v", err, wantErr)
	}

	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read original state after backup failure: %v", err)
	}

	if string(got) != string(original) {
		t.Fatalf("original state after backup failure = %q, want unchanged %q", got, original)
	}
}

func TestUnsupportedStateIsBackedUpWithoutMigration(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	legacy := `{"version":2,"plugins":{"old":{"name":"old","source":"user","manifest":{}}}}`

	if err := os.WriteFile(path, []byte(legacy), 0o600); err != nil {
		t.Fatalf("seed legacy state: %v", err)
	}

	store, err := Open(path)
	if err != nil {
		t.Fatalf("Open legacy state: %v", err)
	}

	if store.Snapshot().Version != schemaVersion || len(store.Snapshot().Plugins) != 0 {
		t.Fatalf("legacy state was migrated instead of reset: %+v", store.Snapshot())
	}

	backup, err := os.ReadFile(oneStateBackup(t, path))
	if err != nil {
		t.Fatalf("read legacy backup: %v", err)
	}

	if string(backup) != legacy {
		t.Fatalf("legacy backup changed: %q", backup)
	}
}

func TestStateRetainsVersionProvenance(t *testing.T) {
	store, path := newStore(t)
	err := store.Mutate(func(st *State) error {
		st.Plugins["demo"] = &Plugin{
			Name:             "demo",
			Source:           SourceUpload,
			Approval:         ApprovalApproved,
			Manifest:         json.RawMessage(`{}`),
			InstalledVersion: "1.2.0",
			ActiveVersion:    "1.2.0",
			ActiveVersionDir: filepath.Join(filepath.Dir(path), "plugins", "demo"),
		}

		return nil
	})
	if err != nil {
		t.Fatalf("Mutate: %v", err)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}

	plugin, ok := reopened.Get("demo")

	if !ok || plugin.Source != SourceUpload || plugin.ActiveVersion != "1.2.0" {
		t.Fatalf("version provenance not retained: %+v", plugin)
	}
}

// TestAtomicSaveNoPartialFiles verifies the tmp+rename discipline leaves no
// orphaned temp files behind after a successful mutation — the directory holds
// exactly state.json.
func TestAtomicSaveNoPartialFiles(t *testing.T) {
	store, path := newStore(t)
	dir := filepath.Dir(path)

	for i := 0; i < 5; i++ {
		if err := store.Mutate(func(st *State) error {
			st.AppendAudit("noop", "x", "")

			return nil
		}); err != nil {
			t.Fatalf("Mutate: %v", err)
		}
	}

	entries, _ := os.ReadDir(dir)

	if len(entries) != 1 || entries[0].Name() != "state.json" {
		names := make([]string, len(entries))

		for i, e := range entries {
			names[i] = e.Name()
		}

		t.Errorf("expected only state.json in dir, got %v", names)
	}
}

func TestSnapshotIsolation(t *testing.T) {
	store, _ := newStore(t)
	_ = store.Mutate(func(st *State) error {
		st.Plugins["a"] = &Plugin{Name: "a", Source: SourceUpload, Approval: ApprovalApproved, Enabled: true}

		return nil
	})

	snap := store.Snapshot()
	snap.Plugins["a"].Enabled = false
	snap.Plugins["injected"] = &Plugin{Name: "injected"}

	// Mutating the snapshot must not touch the live store.
	if p, _ := store.Get("a"); !p.Enabled {
		t.Error("snapshot mutation leaked into live state")
	}

	if _, ok := store.Get("injected"); ok {
		t.Error("snapshot insertion leaked into live state")
	}
}

func TestConcurrentMutationsSerialize(t *testing.T) {
	store, _ := newStore(t)

	var wg sync.WaitGroup

	for i := 0; i < 50; i++ {
		wg.Add(1)

		go func() {
			defer wg.Done()

			_ = store.Mutate(func(st *State) error {
				st.AppendAudit("tick", "x", "")

				return nil
			})
		}()
	}

	wg.Wait()

	if got := len(store.Snapshot().Audit); got != 50 {
		t.Errorf("expected 50 serialized audit entries, got %d", got)
	}
}

type errSentinel string

func (e errSentinel) Error() string { return string(e) }

// assertRejectedNotPersisted proves a rejected mutation touched neither live
// memory nor the on-disk state.json. Open() writes an initial empty state, so a
// correct Mutate that validates before persisting leaves that empty file intact.
func assertRejectedNotPersisted(t *testing.T, store *Store, path, name string) {
	t.Helper()

	if _, ok := store.Get(name); ok {
		t.Fatalf("rejected plugin %q leaked into live state", name)
	}

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read state.json: %v", err)
	}

	var onDisk State

	if err := json.Unmarshal(data, &onDisk); err != nil {
		t.Fatalf("unmarshal state.json: %v", err)
	}

	if _, ok := onDisk.Plugins[name]; ok {
		t.Fatalf("rejected plugin %q was persisted to disk", name)
	}
}

func TestMutateRejectsEnabledPendingCombination(t *testing.T) {
	store, path := newStore(t)

	err := store.Mutate(func(st *State) error {
		st.Plugins["svc"] = &Plugin{
			Name:     "svc",
			Source:   SourceUpload,
			Approval: ApprovalPending,
			Enabled:  true, // invalid: enabled must imply approved
			Manifest: json.RawMessage(`{"name":"svc"}`),
		}

		return nil
	})

	if err == nil {
		t.Fatal("Mutate accepted an enabled+pending plugin")
	}

	assertRejectedNotPersisted(t, store, path, "svc")
}

func TestMutateRejectsUnknownApproval(t *testing.T) {
	store, path := newStore(t)

	err := store.Mutate(func(st *State) error {
		st.Plugins["svc"] = &Plugin{
			Name:     "svc",
			Source:   SourceUpload,
			Approval: Approval("granted"), // not a known value
			Enabled:  false,
			Manifest: json.RawMessage(`{"name":"svc"}`),
		}

		return nil
	})

	if err == nil {
		t.Fatal("Mutate accepted an unknown approval value")
	}

	assertRejectedNotPersisted(t, store, path, "svc")
}

func TestInstallDigestIsValidOnlyForPendingUserPlugins(t *testing.T) {
	for _, test := range []struct {
		name         string
		source       Source
		approval     Approval
		digest       string
		wantRejected bool
	}{
		{name: "legacy pending", source: SourceUpload, approval: ApprovalPending},
		{name: "pending archive", source: SourceUpload, approval: ApprovalPending, digest: strings.Repeat("a", 64)},
		{name: "malformed pending digest is retained for denial", source: SourceUpload, approval: ApprovalPending, digest: "bad"},
		{name: "approved plugin", source: SourceUpload, approval: ApprovalApproved, digest: strings.Repeat("a", 64), wantRejected: true},
		{name: "builtin", source: SourceBuiltin, approval: ApprovalPending, digest: strings.Repeat("a", 64), wantRejected: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			store, _ := newStore(t)
			err := store.Mutate(func(st *State) error {
				st.Plugins["svc"] = &Plugin{
					Name: "svc", Source: test.source, Approval: test.approval, InstallDigest: test.digest,
					Manifest: json.RawMessage(`{"name":"svc"}`),
				}

				return nil
			})

			if (err != nil) != test.wantRejected {
				t.Fatalf("Mutate error = %v, wantRejected=%t", err, test.wantRejected)
			}
		})
	}
}

func TestLoadKeepsMalformedPendingInstallDigestForDeny(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	contents := `{"version":1,"plugins":{"svc":{"name":"svc","source":"upload","approval":"pending","installDigest":"bad","enabled":false,"manifest":{"name":"svc"}}},"audit":[]}`

	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatalf("seed state: %v", err)
	}

	var logs bytes.Buffer
	store, err := Open(path, slog.New(slog.NewTextHandler(&logs, nil)))
	if err != nil {
		t.Fatalf("open state: %v", err)
	}

	plugin, exists := store.Get("svc")

	if !exists || plugin.Approval != ApprovalPending || plugin.InstallDigest != "bad" {
		t.Fatalf("loaded plugin = %+v, exists=%t; want pending with invalid digest retained", plugin, exists)
	}

	if !strings.Contains(logs.String(), "invalid pending install digest retained for denial") {
		t.Fatalf("malformed digest was not logged: %s", logs.String())
	}

	if err := store.Mutate(func(st *State) error {
		st.AppendAudit("test", "svc", "another state write")

		return nil
	}); err != nil {
		t.Fatalf("write state while invalid pending digest waits for denial: %v", err)
	}
}

func TestMutateRejectsUnknownSource(t *testing.T) {
	store, path := newStore(t)

	err := store.Mutate(func(st *State) error {
		st.Plugins["svc"] = &Plugin{
			Name:     "svc",
			Source:   Source("marketplace"), // not a known value
			Approval: ApprovalApproved,
			Enabled:  true,
			Manifest: json.RawMessage(`{"name":"svc"}`),
		}

		return nil
	})

	if err == nil {
		t.Fatal("Mutate accepted an unknown source value")
	}

	assertRejectedNotPersisted(t, store, path, "svc")
}

func TestPluginOriginRequiresRegistrySourceAndValidIds(t *testing.T) {
	validOrigin := &PluginOrigin{
		KeyID:    strings.Repeat("a", 16),
		AuthorID: "a-7k2m9x",
		SHA256:   strings.Repeat("b", 64),
	}
	tests := []struct {
		name    string
		source  Source
		origin  *PluginOrigin
		pending *PendingUpdate
		valid   bool
	}{
		{name: "repository origin", source: SourceRegistry, origin: validOrigin, valid: true},
		{name: "origin on upload", source: SourceUpload, origin: validOrigin},
		{name: "registry without origin", source: SourceRegistry, valid: true},
		{name: "malformed key id", source: SourceRegistry, origin: &PluginOrigin{KeyID: "bad", AuthorID: validOrigin.AuthorID, SHA256: validOrigin.SHA256}},
		{name: "empty author id", source: SourceRegistry, origin: &PluginOrigin{KeyID: validOrigin.KeyID, SHA256: validOrigin.SHA256}},
		{name: "malformed author id", source: SourceRegistry, origin: &PluginOrigin{KeyID: validOrigin.KeyID, AuthorID: "author/../team", SHA256: validOrigin.SHA256}},
		{name: "author name at the cap", source: SourceRegistry, valid: true,
			origin: &PluginOrigin{KeyID: validOrigin.KeyID, AuthorID: validOrigin.AuthorID, AuthorName: strings.Repeat("ж", MaxAuthorNameRunes), SHA256: validOrigin.SHA256}},
		{name: "author name over the cap", source: SourceRegistry,
			origin: &PluginOrigin{KeyID: validOrigin.KeyID, AuthorID: validOrigin.AuthorID, AuthorName: strings.Repeat("ж", MaxAuthorNameRunes+1), SHA256: validOrigin.SHA256}},
		{name: "malformed archive digest", source: SourceRegistry, origin: &PluginOrigin{KeyID: validOrigin.KeyID, AuthorID: validOrigin.AuthorID, SHA256: "bad"}},
		{
			name: "malformed pending origin", source: SourceUpload,
			pending: &PendingUpdate{Phase: PendingUpdatePhaseStaged,
				Origin: &PluginOrigin{KeyID: "bad", AuthorID: validOrigin.AuthorID, SHA256: validOrigin.SHA256}},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			store, path := newStore(t)

			err := store.Mutate(func(st *State) error {
				st.Plugins["svc"] = &Plugin{
					Name: "svc", Source: test.source, Approval: ApprovalApproved, Enabled: true,
					Manifest: json.RawMessage(`{"name":"svc"}`), Origin: test.origin, PendingUpdate: test.pending,
				}

				return nil
			})

			if test.valid {
				if err != nil {
					t.Fatalf("Mutate rejected valid origin: %v", err)
				}

				return
			}

			if err == nil {
				t.Fatal("Mutate accepted invalid origin state")
			}

			assertRejectedNotPersisted(t, store, path, "svc")
		})
	}
}

func TestLoadBacksUpStateWithUnknownSource(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	bad := `{"version":1,"plugins":{"svc":{"name":"svc","source":"marketplace","approval":"approved","enabled":true,"manifest":{"name":"svc"}}},"audit":[]}`

	if err := os.WriteFile(path, []byte(bad), 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}

	store, err := Open(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}

	if _, ok := store.Get("svc"); ok {
		t.Fatal("plugin with unknown source was loaded instead of reset")
	}

	oneStateBackup(t, path)
}

func TestLoadDropsInvalidPluginOriginAndKeepsRegistryRecord(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	bad := `{"version":1,"plugins":{"svc":{"name":"svc","source":"registry","approval":"approved","enabled":true,"manifest":{"name":"svc"},"origin":{"keyId":"bad","authorId":"a-7k2m9x","sha256":"` + strings.Repeat("a", 64) + `"}}},"audit":[]}`

	if err := os.WriteFile(path, []byte(bad), 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}

	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	store, err := Open(path, logger)
	if err != nil {
		t.Fatalf("open: %v", err)
	}

	record, exists := store.Get("svc")

	if !exists || record.Source != SourceRegistry || record.Origin != nil {
		t.Fatalf("loaded record = %+v, exists=%t; want registry with no origin", record, exists)
	}

	if !strings.Contains(logs.String(), "invalid plugin origin dropped from state") {
		t.Fatalf("state load log = %q, want origin drop message", logs.String())
	}

	if backups := stateBackupPaths(t, path); len(backups) != 0 {
		t.Fatalf("state backups = %#v, want none", backups)
	}
}

func TestLoadDropsPendingUpdateWithInvalidOriginAndKeepsPlugin(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	bad := `{"version":1,"plugins":{"svc":{"name":"svc","source":"registry","approval":"approved","enabled":true,"manifest":{"name":"svc"},"pendingUpdate":{"digest":"` + strings.Repeat("b", 64) + `","version":"2.0.0","manifest":{"name":"svc","version":"2.0.0"},"uploadedAt":"2026-12-22T00:00:00Z","size":32,"phase":"staged","origin":{"keyId":"bad","authorId":"a-7k2m9x","sha256":"` + strings.Repeat("a", 64) + `"}}}},"audit":[]}`

	if err := os.WriteFile(path, []byte(bad), 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}

	store, err := Open(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}

	record, exists := store.Get("svc")

	if !exists || record.Source != SourceRegistry || record.PendingUpdate != nil {
		t.Fatalf("loaded record = %+v, exists=%t; want record kept and pending update dropped", record, exists)
	}
}

func TestPluginOriginRoundTripsThroughState(t *testing.T) {
	store, path := newStore(t)
	want := &PluginOrigin{KeyID: "0123456789abcdef", AuthorID: "a-7k2m9x", SHA256: strings.Repeat("a", 64)}

	if err := store.Mutate(func(st *State) error {
		st.Plugins["svc"] = &Plugin{
			Name: "svc", Source: SourceRegistry, Approval: ApprovalApproved, Enabled: true,
			Manifest: json.RawMessage(`{"name":"svc"}`), Origin: want,
		}

		return nil
	}); err != nil {
		t.Fatalf("store origin: %v", err)
	}

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read state: %v", err)
	}

	for _, field := range []string{`"keyId"`, `"authorId"`, `"sha256"`} {
		if !bytes.Contains(data, []byte(field)) {
			t.Errorf("persisted state missing field %s: %s", field, data)
		}
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}

	record, exists := reopened.Get("svc")

	if !exists || record.Origin == nil || *record.Origin != *want {
		t.Fatalf("reopened origin = %+v, exists=%t; want %+v", record, exists, want)
	}
}

func TestLoadBacksUpStateWithUnknownApproval(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	bad := `{"version":1,"plugins":{"svc":{"name":"svc","source":"upload","approval":"granted","enabled":false,"manifest":{"name":"svc"}}},"audit":[]}`

	if err := os.WriteFile(path, []byte(bad), 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}

	store, err := Open(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}

	if _, ok := store.Get("svc"); ok {
		t.Fatal("plugin with unknown approval was loaded instead of reset")
	}

	oneStateBackup(t, path)
}

func TestMutateAcceptsValidCombinations(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "state.json"))
	if err != nil {
		t.Fatalf("open: %v", err)
	}

	cases := []struct {
		approval Approval
		enabled  bool
	}{
		{ApprovalPending, false},
		{ApprovalApproved, true},
		{ApprovalApproved, false},
	}

	for _, tc := range cases {
		err := store.Mutate(func(st *State) error {
			st.Plugins["svc"] = &Plugin{
				Name:     "svc",
				Source:   SourceUpload,
				Approval: tc.approval,
				Enabled:  tc.enabled,
				Manifest: json.RawMessage(`{"name":"svc"}`),
			}

			return nil
		})
		if err != nil {
			t.Fatalf("valid combination %v/%v rejected: %v", tc.approval, tc.enabled, err)
		}
	}
}

func TestLoadBacksUpStateWithInvalidCombination(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	bad := `{"version":1,"plugins":{"svc":{"name":"svc","source":"upload","approval":"pending","enabled":true,"manifest":{"name":"svc"}}},"audit":[]}`

	if err := os.WriteFile(path, []byte(bad), 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}

	store, err := Open(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}

	if _, ok := store.Get("svc"); ok {
		t.Fatal("invalid on-disk plugin was loaded instead of reset")
	}

	oneStateBackup(t, path)
}

func TestPendingUpdateMutationRejectsBuiltinAndPendingRecords(t *testing.T) {
	store, _ := newStore(t)

	for _, record := range []*Plugin{
		{Name: "builtin", Source: SourceBuiltin, Approval: ApprovalApproved, Manifest: json.RawMessage(`{"name":"builtin"}`)},
		{Name: "pending", Source: SourceUpload, Approval: ApprovalPending, Manifest: json.RawMessage(`{"name":"pending"}`)},
	} {
		if err := store.Mutate(func(st *State) error {
			st.Plugins[record.Name] = record

			return nil
		}); err != nil {
			t.Fatalf("seed %s: %v", record.Name, err)
		}

		err := store.Mutate(func(st *State) error {
			st.Plugins[record.Name].PendingUpdate = &PendingUpdate{Phase: PendingUpdatePhaseStaged}

			return nil
		})
		if err == nil {
			t.Fatalf("Mutate accepted pending update on %s record", record.Name)
		}

		stored, ok := store.Get(record.Name)

		if !ok || stored.PendingUpdate != nil {
			t.Fatalf("rejected mutation changed %s record: %+v, exists=%t", record.Name, stored, ok)
		}
	}
}

func TestPendingUpdateLoadDropsOutOfPlaceFieldAndKeepsRecords(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	data := []byte(`{"version":1,"plugins":{` +
		`"builtin":{"name":"builtin","source":"builtin","approval":"approved","enabled":true,"manifest":{"name":"builtin"},"pendingUpdate":{"digest":"a","manifest":{"name":"next"},"phase":"staged"}},` +
		`"pending":{"name":"pending","source":"upload","approval":"pending","enabled":false,"manifest":{"name":"pending"},"pendingUpdate":{"digest":"b","manifest":{"name":"next"},"phase":"staged"}},` +
		`"approved":{"name":"approved","source":"upload","approval":"approved","enabled":true,"manifest":{"name":"approved"}}},"audit":[]}`)

	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}

	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	store, err := Open(path, logger)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	for _, name := range []string{"builtin", "pending", "approved"} {
		if _, ok := store.Get(name); !ok {
			t.Fatalf("load dropped %s record", name)
		}
	}

	for _, name := range []string{"builtin", "pending"} {
		record, _ := store.Get(name)

		if record.PendingUpdate != nil {
			t.Errorf("out-of-place pending update survived on %s: %+v", name, record.PendingUpdate)
		}
	}

	if strings.Count(logs.String(), "invalid pending update dropped from state") != 2 {
		t.Fatalf("load warnings = %q, want one for each invalid pending update", logs.String())
	}

	if backups := stateBackupPaths(t, path); len(backups) != 0 {
		t.Fatalf("load backed up otherwise valid state: %v", backups)
	}
}

func TestPendingUpdateCloneIsDeep(t *testing.T) {
	store, _ := newStore(t)
	origin := &PluginOrigin{KeyID: strings.Repeat("a", 16), AuthorID: "a-7k2m9x", SHA256: strings.Repeat("b", 64)}
	pending := &PendingUpdate{
		Digest:   "abcdef0123456789",
		Manifest: json.RawMessage(`{"name":"next"}`),
		Changes:  json.RawMessage(`{"needsApproval":true}`),
		Phase:    PendingUpdatePhaseStaged,
		Origin:   origin,
	}

	if err := store.Mutate(func(st *State) error {
		st.Plugins["svc"] = &Plugin{
			Name: "svc", Source: SourceRegistry, Approval: ApprovalApproved, Enabled: true,
			Manifest: json.RawMessage(`{"name":"svc"}`), Origin: origin, PendingUpdate: pending,
		}

		return nil
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}

	copy, _ := store.Get("svc")
	copy.PendingUpdate.Manifest[2] = 'X'
	copy.PendingUpdate.Changes[2] = 'X'
	copy.PendingUpdate.Phase = PendingUpdatePhaseApplying
	copy.PendingUpdate.Origin.KeyID = strings.Repeat("c", 16)
	copy.Origin.KeyID = strings.Repeat("d", 16)

	snapshot := store.Snapshot()
	snapshot.Plugins["svc"].PendingUpdate.Manifest[3] = 'Y'

	stored, _ := store.Get("svc")

	if string(stored.PendingUpdate.Manifest) != `{"name":"next"}` ||
		string(stored.PendingUpdate.Changes) != `{"needsApproval":true}` ||
		stored.PendingUpdate.Phase != PendingUpdatePhaseStaged || stored.PendingUpdate.Origin.KeyID != origin.KeyID ||
		stored.Origin.KeyID != origin.KeyID {
		t.Fatalf("stored pending update aliased a returned clone: %+v", stored.PendingUpdate)
	}
}

func TestRepositorySettingsPersistInState(t *testing.T) {
	store, path := newStore(t)
	want := &RepositorySettings{URL: "https://mirror.example.org/plugins/", PublicKey: "test-key"}

	if err := store.Mutate(func(st *State) error {
		st.Settings.Repository = want

		return nil
	}); err != nil {
		t.Fatalf("save repository settings: %v", err)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("reopen state: %v", err)
	}

	got := reopened.Snapshot().Settings.Repository

	if got == nil || *got != *want {
		t.Fatalf("repository settings = %+v, want %+v", got, want)
	}
}

func TestAddressOnlyRepositorySettingsPersistWithoutPublicKey(t *testing.T) {
	store, path := newStore(t)
	want := &RepositorySettings{URL: "https://mirror.example.org/plugins/"}

	if err := store.Mutate(func(st *State) error {
		st.Settings.Repository = want

		return nil
	}); err != nil {
		t.Fatalf("save address-only repository settings: %v", err)
	}

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read state: %v", err)
	}

	if bytes.Contains(data, []byte(`"publicKey"`)) {
		t.Fatalf("address-only state unexpectedly has publicKey: %s", data)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("reopen state: %v", err)
	}

	got := reopened.Snapshot().Settings.Repository

	if got == nil || *got != *want {
		t.Fatalf("repository settings = %+v, want %+v", got, want)
	}
}
