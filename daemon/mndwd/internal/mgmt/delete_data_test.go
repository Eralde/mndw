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
