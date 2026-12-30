package mgmt

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"

	contractmanifest "github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/opkg"
	"mndwd/internal/registry"
	"mndwd/internal/state"
	historyagg "mndwd/internal/telemetry/history/agg"
	historyapi "mndwd/internal/telemetry/history/api"
	historystore "mndwd/internal/telemetry/history/store"
)

type updatePreflightRuntime struct {
	*lifecycleTestRuntime
	unsupported map[int]bool
	missing     []backend.MissingService
}

func (r *updatePreflightRuntime) SupportsProtocol(protocol int) bool {
	return protocol == 1 && !r.unsupported[protocol]
}

func (r *updatePreflightRuntime) MissingHost(map[string]int) []backend.MissingService {
	return r.missing
}

type failedUpdateInstall struct {
	opkg.Manager
	err error
}

func (m failedUpdateInstall) Install(context.Context, []string) error { return m.err }

type blockingUpdateInstall struct {
	opkg.Manager
	started chan context.Context
	release chan struct{}
}

func (m blockingUpdateInstall) Install(ctx context.Context, _ []string) error {
	m.started <- ctx

	<-m.release

	return nil
}

type failRollbackStateStore struct {
	StateStore
	failRollback bool
}

type updateJournalOrderStore struct {
	StateStore
	activeDir  string
	stagedDir  string
	backupDir  string
	seenBefore bool
	runtime    *lifecycleTestRuntime
	insideRun  bool
}

func (s *updateJournalOrderStore) Mutate(mutate func(*state.State) error) error {
	before := s.Snapshot()
	probe := s.Snapshot()

	if err := mutate(probe); err == nil {
		oldRecord := before.Plugins["svc"]
		newRecord := probe.Plugins["svc"]

		if oldRecord != nil && newRecord != nil && oldRecord.PendingUpdate != nil &&
			oldRecord.PendingUpdate.Phase == state.PendingUpdatePhaseStaged && newRecord.PendingUpdate != nil &&
			newRecord.PendingUpdate.Phase == state.PendingUpdatePhaseApplying {
			active, activeErr := os.ReadFile(filepath.Join(s.activeDir, "index.js"))
			_, stagedErr := os.Stat(s.stagedDir)
			_, backupErr := os.Stat(s.backupDir)
			s.seenBefore = activeErr == nil && string(active) == "old" && stagedErr == nil && errors.Is(backupErr, os.ErrNotExist)
			s.insideRun = s.runtime != nil && len(s.runtime.calls) > 0 &&
				s.runtime.calls[len(s.runtime.calls)-1].op == backend.OpUpdating
		}
	}

	return s.StateStore.Mutate(mutate)
}

type failGrantPurgeStore struct {
	StateStore
}

func (s *failGrantPurgeStore) Mutate(mutate func(*state.State) error) error {
	before := s.Snapshot()
	probe := s.Snapshot()

	if err := mutate(probe); err == nil && !reflect.DeepEqual(before.CapabilityGrants, probe.CapabilityGrants) {
		return errors.New("injected capability grant persistence failure")
	}

	return s.StateStore.Mutate(mutate)
}

func (s *failRollbackStateStore) Mutate(mutate func(*state.State) error) error {
	if s.failRollback {
		probe := s.Snapshot()

		if err := mutate(probe); err == nil && len(probe.Audit) > 0 && probe.Audit[len(probe.Audit)-1].Action == "rollback" {
			s.failRollback = false

			return errors.New("injected rollback state write failure")
		}
	}

	return s.StateStore.Mutate(mutate)
}

func serviceUpdateManifest(t *testing.T, version string, protocol int, packages, capabilities []string) string {
	t.Helper()

	var document map[string]any

	if err := json.Unmarshal([]byte(serviceBackendManifest), &document); err != nil {
		t.Fatalf("decode service manifest: %v", err)
	}

	document["version"] = version

	if len(capabilities) > 0 {
		document["capabilities"] = capabilities
	}

	backendFields := document["backend"].(map[string]any)
	backendFields["protocolVersion"] = protocol

	if packages != nil {
		backendFields["packages"] = packages
	}

	encoded, err := json.Marshal(document)
	if err != nil {
		t.Fatalf("encode service manifest: %v", err)
	}

	return string(encoded)
}

func serviceUpdateArchive(t *testing.T, manifestJSON, entry string) []byte {
	t.Helper()

	return makeZip(t, map[string]string{
		"manifest.json":  manifestJSON,
		"index.js":       entry,
		"backend/run.sh": "#!/bin/sh\n",
	})
}

func parseServiceUpdate(t *testing.T, data []byte) updateArchive {
	t.Helper()

	archive, apiErr := parseUpdateArchive(data)

	if apiErr != nil {
		t.Fatalf("parse update archive: %v", apiErr)
	}

	return archive
}

func stageServiceUpdate(t *testing.T, handler *Handler, version string, protocol int, packages, capabilities []string, entry string) (*updatePlan, []byte) {
	t.Helper()

	data := serviceUpdateArchive(t, serviceUpdateManifest(t, version, protocol, packages, capabilities), entry)
	plan, apiErr := handler.plugins.stageUpdate(parseServiceUpdate(t, data), installOrigin{source: state.SourceUpload})

	if apiErr != nil {
		t.Fatalf("stage service update: %v", apiErr)
	}

	return plan, data
}

func TestParseUpdateArchiveRejectsDuplicateCleanPaths(t *testing.T) {
	data := makeZipEntries(t,
		zipTestEntry{name: "manifest.json", content: serviceUpdateManifest(t, "2.0.0", 1, nil, nil)},
		zipTestEntry{name: "index.js", content: "first"},
		zipTestEntry{name: "index.js", content: "second"},
	)

	_, apiErr := parseUpdateArchive(data)

	if apiErr == nil || apiErr.Code != httpx.CodeInvalidZip {
		t.Fatalf("parseUpdateArchive error = %v, want %s", apiErr, httpx.CodeInvalidZip)
	}
}

func TestUploadRejectsAmbiguousUpdateAndAcceptsNormalArchives(t *testing.T) {
	srv, store, _, _ := newLifecycleHarness(t, passthroughRuntime{}, nil)

	uploadAndApprove(t, srv, makeZip(t, map[string]string{
		"manifest.json": noBackendManifest,
		"index.js":      "first",
	}), "hello")

	maliciousUpdate := strings.Replace(noBackendManifest, `"1.0.0"`, `"2.0.0"`, 1)
	failedUpdate := upload(t, srv, makeZipEntries(t,
		zipTestEntry{name: "manifest.json", content: maliciousUpdate},
		zipTestEntry{name: "index.js", content: "first"},
		zipTestEntry{name: "index.js", content: "second"},
	))

	if failedUpdate.StatusCode != http.StatusBadRequest {
		closeTestBody(t, failedUpdate.Body)
		t.Fatalf("ambiguous update status = %d, want 400", failedUpdate.StatusCode)
	}

	assertCode(t, failedUpdate, httpx.CodeInvalidZip)
	closeTestBody(t, failedUpdate.Body)

	unchanged, exists := store.Get("hello")

	if !exists || unchanged.Version != "1.0.0" || unchanged.PendingUpdate != nil {
		t.Fatalf("plugin after ambiguous update = %+v, exists=%t", unchanged, exists)
	}

	validUpdate := strings.Replace(noBackendManifest, `"1.0.0"`, `"2.0.0"`, 1)
	updateResponse := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": validUpdate,
		"index.js":      "second",
	}))

	closeTestBody(t, updateResponse.Body)

	if updateResponse.StatusCode != http.StatusAccepted {
		t.Fatalf("update status = %d, want 202", updateResponse.StatusCode)
	}

	updated, exists := store.Get("hello")

	if !exists || updated.PendingUpdate == nil || updated.PendingUpdate.Version != "2.0.0" {
		t.Fatalf("plugin after normal update = %+v, exists=%t", updated, exists)
	}
}

func TestApprovedUpdateMovesPluginOriginWithTheArchiveSource(t *testing.T) {
	tests := []struct {
		name          string
		initialSource state.Source
		updateSource  state.Source
		wantSource    state.Source
	}{
		{
			name: "file to repository", initialSource: state.SourceUpload, updateSource: state.SourceRegistry,
			wantSource: state.SourceRegistry,
		},
		{
			name: "repository to file", initialSource: state.SourceRegistry, updateSource: state.SourceUpload,
			wantSource: state.SourceUpload,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			startedSources := []state.Source{}
			runtime := &lifecycleTestRuntime{startHook: func(plugin *registry.Plugin) {
				startedSources = append(startedSources, plugin.Source)
			}}
			srv, store, handler, _ := newLifecycleHarness(t, runtime, nil)
			runtime.store = store
			initialArchive := makeZip(t, map[string]string{"manifest.json": noBackendManifest, "index.js": "old"})

			if test.initialSource == state.SourceRegistry {
				initialOrigin := testPluginOriginForArchive(initialArchive)
				initialResponse := httptest.NewRecorder()

				handler.plugins.install(initialResponse, initialArchive,
					installOrigin{source: state.SourceRegistry, origin: initialOrigin})

				if initialResponse.Code != http.StatusAccepted {
					t.Fatalf("initial registry install status = %d, want 202", initialResponse.Code)
				}

				approveName(t, srv, "hello")
			} else {
				uploadAndApprove(t, srv, initialArchive, "hello")
			}

			updateManifest := strings.Replace(noBackendManifest, `"1.0.0"`, `"2.0.0"`, 1)
			updateArchive := makeZip(t, map[string]string{"manifest.json": updateManifest, "index.js": "new"})
			updateOrigin := testPluginOriginForArchive(updateArchive)
			updateStatus := 0
			updateBody := ""

			if test.updateSource == state.SourceRegistry {
				updateResponse := httptest.NewRecorder()

				handler.plugins.install(updateResponse, updateArchive,
					installOrigin{source: state.SourceRegistry, origin: updateOrigin})

				updateStatus = updateResponse.Code
				updateBody = updateResponse.Body.String()
			} else {
				response := upload(t, srv, updateArchive)
				updateStatus = response.StatusCode

				_ = response.Body.Close()
			}

			if updateStatus != http.StatusAccepted {
				t.Fatalf("update stage status = %d, want 202: %s", updateStatus, updateBody)
			}

			stagedEntries := listPlugins(t, srv, "/api/mgmt/list")
			staged, exists := findEntry(stagedEntries, "hello")

			if !exists || staged.PendingUpdate == nil {
				t.Fatalf("staged update entry = %+v, exists=%t", staged, exists)
			}

			stagedSource := state.SourceUpload

			if test.updateSource == state.SourceRegistry {
				stagedSource = state.SourceRegistry
			}

			wantOrigin := (*state.PluginOrigin)(nil)

			if stagedSource == state.SourceRegistry {
				wantOrigin = updateOrigin
			}

			if staged.PendingUpdate.Entry.Source != stagedSource || !reflect.DeepEqual(staged.PendingUpdate.Entry.Origin, wantOrigin) {
				t.Fatalf("pending update provenance = %q %+v, want %q %+v", staged.PendingUpdate.Entry.Source,
					staged.PendingUpdate.Entry.Origin, stagedSource, wantOrigin)
			}

			response := postNameWithUpdate(t, srv, "/api/mgmt/approve", "hello", staged.PendingUpdate.Digest)

			defer func() { _ = response.Body.Close() }()

			var applied ListEntry

			if response.StatusCode != http.StatusOK || json.NewDecoder(response.Body).Decode(&applied) != nil {
				t.Fatalf("update approve status = %d, want 200 with entry", response.StatusCode)
			}

			record, _ := store.Get("hello")

			if record.Source != test.wantSource || !reflect.DeepEqual(record.Origin, wantOrigin) || applied.Source != test.wantSource ||
				!reflect.DeepEqual(applied.Origin, wantOrigin) {
				t.Fatalf("applied provenance = record %q %+v, entry %q %+v; want %q %+v", record.Source, record.Origin,
					applied.Source, applied.Origin, test.wantSource, wantOrigin)
			}

			if len(startedSources) == 0 || startedSources[len(startedSources)-1] != test.wantSource {
				t.Fatalf("started plugin source = %v, want committed source %q", startedSources, test.wantSource)
			}
		})
	}
}

func TestRestagingSameDigestReplacesPendingOriginInBothDirections(t *testing.T) {
	for _, test := range []struct {
		name         string
		firstSource  state.Source
		secondSource state.Source
		wantSource   state.Source
	}{
		{name: "upload to registry", firstSource: state.SourceUpload, secondSource: state.SourceRegistry, wantSource: state.SourceRegistry},
		{name: "registry to upload", firstSource: state.SourceRegistry, secondSource: state.SourceUpload, wantSource: state.SourceUpload},
	} {
		t.Run(test.name, func(t *testing.T) {
			srv, store, handler, _ := newLifecycleHarness(t, passthroughRuntime{}, nil)
			initialArchive := makeZip(t, map[string]string{"manifest.json": noBackendManifest, "index.js": "old"})
			initialResponse := httptest.NewRecorder()

			handler.plugins.install(initialResponse, initialArchive, installOrigin{source: state.SourceUpload})

			if initialResponse.Code != http.StatusAccepted {
				t.Fatalf("initial upload status = %d, want 202", initialResponse.Code)
			}

			approveName(t, srv, "hello")

			updateManifest := strings.Replace(noBackendManifest, `"1.0.0"`, `"2.0.0"`, 1)
			updateArchive := makeZip(t, map[string]string{"manifest.json": updateManifest, "index.js": "new"})
			origin := testPluginOriginForArchive(updateArchive)
			installSameArchive := func(source state.Source) *http.Response {
				if source == state.SourceUpload {
					return upload(t, srv, updateArchive)
				}

				response := httptest.NewRecorder()

				handler.plugins.install(response, updateArchive, installOrigin{source: state.SourceRegistry, origin: origin})

				return response.Result()
			}

			firstResponse := installSameArchive(test.firstSource)

			defer func() { _ = firstResponse.Body.Close() }()

			if firstResponse.StatusCode != http.StatusAccepted {
				t.Fatalf("first stage status = %d, want 202", firstResponse.StatusCode)
			}

			secondResponse := installSameArchive(test.secondSource)

			defer func() { _ = secondResponse.Body.Close() }()

			if secondResponse.StatusCode != http.StatusAccepted {
				t.Fatalf("restage status = %d, want 202", secondResponse.StatusCode)
			}

			var entry ListEntry

			if err := json.NewDecoder(secondResponse.Body).Decode(&entry); err != nil {
				t.Fatalf("decode restaged entry: %v", err)
			}

			wantOrigin := (*state.PluginOrigin)(nil)

			if test.wantSource == state.SourceRegistry {
				wantOrigin = origin
			}

			if entry.PendingUpdate == nil || entry.PendingUpdate.Entry.Source != test.wantSource ||
				!reflect.DeepEqual(entry.PendingUpdate.Entry.Origin, wantOrigin) {
				t.Fatalf("restaged entry provenance = %+v, want source %q and origin %+v", entry.PendingUpdate, test.wantSource, wantOrigin)
			}

			record, exists := store.Get("hello")

			if !exists || record.PendingUpdate == nil || !reflect.DeepEqual(record.PendingUpdate.Origin, wantOrigin) {
				t.Fatalf("stored pending provenance = %+v, exists=%t, want origin %+v", record, exists, wantOrigin)
			}

			audit := store.Snapshot().Audit

			if len(audit) == 0 || audit[len(audit)-1].Action != "update-origin" {
				t.Fatalf("restage audit = %+v, want update-origin", audit)
			}

			expectedDetail := "origin cleared by upload"

			if test.wantSource == state.SourceRegistry {
				expectedDetail = "origin set by repository " + origin.KeyID
			}

			if !strings.Contains(audit[len(audit)-1].Detail, expectedDetail) {
				t.Fatalf("restage audit detail = %q, want %q", audit[len(audit)-1].Detail, expectedDetail)
			}
		})
	}
}

func TestRepositoryUpdateOfRepositoryPluginNeedsReviewOnlyForWiderReach(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, _ := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	installedOrigin := &state.PluginOrigin{KeyID: "0123456789abcdef", AuthorID: "a-7k2m9x", SHA256: strings.Repeat("a", 64)}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].Source = state.SourceRegistry
		st.Plugins["svc"].Origin = installedOrigin

		return nil
	}); err != nil {
		t.Fatalf("mark the installed plugin as repository-installed: %v", err)
	}

	updateArchive := makeZip(t, map[string]string{
		"manifest.json":  strings.Replace(serviceBackendManifest, `"1.0.0"`, `"2.0.0"`, 1),
		"index.js":       "new",
		"backend/run.sh": "#!/bin/sh\necho new\n",
	})
	withOrigin := func(origin state.PluginOrigin) *state.PluginOrigin {
		origin.SHA256 = testPluginOriginForArchive(updateArchive).SHA256

		return &origin
	}
	sameAuthor := withOrigin(*installedOrigin)
	otherAuthor := withOrigin(state.PluginOrigin{KeyID: installedOrigin.KeyID, AuthorID: "a-other"})
	stage := func(origin *state.PluginOrigin) updateChanges {
		t.Helper()

		response := httptest.NewRecorder()

		handler.plugins.install(response, updateArchive, installOrigin{source: state.SourceRegistry, origin: origin})

		if response.Code != http.StatusAccepted {
			t.Fatalf("stage status = %d, want 202: %s", response.Code, response.Body.String())
		}

		var entry ListEntry

		if err := json.NewDecoder(response.Body).Decode(&entry); err != nil || entry.PendingUpdate == nil {
			t.Fatalf("decode staged entry: %v, %+v", err, entry)
		}

		if entry.PendingUpdate.NeedsApproval != entry.PendingUpdate.Changes.NeedsApproval {
			t.Fatalf("pending needsApproval %v differs from its changes %+v", entry.PendingUpdate.NeedsApproval, entry.PendingUpdate.Changes)
		}

		return entry.PendingUpdate.Changes
	}

	changes := stage(sameAuthor)

	if changes.NeedsApproval || !changes.BackendFiles || changes.AuthorChanged || changes.SourceChanged {
		t.Fatalf("same repository and author, backend files changed = %+v; want a plain confirm", changes)
	}

	// The same archive arrives again under another author: the answer is worked out again, not kept from the first stage.
	changes = stage(otherAuthor)

	if !changes.NeedsApproval || !changes.AuthorChanged {
		t.Fatalf("same archive restaged under another author = %+v; want a review with authorChanged", changes)
	}
}

func TestUpdatePreflightRunsBeforeStopAndKeepsPendingUpdate(t *testing.T) {
	for _, testCase := range []struct {
		name     string
		protocol int
		packages []string
		missing  []backend.MissingService
		failPkg  bool
		wantCode string
	}{
		{name: "unsupported protocol", protocol: 9, wantCode: httpx.CodeBackendBlocked},
		{name: "missing host service", protocol: 1, missing: []backend.MissingService{{Name: "host.net", Required: 1}}, wantCode: httpx.CodeBackendBlocked},
		{name: "dependency install failure", protocol: 1, packages: []string{"curl"}, failPkg: true, wantCode: httpx.CodeOpkgFailed},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			runtime := &updatePreflightRuntime{
				lifecycleTestRuntime: &lifecycleTestRuntime{}, unsupported: map[int]bool{}, missing: testCase.missing,
			}
			adjust := func(cfg *Config) {
				if testCase.failPkg {
					cfg.OpkgManager = failedUpdateInstall{
						Manager: cfg.OpkgManager,
						err:     errors.New("opkg unavailable"),
					}
				}
			}
			srv, store, handler, cfg := newLifecycleHarnessWith(t, runtime, nil, adjust)
			runtime.store = store

			installApprovedService(t, srv)

			runtime.calls = nil
			runtime.events = nil
			plan, _ := stageServiceUpdate(t, handler, "2.0.0", testCase.protocol, testCase.packages, nil, "new")

			apiErr := handler.plugins.applyUpdate(plan)

			if apiErr == nil || apiErr.Status == http.StatusOK || apiErr.Code != testCase.wantCode {
				t.Fatalf("preflight error = %v, want code %s", apiErr, testCase.wantCode)
			}

			if len(runtime.calls) != 0 || len(runtime.events) != 0 {
				t.Fatalf("preflight entered lifecycle work: calls=%+v events=%v", runtime.calls, runtime.events)
			}

			record, exists := store.Get("svc")

			if !exists || record.PendingUpdate == nil || record.PendingUpdate.Digest != plan.digest ||
				record.PendingUpdate.Phase != state.PendingUpdatePhaseStaged {
				t.Fatalf("pending update after preflight refusal = %+v", record)
			}

			contents, err := os.ReadFile(filepath.Join(cfg.UserPluginsDir, "svc", "index.js"))
			if err != nil || string(contents) != "old" {
				t.Fatalf("active plugin after preflight refusal = %q, %v; want old", contents, err)
			}
		})
	}
}

func TestUpdateDependencyInstallSurvivesRequestCancellation(t *testing.T) {
	root, cancelRoot := context.WithCancel(context.Background())

	defer cancelRoot()

	install := blockingUpdateInstall{started: make(chan context.Context, 1), release: make(chan struct{})}

	t.Cleanup(func() {
		select {
		case <-install.release:
		default:
			close(install.release)
		}
	})

	runtime := &lifecycleTestRuntime{}
	srv, _, handler, _ := newLifecycleHarnessWith(t, runtime, nil, func(cfg *Config) {
		cfg.ServiceActionRoot = root
		cfg.OpkgManager = install
	})

	installApprovedService(t, srv)

	staged := uploadStagedUpdate(t, srv, serviceUpdateManifest(t, "2.0.0", 1, []string{"curl"}, nil), "new")

	body, err := json.Marshal(map[string]string{"name": "svc", "update": staged.PendingUpdate.Digest})
	if err != nil {
		t.Fatal(err)
	}

	requestCtx, cancelRequest := context.WithCancel(context.Background())

	defer cancelRequest()

	request := httptest.NewRequest(http.MethodPost, "/api/mgmt/approve", strings.NewReader(string(body))).WithContext(requestCtx)
	response := httptest.NewRecorder()
	done := make(chan struct{})

	go func() {
		handler.plugins.handleApprove(response, request)
		close(done)
	}()

	var installCtx context.Context

	select {
	case installCtx = <-install.started:
	case <-time.After(time.Second):
		t.Fatal("update did not start dependency installation")
	}

	cancelRequest()

	select {
	case <-installCtx.Done():
		t.Fatalf("dependency context canceled with request: %v", installCtx.Err())
	default:
	}

	close(install.release)

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("update handler did not finish")
	}

	if response.Code != http.StatusOK {
		t.Fatalf("approve status = %d, want 200: %s", response.Code, response.Body.String())
	}
}

func TestUploadFullDiskDuringUnpackReturnsStorageFull(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	uploadAndApprove(t, srv, makeZip(t, map[string]string{"manifest.json": noBackendManifest, "index.js": "old"}), "hello")

	runtime.calls = nil
	runtime.events = nil
	handler.plugins.extractZip = func(*zip.Reader, string) error { return syscall.ENOSPC }

	updateManifest := strings.Replace(noBackendManifest, `"1.0.0"`, `"2.0.0"`, 1)
	response := upload(t, srv, makeZip(t, map[string]string{"manifest.json": updateManifest, "index.js": "new"}))

	defer response.Body.Close()

	if response.StatusCode != http.StatusInsufficientStorage {
		t.Fatalf("update upload status = %d, want 507", response.StatusCode)
	}

	assertCode(t, response, httpx.CodeStorageFull)

	record, _ := store.Get("hello")
	contents, err := os.ReadFile(filepath.Join(cfg.UserPluginsDir, "hello", "index.js"))
	if record.Version != "1.0.0" || record.PendingUpdate != nil || err != nil || string(contents) != "old" {
		t.Fatalf("plugin after full disk = %+v, contents=%q, error=%v", record, contents, err)
	}

	if len(runtime.calls) != 0 {
		t.Fatalf("full disk update entered lifecycle work: %+v", runtime.calls)
	}
}

func TestUploadRejectsBrokenUpdateArchiveAtStaging(t *testing.T) {
	for _, testCase := range []struct {
		name     string
		manifest string
		files    map[string]string
	}{
		{
			name:     "missing declared command",
			manifest: serviceUpdateManifest(t, "2.0.0", 1, nil, nil),
			files:    map[string]string{"index.js": "new"},
		},
		{
			name:     "missing exec file",
			manifest: `{"manifestVersion":1,"name":"svc","version":"2.0.0","type":"widget","label":"Service","entry":"index.js","size":{"w":6,"h":4},"capabilities":["exec:./probe"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/run.sh","routes":[{"id":"e1","transport":"http","method":"GET","path":"run"}]}}`,
			files:    map[string]string{"index.js": "new", "backend/run.sh": "#!/bin/sh\n"},
		},
		{
			name:     "refused command shebang",
			manifest: serviceUpdateManifest(t, "2.0.0", 1, nil, nil),
			files:    map[string]string{"index.js": "new", "backend/run.sh": "#!/mndw-missing-interpreter\n"},
		},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			runtime := &lifecycleTestRuntime{}
			srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
			runtime.store = store

			installApprovedService(t, srv)

			runtime.calls = nil
			testCase.files["manifest.json"] = testCase.manifest
			response := upload(t, srv, makeZip(t, testCase.files))

			defer response.Body.Close()

			if response.StatusCode != http.StatusBadRequest {
				t.Fatalf("update upload status = %d, want 400", response.StatusCode)
			}

			assertCode(t, response, httpx.CodeManifestInvalid)

			record, _ := store.Get("svc")

			if record.Version != "1.0.0" || record.PendingUpdate != nil || len(runtime.calls) != 0 {
				t.Fatalf("plugin after broken update = %+v, lifecycle calls=%+v", record, runtime.calls)
			}

			if entries, err := os.ReadDir(cfg.StagingDir); err == nil && len(entries) != 0 {
				t.Fatalf("staging after broken update = %v", entries)
			}
		})
	}
}

func TestApproveAppliesStagedUpdateAndPublishesApprovalConditionally(t *testing.T) {
	t.Run("changed backend publishes approval", func(t *testing.T) {
		runtime := &lifecycleTestRuntime{}
		publisher := &failingManagementEventPublisher{}
		srv, store, _, _ := newLifecycleHarnessWith(t, runtime, nil, func(config *Config) {
			config.EventPublisher = publisher
		})
		runtime.store = store

		installApprovedService(t, srv)

		runtime.calls = nil
		runtime.events = nil
		runtime.startVersions = nil
		publisher.calls = nil
		publisher.installed = nil

		manifestJSON := strings.Replace(serviceBackendManifest, `"1.0.0"`, `"2.0.0"`, 1)
		staged := uploadStagedUpdate(t, srv, manifestJSON, "new")

		if !staged.PendingUpdate.NeedsApproval {
			t.Fatal("changed native backend did not require approval")
		}

		response := postNameWithUpdate(t, srv, "/api/mgmt/approve", "svc", staged.PendingUpdate.Digest)

		defer response.Body.Close()

		var applied ListEntry

		if response.StatusCode != http.StatusOK || json.NewDecoder(response.Body).Decode(&applied) != nil {
			t.Fatalf("approve status = %d, want 200 with entry", response.StatusCode)
		}

		if applied.Version != "2.0.0" || !applied.Enabled || containsString(publisher.calls, "plugin.approved") == false {
			t.Fatalf("applied entry/events = %+v, %v", applied, publisher.calls)
		}

		if len(publisher.installed) != 1 || publisher.installed[0].PreviousVersion == nil ||
			*publisher.installed[0].PreviousVersion != "1.0.0" || publisher.installed[0].Version != "2.0.0" ||
			publisher.installed[0].Label == nil || *publisher.installed[0].Label != "Service" {
			t.Fatalf("installed update payloads = %#v, want Service from 1.0.0 to 2.0.0", publisher.installed)
		}

		record, _ := store.Get("svc")

		if record.PendingUpdate != nil || record.Version != "2.0.0" || len(runtime.startVersions) != 1 || runtime.startVersions[0] != "2.0.0" {
			t.Fatalf("record/start after approval = %+v, %v", record, runtime.startVersions)
		}
	})

	t.Run("frontend-only update skips approval event and preserves disabled state", func(t *testing.T) {
		runtime := &lifecycleTestRuntime{}
		publisher := &failingManagementEventPublisher{}
		srv, store, _, _ := newLifecycleHarnessWith(t, runtime, nil, func(config *Config) {
			config.EventPublisher = publisher
		})
		runtime.store = store

		uploadAndApprove(t, srv, makeZip(t, map[string]string{"manifest.json": noBackendManifest, "index.js": "old"}), "hello")

		disable := postName(t, srv, "/api/mgmt/disable", "hello")

		disable.Body.Close()

		runtime.calls = nil
		runtime.events = nil
		publisher.calls = nil
		publisher.installed = nil

		manifestJSON := strings.Replace(noBackendManifest, `"1.0.0"`, `"2.0.0"`, 1)
		staged := uploadStagedUpdate(t, srv, manifestJSON, "new")

		if staged.PendingUpdate.NeedsApproval {
			t.Fatal("frontend-only update unexpectedly required backend approval")
		}

		response := postNameWithUpdate(t, srv, "/api/mgmt/approve", "hello", staged.PendingUpdate.Digest)

		defer response.Body.Close()

		var applied ListEntry

		if response.StatusCode != http.StatusOK || json.NewDecoder(response.Body).Decode(&applied) != nil {
			t.Fatalf("approve status = %d, want 200 with entry", response.StatusCode)
		}

		if applied.Version != "2.0.0" || applied.Enabled || containsString(publisher.calls, "plugin.approved") {
			t.Fatalf("disabled update entry/events = %+v, %v", applied, publisher.calls)
		}

		record, _ := store.Get("hello")

		if record.PendingUpdate != nil || record.Enabled || record.Version != "2.0.0" {
			t.Fatalf("disabled update record = %+v", record)
		}
	})
}

func TestUpdateLayoutChangeAppliesNewHistoryDeclarations(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	historyRoot := t.TempDir()
	history := historyapi.NewService(filepath.Join(historyRoot, "runtime"), true, discardLogger())
	dataStore, err := historystore.Open(historystore.Config{
		Dir: filepath.Join(historyRoot, "history"), BootID: [16]byte{1},
		BootNowMs: func() int64 { return 600_000 }, LimitBytes: historystore.DefaultLimitBytes,
	})
	if err != nil {
		t.Fatalf("open history store: %v", err)
	}

	if err := history.SetStore(context.Background(), dataStore); err != nil {
		t.Fatalf("set history store: %v", err)
	}

	if err := history.SetClockAnchor(context.Background(), true, 1_800_000_000_000); err != nil {
		t.Fatalf("set history clock: %v", err)
	}

	t.Cleanup(func() { _ = history.Close() })

	srv, _, _, _ := newLifecycleHarnessWith(t, runtime, nil, func(config *Config) { config.History = history })
	series := `[{"id":"wan","kind":"gauge","step":"1m","fields":[{"name":"up","unit":"ratio"}]},{"id":"lan","kind":"gauge","step":"1m","fields":[{"name":"up","unit":"ratio"}]}]`
	oldManifest := strings.Replace(serviceBackendManifest, `"backend": {`, `"history":{"series":`+series+`},"backend": {`, 1)
	installed := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": oldManifest, "index.js": "old", "backend/run.sh": "#!/bin/sh\n",
	}))

	closeTestBody(t, installed.Body)

	if installed.StatusCode != http.StatusAccepted {
		t.Fatalf("initial upload status = %d, want 202", installed.StatusCode)
	}

	approved := postName(t, srv, "/api/mgmt/approve", "svc")

	closeTestBody(t, approved.Body)

	if approved.StatusCode != http.StatusOK {
		t.Fatalf("initial approve status = %d, want 200", approved.StatusCode)
	}

	for _, seriesID := range []string{"wan", "lan"} {
		if _, err := history.Store().EnqueueSamples(context.Background(), "svc", seriesID, []historystore.Sample{{Values: map[string]float64{"up": 1}}}); err != nil {
			t.Fatalf("enqueue %s history: %v", seriesID, err)
		}
	}

	updatedSeries := strings.Replace(series, `"step":"1m"`, `"step":"5m"`, 1)
	updatedManifest := strings.Replace(serviceBackendManifest, `"backend": {`, `"history":{"series":`+updatedSeries+`},"backend": {`, 1)
	updatedManifest = strings.Replace(updatedManifest, `"1.0.0"`, `"2.0.0"`, 1)
	staged := uploadStagedUpdate(t, srv, updatedManifest, "new")
	response := postNameWithUpdate(t, srv, "/api/mgmt/approve", "svc", staged.PendingUpdate.Digest)

	closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusOK {
		t.Fatalf("update approve status = %d, want 200", response.StatusCode)
	}

	declarations := make(map[string]string)

	for _, declaration := range history.Declarations() {
		if declaration.PluginID == "svc" {
			declarations[declaration.Series.ID] = declaration.Series.Step
		}
	}

	if declarations["wan"] != "5m" || declarations["lan"] != "1m" {
		t.Fatalf("history declarations after layout update = wan:%q lan:%q; want wan:5m lan:1m", declarations["wan"], declarations["lan"])
	}
}

func TestRollbackDeclaresPreviousHistoryBeforeStoppingFailedVersion(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, stateStore, _, fixture := newUpdateHistoryFixture(t, runtime)
	previousSeries := updateHistorySeries("1m", "up")

	installHistoryPlugin(t, srv, previousSeries)
	fixture.enqueue(t)

	staged := updateHistoryStage(t, srv, updateHistoryManifest(t, "2.0.0", updateHistorySeries("5m", "up")))
	runtime.startHook = func(plugin *registry.Plugin) {
		if plugin.Manifest != nil && plugin.Manifest.Version == "2.0.0" {
			runtime.stopErr = errors.New("failed version did not stop")
		}
	}
	runtime.startErrors = []error{errors.New("new version failed to start")}

	if status := updateHistoryResponse(t, srv, staged); status == http.StatusOK {
		t.Fatal("update with failed rollback stop returned success")
	}

	record, _ := stateStore.Get("svc")
	declared, _ := fixture.history.FindSeries("svc", "wan")

	if record.Version != "1.0.0" || declared.Step != "1m" {
		t.Fatalf("record version = %s, history step = %s; want previous version and layout after rollback stop failure", record.Version, declared.Step)
	}
}

const updateHistoryBaseMs int64 = 1_800_000_000_000

type updateHistoryFixture struct {
	history   *historyapi.Service
	dataStore *historystore.Store
	root      string
	bootNowMs int64
	offsetMs  int64
}

type updateFailSeriesStore struct {
	historyapi.DataStore
	failNext bool
}

func (s *updateFailSeriesStore) SetSeries(ctx context.Context, declarations []historystore.SeriesDeclaration) error {
	if s.failNext {
		s.failNext = false

		return errors.New("injected history declaration failure")
	}

	return s.DataStore.SetSeries(ctx, declarations)
}

func newUpdateHistoryFixture(t *testing.T, runtime *lifecycleTestRuntime) (*httptest.Server, *state.Store, *Handler, *updateHistoryFixture) {
	t.Helper()

	root := t.TempDir()
	fixture := &updateHistoryFixture{root: filepath.Join(root, "history"), bootNowMs: 600_000, offsetMs: updateHistoryBaseMs - 600_000}
	fixture.history = historyapi.NewService(filepath.Join(root, "runtime"), true, discardLogger())
	fixture.dataStore = fixture.openStore(t, nil)

	if err := fixture.history.SetStore(context.Background(), fixture.dataStore); err != nil {
		t.Fatalf("set history store: %v", err)
	}

	if err := fixture.history.SetClockAnchor(context.Background(), true, fixture.offsetMs); err != nil {
		t.Fatalf("set history clock: %v", err)
	}

	srv, stateStore, handler, _ := newLifecycleHarnessWith(t, runtime, nil, func(config *Config) {
		config.History = fixture.history
	})
	runtime.store = stateStore

	t.Cleanup(func() {
		if fixture.history != nil {
			_ = fixture.history.Close()
		}

		if fixture.dataStore != nil {
			_ = fixture.dataStore.Close(context.Background())
		}
	})

	return srv, stateStore, handler, fixture
}

func (f *updateHistoryFixture) openStore(t *testing.T, declarations []historystore.SeriesDeclaration) *historystore.Store {
	t.Helper()

	store, err := historystore.Open(historystore.Config{
		Dir: f.root, BootID: [16]byte{1}, BootNowMs: func() int64 { return f.bootNowMs },
		ClockOffsetMs: &f.offsetMs, Series: declarations, LimitBytes: historystore.DefaultLimitBytes,
	})
	if err != nil {
		t.Fatalf("open history store: %v", err)
	}

	return store
}

func updateHistorySeries(step, field string) contractmanifest.HistorySeries {
	return contractmanifest.HistorySeries{
		ID: "wan", Kind: contractmanifest.HistoryKindGauge, Step: step,
		Fields: []contractmanifest.HistoryField{{Name: field, Unit: "ratio"}},
	}
}

func updateHistoryManifest(t *testing.T, version string, series contractmanifest.HistorySeries) string {
	t.Helper()

	var document map[string]any

	if err := json.Unmarshal([]byte(serviceBackendManifest), &document); err != nil {
		t.Fatalf("decode update history manifest: %v", err)
	}

	document["version"] = version
	fields := make([]map[string]string, 0, len(series.Fields))

	for _, field := range series.Fields {
		fields = append(fields, map[string]string{"name": field.Name, "unit": field.Unit})
	}

	document["history"] = map[string]any{"series": []map[string]any{{
		"id": series.ID, "kind": string(series.Kind), "step": series.Step, "fields": fields,
	}}}

	contents, err := json.Marshal(document)
	if err != nil {
		t.Fatalf("encode update history manifest: %v", err)
	}

	return string(contents)
}

func installHistoryPlugin(t *testing.T, srv *httptest.Server, series contractmanifest.HistorySeries) {
	t.Helper()

	manifestJSON := updateHistoryManifest(t, "1.0.0", series)
	response := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": manifestJSON, "index.js": "old", "backend/run.sh": "#!/bin/sh\n",
	}))

	closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("initial history upload status = %d, want 202", response.StatusCode)
	}

	response = postName(t, srv, "/api/mgmt/approve", "svc")

	closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusOK {
		t.Fatalf("initial history approval status = %d, want 200", response.StatusCode)
	}
}

func (f *updateHistoryFixture) enqueue(t *testing.T) {
	t.Helper()

	if _, err := f.dataStore.EnqueueSamples(context.Background(), "svc", "wan", []historystore.Sample{{
		Values: map[string]float64{"up": 1},
	}}); err != nil {
		t.Fatalf("enqueue history sample: %v", err)
	}
}

func (f *updateHistoryFixture) failNextSetSeries(t *testing.T) {
	t.Helper()

	wrapped := &updateFailSeriesStore{DataStore: f.dataStore}

	if err := f.history.SetStore(context.Background(), wrapped); err != nil {
		t.Fatalf("wrap history store: %v", err)
	}

	wrapped.failNext = true
}

func updateHistoryStep(step string) int64 {
	switch step {
	case "1m":
		return historyagg.Step1m
	case "5m":
		return historyagg.Step5m
	case "1h":
		return historyagg.Step1h
	default:
		panic("unsupported update history test step: " + step)
	}
}

func assertUpdateHistory(t *testing.T, dataStore *historystore.Store, series contractmanifest.HistorySeries, wantCount uint64, wantLast float64) {
	t.Helper()

	result, err := dataStore.Query(context.Background(), "svc", "wan", historystore.QueryOptions{
		FromMs: updateHistoryBaseMs, ToMs: updateHistoryBaseMs + time.Hour.Milliseconds(), StepMs: updateHistoryStep(series.Step),
	})
	if err != nil {
		t.Fatalf("query %s history: %v", series.Step, err)
	}

	if wantCount == 0 {
		if len(result.Rows) != 0 {
			t.Fatalf("%s history rows = %+v, want none", series.Step, result.Rows)
		}

		return
	}

	if len(result.Rows) != 1 || len(result.Rows[0].Gauge) != 1 || result.Rows[0].Gauge[0].Count != wantCount ||
		result.Rows[0].Gauge[0].Last != wantLast {
		t.Fatalf("%s history rows = %+v, want count %d last %.1f", series.Step, result.Rows, wantCount, wantLast)
	}
}

func updateHistoryStage(t *testing.T, srv *httptest.Server, manifestJSON string) ListEntry {
	t.Helper()

	return uploadStagedUpdate(t, srv, manifestJSON, "new")
}

func updateHistoryResponse(t *testing.T, srv *httptest.Server, staged ListEntry) int {
	t.Helper()

	response := postNameWithUpdate(t, srv, "/api/mgmt/approve", "svc", staged.PendingUpdate.Digest)

	closeTestBody(t, response.Body)

	return response.StatusCode
}

func setUpdateHistoryStartHook(f *updateHistoryFixture, runtime *lifecycleTestRuntime, version string, candidate contractmanifest.HistorySeries, value float64, panicAfterWrite bool) *int {
	startedRows := new(int)
	runtime.startHook = func(plugin *registry.Plugin) {
		if plugin.Manifest == nil || plugin.Manifest.Version != version {
			return
		}

		result, err := f.dataStore.Query(context.Background(), "svc", "wan", historystore.QueryOptions{
			FromMs: updateHistoryBaseMs, ToMs: updateHistoryBaseMs + time.Hour.Milliseconds(), StepMs: updateHistoryStep(candidate.Step),
		})
		if err != nil {
			*startedRows = -1
		} else {
			*startedRows = len(result.Rows)
		}

		_, enqueueErr := f.dataStore.EnqueueSamples(context.Background(), "svc", "wan", []historystore.Sample{{
			Values: map[string]float64{candidate.Fields[0].Name: value},
		}})

		if enqueueErr != nil {
			*startedRows = -1
		}

		if panicAfterWrite {
			panic("simulated daemon stop after layout declaration")
		}
	}

	return startedRows
}

func TestUpdateLayoutRollbackKeepsBothVersionsInSeparateHistory(t *testing.T) {
	for _, testCase := range []struct {
		name          string
		sameLayout    bool
		failAfterMove bool
	}{
		{name: "new start fails"},
		{name: "same-layout start fails", sameLayout: true},
		{name: "later step fails", failAfterMove: true},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			runtime := &lifecycleTestRuntime{}
			srv, stateStore, _, fixture := newUpdateHistoryFixture(t, runtime)
			oldSeries := updateHistorySeries("1m", "up")
			newSeries := updateHistorySeries("5m", "up")

			if testCase.sameLayout {
				newSeries = oldSeries
			}

			installHistoryPlugin(t, srv, oldSeries)
			fixture.enqueue(t)

			staged := updateHistoryStage(t, srv, updateHistoryManifest(t, "2.0.0", newSeries))
			startedRows := setUpdateHistoryStartHook(fixture, runtime, "2.0.0", newSeries, 2, false)

			if testCase.failAfterMove {
				fixture.failNextSetSeries(t)
			} else {
				runtime.startErrors = []error{errors.New("injected new start failure")}
			}

			if status := updateHistoryResponse(t, srv, staged); status != http.StatusBadGateway {
				t.Fatalf("failed update status = %d, want 502", status)
			}

			wantStartedRows := 0

			if testCase.sameLayout {
				wantStartedRows = 1
			}

			if *startedRows != wantStartedRows {
				t.Fatalf("candidate layout saw %d old rows before its first sample, want %d", *startedRows, wantStartedRows)
			}

			record, ok := stateStore.Get("svc")

			if !ok || record.Version != "1.0.0" || record.PendingUpdate != nil {
				t.Fatalf("record after failed update = %+v, want restored version 1", record)
			}

			wantOldCount := uint64(1)
			wantOldLast := float64(1)

			if testCase.sameLayout {
				wantOldCount = 2
				wantOldLast = 2
			}

			assertUpdateHistory(t, fixture.dataStore, oldSeries, wantOldCount, wantOldLast)

			if err := fixture.history.ConfigurePlugin(context.Background(), "svc", []contractmanifest.HistorySeries{newSeries}, true); err != nil {
				t.Fatalf("redeclare failed layout: %v", err)
			}

			if testCase.failAfterMove {
				assertUpdateHistory(t, fixture.dataStore, newSeries, 0, 0)
			} else if testCase.sameLayout {
				assertUpdateHistory(t, fixture.dataStore, newSeries, 2, 2)
			} else {
				assertUpdateHistory(t, fixture.dataStore, newSeries, 1, 2)
			}

			if err := fixture.history.ConfigurePlugin(context.Background(), "svc", []contractmanifest.HistorySeries{oldSeries}, true); err != nil {
				t.Fatalf("restore old layout after hidden-row check: %v", err)
			}

			assertUpdateHistory(t, fixture.dataStore, oldSeries, wantOldCount, wantOldLast)
		})
	}
}

func TestUpdateStoppedAfterNewLayoutCommitKeepsNewVersionHistory(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, stateStore, handler, fixture := newUpdateHistoryFixture(t, runtime)
	oldSeries := updateHistorySeries("1m", "up")
	newSeries := updateHistorySeries("5m", "up")

	installHistoryPlugin(t, srv, oldSeries)
	fixture.enqueue(t)

	staged := updateHistoryStage(t, srv, updateHistoryManifest(t, "2.0.0", newSeries))
	startedRows := setUpdateHistoryStartHook(fixture, runtime, "2.0.0", newSeries, 2, true)

	func() {
		defer func() {
			if recovered := recover(); recovered == nil {
				t.Fatal("update did not reach simulated stop")
			}
		}()

		if apiErr := handler.plugins.applyUpdate(&updatePlan{name: "svc", digest: staged.PendingUpdate.Digest}); apiErr != nil {
			t.Errorf("apply update before simulated stop: %v", apiErr)
		}
	}()

	if *startedRows != 0 {
		t.Fatalf("new layout saw %d old rows before its first sample, want none", *startedRows)
	}

	record, ok := stateStore.Get("svc")

	if !ok || record.Version != "2.0.0" || record.PendingUpdate != nil {
		t.Fatalf("record after simulated stop = %+v, want committed version 2", record)
	}

	if err := fixture.history.Close(); err != nil {
		t.Fatalf("close history before restart: %v", err)
	}

	fixture.history = nil
	fixture.dataStore = nil

	restarted := fixture.openStore(t, []historystore.SeriesDeclaration{{PluginID: "svc", Series: newSeries}})
	fixture.dataStore = restarted

	assertUpdateHistory(t, restarted, newSeries, 1, 2)
}

func TestUpdateTwoLayoutsInARowRollbackKeepsPreviousLayoutHistory(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, stateStore, _, fixture := newUpdateHistoryFixture(t, runtime)
	oldSeries := updateHistorySeries("1m", "up")
	middleSeries := updateHistorySeries("5m", "up")
	newSeries := updateHistorySeries("5m", "quality")

	installHistoryPlugin(t, srv, oldSeries)
	fixture.enqueue(t)

	middle := updateHistoryStage(t, srv, updateHistoryManifest(t, "2.0.0", middleSeries))
	middleRows := setUpdateHistoryStartHook(fixture, runtime, "2.0.0", middleSeries, 2, false)

	if status := updateHistoryResponse(t, srv, middle); status != http.StatusOK {
		t.Fatalf("first update status = %d, want 200", status)
	}

	if *middleRows != 0 {
		t.Fatalf("middle layout saw %d old rows before its first sample, want none", *middleRows)
	}

	assertUpdateHistory(t, fixture.dataStore, middleSeries, 1, 2)

	latest := updateHistoryStage(t, srv, updateHistoryManifest(t, "3.0.0", newSeries))
	latestRows := setUpdateHistoryStartHook(fixture, runtime, "3.0.0", newSeries, 3, false)
	runtime.startErrors = []error{errors.New("injected third version start failure")}

	if status := updateHistoryResponse(t, srv, latest); status != http.StatusBadGateway {
		t.Fatalf("second update status = %d, want 502", status)
	}

	if *latestRows != 0 {
		t.Fatalf("latest layout saw %d prior rows before its first sample, want none", *latestRows)
	}

	record, ok := stateStore.Get("svc")

	if !ok || record.Version != "2.0.0" || record.PendingUpdate != nil {
		t.Fatalf("record after second update rollback = %+v, want version 2", record)
	}

	assertUpdateHistory(t, fixture.dataStore, middleSeries, 1, 2)
}

func TestSuccessfulUpdateUsesOnlyNewHistoryLayout(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, stateStore, _, fixture := newUpdateHistoryFixture(t, runtime)
	oldSeries := updateHistorySeries("1m", "up")
	newSeries := updateHistorySeries("5m", "up")

	installHistoryPlugin(t, srv, oldSeries)
	fixture.enqueue(t)

	staged := updateHistoryStage(t, srv, updateHistoryManifest(t, "2.0.0", newSeries))
	startedRows := setUpdateHistoryStartHook(fixture, runtime, "2.0.0", newSeries, 2, false)

	if status := updateHistoryResponse(t, srv, staged); status != http.StatusOK {
		t.Fatalf("successful update status = %d, want 200", status)
	}

	if *startedRows != 0 {
		t.Fatalf("new layout saw %d old rows before its first sample, want none", *startedRows)
	}

	record, ok := stateStore.Get("svc")

	if !ok || record.Version != "2.0.0" || record.PendingUpdate != nil {
		t.Fatalf("record after successful update = %+v, want version 2", record)
	}

	assertUpdateHistory(t, fixture.dataStore, newSeries, 1, 2)
}

func TestApproveAndDenyRequireMatchingUpdateDigest(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	runtime.calls = nil
	staged := uploadStagedUpdate(t, srv, strings.Replace(serviceBackendManifest, `"1.0.0"`, `"2.0.0"`, 1), "new")

	for _, testCase := range []struct {
		path   string
		digest string
	}{
		{path: "/api/mgmt/approve"},
		{path: "/api/mgmt/approve", digest: "stale"},
		{path: "/api/mgmt/deny"},
		{path: "/api/mgmt/deny", digest: "stale"},
	} {
		response := postNameWithUpdate(t, srv, testCase.path, "svc", testCase.digest)

		assertCode(t, response, httpx.CodeConflict)
		response.Body.Close()

		record, _ := store.Get("svc")

		if record.Version != "1.0.0" || record.PendingUpdate == nil || record.PendingUpdate.Digest != staged.PendingUpdate.Digest {
			t.Fatalf("record changed after stale %s: %+v", testCase.path, record)
		}

		if _, err := os.Stat(filepath.Join(cfg.UserPluginsDir, "svc", "index.js")); err != nil {
			t.Fatalf("active plugin disappeared after stale %s: %v", testCase.path, err)
		}
	}

	if len(runtime.calls) != 0 {
		t.Fatalf("stale digest requests entered lifecycle work: %+v", runtime.calls)
	}
}

func TestUpdateCapacityExceededKeepsInstalledVersionApplied(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store := newLifecycleServer(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	oldManifest := serviceUpdateManifest(t, "1.0.0", 1, nil, []string{"persistent-rci-session:write"})

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].Manifest = json.RawMessage(oldManifest)

		return nil
	}); err != nil {
		t.Fatalf("set prior capability: %v", err)
	}

	if err := store.SetCapabilityGrant("svc", "persistent-rci-session:write", true); err != nil {
		t.Fatalf("grant prior capability: %v", err)
	}

	runtime.startVersions = nil
	runtime.startErrors = []error{backend.ErrServiceCapacityExceeded}

	updatedManifest := serviceUpdateManifest(t, "2.0.0", 1, nil, nil)
	staged := uploadStagedUpdate(t, srv, updatedManifest, "new")
	response := postNameWithUpdate(t, srv, "/api/mgmt/approve", "svc", staged.PendingUpdate.Digest)

	defer response.Body.Close()

	var entry ListEntry

	if response.StatusCode != http.StatusOK || json.NewDecoder(response.Body).Decode(&entry) != nil {
		t.Fatalf("capacity-blocked update status = %d, want 200 with applied entry", response.StatusCode)
	}

	record, _ := store.Get("svc")

	if entry.Version != "2.0.0" || !entry.Enabled || record.Version != "2.0.0" || !record.Enabled || record.PendingUpdate != nil {
		t.Fatalf("capacity-blocked update entry/record = %+v / %+v", entry, record)
	}

	if !reflect.DeepEqual(runtime.startVersions, []string{"2.0.0"}) {
		t.Fatalf("start versions = %v, want the installed version queued for capacity", runtime.startVersions)
	}

	if store.HasCapabilityGrant("svc", "persistent-rci-session:write") {
		t.Fatal("capacity-blocked update retained grant for a capability the new version no longer declares")
	}
}

func TestUpdatedPluginDirectoryModeMatchesFreshInstall(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	activeDir := filepath.Join(cfg.UserPluginsDir, "svc")

	assertPluginDirectoryMode(t, activeDir, 0o755, "fresh install")

	staged := uploadStagedUpdate(t, srv, strings.Replace(serviceBackendManifest, `"1.0.0"`, `"2.0.0"`, 1), "new")
	response := postNameWithUpdate(t, srv, "/api/mgmt/approve", "svc", staged.PendingUpdate.Digest)

	defer response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("approve status = %d, want 200", response.StatusCode)
	}

	assertPluginDirectoryMode(t, activeDir, 0o755, "updated plugin")
}

func assertPluginDirectoryMode(t *testing.T, path string, want os.FileMode, description string) {
	t.Helper()

	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s directory: %v", description, err)
	}

	if got := info.Mode().Perm(); got != want {
		t.Fatalf("%s directory mode = %#o, want %#o", description, got, want)
	}
}

func TestDenyUpdateLeavesInstalledPluginAndGrantsUntouched(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	if err := store.SetCapabilityGrant("svc", "persistent-rci-session:write", true); err != nil {
		t.Fatal(err)
	}

	runtime.calls = nil
	runtime.events = nil
	staged := uploadStagedUpdate(t, srv, strings.Replace(serviceBackendManifest, `"1.0.0"`, `"2.0.0"`, 1), "new")
	response := postNameWithUpdate(t, srv, "/api/mgmt/deny", "svc", staged.PendingUpdate.Digest)

	defer response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("deny update status = %d, want 200", response.StatusCode)
	}

	record, _ := store.Get("svc")
	contents, err := os.ReadFile(filepath.Join(cfg.UserPluginsDir, "svc", "index.js"))
	if record.Version != "1.0.0" || record.PendingUpdate != nil || !record.Enabled || err != nil || string(contents) != "old" {
		t.Fatalf("record/files after decline = %+v, %q, %v", record, contents, err)
	}

	if !store.HasCapabilityGrant("svc", "persistent-rci-session:write") || len(runtime.calls) != 0 || len(runtime.events) != 0 {
		t.Fatalf("decline changed grants or lifecycle: grant=%v calls=%+v events=%v",
			store.HasCapabilityGrant("svc", "persistent-rci-session:write"), runtime.calls, runtime.events)
	}

	if _, err := os.Stat(filepath.Join(cfg.StagingDir, updateStageName("svc", staged.PendingUpdate.Digest))); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("declined staged tree remains: %v", err)
	}
}

func TestDeleteRemovesStagedUpdate(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	staged := uploadStagedUpdate(t, srv, strings.Replace(serviceBackendManifest, `"1.0.0"`, `"2.0.0"`, 1), "new")
	stagedDir := filepath.Join(cfg.StagingDir, updateStageName("svc", staged.PendingUpdate.Digest))

	response := postName(t, srv, "/api/mgmt/delete", "svc")

	defer response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("delete status = %d, want 200", response.StatusCode)
	}

	if _, exists := store.Get("svc"); exists {
		t.Fatal("plugin record remains after delete")
	}

	if _, err := os.Stat(stagedDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("staged update remains after delete: %v", err)
	}
}

func TestUploadOverRemovalPendingPluginRemovesStagedUpdate(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	staged := uploadStagedUpdate(t, srv, strings.Replace(serviceBackendManifest, `"1.0.0"`, `"2.0.0"`, 1), "pending")
	stagedDir := filepath.Join(cfg.StagingDir, updateStageName("svc", staged.PendingUpdate.Digest))

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].RemovalPending = true
		st.Plugins["svc"].Enabled = false

		return nil
	}); err != nil {
		t.Fatalf("mark plugin removal pending: %v", err)
	}

	response := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": staticServiceManifest("3.0.0"),
		"index.js":      "replacement",
	}))

	defer response.Body.Close()

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("replacement upload status = %d, want 202", response.StatusCode)
	}

	record, exists := store.Get("svc")

	if !exists || record.Version != "3.0.0" || record.RemovalPending || record.PendingUpdate != nil ||
		record.Approval != state.ApprovalPending {
		t.Fatalf("replacement record = %+v, exists=%t", record, exists)
	}

	if _, err := os.Stat(stagedDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old staged update remains after replacement upload: %v", err)
	}
}

func TestBackendUpdateApplyStopsSwapsAndRecordsNewVersion(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	runtime.calls = nil
	runtime.events = nil
	runtime.startVersions = nil
	plan, _ := stageServiceUpdate(t, handler, "2.0.0", 1, nil, nil, "new")
	orderStore := &updateJournalOrderStore{
		StateStore: store, activeDir: plan.activeDir, stagedDir: plan.stagedDir, backupDir: plan.backupDir, runtime: runtime,
	}
	handler.plugins.store = orderStore

	stopSawOldFiles := false
	runtime.stopHook = func() {
		contents, err := os.ReadFile(filepath.Join(cfg.UserPluginsDir, "svc", "index.js"))
		record, _ := store.Get("svc")
		stopSawOldFiles = err == nil && string(contents) == "old" && record.PendingUpdate != nil &&
			record.PendingUpdate.Phase == state.PendingUpdatePhaseApplying
	}
	startSawNewState := false
	runtime.startHook = func(plugin *registry.Plugin) {
		record, _ := store.Get("svc")
		contents, err := os.ReadFile(filepath.Join(plugin.Dir, "index.js"))
		startSawNewState = plugin.Manifest.Version == "2.0.0" && err == nil && string(contents) == "new" &&
			record.Version == "2.0.0" && record.PendingUpdate == nil
	}

	if apiErr := handler.plugins.applyUpdate(plan); apiErr != nil {
		t.Fatalf("apply service update: %v", apiErr)
	}

	if !reflect.DeepEqual(runtime.calls, []lifecycleTestCall{{name: "svc", op: backend.OpUpdating, intent: backend.IntentRun}}) {
		t.Fatalf("lifecycle calls = %+v, want one update run", runtime.calls)
	}

	if !orderStore.seenBefore || !orderStore.insideRun || !stopSawOldFiles || !startSawNewState {
		t.Fatalf("swap order observations: journal before moves=%t inside run=%t stop saw old=%t start saw new state=%t",
			orderStore.seenBefore, orderStore.insideRun, stopSawOldFiles, startSawNewState)
	}

	record, _ := store.Get("svc")

	if record.Version != "2.0.0" || record.PendingUpdate != nil || record.ActiveVersionDir != filepath.Join(cfg.UserPluginsDir, "svc") {
		t.Fatalf("record after apply = %+v", record)
	}

	if _, err := os.Stat(plan.backupDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("previous version backup remains: %v", err)
	}

	if _, err := os.Stat(plan.stagedDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("staged version remains after apply: %v", err)
	}
}

func TestUpdateReadinessFailureRestoresSnapshotAndKeepsEveryGrant(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	runtime.startErrors = []error{errors.New("new readiness failed")}
	runtime.startVersions = nil
	stopCount := 0
	runtime.stopHook = func() { stopCount++ }

	if err := store.SetCapabilityGrant("svc", "persistent-rci-session:write", true); err != nil {
		t.Fatalf("set existing grant: %v", err)
	}

	plan, _ := stageServiceUpdate(t, handler, "2.0.0", 1, nil, nil, "new")
	failedCopyPresentDuringRollbackStart := false
	runtime.startHook = func(plugin *registry.Plugin) {
		if plugin.Manifest.Version != "1.0.0" {
			return
		}

		info, statErr := os.Stat(plan.stagedDir)
		failedCopyPresentDuringRollbackStart = statErr == nil && info.IsDir()
	}

	apiErr := handler.plugins.applyUpdate(plan)

	if apiErr == nil || apiErr.Status != http.StatusBadGateway {
		t.Fatalf("apply error = %v, want 502", apiErr)
	}

	if !strings.Contains(apiErr.Message, "Upload the update again") {
		t.Fatalf("readiness failure message = %q, want re-upload instruction", apiErr.Message)
	}

	record, _ := store.Get("svc")
	contents, err := os.ReadFile(filepath.Join(cfg.UserPluginsDir, "svc", "index.js"))
	if !existsAndEqual(record, err, contents, "1.0.0", "old") || record.PendingUpdate != nil {
		t.Fatalf("record/files after rollback = %+v, %q, %v", record, contents, err)
	}

	if len(runtime.startVersions) != 2 || !reflect.DeepEqual(runtime.startVersions, []string{"2.0.0", "1.0.0"}) {
		t.Fatalf("start versions = %v, want failed new start then prior version", runtime.startVersions)
	}

	if stopCount != 2 {
		t.Fatalf("service stop count = %d, want initial stop and rollback reset before old start", stopCount)
	}

	if !failedCopyPresentDuringRollbackStart {
		t.Fatal("failed update copy was removed before the lifecycle run completed")
	}

	if !store.HasCapabilityGrant("svc", "persistent-rci-session:write") {
		t.Fatal("rollback purged a capability grant")
	}

	if _, err := os.Stat(plan.stagedDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed staged update remains: %v", err)
	}
}

func TestUpdateStopFailureRestoresPriorVersion(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	plan, _ := stageServiceUpdate(t, handler, "2.0.0", 1, nil, nil, "new")
	runtime.startVersions = nil
	stopCalls := 0
	runtime.stopHook = func() {
		stopCalls++

		if stopCalls == 1 {
			runtime.stopErr = errors.New("temporary stop failure")
		} else {
			runtime.stopErr = nil
		}
	}

	apiErr := handler.plugins.applyUpdate(plan)

	if apiErr == nil || apiErr.Status != http.StatusBadGateway {
		t.Fatalf("apply error = %v, want 502 after restored stop failure", apiErr)
	}

	if !strings.Contains(apiErr.Message, "Upload the update again") {
		t.Fatalf("stop failure message = %q, want re-upload instruction", apiErr.Message)
	}

	record, _ := store.Get("svc")
	contents, err := os.ReadFile(filepath.Join(cfg.UserPluginsDir, "svc", "index.js"))
	if !existsAndEqual(record, err, contents, "1.0.0", "old") || record.PendingUpdate != nil || len(runtime.startVersions) != 1 ||
		runtime.startVersions[0] != "1.0.0" {
		t.Fatalf("record/files after stop failure = %+v, %q, %v; starts=%v", record, contents, err, runtime.startVersions)
	}
}

func TestRollbackToBackendFreeVersionStopsAndDropsService(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	_, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	activeDir := filepath.Join(cfg.UserPluginsDir, "hello")
	backupDir := filepath.Join(cfg.UserPluginsDir, "hello.previous-1.0.0")
	stagedDir := filepath.Join(cfg.StagingDir, "hello.update-failed")

	for directory, contents := range map[string]string{activeDir: "new", backupDir: "old"} {
		if err := os.MkdirAll(directory, 0o755); err != nil {
			t.Fatalf("create %s: %v", directory, err)
		}

		if err := os.WriteFile(filepath.Join(directory, "index.js"), []byte(contents), 0o644); err != nil {
			t.Fatalf("write %s: %v", directory, err)
		}
	}

	previous := &state.Plugin{
		Name: "hello", Source: state.SourceUpload, Type: "widget", Version: "1.0.0", Label: "Hello",
		Approval: state.ApprovalApproved, Enabled: true, Manifest: json.RawMessage(noBackendManifest), ActiveVersionDir: activeDir,
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["hello"] = clonePluginRecord(previous)

		return nil
	}); err != nil {
		t.Fatalf("seed prior plugin: %v", err)
	}

	pending := &state.PendingUpdate{
		Digest: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		Phase:  state.PendingUpdatePhaseApplying,
	}
	plan := &updatePlan{
		name: "hello", digest: pending.Digest, previous: previous, pending: pending,
		activeDir: activeDir, backupDir: backupDir, stagedDir: stagedDir,
	}
	stopCount := 0
	runtime.stopHook = func() { stopCount++ }
	control := &lifecycleTestControl{runtime: runtime, name: "hello"}

	if restartErr, restoreErr := handler.plugins.rollbackUpdate(control, plan); restartErr != nil || restoreErr != nil {
		t.Fatalf("rollback errors = restart %v, restore %v", restartErr, restoreErr)
	}

	record, _ := store.Get("hello")
	contents, readErr := os.ReadFile(filepath.Join(activeDir, "index.js"))

	if stopCount != 1 || runtime.drops != 1 || len(runtime.startVersions) != 0 {
		t.Fatalf("rollback lifecycle calls: stops=%d drops=%d starts=%v", stopCount, runtime.drops, runtime.startVersions)
	}

	if record.Version != "1.0.0" || record.PendingUpdate != nil || readErr != nil || string(contents) != "old" {
		t.Fatalf("backend-free rollback result = %+v files=%q/%v", record, contents, readErr)
	}
}

func TestUpdateRollbackJournalFailureKeepsNewVersionAndFilesIntact(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, _ := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	runtime.startErrors = []error{errors.New("new readiness failed")}
	faultStore := &failRollbackStateStore{StateStore: store}
	handler.plugins.store = faultStore
	plan, _ := stageServiceUpdate(t, handler, "2.0.0", 1, nil, nil, "new")
	faultStore.failRollback = true

	apiErr := handler.plugins.applyUpdate(plan)

	if apiErr == nil || apiErr.Status != http.StatusInternalServerError {
		t.Fatalf("apply error = %v, want 500", apiErr)
	}

	if !strings.Contains(apiErr.Message, "blocked until the update is repaired") || strings.Contains(apiErr.Message, "reinstall required") {
		t.Fatalf("unrecoverable rollback message = %q", apiErr.Message)
	}

	if !runtime.BlocksTraffic("svc") {
		t.Fatal("unrecoverable restore failure left plugin traffic open")
	}

	record, _ := store.Get("svc")

	if record.Version != "2.0.0" || !record.Enabled || record.PendingUpdate != nil {
		t.Fatalf("durable state after rollback journal failure = %+v", record)
	}

	if _, err := os.Stat(plan.backupDir); err != nil {
		t.Fatalf("old version backup missing after rollback journal failure: %v", err)
	}

	activeContents, err := os.ReadFile(filepath.Join(plan.activeDir, "index.js"))
	if err != nil || string(activeContents) != "new" {
		t.Fatalf("active directory = %q, %v; want active version retained after rollback journal failure", activeContents, err)
	}

	handler.RecoverPendingUpdates()

	recovered, _ := store.Get("svc")
	contents, err := os.ReadFile(filepath.Join(plan.activeDir, "index.js"))
	if recovered.Version != "2.0.0" || recovered.PendingUpdate != nil || err != nil || string(contents) != "new" {
		t.Fatalf("recovered state/files = %+v, %q, %v", recovered, contents, err)
	}
}

func TestUpdatePurgesRemovedGrantsOnlyAfterNewReadiness(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, _ := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	runtime.calls = nil
	runtime.events = nil
	oldManifest := serviceUpdateManifest(t, "1.0.0", 1, nil,
		[]string{"persistent-rci-session:read", "persistent-rci-session:write"})

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].Manifest = json.RawMessage(oldManifest)

		return nil
	}); err != nil {
		t.Fatalf("set prior capabilities: %v", err)
	}

	for _, capability := range []string{"persistent-rci-session:read", "persistent-rci-session:write"} {
		if err := store.SetCapabilityGrant("svc", capability, true); err != nil {
			t.Fatalf("set %s grant: %v", capability, err)
		}
	}

	plan, _ := stageServiceUpdate(t, handler, "2.0.0", 1, nil,
		[]string{"persistent-rci-session:write"}, "new")
	retainedBeforeReady := false
	runtime.startHook = func(*registry.Plugin) {
		retainedBeforeReady = store.HasCapabilityGrant("svc", "persistent-rci-session:write") &&
			store.HasCapabilityGrant("svc", "persistent-rci-session:read")
	}

	if apiErr := handler.plugins.applyUpdate(plan); apiErr != nil {
		t.Fatalf("apply capability update: %v", apiErr)
	}

	if !retainedBeforeReady {
		t.Fatal("capability grants changed before the new version passed readiness")
	}

	if !store.HasCapabilityGrant("svc", "persistent-rci-session:write") ||
		store.HasCapabilityGrant("svc", "persistent-rci-session:read") {
		t.Fatal("post-readiness grants do not match the updated manifest")
	}
}

func TestFailedGrantPurgeDoesNotRollBackReadyVersion(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	for _, capability := range []string{"persistent-rci-session:read", "persistent-rci-session:write"} {
		if err := store.SetCapabilityGrant("svc", capability, true); err != nil {
			t.Fatalf("set %s grant: %v", capability, err)
		}
	}

	plan, _ := stageServiceUpdate(t, handler, "2.0.0", 1, nil, []string{"persistent-rci-session:write"}, "new")
	handler.plugins.store = &failGrantPurgeStore{StateStore: store}

	if apiErr := handler.plugins.applyUpdate(plan); apiErr != nil {
		t.Fatalf("ready update with failed grant cleanup: %v", apiErr)
	}

	record, _ := store.Get("svc")
	contents, err := os.ReadFile(filepath.Join(cfg.UserPluginsDir, "svc", "index.js"))
	if !existsAndEqual(record, err, contents, "2.0.0", "new") || record.PendingUpdate != nil {
		t.Fatalf("ready version after failed grant cleanup = %+v, %q, %v", record, contents, err)
	}

	if !store.HasCapabilityGrant("svc", "persistent-rci-session:read") {
		t.Fatal("injected grant cleanup failure unexpectedly removed the stale grant")
	}

	handler.plugins.store = store

	handler.RecoverPendingUpdates()

	if store.HasCapabilityGrant("svc", "persistent-rci-session:read") {
		t.Fatal("startup recovery did not retry stale grant cleanup")
	}
}

func TestDisabledPluginUpdateSwapsWithoutStartingService(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, _ := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	runtime.calls = nil
	runtime.events = nil

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].Enabled = false

		return nil
	}); err != nil {
		t.Fatalf("disable fixture plugin: %v", err)
	}

	plan, _ := stageServiceUpdate(t, handler, "2.0.0", 1, nil, nil, "new")
	requestedEnabled := true
	runtime.startHook = func(plugin *registry.Plugin) { requestedEnabled = plugin.Enabled }

	if apiErr := handler.plugins.applyUpdate(plan); apiErr != nil {
		t.Fatalf("apply disabled update: %v", apiErr)
	}

	if len(runtime.calls) != 1 || runtime.calls[0].intent != backend.IntentStop {
		t.Fatalf("disabled update lifecycle calls = %+v, want IntentStop", runtime.calls)
	}

	if requestedEnabled {
		t.Fatal("disabled update requested an enabled service")
	}

	record, _ := store.Get("svc")

	if record.Enabled || record.Version != "2.0.0" || record.PendingUpdate != nil {
		t.Fatalf("disabled plugin state after update = %+v", record)
	}
}

func TestSecondUpdateReplacesAndFailedSecondUploadPreservesFirst(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	firstArchive := serviceUpdateArchive(t, serviceUpdateManifest(t, "2.0.0", 1, nil, nil), "first")
	firstEntry := uploadArchiveStagedUpdate(t, srv, firstArchive)
	firstRecord, _ := store.Get("svc")
	firstPending := firstRecord.PendingUpdate

	badData := makeZip(t, map[string]string{
		"manifest.json":  serviceUpdateManifest(t, "3.0.0", 1, nil, nil),
		"index.js":       "bad",
		"../escape":      "no",
		"backend/run.sh": "#!/bin/sh\n",
	})
	failedUpload := upload(t, srv, badData)

	if failedUpload.StatusCode != http.StatusBadRequest {
		failedUpload.Body.Close()
		t.Fatalf("unsafe second upload status = %d, want 400", failedUpload.StatusCode)
	}

	assertCode(t, failedUpload, httpx.CodeInvalidZip)
	failedUpload.Body.Close()

	afterFailure, _ := store.Get("svc")

	if afterFailure.PendingUpdate == nil || afterFailure.PendingUpdate.Digest != firstPending.Digest {
		t.Fatalf("pending update after failed extraction = %+v", afterFailure.PendingUpdate)
	}

	entries, err := os.ReadDir(cfg.StagingDir)
	if err != nil {
		t.Fatalf("read staging after failed extraction: %v", err)
	}

	firstStageDir := filepath.Join(cfg.StagingDir, updateStageName("svc", firstEntry.PendingUpdate.Digest))

	if len(entries) != 1 || entries[0].Name() != filepath.Base(firstStageDir) {
		t.Fatalf("staging entries after failed extraction = %v, want only earlier staged update", entries)
	}

	secondArchive := serviceUpdateArchive(t, serviceUpdateManifest(t, "3.0.0", 1, nil, nil), "third")
	secondEntry := uploadArchiveStagedUpdate(t, srv, secondArchive)

	if secondEntry.PendingUpdate.Digest == firstEntry.PendingUpdate.Digest {
		t.Fatal("second update kept first archive digest")
	}

	if _, err := os.Stat(firstStageDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("replaced update directory remains: %v", err)
	}

	secondStageDir := filepath.Join(cfg.StagingDir, updateStageName("svc", secondEntry.PendingUpdate.Digest))
	marker := filepath.Join(secondStageDir, "repeat-marker")

	if err := os.WriteFile(marker, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}

	auditCount := len(store.Snapshot().Audit)
	secondRecord, _ := store.Get("svc")
	secondUploadedAt := secondRecord.PendingUpdate.UploadedAt

	repeat := upload(t, srv, secondArchive)

	if repeat.StatusCode != http.StatusAccepted {
		t.Fatalf("upload identical archive status = %d, want 202", repeat.StatusCode)
	}

	repeat.Body.Close()

	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("identical archive was extracted again: %v", err)
	}

	afterRepeat, _ := store.Get("svc")

	if afterRepeat.PendingUpdate.UploadedAt != secondUploadedAt || afterRepeat.PendingUpdate.Digest != secondEntry.PendingUpdate.Digest ||
		len(store.Snapshot().Audit) != auditCount {
		t.Fatal("identical archive rewrote the staged update or its audit record")
	}
}

func TestStagingRepairsApplyingUpdateBeforeReplacingIt(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	oldPlan, _ := stageServiceUpdate(t, handler, "2.0.0", 1, nil, nil, "second")

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].PendingUpdate.Phase = state.PendingUpdatePhaseApplying

		return nil
	}); err != nil {
		t.Fatalf("mark update applying: %v", err)
	}

	if err := moveDir(oldPlan.activeDir, oldPlan.backupDir); err != nil {
		t.Fatalf("simulate crash after moving prior version: %v", err)
	}

	newData := serviceUpdateArchive(t, serviceUpdateManifest(t, "3.0.0", 1, nil, nil), "third")
	newPlan, apiErr := handler.plugins.stageUpdate(parseServiceUpdate(t, newData), installOrigin{source: state.SourceUpload})

	if apiErr != nil {
		t.Fatalf("stage update after repairing prior journal: %v", apiErr)
	}

	record, _ := store.Get("svc")
	contents, err := os.ReadFile(filepath.Join(cfg.UserPluginsDir, "svc", "index.js"))
	if record.Version != "1.0.0" || record.PendingUpdate == nil || record.PendingUpdate.Version != "3.0.0" ||
		record.PendingUpdate.Phase != state.PendingUpdatePhaseStaged || err != nil || string(contents) != "old" {
		t.Fatalf("state/files after staging over applying record = %+v, %q, %v", record, contents, err)
	}

	if _, err := os.Stat(oldPlan.backupDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old backup remained after repair: %v", err)
	}

	if _, err := os.Stat(oldPlan.stagedDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old staged update remained after repair: %v", err)
	}

	if _, err := os.Stat(newPlan.stagedDir); err != nil {
		t.Fatalf("new staged update missing: %v", err)
	}
}

func TestStagingRefusesToReplaceUnrecoverableApplyingUpdate(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	oldPlan, _ := stageServiceUpdate(t, handler, "2.0.0", 1, nil, nil, "second")

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].PendingUpdate.Phase = state.PendingUpdatePhaseApplying

		return nil
	}); err != nil {
		t.Fatalf("mark update applying: %v", err)
	}

	if err := os.RemoveAll(oldPlan.activeDir); err != nil {
		t.Fatalf("remove active directory: %v", err)
	}

	if err := os.RemoveAll(oldPlan.stagedDir); err != nil {
		t.Fatalf("remove staged directory: %v", err)
	}

	newData := serviceUpdateArchive(t, serviceUpdateManifest(t, "3.0.0", 1, nil, nil), "third")
	_, apiErr := handler.plugins.stageUpdate(parseServiceUpdate(t, newData), installOrigin{source: state.SourceUpload})

	if apiErr == nil || apiErr.Status != http.StatusConflict || !strings.Contains(apiErr.Message, "update recovery failed") {
		t.Fatalf("stage error = %v, want 409 saying update recovery failed", apiErr)
	}

	record, _ := store.Get("svc")

	if record.PendingUpdate == nil || record.PendingUpdate.Digest != oldPlan.digest ||
		record.PendingUpdate.Phase != state.PendingUpdatePhaseApplying {
		t.Fatalf("unrecoverable update journal was replaced: %+v", record.PendingUpdate)
	}

	if _, err := os.Stat(filepath.Join(cfg.StagingDir, updateStageName("svc", oldPlan.digest))); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("removed old staged tree = %v, want absent", err)
	}
}

func TestUnrecoveredApplyingUpdateBlocksEnableAndRestartButAllowsDelete(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	pending := &state.PendingUpdate{
		Digest:  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		Version: "2.0.0", Manifest: json.RawMessage(serviceUpdateManifest(t, "2.0.0", 1, nil, nil)),
		Phase: state.PendingUpdatePhaseApplying,
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].PendingUpdate = pending

		return nil
	}); err != nil {
		t.Fatalf("mark update applying: %v", err)
	}

	if err := os.RemoveAll(filepath.Join(cfg.UserPluginsDir, "svc")); err != nil {
		t.Fatalf("remove active directory: %v", err)
	}

	handler.RecoverPendingUpdates()

	runtime.calls = nil

	for _, path := range []string{"/api/mgmt/enable", "/api/mgmt/restart"} {
		response := postName(t, srv, path, "svc")
		body := readBody(t, response, http.StatusConflict)

		if !strings.Contains(string(body), "update recovery failed") {
			t.Errorf("%s response = %s, want recovery failure detail", path, body)
		}
	}

	if len(runtime.calls) != 0 {
		t.Fatalf("lifecycle ran for an unrecovered update: %+v", runtime.calls)
	}

	deleted := postName(t, srv, "/api/mgmt/delete", "svc")
	_ = readBody(t, deleted, http.StatusOK)

	if _, exists := store.Get("svc"); exists {
		t.Fatal("delete did not remove the unrecoverable plugin record")
	}
}

func TestEnableAndRestartRunAfterApplyingRecoveryReleasesNameLock(t *testing.T) {
	for _, testCase := range []struct {
		name string
		path string
		op   backend.Operation
	}{
		{name: "enable", path: "/api/mgmt/enable", op: backend.OpStarting},
		{name: "restart", path: "/api/mgmt/restart", op: backend.OpRestarting},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			runtime := &lifecycleTestRuntime{}
			srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
			runtime.store = store

			installApprovedService(t, srv)

			activeDir := filepath.Join(cfg.UserPluginsDir, "svc")
			backupDir := filepath.Join(cfg.UserPluginsDir, "svc.previous-1.0.0")

			if err := os.Rename(activeDir, backupDir); err != nil {
				t.Fatalf("move prior plugin to recovery backup: %v", err)
			}

			if err := os.MkdirAll(activeDir, 0o755); err != nil {
				t.Fatalf("create failed active version: %v", err)
			}

			if err := os.WriteFile(filepath.Join(activeDir, "index.js"), []byte("new"), 0o644); err != nil {
				t.Fatalf("write failed active version: %v", err)
			}

			pending := &state.PendingUpdate{
				Digest:  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
				Version: "2.0.0", Manifest: json.RawMessage(serviceUpdateManifest(t, "2.0.0", 1, nil, nil)),
				Phase: state.PendingUpdatePhaseApplying,
			}

			if err := store.Mutate(func(st *state.State) error {
				st.Plugins["svc"].PendingUpdate = pending

				return nil
			}); err != nil {
				t.Fatalf("mark update applying: %v", err)
			}

			runtime.calls = nil
			runtime.startVersions = nil
			nameLockAvailableDuringStart := false
			runtime.startHook = func(plugin *registry.Plugin) {
				nameLockAvailableDuringStart = handler.plugins.nameLocks.tryLock("svc")

				if nameLockAvailableDuringStart {
					handler.plugins.nameLocks.unlock("svc")
				}

				if plugin.Manifest.Version != "1.0.0" {
					t.Errorf("lifecycle started version %q, want recovered prior version", plugin.Manifest.Version)
				}
			}

			response := postName(t, srv, testCase.path, "svc")
			_ = readBody(t, response, http.StatusOK)

			if !nameLockAvailableDuringStart {
				t.Fatal("name lock remained held across the lifecycle run")
			}

			if len(runtime.calls) != 1 || runtime.calls[0].op != testCase.op {
				t.Fatalf("lifecycle calls = %+v, want one %v run", runtime.calls, testCase.op)
			}

			record, _ := store.Get("svc")
			contents, err := os.ReadFile(filepath.Join(activeDir, "index.js"))
			if record.PendingUpdate != nil || record.Version != "1.0.0" || err != nil || string(contents) != "old" {
				t.Fatalf("plugin after repair and lifecycle = %+v files=%q/%v", record, contents, err)
			}
		})
	}
}

func TestUpdateNameLockRejectsConcurrentSameNameRequest(t *testing.T) {
	for _, endpoint := range []string{"upload", "approve", "deny", "delete"} {
		t.Run(endpoint, func(t *testing.T) {
			runtime := &lifecycleTestRuntime{}
			srv, store, handler, _ := newLifecycleHarness(t, runtime, nil)
			runtime.store = store

			installApprovedService(t, srv)

			staged := uploadStagedUpdate(t, srv, serviceUpdateManifest(t, "2.0.0", 1, nil, nil), "new")
			runtime.calls = nil

			if !handler.plugins.nameLocks.tryLock("svc") {
				t.Fatal("failed to hold the same-name lock")
			}

			defer handler.plugins.nameLocks.unlock("svc")

			var response *http.Response

			switch endpoint {
			case "upload":
				archive := serviceUpdateArchive(t, serviceUpdateManifest(t, "3.0.0", 1, nil, nil), "third")
				response = upload(t, srv, archive)
			case "approve":
				response = postNameWithUpdate(t, srv, "/api/mgmt/approve", "svc", staged.PendingUpdate.Digest)
			case "deny":
				response = postNameWithUpdate(t, srv, "/api/mgmt/deny", "svc", staged.PendingUpdate.Digest)
			case "delete":
				response = postName(t, srv, "/api/mgmt/delete", "svc")
			}

			defer response.Body.Close()

			if response.StatusCode != http.StatusConflict {
				t.Fatalf("%s status = %d, want 409", endpoint, response.StatusCode)
			}

			assertCode(t, response, httpx.CodeBackendMaintenance)

			if len(runtime.calls) != 0 {
				t.Fatalf("%s ran lifecycle while the name lock was held: %+v", endpoint, runtime.calls)
			}

			record, exists := store.Get("svc")

			if !exists || record.Version != "1.0.0" || record.RemovalPending || record.PendingUpdate == nil ||
				record.PendingUpdate.Digest != staged.PendingUpdate.Digest {
				t.Fatalf("plugin changed while %s was refused: %+v", endpoint, record)
			}
		})
	}
}

func existsAndEqual(record *state.Plugin, readErr error, contents []byte, version, wantContents string) bool {
	return record != nil && readErr == nil && record.Version == version && string(contents) == wantContents
}
