package mgmt

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/registry"
	"mndwd/internal/state"
	historyapi "mndwd/internal/telemetry/history/api"
	historystore "mndwd/internal/telemetry/history/store"
)

func TestStateForBuiltinStoresCanonicalManifestBytes(t *testing.T) {
	source := []byte(`{"manifestVersion":1,"name":"canonical-page","version":"1.0.0","type":"page","label":"Canonical","entry":"index.js","route":"/canonical-page","size":{}}`)
	validated, canonical, err := manifest.ValidateCanonical(source)
	if err != nil {
		t.Fatalf("ValidateCanonical() error = %v", err)
	}

	stored, err := stateForBuiltin(&registry.Plugin{
		Name:         validated.Name,
		Manifest:     validated,
		ManifestJSON: canonical,
	})
	if err != nil {
		t.Fatalf("stateForBuiltin() error = %v", err)
	}

	if string(stored.Manifest) != string(canonical) {
		t.Fatalf("stored manifest = %s, want canonical bytes %s", stored.Manifest, canonical)
	}

	canonical[0] = ' '

	if string(stored.Manifest) == string(canonical) {
		t.Fatal("stored manifest aliases plugin canonical bytes")
	}
}

func TestBackendUploadUsesStoppedInstallLifecycleWithoutStarting(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store := newLifecycleServer(t, runtime, nil)
	runtime.store = store

	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  backendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	}))

	defer resp.Body.Close()

	if resp.StatusCode != 202 {
		t.Fatalf("upload status = %d, want 202", resp.StatusCode)
	}

	assertLifecycleCall(t, runtime, backend.OpInstalling, backend.IntentStop)

	for _, event := range runtime.events {
		if strings.HasPrefix(event, "start:") {
			t.Fatalf("backend upload started service: events=%v", runtime.events)
		}
	}
}

func TestApproveStartsDesiredSnapshotBeforePersistingApproval(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store := newLifecycleServer(t, runtime, nil)
	runtime.store = store

	upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  backendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	})).Body.Close()

	runtime.calls = nil
	runtime.events = nil

	resp := postName(t, srv, "/api/mgmt/approve", "svc")

	defer resp.Body.Close()

	if resp.StatusCode != 200 {
		t.Fatalf("approve status = %d, want 200", resp.StatusCode)
	}

	assertLifecycleCall(t, runtime, backend.OpInstalling, backend.IntentRun)

	if !containsString(runtime.events, "start:stored=pending/false:requested=approved/true") {
		t.Fatalf("approval activation order = %v", runtime.events)
	}

	record, ok := store.Get("svc")

	if !ok || record.Approval != state.ApprovalApproved || !record.Enabled {
		t.Fatalf("approved record = %+v, exists=%t", record, ok)
	}
}

func TestEnableStartsDesiredSnapshotBeforePersistingEnabled(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store := newLifecycleServer(t, runtime, nil)
	runtime.store = store

	upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  backendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	})).Body.Close()
	postName(t, srv, "/api/mgmt/approve", "svc").Body.Close()
	postName(t, srv, "/api/mgmt/disable", "svc").Body.Close()

	runtime.calls = nil
	runtime.events = nil

	resp := postName(t, srv, "/api/mgmt/enable", "svc")

	defer resp.Body.Close()

	if resp.StatusCode != 200 {
		t.Fatalf("enable status = %d, want 200", resp.StatusCode)
	}

	assertLifecycleCall(t, runtime, backend.OpStarting, backend.IntentRun)

	if !containsString(runtime.events, "start:stored=approved/false:requested=approved/true") {
		t.Fatalf("enable activation order = %v", runtime.events)
	}
}

func TestDisablePersistsDisabledWhenStopFails(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store := newLifecycleServer(t, runtime, nil)
	runtime.store = store

	upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  backendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	})).Body.Close()
	postName(t, srv, "/api/mgmt/approve", "svc").Body.Close()

	runtime.calls = nil
	runtime.events = nil
	runtime.stopErr = errors.New("stop failed")

	resp := postName(t, srv, "/api/mgmt/disable", "svc")

	defer resp.Body.Close()

	if resp.StatusCode != 502 {
		t.Fatalf("disable status = %d, want 502", resp.StatusCode)
	}

	assertLifecycleCall(t, runtime, backend.OpStopping, backend.IntentStop)

	record, ok := store.Get("svc")

	if !ok || record.Enabled {
		t.Fatalf("record after failed stop = %+v, exists=%t", record, ok)
	}
}

func TestHistoryDataLifecycleDeleteAndDisable(t *testing.T) {
	for _, test := range []struct {
		name       string
		operation  string
		deleteBody string
		wantExists bool
	}{
		{name: "disable keeps history", operation: "/api/mgmt/disable", wantExists: true},
		{name: "default delete removes history", operation: "/api/mgmt/delete", wantExists: false},
		{name: "delete can keep history", operation: "/api/mgmt/delete", deleteBody: `{"name":"svc","deleteHistory":false}`, wantExists: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			var history *historyapi.Service
			var historyStoreDir string
			srv, _, _, _ := newLifecycleHarnessWith(t, passthroughRuntime{}, nil, func(cfg *Config) {
				root := t.TempDir()
				history = historyapi.NewService(filepath.Join(root, "runtime"), true, discardLogger())
				historyStoreDir = filepath.Join(root, "history")
				dataStore, err := historystore.Open(historystore.Config{
					Dir: historyStoreDir, BootID: [16]byte{1},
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

				cfg.History = history

				t.Cleanup(func() { _ = history.Close() })
			})

			manifestJSON := strings.Replace(serviceBackendManifest, `"backend": {`, `"history":{"series":[{"id":"wan","kind":"gauge","step":"1m","fields":[{"name":"up","unit":"ratio"}]}]},"backend": {`, 1)
			installed := upload(t, srv, makeZip(t, map[string]string{
				"manifest.json": manifestJSON, "index.js": "x", "backend/run.sh": "#!/bin/sh\n",
			}))

			closeTestBody(t, installed.Body)

			if installed.StatusCode != http.StatusAccepted {
				t.Fatalf("upload status = %d, want 202", installed.StatusCode)
			}

			approved := postName(t, srv, "/api/mgmt/approve", "svc")

			closeTestBody(t, approved.Body)

			if approved.StatusCode != http.StatusOK {
				t.Fatalf("approve status = %d, want 200", approved.StatusCode)
			}

			if _, err := history.Store().EnqueueSamples(context.Background(), "svc", "wan", []historystore.Sample{{Values: map[string]float64{"up": 1}}}); err != nil {
				t.Fatalf("enqueue history: %v", err)
			}

			reopenLifecycleHistoryStore(t, history, historyStoreDir)

			seriesDirectory := filepath.Join(historyStoreDir, "history", "svc", "wan")

			if _, err := os.Stat(seriesDirectory); err != nil {
				t.Fatalf("history series directory before lifecycle operation: %v", err)
			}

			var response *http.Response

			if test.deleteBody != "" {
				var err error
				response, err = http.Post(srv.URL+test.operation, "application/json", strings.NewReader(test.deleteBody))
				if err != nil {
					t.Fatalf("POST %s: %v", test.operation, err)
				}
			} else {
				response = postName(t, srv, test.operation, "svc")
			}

			closeTestBody(t, response.Body)

			if response.StatusCode != http.StatusOK {
				t.Fatalf("lifecycle status = %d, want 200", response.StatusCode)
			}

			result, err := history.Store().Query(context.Background(), "svc", "wan", historystore.QueryOptions{
				FromMs: 1_800_000_600_000, ToMs: 1_800_000_660_000, StepMs: 60_000,
			})
			if test.wantExists && (err != nil || len(result.Rows) != 1) {
				t.Fatalf("history after lifecycle operation = %d rows, %v; want preserved data", len(result.Rows), err)
			}

			if !test.wantExists && !errors.Is(err, historystore.ErrUnknownSeries) {
				t.Fatalf("history after default delete error = %v, want ErrUnknownSeries", err)
			}

			if test.wantExists {
				if _, err := os.Stat(seriesDirectory); err != nil {
					t.Fatalf("history series directory after lifecycle operation: %v", err)
				}
			} else if _, err := os.Stat(seriesDirectory); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("history series directory after default delete error = %v, want removed directory", err)
			}
		})
	}
}

func reopenLifecycleHistoryStore(t *testing.T, history *historyapi.Service, dir string) {
	t.Helper()

	closer, ok := history.Store().(interface{ Close(context.Context) error })

	if !ok {
		t.Fatal("history store does not support close")
	}

	if err := closer.Close(context.Background()); err != nil {
		t.Fatalf("flush history store before lifecycle operation: %v", err)
	}

	dataStore, err := historystore.Open(historystore.Config{
		Dir: dir, BootID: [16]byte{1}, BootNowMs: func() int64 { return 600_000 },
		LimitBytes: historystore.DefaultLimitBytes, Series: history.Declarations(),
	})
	if err != nil {
		t.Fatalf("reopen history store before lifecycle operation: %v", err)
	}

	if err := history.SetStore(context.Background(), dataStore); err != nil {
		_ = dataStore.Close(context.Background())

		t.Fatalf("attach reopened history store: %v", err)
	}

	if err := history.SetClockAnchor(context.Background(), true, 1_800_000_000_000); err != nil {
		t.Fatalf("re-anchor reopened history store: %v", err)
	}
}

func TestBuiltinCanBeDisabledAndEnabledWithoutBecomingDeletable(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)

	writeBuiltinFixture(t, cfg, "core-demo")

	disabled := postName(t, srv, "/api/mgmt/disable", "core-demo")

	if disabled.StatusCode != http.StatusOK {
		disabled.Body.Close()
		t.Fatalf("disable status = %d, want 200", disabled.StatusCode)
	}

	disabled.Body.Close()

	record, ok := store.Get("core-demo")

	if !ok || record.Source != state.SourceBuiltin || record.Enabled {
		t.Fatalf("persisted builtin toggle = %+v, exists=%t", record, ok)
	}

	entry, found := findEntry(listPlugins(t, srv, "/api/mgmt/list"), "core-demo")

	if !found || entry.Source != state.SourceBuiltin || entry.Enabled {
		t.Fatalf("listed builtin = %+v, found=%t; want builtin disabled", entry, found)
	}

	enabled := postName(t, srv, "/api/mgmt/enable", "core-demo")

	if enabled.StatusCode != http.StatusOK {
		enabled.Body.Close()
		t.Fatalf("enable status = %d, want 200", enabled.StatusCode)
	}

	enabled.Body.Close()

	record, ok = store.Get("core-demo")

	if !ok || record.Source != state.SourceBuiltin || !record.Enabled {
		t.Fatalf("enabled builtin state = %+v, exists=%t", record, ok)
	}

	deleted := postName(t, srv, "/api/mgmt/delete", "core-demo")

	defer deleted.Body.Close()

	if deleted.StatusCode != http.StatusConflict {
		t.Fatalf("delete status = %d, want 409", deleted.StatusCode)
	}
}

// A delete name that is not a single path element is answered like an unknown plugin. It must not become a lookup
// below the builtin directory, where a manifest placed outside it would turn the request into a builtin refusal.
func TestDeletePathLikeNameIsUnknownAndTouchesNoFiles(t *testing.T) {
	srv, _, _, cfg := newLifecycleHarness(t, &lifecycleTestRuntime{}, nil)

	planted := map[string]string{
		"../escape": filepath.Join(builtinDirFor(cfg), "..", "escape"),
		"a/b":       filepath.Join(builtinDirFor(cfg), "a", "b"),
	}

	for name, dir := range planted {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("plant %s: %v", name, err)
		}

		if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(noBackendManifest), 0o644); err != nil {
			t.Fatalf("plant %s manifest: %v", name, err)
		}
	}

	unknown := postName(t, srv, "/api/mgmt/delete", "ghost")

	unknownBody, err := io.ReadAll(unknown.Body)

	unknown.Body.Close()

	if err != nil {
		t.Fatal(err)
	}

	for name := range planted {
		response := postName(t, srv, "/api/mgmt/delete", name)

		body, readErr := io.ReadAll(response.Body)

		response.Body.Close()

		if readErr != nil {
			t.Fatal(readErr)
		}

		if response.StatusCode != unknown.StatusCode || string(body) != string(unknownBody) {
			t.Errorf("delete %q = %d %s, want the unknown-plugin answer %d %s", name, response.StatusCode, body, unknown.StatusCode, unknownBody)
		}
	}

	for name, dir := range planted {
		if _, err := os.Stat(filepath.Join(dir, "manifest.json")); err != nil {
			t.Errorf("delete %q touched planted files: %v", name, err)
		}
	}
}

func TestBuiltinCapabilityUsesCurrentShippedManifestAfterDisable(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, &capabilityTestController{available: true})

	writeBuiltinFixture(t, cfg, "core-demo")

	disabled := postName(t, srv, "/api/mgmt/disable", "core-demo")

	if disabled.StatusCode != http.StatusOK {
		disabled.Body.Close()
		t.Fatalf("disable status = %d, want 200", disabled.StatusCode)
	}

	disabled.Body.Close()

	manifestPath := filepath.Join(builtinDirFor(cfg), "core-demo", "manifest.json")

	if err := os.WriteFile(manifestPath, []byte(capabilityManifest("core-demo")), 0o644); err != nil {
		t.Fatalf("write updated builtin manifest: %v", err)
	}

	resp := postCapability(t, srv, "core-demo", "persistent-rci-session:write", true)

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("capability status = %d, want 200", resp.StatusCode)
	}

	if !store.HasCapabilityGrant("core-demo", "persistent-rci-session:write") {
		t.Fatal("updated builtin capability was not persisted")
	}
}

func TestDeletePersistsRemovalMarkerBeforeStopAndRetainsItOnCleanupFailure(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, _ := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": noBackendManifest,
		"index.js":      "x",
	})).Body.Close()

	runtime.calls = nil
	runtime.events = nil
	runtime.stopHook = func() {
		record, ok := store.Get("hello")

		if !ok || !record.RemovalPending || record.Enabled {
			t.Fatalf("record at stop = %+v, exists=%t", record, ok)
		}
	}
	handler.plugins.removeAll = func(string) error {
		return errors.New("filesystem unavailable")
	}

	resp := postName(t, srv, "/api/mgmt/delete", "hello")

	defer resp.Body.Close()

	if resp.StatusCode != 500 {
		t.Fatalf("delete status = %d, want 500", resp.StatusCode)
	}

	assertLifecycleCall(t, runtime, backend.OpDeleting, backend.IntentRemove)

	record, ok := store.Get("hello")

	if !ok || !record.RemovalPending || record.Enabled {
		t.Fatalf("record after failed cleanup = %+v, exists=%t", record, ok)
	}
}

func TestRestartUsesLifecycleStopThenStart(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  serviceBackendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	})).Body.Close()
	postName(t, srv, "/api/mgmt/approve", "svc").Body.Close()

	runtime.calls = nil
	runtime.events = nil
	runtime.startDirs = nil
	runtime.status = backend.RuntimeStatus{State: backend.StateBackoff}

	resp := postName(t, srv, "/api/mgmt/restart", "svc")

	defer resp.Body.Close()

	if resp.StatusCode != 200 {
		t.Fatalf("restart status = %d, want 200", resp.StatusCode)
	}

	var restartResponse struct {
		Name    string                    `json:"name"`
		Runtime backend.RuntimeStatusView `json:"runtime"`
	}

	if err := json.NewDecoder(resp.Body).Decode(&restartResponse); err != nil {
		t.Fatalf("decode restart response: %v", err)
	}

	if restartResponse.Name != "svc" || restartResponse.Runtime.State != backend.BackendStateUnavailable ||
		restartResponse.Runtime.Reason != backend.BackendStateReasonBackoff {
		t.Fatalf("restart runtime = %+v, want unavailable with backoff reason", restartResponse.Runtime)
	}

	listEntry, found := findEntry(listPlugins(t, srv, "/api/mgmt/list"), "svc")

	if !found || listEntry.Runtime == nil || !reflect.DeepEqual(restartResponse.Runtime, *listEntry.Runtime) {
		t.Fatalf("restart runtime = %+v, list runtime = %+v (found=%t)", restartResponse.Runtime, listEntry.Runtime, found)
	}

	assertLifecycleCall(t, runtime, backend.OpRestarting, backend.IntentRun)

	want := []string{"execute:3/0", "stop:stored=true", "start:stored=approved/true:requested=approved/true"}

	if len(runtime.events) != len(want) {
		t.Fatalf("restart events = %v, want %v", runtime.events, want)
	}

	for index := range want {
		if runtime.events[index] != want[index] {
			t.Fatalf("restart events = %v, want %v", runtime.events, want)
		}
	}

	// The service is started again from the directory the registry resolved, not from one chosen here.
	if wantDir := filepath.Join(cfg.UserPluginsDir, "svc"); len(runtime.startDirs) != 1 || runtime.startDirs[0] != wantDir {
		t.Fatalf("restart started the plugin from %v, want [%s]", runtime.startDirs, wantDir)
	}
}

// A state record alone is not a plugin: the record of a builtin that is no longer shipped does not let a restart
// start it, and no lifecycle operation runs.
func TestRestartRefusesARecordTheRegistryDoesNotResolve(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store := newLifecycleServer(t, runtime, nil)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"] = &state.Plugin{
			Name: "svc", Source: state.SourceBuiltin, Approval: state.ApprovalApproved, Enabled: true,
			Manifest: []byte(serviceBackendManifest),
		}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	response := postName(t, srv, "/api/mgmt/restart", "svc")

	defer response.Body.Close()

	if response.StatusCode != http.StatusConflict {
		t.Fatalf("restart status = %d, want 409", response.StatusCode)
	}

	if len(runtime.calls) != 0 {
		t.Fatalf("restart ran lifecycle work for an unresolved plugin: %+v", runtime.calls)
	}
}

// A stored plugin whose manifest no longer validates is a broken installation: enable and capability requests
// report that instead of naming an unknown plugin.
func TestStoredManifestThatNoLongerValidatesIsAnInternalError(t *testing.T) {
	srv, store := newLifecycleServer(t, &lifecycleTestRuntime{}, &capabilityTestController{available: true})

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["broken"] = &state.Plugin{
			Name: "broken", Source: state.SourceUpload, Approval: state.ApprovalApproved,
			Manifest: json.RawMessage(`{"manifestVersion":1,"name":"broken"}`),
		}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	for _, request := range []struct {
		endpoint string
		post     func() *http.Response
	}{
		{"enable", func() *http.Response {
			return postName(t, srv, "/api/mgmt/enable", "broken")
		}},
		{"capability", func() *http.Response {
			return postCapability(t, srv, "broken", "persistent-rci-session:write", true)
		}},
	} {
		t.Run(request.endpoint, func(t *testing.T) {
			response := request.post()

			defer response.Body.Close()

			if response.StatusCode != http.StatusInternalServerError {
				t.Fatalf("status = %d, want 500", response.StatusCode)
			}

			assertCode(t, response, httpx.CodeInternal)
		})
	}
}

func TestUpdateLifecycleStartsNewSnapshot(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store := newLifecycleServer(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	runtime.calls = nil
	runtime.events = nil
	runtime.drops = 0
	runtime.startVersions = nil

	resp := postUpdate(t, srv, staticServiceManifest("2.0.0"), "new")

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("update status = %d, want 200", resp.StatusCode)
	}

	assertLifecycleCall(t, runtime, backend.OpUpdating, backend.IntentRun)

	if len(runtime.startVersions) != 1 || runtime.startVersions[0] != "2.0.0" {
		t.Fatalf("update start versions = %v", runtime.startVersions)
	}

	if runtime.drops != 1 {
		t.Fatalf("update service drops = %d, want 1", runtime.drops)
	}

	record, _ := store.Get("svc")

	if record.Version != "2.0.0" || !record.Enabled {
		t.Fatalf("updated record = %+v", record)
	}
}

func TestSuccessfulUpdatesRemovePreviousVersionBackups(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	initial := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": noBackendManifest,
		"index.js":      "one",
	}))

	initial.Body.Close()

	if initial.StatusCode != http.StatusCreated {
		t.Fatalf("initial upload status = %d, want 201", initial.StatusCode)
	}

	for _, version := range []string{"2.0.0", "3.0.0"} {
		manifestJSON := strings.Replace(staticServiceManifest(version), `"name":"svc"`, `"name":"hello"`, 1)
		resp := postUpdate(t, srv, manifestJSON, version)

		if resp.StatusCode != http.StatusOK {
			body, _ := io.ReadAll(resp.Body)

			resp.Body.Close()
			t.Fatalf("update to %s status = %d, want 200: %s", version, resp.StatusCode, body)
		}

		resp.Body.Close()
	}

	entries, err := os.ReadDir(cfg.UserPluginsDir)
	if err != nil {
		t.Fatalf("read user plugins directory: %v", err)
	}

	if len(entries) != 1 || entries[0].Name() != "hello" || !entries[0].IsDir() {
		t.Fatalf("user plugin entries after updates = %v, want only hello directory", entries)
	}
}

func TestUpdateBackupCleanupFailureDoesNotFailUpdate(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	initial := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": noBackendManifest,
		"index.js":      "old",
	}))

	initial.Body.Close()

	if initial.StatusCode != http.StatusCreated {
		t.Fatalf("initial upload status = %d, want 201", initial.StatusCode)
	}

	removeErr := errors.New("disk unavailable")
	var removedPath string
	handler.plugins.removeAll = func(path string) error {
		removedPath = path

		return removeErr
	}

	manifestJSON := strings.Replace(staticServiceManifest("2.0.0"), `"name":"svc"`, `"name":"hello"`, 1)
	resp := postUpdate(t, srv, manifestJSON, "new")

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)

		resp.Body.Close()
		t.Fatalf("update status = %d, want 200: %s", resp.StatusCode, body)
	}

	resp.Body.Close()

	wantBackup := filepath.Join(cfg.UserPluginsDir, "hello.previous-1.0.0")

	if removedPath != wantBackup {
		t.Fatalf("removed path = %q, want %q", removedPath, wantBackup)
	}

	if _, err := os.Stat(wantBackup); err != nil {
		t.Fatalf("backup should remain after simulated cleanup failure: %v", err)
	}
}

func TestUpdateFailureRestoresPriorSnapshotAndDurableState(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store := newLifecycleServer(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	runtime.calls = nil
	runtime.events = nil
	runtime.startVersions = nil
	runtime.startErrors = []error{errors.New("new readiness failed"), nil}

	resp := postUpdate(t, srv, staticServiceManifest("2.0.0"), "new")

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadGateway {
		body, _ := io.ReadAll(resp.Body)

		t.Fatalf("update status = %d, want 502: %s", resp.StatusCode, body)
	}

	if len(runtime.startVersions) != 2 || runtime.startVersions[0] != "2.0.0" || runtime.startVersions[1] != "1.0.0" {
		t.Fatalf("rollback start versions = %v", runtime.startVersions)
	}

	record, _ := store.Get("svc")

	if record.Version != "1.0.0" || !record.Enabled {
		t.Fatalf("rolled-back record = %+v", record)
	}
}

func TestUpdateOldRestartFailureLeavesPluginEnabledAndAvailable(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store := newLifecycleServer(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	runtime.calls = nil
	runtime.events = nil
	runtime.startVersions = nil
	runtime.startErrors = []error{errors.New("new readiness failed"), errors.New("prior restart failed")}

	resp := postUpdate(t, srv, staticServiceManifest("2.0.0"), "new")

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadGateway {
		body, _ := io.ReadAll(resp.Body)

		t.Fatalf("update status = %d, want 502: %s", resp.StatusCode, body)
	}

	body, _ := io.ReadAll(resp.Body)

	if !strings.Contains(string(body), "previous version is restored; it is being started") ||
		!strings.Contains(string(body), "Upload the update again") {
		t.Fatalf("old restart failure message = %s", body)
	}

	record, _ := store.Get("svc")

	if !record.Enabled || record.Version != "1.0.0" || record.PendingUpdate != nil {
		t.Fatalf("restored record after old restart failure = %+v", record)
	}

	if runtime.BlocksTraffic("svc") {
		t.Fatal("old restart failure blocked restored plugin traffic")
	}
}

func installApprovedService(t *testing.T, srv *httptest.Server) {
	t.Helper()

	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  serviceBackendManifest,
		"index.js":       "old",
		"backend/run.sh": "#!/bin/sh\n",
	}))

	resp.Body.Close()

	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("setup upload status = %d", resp.StatusCode)
	}

	resp = postName(t, srv, "/api/mgmt/approve", "svc")

	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("setup approve status = %d", resp.StatusCode)
	}
}

func TestUpdateBackendToBackendRequiresApproval(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	runtime.calls = nil
	runtime.events = nil
	runtime.drops = 0
	manifestJSON := strings.Replace(serviceBackendManifest, `"1.0.0"`, `"2.0.0"`, 1)
	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  manifestJSON,
		"index.js":       "new",
		"backend/run.sh": "#!/bin/sh\n",
	}))

	defer resp.Body.Close()

	var staged ListEntry

	if resp.StatusCode != http.StatusAccepted || json.NewDecoder(resp.Body).Decode(&staged) != nil {
		t.Fatalf("update upload status = %d, want 202 with pending update", resp.StatusCode)
	}

	if staged.PendingUpdate == nil || !staged.PendingUpdate.NeedsApproval || staged.PendingUpdate.Digest == "" || staged.PendingUpdate.Size == 0 {
		t.Fatalf("staged update projection = %+v, want digest, size, and approval requirement", staged.PendingUpdate)
	}

	assertUpdateWasNotStarted(t, runtime, store, cfg.UserPluginsDir, "1.0.0", "old")

	stagedCommand := filepath.Join(cfg.StagingDir, updateStageName("svc", staged.PendingUpdate.Digest), "backend", "run.sh")
	info, err := os.Stat(stagedCommand)
	if err != nil || info.Mode().Perm()&0o111 != 0 {
		t.Fatalf("staged command mode = %v, %v; want non-executable", info, err)
	}
}

func TestUpdateAddingBackendToStaticPluginRequiresApproval(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": staticServiceManifest("1.0.0"),
		"index.js":      "old",
	}))

	resp.Body.Close()

	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("static setup upload status = %d, want 201", resp.StatusCode)
	}

	runtime.calls = nil
	runtime.events = nil
	runtime.drops = 0
	manifestJSON := strings.Replace(backendManifest, `"1.0.0"`, `"2.0.0"`, 1)
	resp = upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  manifestJSON,
		"index.js":       "new",
		"backend/run.sh": "#!/bin/sh\n",
	}))

	defer resp.Body.Close()

	var staged ListEntry

	if resp.StatusCode != http.StatusAccepted || json.NewDecoder(resp.Body).Decode(&staged) != nil || staged.PendingUpdate == nil || !staged.PendingUpdate.NeedsApproval {
		t.Fatalf("backend-adding upload = status %d, entry %+v", resp.StatusCode, staged)
	}

	assertUpdateWasNotStarted(t, runtime, store, cfg.UserPluginsDir, "1.0.0", "old")
}

func assertUpdateWasNotStarted(t *testing.T, runtime *lifecycleTestRuntime, store *state.Store, userPluginsDir, version, fileContents string) {
	t.Helper()

	if len(runtime.calls) != 0 || len(runtime.events) != 0 || runtime.drops != 0 {
		t.Fatalf("refused update ran lifecycle work: calls=%+v events=%v drops=%d", runtime.calls, runtime.events, runtime.drops)
	}

	record, ok := store.Get("svc")

	if !ok || record.Version != version || !record.Enabled || record.Approval != state.ApprovalApproved || record.PendingUpdate == nil {
		t.Fatalf("state after refused update = %+v, exists=%t", record, ok)
	}

	contents, err := os.ReadFile(filepath.Join(userPluginsDir, "svc", "index.js"))
	if err != nil {
		t.Fatalf("read installed plugin after refused update: %v", err)
	}

	if string(contents) != fileContents {
		t.Fatalf("installed plugin contents = %q, want %q", contents, fileContents)
	}
}

func staticServiceManifest(version string) string {
	return `{"manifestVersion":1,"name":"svc","version":"` + version + `","type":"widget","label":"Service","entry":"index.js","size":{"w":6,"h":4}}`
}

func postUpdate(t *testing.T, srv *httptest.Server, manifestJSON, index string) *http.Response {
	t.Helper()

	entry := uploadStagedUpdate(t, srv, manifestJSON, index)

	return postNameWithUpdate(t, srv, "/api/mgmt/approve", entry.Name, entry.PendingUpdate.Digest)
}

func uploadStagedUpdate(t *testing.T, srv *httptest.Server, manifestJSON, index string) ListEntry {
	t.Helper()

	archive := makeZip(t, map[string]string{
		"manifest.json":  manifestJSON,
		"index.js":       index,
		"backend/run.sh": "#!/bin/sh\n",
	})

	return uploadArchiveStagedUpdate(t, srv, archive)
}

func uploadArchiveStagedUpdate(t *testing.T, srv *httptest.Server, archive []byte) ListEntry {
	t.Helper()

	staged := upload(t, srv, archive)
	var entry ListEntry

	if staged.StatusCode != http.StatusAccepted {
		contents, _ := io.ReadAll(staged.Body)

		staged.Body.Close()
		t.Fatalf("update upload status = %d, want 202: %s", staged.StatusCode, contents)
	}

	if err := json.NewDecoder(staged.Body).Decode(&entry); err != nil {
		staged.Body.Close()
		t.Fatalf("decode staged update: %v", err)
	}

	staged.Body.Close()

	if entry.PendingUpdate == nil {
		t.Fatal("uploaded update has no pendingUpdate projection")
	}

	return entry
}

func postNameWithUpdate(t *testing.T, srv *httptest.Server, path, name, digest string) *http.Response {
	t.Helper()

	body, _ := json.Marshal(map[string]string{"name": name, "update": digest})
	resp, err := http.Post(srv.URL+path, "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("POST %s: %v", path, err)
	}

	return resp
}

func assertLifecycleCall(
	t *testing.T,
	runtime *lifecycleTestRuntime,
	op backend.Operation,
	intent backend.Intent,
) {
	t.Helper()

	if len(runtime.calls) != 1 {
		t.Fatalf("lifecycle calls = %+v, want one", runtime.calls)
	}

	call := runtime.calls[0]

	if call.op != op || call.intent != intent {
		t.Fatalf("lifecycle call = %+v", call)
	}
}

func containsString(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}

	return false
}

func TestRemovalWatchdogWarnsWithPluginName(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	timer := make(chan time.Time, 1)
	timer <- time.Now()
	var logs bytes.Buffer
	h := &pluginsAPI{
		logger: slog.New(slog.NewTextHandler(&logs, nil)),
		removeAll: func(string) error {
			close(entered)
			<-release

			return nil
		},
		newTimer: func(time.Duration) <-chan time.Time {
			return timer
		},
		removalWatchdog: time.Minute,
	}
	done := make(chan error, 1)

	go func() {
		done <- h.removePluginFiles("slow-plugin", "/plugins/slow-plugin")
	}()

	<-entered
	close(release)

	if err := <-done; err != nil {
		t.Fatalf("removePluginFiles: %v", err)
	}

	output := logs.String()

	if !strings.Contains(output, "level=WARN") || !strings.Contains(output, "plugin=slow-plugin") || !strings.Contains(output, "removal phase exceeded watchdog") {
		t.Fatalf("watchdog log = %q", output)
	}
}

func TestRemovePluginFilesReturnsRemovalError(t *testing.T) {
	want := errors.New("remove failed")
	h := &pluginsAPI{
		logger: discardLogger(),
		removeAll: func(string) error {
			return want
		},
		newTimer: func(time.Duration) <-chan time.Time {
			return make(chan time.Time)
		},
		removalWatchdog: time.Minute,
	}

	if err := h.removePluginFiles("broken-plugin", "/plugins/broken-plugin"); !errors.Is(err, want) {
		t.Fatalf("removePluginFiles error = %v, want %v", err, want)
	}
}

const luaHostManifestFormat = `{
  "manifestVersion": 1, "name": "svc", "version": "1.0.0",
  "type": "widget", "label": "Lua", "entry": "index.js",
  "size": {"w": 6, "h": 4},
  "capabilities": [%q],
  "backend": {
    "kind": "service", "protocolVersion": 1, "runtime": "embedded-lua",
    "command": "backend/main.lua",
    "routes": [{"id": "state", "transport": "http", "method": "GET", "path": "state"}]
  }
}`

func TestApprovalMarksDeclaredOwnFilesExecutable(t *testing.T) {
	tests := []struct {
		name       string
		capability string
		files      []string
		marked     []string
		bare       []string
	}{
		{"own files, subdirectory too", "exec:traceroute,./run.sh,./bin/probe", []string{"backend/run.sh", "backend/bin/probe", "backend/other.sh"}, []string{"backend/run.sh", "backend/bin/probe"}, []string{"backend/other.sh"}},
		{"own file after the star", "exec:*,./run.sh", []string{"backend/run.sh", "backend/other.sh"}, []string{"backend/run.sh"}, []string{"backend/other.sh"}},
		{"the star alone marks nothing", "exec:*", []string{"backend/run.sh"}, nil, []string{"backend/run.sh"}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			runtime := &lifecycleTestRuntime{}
			srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
			runtime.store = store

			files := map[string]string{
				"manifest.json":    fmt.Sprintf(luaHostManifestFormat, test.capability),
				"index.js":         "x",
				"backend/main.lua": "-- script\n",
			}

			for _, file := range test.files {
				files[file] = "#!/bin/sh\n"
			}

			upload(t, srv, makeZip(t, files)).Body.Close()

			resp := postName(t, srv, "/api/mgmt/approve", "svc")

			defer resp.Body.Close()

			if resp.StatusCode != http.StatusOK {
				t.Fatalf("approve status = %d, want 200", resp.StatusCode)
			}

			for _, file := range test.marked {
				assertExecBits(t, filepath.Join(cfg.UserPluginsDir, "svc", file), true)
			}

			for _, file := range test.bare {
				assertExecBits(t, filepath.Join(cfg.UserPluginsDir, "svc", file), false)
			}
		})
	}
}

func TestApprovalFailsWhenDeclaredOwnFileIsMissing(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store := newLifecycleServer(t, runtime, nil)
	runtime.store = store

	upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":    fmt.Sprintf(luaHostManifestFormat, "exec:./run.sh"),
		"index.js":         "x",
		"backend/main.lua": "-- script\n",
	})).Body.Close()

	resp := postName(t, srv, "/api/mgmt/approve", "svc")

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("approve status = %d, want 400", resp.StatusCode)
	}

	var envelope struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}

	if err := json.NewDecoder(resp.Body).Decode(&envelope); err != nil {
		t.Fatal(err)
	}

	if envelope.Error.Code != httpx.CodeManifestInvalid {
		t.Errorf("error code = %q, want %q", envelope.Error.Code, httpx.CodeManifestInvalid)
	}

	// The message names the file the way the author declared it, and says it is an exec: file, not a command.
	if !strings.Contains(envelope.Error.Message, "exec: file") || !strings.Contains(envelope.Error.Message, "./run.sh") {
		t.Errorf("error message = %q, want it to name the exec: file ./run.sh", envelope.Error.Message)
	}

	if strings.Contains(envelope.Error.Message, "backend command") {
		t.Errorf("error message = %q, an exec: file is not a backend command", envelope.Error.Message)
	}

	record, ok := store.Get("svc")

	if !ok || record.Approval == state.ApprovalApproved {
		t.Fatalf("record after failed approval = %+v, exists=%t, want it still pending", record, ok)
	}
}

func assertExecBits(t *testing.T, path string, want bool) {
	t.Helper()

	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	if got := info.Mode().Perm()&0o111 != 0; got != want {
		t.Errorf("%s executable = %t, want %t (mode %v)", path, got, want, info.Mode().Perm())
	}
}
