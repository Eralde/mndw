package mgmt

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	contractmanifest "github.com/eralde/mndw/daemon/contracts-go/manifest"

	"mndwd/internal/manifest"
	"mndwd/internal/state"
)

func TestUpdateChangesApprovalRules(t *testing.T) {
	oldBackend := manifest.Backend{
		Kind: manifest.BackendKindService, Runtime: manifest.BackendRuntimeNativeStandalone, ProtocolVersion: 1,
		Command: "backend/server", Args: []string{"--foreground"}, Packages: []string{"curl"},
		HostServices: map[string]int{"dns": 1},
		Routes: []manifest.BackendRoute{
			{ID: "health", Transport: "http", Method: "GET", Path: "health", Access: manifest.BackendAccessPublic},
			{ID: "status", Transport: "http", Method: "GET", Path: "status", Command: "backend/status"},
		},
	}
	newBackend := func() manifest.Backend {
		copy := oldBackend
		copy.Args = append([]string(nil), oldBackend.Args...)
		copy.Packages = append([]string(nil), oldBackend.Packages...)
		copy.Routes = append([]manifest.BackendRoute(nil), oldBackend.Routes...)
		copy.HostServices = map[string]int{"dns": 1}

		return copy
	}
	base := manifest.Manifest{Name: "svc", Version: "1.0.0", Backend: oldBackend, Capabilities: []string{"events:wan"}}

	for _, tc := range []struct {
		name         string
		old          manifest.Manifest
		change       func(*manifest.Manifest)
		wantApproval bool
		wantSetting  string
	}{
		{name: "frontend display and entry changes", old: manifest.Manifest{Name: "svc", Version: "1.0.0", Label: "Old", Entry: "old.js"}, change: func(m *manifest.Manifest) { m.Version = "2.0.0"; m.Label = "New"; m.Entry = "new.js" }},
		{name: "removed capabilities", old: base, change: func(m *manifest.Manifest) { m.Capabilities = nil }},
		{name: "dropped backend", old: base, change: func(m *manifest.Manifest) { m.Backend = manifest.Backend{} }},
		{name: "backend added", old: manifest.Manifest{Name: "svc", Backend: manifest.Backend{}}, change: func(m *manifest.Manifest) { m.Backend = oldBackend }, wantApproval: true, wantSetting: "kind"},
		{name: "backend kind", old: base, change: func(m *manifest.Manifest) { m.Backend = newBackend(); m.Backend.Kind = manifest.BackendKindExec }, wantApproval: true, wantSetting: "kind"},
		{name: "backend runtime", old: base, change: func(m *manifest.Manifest) {
			m.Backend = newBackend()
			m.Backend.Runtime = manifest.BackendRuntimeEmbeddedLua
		}, wantApproval: true, wantSetting: "runtime"},
		{name: "protocol version", old: base, change: func(m *manifest.Manifest) { m.Backend = newBackend(); m.Backend.ProtocolVersion = 2 }, wantApproval: true, wantSetting: "protocolVersion"},
		{name: "backend command", old: base, change: func(m *manifest.Manifest) { m.Backend = newBackend(); m.Backend.Command = "backend/next" }, wantApproval: true, wantSetting: "command"},
		{name: "backend arguments", old: base, change: func(m *manifest.Manifest) { m.Backend = newBackend(); m.Backend.Args = []string{"--other"} }, wantApproval: true, wantSetting: "args"},
		{name: "packages as a set", old: base, change: func(m *manifest.Manifest) { m.Backend = newBackend(); m.Backend.Packages = []string{"jq", "curl"} }},
		{name: "package added", old: base, change: func(m *manifest.Manifest) { m.Backend = newBackend(); m.Backend.Packages = []string{"curl", "jq"} }, wantApproval: true, wantSetting: "packages"},
		{name: "host service version", old: base, change: func(m *manifest.Manifest) { m.Backend = newBackend(); m.Backend.HostServices["dns"] = 2 }, wantApproval: true, wantSetting: "hostServices"},
		{name: "route command", old: base, change: func(m *manifest.Manifest) { m.Backend = newBackend(); m.Backend.Routes[1].Command = "backend/other" }, wantApproval: true, wantSetting: "routes"},
		{name: "public route path", old: base, change: func(m *manifest.Manifest) { m.Backend = newBackend(); m.Backend.Routes[0].Path = "healthz" }, wantApproval: true, wantSetting: "routes"},
		{name: "session route path", old: base, change: func(m *manifest.Manifest) { m.Backend = newBackend(); m.Backend.Routes[1].Path = "other" }},
		{name: "session route becomes public", old: base, change: func(m *manifest.Manifest) {
			m.Backend = newBackend()
			m.Backend.Routes[1].Access = manifest.BackendAccessPublic
		}, wantApproval: true, wantSetting: "routes"},
		{name: "capability added", old: base, change: func(m *manifest.Manifest) { m.Capabilities = []string{"events:wan", "exec:./probe"} }, wantApproval: true},
		{name: "event capability added", old: base, change: func(m *manifest.Manifest) { m.Capabilities = []string{"events:wan", "events:auth"} }, wantApproval: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			oldManifest := tc.old
			newManifest := tc.old

			if tc.old.Backend.Kind != manifest.BackendKindNone {
				newManifest.Backend = newBackend()
			}

			newManifest.Capabilities = append([]string(nil), tc.old.Capabilities...)

			if tc.name == "packages as a set" {
				oldManifest.Backend.Packages = []string{"curl", "jq"}
				newManifest.Backend.Packages = []string{"jq", "curl"}
			}

			tc.change(&newManifest)

			changes, err := updateChangesFor(t.TempDir(), &oldManifest, nil, t.TempDir(), &newManifest, nil)
			if err != nil {
				t.Fatalf("updateChangesFor() error = %v", err)
			}

			if changes.NeedsApproval != tc.wantApproval {
				t.Fatalf("needsApproval = %v, want %v; changes=%+v", changes.NeedsApproval, tc.wantApproval, changes)
			}

			if tc.wantSetting != "" && !containsString(changes.BackendSettings, tc.wantSetting) {
				t.Fatalf("backendSettings = %v, want %q", changes.BackendSettings, tc.wantSetting)
			}

			if tc.name == "removed capabilities" && len(changes.RemovedCapabilities) != 1 {
				t.Fatalf("removedCapabilities = %v, want events:wan", changes.RemovedCapabilities)
			}

			if tc.name == "capability added" && len(changes.AddedCapabilities) != 1 {
				t.Fatalf("addedCapabilities = %v, want exec:./probe", changes.AddedCapabilities)
			}
		})
	}
}

func TestUpdateChangesFileScope(t *testing.T) {
	oldManifest := manifest.Manifest{Backend: manifest.Backend{Kind: manifest.BackendKindService, Runtime: manifest.BackendRuntimeEmbeddedLua}}
	newManifest := oldManifest
	oldDir := t.TempDir()
	newDir := t.TempDir()

	writeUpdateTree(t, oldDir, map[string]string{
		"backend/main.lua": "return 1",
		"src/index.js":     "one",
		"manifest.json":    "old manifest",
		"mndw.lock.json":   "old lock",
	})
	writeUpdateTree(t, newDir, map[string]string{
		"backend/main.lua": "return 1",
		"src/index.js":     "two",
		"manifest.json":    "new manifest",
		"mndw.lock.json":   "new lock",
	})

	changes, err := updateChangesFor(oldDir, &oldManifest, nil, newDir, &newManifest, nil)
	if err != nil || changes.NeedsApproval || changes.BackendFiles || changes.OtherFiles {
		t.Fatalf("Lua frontend and metadata change = %+v, %v; want no approval", changes, err)
	}

	if err := os.WriteFile(filepath.Join(newDir, "backend", "main.lua"), []byte("return 2"), 0o644); err != nil {
		t.Fatal(err)
	}

	changes, err = updateChangesFor(oldDir, &oldManifest, nil, newDir, &newManifest, nil)
	if err != nil || !changes.NeedsApproval || !changes.BackendFiles {
		t.Fatalf("Lua backend change = %+v, %v; want backend approval", changes, err)
	}

	oldManifest.Backend.Runtime = manifest.BackendRuntimeNativeGuest
	newManifest.Backend.Runtime = manifest.BackendRuntimeNativeGuest
	changes, err = updateChangesFor(oldDir, &oldManifest, nil, newDir, &newManifest, nil)
	if err != nil || !changes.OtherFiles || !changes.NeedsApproval {
		t.Fatalf("wide-scope frontend change = %+v, %v; want other-file approval", changes, err)
	}

	for _, testCase := range []struct {
		name          string
		oldCapability []string
		newCapability []string
	}{
		{name: "exec on old version", oldCapability: []string{"exec:./probe"}},
		{name: "exec on new version", newCapability: []string{"exec:./probe"}},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			oldLua := oldManifest
			newLua := newManifest
			oldLua.Backend.Runtime = manifest.BackendRuntimeEmbeddedLua
			newLua.Backend.Runtime = manifest.BackendRuntimeEmbeddedLua
			oldLua.Capabilities = testCase.oldCapability
			newLua.Capabilities = testCase.newCapability

			changes, err := updateChangesFor(oldDir, &oldLua, nil, newDir, &newLua, nil)
			if err != nil || !changes.OtherFiles || !changes.NeedsApproval {
				t.Fatalf("Lua exec scope = %+v, %v; want other-file approval", changes, err)
			}
		})
	}
}

func TestUpdateChangesDetectsWideScopeTreeEdits(t *testing.T) {
	oldManifest := manifest.Manifest{Backend: manifest.Backend{Kind: manifest.BackendKindExec}}
	newManifest := oldManifest
	oldDir := t.TempDir()
	newDir := t.TempDir()

	baseFiles := map[string]string{"backend/safe.sh": "same bytes", "lib/safe.sh": "same bytes"}

	writeUpdateTree(t, oldDir, baseFiles)

	setNewTree := func(files map[string]string) {
		t.Helper()

		if err := os.RemoveAll(newDir); err != nil {
			t.Fatalf("reset update tree: %v", err)
		}

		writeUpdateTree(t, newDir, files)
	}

	assertChanges := func(wantBackendFiles, wantOtherFiles bool) {
		t.Helper()

		changes, err := updateChangesFor(oldDir, &oldManifest, nil, newDir, &newManifest, nil)
		if err != nil || changes.BackendFiles != wantBackendFiles || changes.OtherFiles != wantOtherFiles {
			t.Fatalf("file changes = %+v, error %v; want backend=%v other=%v", changes, err, wantBackendFiles,
				wantOtherFiles)
		}
	}

	setNewTree(baseFiles)
	assertChanges(false, false)

	changedFile := map[string]string{"backend/safe.sh": "same bytes", "lib/safe.sh": "changed bytes"}

	setNewTree(changedFile)
	assertChanges(false, true)

	addedFile := map[string]string{"backend/safe.sh": "same bytes", "lib/safe.sh": "same bytes", "lib/new.sh": "new"}

	setNewTree(addedFile)
	assertChanges(false, true)

	removedFile := map[string]string{"backend/safe.sh": "same bytes"}

	setNewTree(removedFile)
	assertChanges(false, true)

	renamedOutside := map[string]string{"backend/safe.sh": "same bytes", "lib/run.sh": "same bytes"}

	setNewTree(renamedOutside)
	assertChanges(false, true)

	renamedBackend := map[string]string{"backend/run.sh": "same bytes", "lib/safe.sh": "same bytes"}

	setNewTree(renamedBackend)
	assertChanges(true, false)

}

func writeUpdateTree(t *testing.T, root string, files map[string]string) {
	t.Helper()

	for relative, contents := range files {
		path := filepath.Join(root, relative)

		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatalf("create %s: %v", path, err)
		}

		if err := os.WriteFile(path, []byte(contents), 0o644); err != nil {
			t.Fatalf("write %s: %v", path, err)
		}
	}
}

func TestUpdateChangesOriginRules(t *testing.T) {
	origin := func(keyID, authorID string) *state.PluginOrigin {
		return &state.PluginOrigin{KeyID: keyID, AuthorID: authorID, SHA256: strings.Repeat("a", 64)}
	}
	installed := origin("0123456789abcdef", "a-team")
	sameAuthor := origin("0123456789abcdef", "a-team")
	otherAuthor := origin("0123456789abcdef", "a-other")
	otherKey := origin("fedcba9876543210", "a-team")

	backend := manifest.Backend{
		Kind: manifest.BackendKindExec, Runtime: manifest.BackendRuntimeNativeStandalone, ProtocolVersion: 1,
		Command: "backend/server",
	}
	oldManifest := manifest.Manifest{Name: "svc", Version: "1.0.0", Backend: backend, Capabilities: []string{"events:wan"}}

	for _, tc := range []struct {
		name         string
		oldOrigin    *state.PluginOrigin
		newOrigin    *state.PluginOrigin
		change       func(*manifest.Manifest)
		wantApproval bool
		wantFiles    bool
		wantAuthor   bool
		wantSource   bool
		wantDeclared bool
	}{
		{name: "same author, changed files", oldOrigin: installed, newOrigin: sameAuthor, wantFiles: true},
		{name: "same author, added capability", oldOrigin: installed, newOrigin: sameAuthor, wantApproval: true,
			wantFiles: true, wantDeclared: true,
			change: func(m *manifest.Manifest) { m.Capabilities = []string{"events:wan", "exec:./probe"} }},
		{name: "same author, changed backend setting", oldOrigin: installed, newOrigin: sameAuthor, wantApproval: true,
			wantFiles: true, wantDeclared: true,
			change: func(m *manifest.Manifest) { m.Backend.Command = "backend/next" }},
		{name: "different author", oldOrigin: installed, newOrigin: otherAuthor, wantApproval: true, wantFiles: true,
			wantAuthor: true, wantDeclared: true},
		{name: "different key", oldOrigin: installed, newOrigin: otherKey, wantApproval: true, wantFiles: true,
			wantSource: true, wantDeclared: true},
		{name: "repository to file", oldOrigin: installed, wantApproval: true, wantFiles: true, wantSource: true,
			wantDeclared: true},
		{name: "file to repository", newOrigin: installed, wantApproval: true, wantFiles: true, wantSource: true,
			wantDeclared: true},
		{name: "file to file", wantApproval: true, wantFiles: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			newManifest := oldManifest
			newManifest.Capabilities = append([]string(nil), oldManifest.Capabilities...)

			if tc.change != nil {
				tc.change(&newManifest)
			}

			declared, _ := declaredChanges(&oldManifest, tc.oldOrigin, &newManifest, tc.newOrigin)

			if declared.NeedsApproval != tc.wantDeclared {
				t.Fatalf("declared changes = %+v; want needsApproval=%v", declared, tc.wantDeclared)
			}

			oldDir := t.TempDir()
			newDir := t.TempDir()

			writeUpdateTree(t, oldDir, map[string]string{"backend/server": "one", "index.js": "one"})
			writeUpdateTree(t, newDir, map[string]string{"backend/server": "two", "index.js": "two"})

			changes, err := updateChangesFor(oldDir, &oldManifest, tc.oldOrigin, newDir, &newManifest, tc.newOrigin)
			if err != nil {
				t.Fatalf("updateChangesFor() error = %v", err)
			}

			// Frontend files change in every row, so a trusted update must not let them force the review either.
			if !changes.OtherFiles {
				t.Fatalf("changes = %+v; want otherFiles", changes)
			}

			if changes.NeedsApproval != tc.wantApproval || changes.BackendFiles != tc.wantFiles ||
				changes.AuthorChanged != tc.wantAuthor || changes.SourceChanged != tc.wantSource {
				t.Fatalf("changes = %+v; want approval=%v backendFiles=%v authorChanged=%v sourceChanged=%v",
					changes, tc.wantApproval, tc.wantFiles, tc.wantAuthor, tc.wantSource)
			}
		})
	}
}

func TestUpdateChangesOriginFlagsForFrontendOnlyPlugin(t *testing.T) {
	oldManifest := manifest.Manifest{Name: "page", Version: "1.0.0"}
	newManifest := oldManifest
	installed := &state.PluginOrigin{KeyID: "0123456789abcdef", AuthorID: "a-team", SHA256: strings.Repeat("a", 64)}
	other := &state.PluginOrigin{KeyID: "0123456789abcdef", AuthorID: "a-other", SHA256: strings.Repeat("a", 64)}

	changes, err := updateChangesFor(t.TempDir(), &oldManifest, installed, t.TempDir(), &newManifest, installed)
	if err != nil || changes.NeedsApproval {
		t.Fatalf("same author = %+v, %v; want no approval", changes, err)
	}

	changes, err = updateChangesFor(t.TempDir(), &oldManifest, installed, t.TempDir(), &newManifest, other)
	if err != nil || !changes.NeedsApproval || !changes.AuthorChanged {
		t.Fatalf("different author = %+v, %v; want approval with authorChanged", changes, err)
	}
}

func TestUpdateChangesHistoryAsksForNoReview(t *testing.T) {
	gauge := contractmanifest.HistorySeries{
		ID: "clients", Kind: contractmanifest.HistoryKindGauge, Step: "1m",
		Fields: []contractmanifest.HistoryField{{Name: "count", Unit: "n"}},
	}
	events := contractmanifest.HistorySeries{ID: "joins", Kind: contractmanifest.HistoryKindEvent, Types: []string{"join", "leave"}}
	keyed := contractmanifest.HistorySeries{
		ID: "traffic", Kind: contractmanifest.HistoryKindCounter, Step: "5m", Keyed: true, MaxKeys: 64,
		Fields: []contractmanifest.HistoryField{{Name: "rx"}},
	}
	variant := func(series contractmanifest.HistorySeries, change func(*contractmanifest.HistorySeries)) contractmanifest.HistorySeries {
		copy := series

		copy.Fields = append([]contractmanifest.HistoryField(nil), series.Fields...)
		copy.Types = append([]string(nil), series.Types...)

		change(&copy)

		return copy
	}
	series := func(list ...contractmanifest.HistorySeries) []contractmanifest.HistorySeries { return list }

	for _, tc := range []struct {
		name    string
		old     []contractmanifest.HistorySeries
		next    []contractmanifest.HistorySeries
		changed bool
		reset   bool
	}{
		{name: "none before and after", old: nil, next: series()},
		{name: "same series", old: series(gauge, events), next: series(gauge, events)},
		{name: "another order", old: series(gauge, events), next: series(events, gauge)},
		{name: "series added loses nothing", old: series(gauge), next: series(gauge, events), changed: true},
		{name: "history added loses nothing", old: nil, next: series(gauge), changed: true},
		{name: "maxKeys loses nothing", old: series(keyed), next: series(variant(keyed, func(s *contractmanifest.HistorySeries) { s.MaxKeys = 128 })), changed: true},
		{name: "step changed", old: series(gauge), next: series(variant(gauge, func(s *contractmanifest.HistorySeries) { s.Step = "5m" })), changed: true, reset: true},
		{name: "keyed changed", old: series(keyed), next: series(variant(keyed, func(s *contractmanifest.HistorySeries) { s.Keyed = false })), changed: true, reset: true},
		{name: "field added", old: series(gauge), next: series(variant(gauge, func(s *contractmanifest.HistorySeries) {
			s.Fields = append(s.Fields, contractmanifest.HistoryField{Name: "extra"})
		})), changed: true, reset: true},
		{name: "unit changed", old: series(gauge), next: series(variant(gauge, func(s *contractmanifest.HistorySeries) { s.Fields[0].Unit = "ratio" })), changed: true, reset: true},
		{name: "event type added", old: series(events), next: series(variant(events, func(s *contractmanifest.HistorySeries) { s.Types = append(s.Types, "kick") })), changed: true, reset: true},
		{name: "series renamed", old: series(gauge), next: series(variant(gauge, func(s *contractmanifest.HistorySeries) { s.ID = "people" })), changed: true, reset: true},
		{name: "series dropped", old: series(gauge, events), next: series(gauge), changed: true, reset: true},
		{name: "history dropped", old: series(gauge), next: nil, changed: true, reset: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			oldManifest := manifest.Manifest{Name: "svc", Version: "1.0.0"}
			newManifest := oldManifest

			oldManifest.History.Series = tc.old
			newManifest.History.Series = tc.next

			changes, err := updateChangesFor(t.TempDir(), &oldManifest, nil, t.TempDir(), &newManifest, nil)
			if err != nil {
				t.Fatalf("updateChangesFor() error = %v", err)
			}

			if changes.HistoryChanged != tc.changed || changes.HistoryReset != tc.reset {
				t.Fatalf("historyChanged, historyReset = %v, %v; want %v, %v", changes.HistoryChanged, changes.HistoryReset, tc.changed, tc.reset)
			}

			if changes.NeedsApproval {
				t.Fatalf("needsApproval = true, want false: a history change asks for no review")
			}
		})
	}
}
