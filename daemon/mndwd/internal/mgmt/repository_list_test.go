package mgmt

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"mndwd/internal/manifest"
	"mndwd/internal/pluginrepo"
	"mndwd/internal/state"
)

const (
	listPluginName    = "listed"
	listPluginAuthor  = "a-team"
	listOtherAuthor   = "a-other"
	listOtherSignerID = "fedcba9876543210"
)

const (
	listBackendExec  = `,"backend":{"kind":"exec","routes":[{"id":"run","transport":"http","method":"GET","path":"run","command":"backend/run.sh"}]}`
	listBackendOther = `,"backend":{"kind":"exec","routes":[{"id":"run","transport":"http","method":"GET","path":"run","command":"backend/other.sh"}]}`
	listCapability   = `,"capabilities":["events:wan"]`
)

func listManifest(version, extra string) string {
	return `{"manifestVersion":1,"name":"` + listPluginName + `","version":"` + version +
		`","type":"widget","label":"Listed","entry":"index.js","size":{"w":4,"h":3}` + extra + `}`
}

// listVersion is an index version of the listed plugin with an archive for the test device (aarch64).
func listVersion(version, level string) pluginrepo.Version {
	return repositoryVersion(listPluginName, version, level, "aarch64", listManifest(version, ""), []byte(version))
}

func listIndex(author string, versions ...pluginrepo.Version) *pluginrepo.Index {
	return repositoryIndex(listPluginName, author, versions...)
}

// listRecord is the installed record the list cases start from; a case changes the fields it is about.
type listRecord struct {
	source         state.Source
	approval       state.Approval
	version        string
	manifestText   string
	keyID          string
	authorID       string
	removalPending bool
}

func TestListRepositoryData(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	repo := pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}
	plain := listRecord{
		source: state.SourceRegistry, approval: state.ApprovalApproved, version: "1.0.0",
		manifestText: listManifest("1.0.0", ""), keyID: keyID, authorID: listPluginAuthor,
	}
	override := func(change func(*listRecord)) listRecord {
		record := plain

		change(&record)

		return record
	}
	yanked := func(version pluginrepo.Version, reason string, security bool) pluginrepo.Version {
		version.Yanked = &pluginrepo.Yanked{Reason: reason, Security: security}

		return version
	}
	noArchive := listVersion("1.1.0", "0.7")
	noArchive.Archives = map[string]pluginrepo.Archive{"mips": noArchive.Archives["aarch64"]}

	cases := []struct {
		name            string
		record          listRecord
		index           *pluginrepo.Index
		builtin         bool
		emptySigningKey bool
		wantUpdate      string
		wantWithdrawn   *withdrawnView
	}{
		{name: "newer version of this level", record: plain, wantUpdate: "1.1.0",
			index: listIndex(listPluginAuthor, listVersion("1.0.0", "0.7"), listVersion("1.1.0", "0.7"))},
		{name: "newer version built for an older level", record: plain,
			index: listIndex(listPluginAuthor, listVersion("1.1.0", "0.6"))},
		{name: "the same level wins over a higher version for another level", record: plain, wantUpdate: "1.1.0",
			index: listIndex(listPluginAuthor, listVersion("1.1.0", "0.7"), listVersion("1.2.0", "0.6"), listVersion("1.3.0", "0.9"))},
		{name: "only a version for a newer level", record: plain,
			index: listIndex(listPluginAuthor, listVersion("1.1.0", "0.9"))},
		{name: "only the installed and lower versions", record: plain,
			index: listIndex(listPluginAuthor, listVersion("0.9.0", "0.7"), listVersion("1.0.0", "0.7"))},
		{name: "the newer version is yanked", record: plain,
			index: listIndex(listPluginAuthor, listVersion("1.0.0", "0.7"), yanked(listVersion("1.1.0", "0.7"), "Broken", false))},
		{name: "the newer version has no archive for this device", record: plain,
			index: listIndex(listPluginAuthor, noArchive)},
		{name: "installed version yanked, newer one offered", record: plain, wantUpdate: "1.1.0",
			wantWithdrawn: &withdrawnView{Reason: "Corrupts the saved settings", Security: true},
			index:         listIndex(listPluginAuthor, yanked(listVersion("1.0.0", "0.7"), "Corrupts the saved settings", true), listVersion("1.1.0", "0.7"))},
		{name: "installed version yanked, nothing newer", record: plain,
			wantWithdrawn: &withdrawnView{Reason: "Superseded", Security: false},
			index:         listIndex(listPluginAuthor, yanked(listVersion("1.0.0", "0.7"), "Superseded", false))},
		{name: "installed from a file", record: override(func(r *listRecord) { r.source = state.SourceUpload }),
			index: listIndex(listPluginAuthor, yanked(listVersion("1.0.0", "0.7"), "Broken", false), listVersion("1.1.0", "0.7"))},
		{name: "installed from another repository key", record: override(func(r *listRecord) { r.keyID = listOtherSignerID }),
			index: listIndex(listPluginAuthor, yanked(listVersion("1.0.0", "0.7"), "Broken", false), listVersion("1.1.0", "0.7"))},
		{name: "first install still waits for approval", record: override(func(r *listRecord) { r.approval = state.ApprovalPending }),
			index: listIndex(listPluginAuthor, listVersion("1.1.0", "0.7"))},
		{name: "pending removal", record: override(func(r *listRecord) { r.removalPending = true }),
			index: listIndex(listPluginAuthor, listVersion("1.1.0", "0.7"))},
		{name: "index has no signing key id", record: plain, emptySigningKey: true,
			index: listIndex(listPluginAuthor, listVersion("1.1.0", "0.7"))},
		{name: "repository plugin has the same name as a builtin", record: plain, builtin: true,
			index: listIndex(listPluginAuthor, listVersion("1.1.0", "0.7"))},
		{name: "no stored index", record: plain},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			signingKeyID := keyID

			if tc.emptySigningKey {
				signingKeyID = ""
			}

			service := &fakeRepositoryService{index: tc.index, status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: signingKeyID}}
			_, store, handler, cfg := newRepositoryHandler(t, service, repo, "0.7.0", "aarch64")
			name := listPluginName

			if tc.builtin {
				writeBuiltinFixture(t, cfg, name)
			}

			seedListRecord(t, store, tc.record)

			entry := listedEntry(t, handler, name)

			if tc.wantUpdate == "" {
				if entry.RepositoryUpdate != nil {
					t.Fatalf("repositoryUpdate = %+v, want none", *entry.RepositoryUpdate)
				}
			} else if entry.RepositoryUpdate == nil || entry.RepositoryUpdate.Version != tc.wantUpdate {
				t.Fatalf("repositoryUpdate = %+v, want version %s", entry.RepositoryUpdate, tc.wantUpdate)
			}

			if (entry.Withdrawn == nil) != (tc.wantWithdrawn == nil) || (tc.wantWithdrawn != nil && *entry.Withdrawn != *tc.wantWithdrawn) {
				t.Fatalf("withdrawn = %+v, want %+v", entry.Withdrawn, tc.wantWithdrawn)
			}
		})
	}
}

// TestListRepositoryReviewPrediction pins the list prediction to the shared manifest and origin rule staging uses.
func TestListRepositoryReviewPrediction(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	repo := pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}
	cases := []struct {
		name       string
		installed  string
		offered    string
		author     string
		signingKey string
		want       []reviewReason
	}{
		{name: "only a version bump", installed: listManifest("1.0.0", ""), offered: listManifest("1.1.0", "")},
		{name: "a backend plugin with only a version bump", installed: listManifest("1.0.0", listBackendExec),
			offered: listManifest("1.1.0", listBackendExec)},
		{name: "an added capability", installed: listManifest("1.0.0", ""), offered: listManifest("1.1.0", listCapability),
			want: []reviewReason{reviewReasonCapabilities}},
		{name: "an added capability on a backend plugin", installed: listManifest("1.0.0", listBackendExec),
			offered: listManifest("1.1.0", listBackendExec+listCapability), want: []reviewReason{reviewReasonCapabilities}},
		{name: "a changed backend setting", installed: listManifest("1.0.0", listBackendExec),
			offered: listManifest("1.1.0", listBackendOther), want: []reviewReason{reviewReasonBackend}},
		{name: "a new backend", installed: listManifest("1.0.0", ""), offered: listManifest("1.1.0", listBackendExec),
			want: []reviewReason{reviewReasonBackend}},
		{name: "a removed capability", installed: listManifest("1.0.0", listCapability), offered: listManifest("1.1.0", "")},
		{name: "another author", installed: listManifest("1.0.0", ""), offered: listManifest("1.1.0", ""), author: listOtherAuthor,
			want: []reviewReason{reviewReasonAuthor}},
		{name: "another signing key", installed: listManifest("1.0.0", ""), offered: listManifest("1.1.0", ""), signingKey: listOtherSignerID,
			want: []reviewReason{reviewReasonSource}},
		{name: "several reasons at once, in a fixed order", installed: listManifest("1.0.0", listBackendExec),
			offered: listManifest("1.1.0", listBackendOther+listCapability), author: listOtherAuthor,
			want: []reviewReason{reviewReasonCapabilities, reviewReasonBackend, reviewReasonAuthor}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			author := listPluginAuthor

			if tc.author != "" {
				author = tc.author
			}

			signingKey := keyID

			if tc.signingKey != "" {
				signingKey = tc.signingKey
			}

			offered := repositoryVersion(listPluginName, "1.1.0", "0.7", "aarch64", tc.offered, []byte("offered"))
			service := &fakeRepositoryService{
				index:  listIndex(author, offered),
				status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: signingKey},
			}
			_, store, handler, _ := newRepositoryHandler(t, service, repo, "0.7.0", "aarch64")

			seedListRecord(t, store, listRecord{
				source: state.SourceRegistry, approval: state.ApprovalApproved, version: "1.0.0",
				manifestText: tc.installed, keyID: keyID, authorID: listPluginAuthor,
			})

			entry := listedEntry(t, handler, listPluginName)

			if entry.RepositoryUpdate == nil {
				t.Fatal("repositoryUpdate is missing")
			}

			if entry.RepositoryUpdate.ReviewRequired != (len(tc.want) > 0) {
				t.Fatalf("reviewRequired = %v, want %v", entry.RepositoryUpdate.ReviewRequired, len(tc.want) > 0)
			}

			if !slices.Equal(entry.RepositoryUpdate.Reasons, tc.want) {
				t.Fatalf("reasons = %v, want %v", entry.RepositoryUpdate.Reasons, tc.want)
			}

			oldManifest, err := manifest.Validate(json.RawMessage(tc.installed))
			if err != nil {
				t.Fatal(err)
			}

			newManifest, err := manifest.Validate(json.RawMessage(tc.offered))
			if err != nil {
				t.Fatal(err)
			}

			filesDir := t.TempDir()
			oldOrigin := &state.PluginOrigin{KeyID: keyID, AuthorID: listPluginAuthor, SHA256: strings.Repeat("a", 64)}
			newOrigin := &state.PluginOrigin{KeyID: signingKey, AuthorID: author, SHA256: strings.Repeat("b", 64)}
			changes, err := updateChangesFor(filesDir, oldManifest, oldOrigin, filesDir, newManifest, newOrigin)
			if err != nil {
				t.Fatal(err)
			}

			if changes.NeedsApproval != entry.RepositoryUpdate.ReviewRequired {
				t.Fatalf("staging would answer needsApproval = %v, the list predicts %v",
					changes.NeedsApproval, entry.RepositoryUpdate.ReviewRequired)
			}
		})
	}
}

func TestRepositoryCatalogLevels(t *testing.T) {
	key, _ := readRepositoryKey(t, "test.pub")
	repo := pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}
	yanked := listVersion("1.4.0", "1.0")
	yanked.Yanked = &pluginrepo.Yanked{Reason: "Broken", Security: false}
	otherTarget := listVersion("1.5.0", "0.6")
	otherTarget.Archives = map[string]pluginrepo.Archive{"mips": otherTarget.Archives["aarch64"]}
	// Listed out of order, with two versions for 0.8: each level comes once, oldest first.
	index := listIndex(listPluginAuthor,
		listVersion("1.3.0", "0.8"), yanked, otherTarget, listVersion("1.0.0", "0.7"), listVersion("1.2.0", "0.8"),
		listVersion("2.0.0", "0.10"))
	service := &fakeRepositoryService{index: index}
	_, _, handler, _ := newRepositoryHandler(t, service, repo, "0.7.0", "aarch64")

	catalog, apiErr := handler.plugins.buildRepositoryCatalog(index, service.status, repo)

	if apiErr != nil {
		t.Fatalf("buildRepositoryCatalog() error = %v", apiErr)
	}

	if len(catalog.Plugins) != 1 {
		t.Fatalf("catalog = %+v, want one plugin", catalog.Plugins)
	}

	want := []string{"0.7", "0.8", "0.10"}

	if !slices.Equal(catalog.Plugins[0].Levels, want) {
		t.Fatalf("levels = %v, want %v (no yanked version, no version without an archive for this device)",
			catalog.Plugins[0].Levels, want)
	}
}

func seedListRecord(t *testing.T, store *state.Store, record listRecord) {
	t.Helper()

	if record.manifestText == "" {
		return
	}

	err := store.Mutate(func(st *state.State) error {
		plugin := &state.Plugin{
			Name: listPluginName, Source: record.source, Type: "widget", Version: record.version, Label: "Listed",
			Approval: record.approval, Enabled: record.approval == state.ApprovalApproved,
			Manifest: json.RawMessage(record.manifestText), RemovalPending: record.removalPending,
		}

		if record.source == state.SourceRegistry {
			plugin.Origin = &state.PluginOrigin{KeyID: record.keyID, AuthorID: record.authorID, SHA256: strings.Repeat("a", 64)}
		}

		st.Plugins[listPluginName] = plugin

		return nil
	})
	if err != nil {
		t.Fatalf("seed %s: %v", listPluginName, err)
	}
}

func listedEntry(t *testing.T, handler *Handler, name string) ListEntry {
	t.Helper()

	entries, apiErr := handler.plugins.buildList()

	if apiErr != nil {
		t.Fatalf("buildList() error = %v", apiErr)
	}

	for _, entry := range entries {
		if entry.Name == name {
			return entry
		}
	}

	t.Fatalf("%s is missing from the list", name)

	return ListEntry{}
}
