package mgmt

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"mndwd/internal/backend"
	"mndwd/internal/pluginstorage"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// dataHarness builds a lifecycle harness whose runtime knows a plugin-data root, like the daemon's
// <data>/plugin-data layout.
func dataHarness(t *testing.T) (*httptest.Server, *state.Store, *Handler, Config, string) {
	t.Helper()

	runtime := &lifecycleTestRuntime{dataRoot: filepath.Join(t.TempDir(), "plugin-data")}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	return srv, store, handler, cfg, runtime.dataRoot
}

// installStaticWithData installs a backend-less plugin named name and plants its data folder.
func installStaticWithData(t *testing.T, srv *httptest.Server, dataRoot, name string) {
	t.Helper()

	manifestJSON := strings.Replace(noBackendManifest, `"name":"hello"`, `"name":"`+name+`"`, 1)
	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": manifestJSON,
		"index.js":      "x",
	}))

	resp.Body.Close()

	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("setup upload status = %d", resp.StatusCode)
	}

	writeDataFile(t, filepath.Join(dataRoot, name, "secret.json"), `{"key":"value"}`)
}

func writeDataFile(t *testing.T, path, contents string) {
	t.Helper()

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatalf("create data dir %s: %v", filepath.Dir(path), err)
	}

	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatalf("write data file %s: %v", path, err)
	}
}

func postDelete(t *testing.T, srv *httptest.Server, name string, keepData bool) *http.Response {
	t.Helper()

	body := map[string]any{"name": name}

	if keepData {
		body["keepData"] = true
	}

	encoded, err := json.Marshal(body)

	if err != nil {
		t.Fatal(err)
	}

	resp, err := http.Post(srv.URL+"/api/mgmt/delete", "application/json", bytes.NewReader(encoded))

	if err != nil {
		t.Fatalf("POST /api/mgmt/delete: %v", err)
	}

	return resp
}

func decodeDeleteAnswer(t *testing.T, resp *http.Response, wantStatus int) map[string]any {
	t.Helper()

	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)

	if err != nil {
		t.Fatal(err)
	}

	if resp.StatusCode != wantStatus {
		t.Fatalf("delete status = %d, want %d: %s", resp.StatusCode, wantStatus, body)
	}

	var answer map[string]any

	if err := json.Unmarshal(body, &answer); err != nil {
		t.Fatalf("decode delete answer %s: %v", body, err)
	}

	return answer
}

// Deleting removes the data folder unless the request keeps it; a failed or blocked removal still deletes the
// plugin, reports dataKept, and is logged; a symlinked entry is unlinked, never followed.
func TestDeletePluginDataFolder(t *testing.T) {
	removeErr := errors.New("data folder busy")

	tests := []struct {
		name         string
		keepData     bool
		removeFails  bool
		execBusy     bool
		symlinked    bool
		wantKept     bool
		wantDataLeft bool
		wantLog      string
	}{
		{name: "default removes the folder"},
		{name: "keepData leaves the folder", keepData: true, wantKept: true, wantDataLeft: true},
		{name: "a failed removal is reported", removeFails: true, wantKept: true, wantDataLeft: true, wantLog: "data folder busy"},
		{name: "running exec calls keep the folder", execBusy: true, wantKept: true, wantDataLeft: true, wantLog: "exec calls are still running"},
		{name: "a symlinked entry is unlinked, not followed", symlinked: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			runtime := &lifecycleTestRuntime{dataRoot: filepath.Join(t.TempDir(), "plugin-data"), execBusy: tc.execBusy}
			srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
			runtime.store = store

			var logs bytes.Buffer
			handler.plugins.logger = slog.New(slog.NewTextHandler(&logs, nil))

			dataDir := filepath.Join(runtime.dataRoot, "hello")

			if tc.removeFails {
				handler.plugins.removeAll = func(path string) error {
					if path == dataDir {
						return removeErr
					}

					return os.RemoveAll(path)
				}
			}

			installStaticWithData(t, srv, runtime.dataRoot, "hello")

			outside := t.TempDir()

			if tc.symlinked {
				writeDataFile(t, filepath.Join(outside, "kept.txt"), "outside")

				if err := os.RemoveAll(dataDir); err != nil {
					t.Fatal(err)
				}

				if err := os.Symlink(outside, dataDir); err != nil {
					t.Fatal(err)
				}
			}

			answer := decodeDeleteAnswer(t, postDelete(t, srv, "hello", tc.keepData), http.StatusOK)

			if answer["ok"] != true || answer["dataKept"] != tc.wantKept {
				t.Fatalf("delete answer = %v, want ok with dataKept=%t", answer, tc.wantKept)
			}

			if _, exists := store.Get("hello"); exists {
				t.Fatal("plugin record remains after delete")
			}

			if _, err := os.Stat(filepath.Join(cfg.UserPluginsDir, "hello")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("plugin files remain after delete: %v", err)
			}

			_, err := os.Lstat(dataDir)

			if tc.wantDataLeft != (err == nil) {
				t.Fatalf("data folder present = %t, want %t (%v)", err == nil, tc.wantDataLeft, err)
			}

			if tc.symlinked {
				if contents, err := os.ReadFile(filepath.Join(outside, "kept.txt")); err != nil || string(contents) != "outside" {
					t.Fatalf("symlink target changed: %q, %v", contents, err)
				}
			}

			if tc.wantLog != "" && (!strings.Contains(logs.String(), "level=WARN") || !strings.Contains(logs.String(), tc.wantLog)) {
				t.Fatalf("data removal failure not logged (want %q): %q", tc.wantLog, logs.String())
			}
		})
	}
}

// The data is removed after the plugin files: a delete whose file removal fails leaves the data in place.
func TestDeleteWithFailedFileRemovalKeepsPluginData(t *testing.T) {
	srv, store, handler, cfg, dataRoot := dataHarness(t)

	handler.plugins.removeAll = func(path string) error {
		if path == filepath.Join(cfg.UserPluginsDir, "svc") {
			return errors.New("removal failed")
		}

		return os.RemoveAll(path)
	}

	installApprovedService(t, srv)
	writeDataFile(t, filepath.Join(dataRoot, "svc", "secret.json"), `{"key":"value"}`)

	failed := postDelete(t, srv, "svc", false)

	failed.Body.Close()

	if failed.StatusCode != http.StatusInternalServerError {
		t.Fatalf("failed delete status = %d, want 500", failed.StatusCode)
	}

	if record, ok := store.Get("svc"); !ok || !record.RemovalPending {
		t.Fatalf("record after failed delete = %+v, exists=%t, want removal pending", record, ok)
	}

	if contents, err := os.ReadFile(filepath.Join(dataRoot, "svc", "secret.json")); err != nil || string(contents) != `{"key":"value"}` {
		t.Fatalf("plugin data after failed file removal = %q, %v", contents, err)
	}
}

func TestDeletePluginSharedDataHonorsKeepData(t *testing.T) {
	for _, test := range []struct {
		name     string
		keepData bool
		wantLeft bool
	}{
		{name: "delete with data removes shared file and backup"},
		{name: "keep data retains shared file and backup", keepData: true, wantLeft: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			sharedDir := filepath.Join(t.TempDir(), "plugin-storage")
			shared, err := pluginstorage.Open(sharedDir, func(name string) bool { return name == "hello" }, discardLogger())
			if err != nil {
				t.Fatal(err)
			}

			if _, err := shared.Patch("hello", "", []pluginstorage.Operation{{Key: "setting", Value: "value"}}); err != nil {
				t.Fatal(err)
			}

			backupPath := filepath.Join(sharedDir, "hello.json.bak")

			if err := os.WriteFile(backupPath, []byte("old backup"), 0o600); err != nil {
				t.Fatal(err)
			}

			runtime := &lifecycleTestRuntime{dataRoot: filepath.Join(t.TempDir(), "plugin-data")}
			srv, stateStore, _, _ := newLifecycleHarnessWith(t, runtime, nil, func(cfg *Config) {
				cfg.PluginStorage = shared
			})
			runtime.store = stateStore

			installStaticWithData(t, srv, runtime.dataRoot, "hello")

			answer := decodeDeleteAnswer(t, postDelete(t, srv, "hello", test.keepData), http.StatusOK)

			if answer["dataKept"] != test.wantLeft {
				t.Fatalf("dataKept = %v, want %t", answer["dataKept"], test.wantLeft)
			}

			_, fileErr := os.Stat(filepath.Join(sharedDir, "hello.json"))
			_, backupErr := os.Stat(backupPath)

			if test.wantLeft {
				if fileErr != nil || backupErr != nil {
					t.Fatalf("shared file/backup missing after keep: %v, %v", fileErr, backupErr)
				}

				_, entries, getErr := shared.Get("hello")

				if getErr != nil || entries["setting"] != "value" {
					t.Fatalf("shared data after keep = %v, %v", entries, getErr)
				}

				return
			}

			if !errors.Is(fileErr, os.ErrNotExist) || !errors.Is(backupErr, os.ErrNotExist) {
				t.Fatalf("shared file/backup remain after delete: %v, %v", fileErr, backupErr)
			}
		})
	}
}

func TestDeleteReportsSharedDataRemovalFailure(t *testing.T) {
	removeErr := errors.New("shared data cannot be removed")
	shared := &pluginStorageRemovalStub{err: removeErr}
	runtime := &lifecycleTestRuntime{dataRoot: filepath.Join(t.TempDir(), "plugin-data")}
	srv, stateStore, _, _ := newLifecycleHarnessWith(t, runtime, nil, func(cfg *Config) {
		cfg.PluginStorage = shared
	})
	runtime.store = stateStore

	installStaticWithData(t, srv, runtime.dataRoot, "hello")

	answer := decodeDeleteAnswer(t, postDelete(t, srv, "hello", false), http.StatusOK)

	if answer["dataKept"] != true || shared.name != "hello" {
		t.Fatalf("delete answer = %v, removed plugin = %q", answer, shared.name)
	}
}

type pluginStorageRemovalStub struct {
	name string
	err  error
}

func (s *pluginStorageRemovalStub) Remove(name string) error {
	s.name = name

	return s.err
}

func TestDeleteContinuesAfterBackendCleanupFailureOrTimeout(t *testing.T) {
	for _, test := range []struct {
		name   string
		status backend.CleanupStatus
	}{
		{name: "failed", status: backend.CleanupFailed},
		{name: "timeout", status: backend.CleanupTimeout},
	} {
		t.Run(test.name, func(t *testing.T) {
			runtime := &lifecycleTestRuntime{
				dataRoot:      filepath.Join(t.TempDir(), "plugin-data"),
				status:        backend.RuntimeStatus{State: backend.StateReady},
				cleanupStatus: test.status,
				cleanupErr:    errors.New("cleanup did not finish"),
			}
			srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
			runtime.store = store
			var logs bytes.Buffer
			handler.plugins.logger = slog.New(slog.NewTextHandler(&logs, nil))

			installApprovedService(t, srv)
			writeDataFile(t, filepath.Join(runtime.dataRoot, "svc", "secret.json"), `{"key":"value"}`)

			answer := decodeDeleteAnswer(t, postDelete(t, srv, "svc", false), http.StatusOK)

			if answer["cleanup"] != string(test.status) {
				t.Fatalf("cleanup answer = %v, want %q", answer["cleanup"], test.status)
			}

			if _, exists := store.Get("svc"); exists {
				t.Fatal("plugin record remains after cleanup failure")
			}

			if _, err := os.Stat(filepath.Join(cfg.UserPluginsDir, "svc")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("plugin files remain after cleanup failure: %v", err)
			}

			if _, err := os.Stat(filepath.Join(runtime.dataRoot, "svc")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("plugin data remains after cleanup failure: %v", err)
			}

			if !strings.Contains(logs.String(), "plugin cleanup did not finish cleanly") || !strings.Contains(logs.String(), string(test.status)) {
				t.Fatalf("cleanup result was not logged: %q", logs.String())
			}
		})
	}
}

func TestDeleteReportsCleanupFromBackendState(t *testing.T) {
	for _, test := range []struct {
		name     string
		plugin   string
		backend  bool
		keepData bool
		active   bool
		want     backend.CleanupStatus
	}{
		{name: "no backend", plugin: "hello", want: backend.CleanupNone},
		{name: "backend not running", plugin: "svc", backend: true, want: backend.CleanupNotRun},
		{name: "active backend completed", plugin: "svc", backend: true, active: true, want: backend.CleanupDone},
		{name: "data kept", plugin: "svc", backend: true, active: true, keepData: true, want: backend.CleanupKept},
		{name: "no backend, data kept", plugin: "hello", keepData: true, want: backend.CleanupNone},
		{name: "backend not running, data kept", plugin: "svc", backend: true, keepData: true, want: backend.CleanupNotRun},
	} {
		t.Run(test.name, func(t *testing.T) {
			runtime := &lifecycleTestRuntime{}

			if test.active {
				runtime.status = backend.RuntimeStatus{State: backend.StateReady}
			}

			srv, store, _, _ := newLifecycleHarness(t, runtime, nil)
			runtime.store = store

			if test.backend {
				installApprovedService(t, srv)
			} else {
				installStaticWithData(t, srv, filepath.Join(t.TempDir(), "plugin-data"), test.plugin)
			}

			answer := decodeDeleteAnswer(t, postDelete(t, srv, test.plugin, test.keepData), http.StatusOK)

			if answer["cleanup"] != string(test.want) {
				t.Fatalf("cleanup answer = %v, want %q", answer["cleanup"], test.want)
			}

			if runtime.deleteKeepData != test.keepData {
				t.Fatalf("lifecycle keepData = %t, want %t", runtime.deleteKeepData, test.keepData)
			}
		})
	}
}

func TestDeleteContinuesWhenStoredManifestCannotBeRead(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, _ := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].Manifest = []byte("[]")

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	var logs bytes.Buffer
	handler.plugins.logger = slog.New(slog.NewTextHandler(&logs, nil))
	answer := decodeDeleteAnswer(t, postDelete(t, srv, "svc", false), http.StatusOK)

	if answer["cleanup"] != string(backend.CleanupNotRun) {
		t.Fatalf("cleanup for an unreadable inactive manifest = %v, want not-run", answer["cleanup"])
	}

	if _, exists := store.Get("svc"); exists {
		t.Fatal("plugin record survived delete with an unreadable manifest")
	}

	if !strings.Contains(logs.String(), "stored plugin manifest could not be read during delete") {
		t.Fatalf("manifest parse warning missing: %q", logs.String())
	}
}

func TestDeleteReconcilesRCIOnceAfterReleasingItsRemovalGrants(t *testing.T) {
	controller := &capabilityTestController{available: true}
	runtime := &lifecycleTestRuntime{status: backend.RuntimeStatus{State: backend.StateReady}}
	srv, store, handler, _ := newLifecycleHarness(t, runtime, controller)
	runtime.store = store
	source := handler.plugins.pluginSource.(*registry.Registry)

	installApprovedService(t, srv)

	controller.changes = 0
	heldDuringCleanup := false
	heldAtReconcile := true
	runtime.stopHook = func() {
		_, heldDuringCleanup = source.PersistentRCIGrantsForRemoval("svc")
	}
	controller.onChanged = func() {
		_, heldAtReconcile = source.PersistentRCIGrantsForRemoval("svc")
	}

	decodeDeleteAnswer(t, postDelete(t, srv, "svc", false), http.StatusOK)

	if !heldDuringCleanup {
		t.Fatal("the plugin's RCI access was not retained while its backend cleaned up")
	}

	if controller.changes != 1 {
		t.Fatalf("RCI reconciles after delete = %d, want 1", controller.changes)
	}

	if heldAtReconcile {
		t.Fatal("the RCI reconcile ran before the delete released its retained access")
	}
}
