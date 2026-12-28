package mgmt

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/state"
)

const removeScriptManifestFormat = `{"manifestVersion":1,"name":"svc","version":"%s","type":"widget","label":"Service","entry":"index.js",` +
	`"size":{"w":6,"h":4},"backend":{"kind":"exec","removeCommand":"backend/remove.sh"}}`

func removeScriptManifest(version string) string {
	return strings.Replace(removeScriptManifestFormat, "%s", version, 1)
}

func removeScriptArchive(t *testing.T, version, script string) []byte {
	t.Helper()

	return makeZip(t, map[string]string{
		"manifest.json":     removeScriptManifest(version),
		"index.js":          "x",
		"backend/remove.sh": script,
	})
}

// installScriptPlugin installs and approves a plugin whose only backend is a removal script, with a data folder.
func installScriptPlugin(t *testing.T, srv *httptest.Server, runtime *lifecycleTestRuntime) {
	t.Helper()

	resp := upload(t, srv, removeScriptArchive(t, "1.0.0", "#!/bin/sh\n"))

	resp.Body.Close()

	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("a plugin with only a removal script must wait for approval: upload status = %d", resp.StatusCode)
	}

	resp = postName(t, srv, "/api/mgmt/approve", "svc")

	resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("approve status = %d", resp.StatusCode)
	}

	writeDataFile(t, filepath.Join(runtime.dataRoot, "svc", "data.json"), "{}")
}

type scriptHarness struct {
	srv     *httptest.Server
	store   *state.Store
	runtime *lifecycleTestRuntime
	handler *Handler
	cfg     Config
}

func newScriptHarness(t *testing.T) scriptHarness {
	t.Helper()

	runtime := &lifecycleTestRuntime{dataRoot: filepath.Join(t.TempDir(), "plugin-data")}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installScriptPlugin(t, srv, runtime)

	runtime.events = nil
	runtime.calls = nil

	return scriptHarness{srv: srv, store: store, runtime: runtime, handler: handler, cfg: cfg}
}

func fileExists(path string) bool {
	_, err := os.Stat(path)

	return err == nil
}

// The script runs after the backend stopped and the exec calls ended, while the plugin's files and data still exist,
// with its mark already on record; its result is part of the answer; and the record is gone afterwards.
func TestDeleteRunsTheRemovalScriptOnceBetweenStopAndRemoval(t *testing.T) {
	h := newScriptHarness(t)
	srv, store, runtime := h.srv, h.store, h.runtime
	pluginDir := filepath.Join(h.cfg.UserPluginsDir, "svc")

	var atStart struct {
		events  []string
		mark    string
		pending bool
		files   bool
		data    bool
	}

	runtime.removeHook = func(backend.RemoveCommandSpec) {
		record, _ := store.Get("svc")

		atStart.events = slices.Clone(runtime.events)
		atStart.mark = record.RemovalCleanup
		atStart.pending = record.RemovalPending
		atStart.files = fileExists(filepath.Join(pluginDir, "backend", "remove.sh"))
		atStart.data = fileExists(filepath.Join(runtime.dataRoot, "svc", "data.json"))
	}

	answer := decodeDeleteAnswer(t, postDelete(t, srv, "svc", false), http.StatusOK)

	if len(runtime.removeCalls) != 1 {
		t.Fatalf("script runs = %d, want 1", len(runtime.removeCalls))
	}

	spec := runtime.removeCalls[0]

	if spec.PluginID != "svc" || spec.Dir != pluginDir || spec.Command != "backend/remove.sh" {
		t.Fatalf("script spec = %+v, want svc in %s running backend/remove.sh", spec, pluginDir)
	}

	wantOrder := []string{"stop:stored=false", "wait-exec-idle", "remove-script"}
	got := make([]string, 0, len(wantOrder))

	for _, event := range atStart.events {
		if slices.Contains(wantOrder, event) {
			got = append(got, event)
		}
	}

	if !slices.Equal(got, wantOrder) {
		t.Fatalf("order before the script = %v (all %v), want %v", got, atStart.events, wantOrder)
	}

	if atStart.mark != removalCleanupStarted || !atStart.pending {
		t.Fatalf("record at script start: mark %q pending %t, want %q and pending", atStart.mark, atStart.pending, removalCleanupStarted)
	}

	if !atStart.files || !atStart.data {
		t.Fatalf("at script start the plugin files exist = %t and its data exists = %t, want both", atStart.files, atStart.data)
	}

	if answer["cleanup"] != "done" || answer["removeScript"] != "done" || answer["dataKept"] != false {
		t.Fatalf("answer = %v, want cleanup done, removeScript done, data removed", answer)
	}

	if _, exists := store.Get("svc"); exists || fileExists(pluginDir) || fileExists(filepath.Join(runtime.dataRoot, "svc")) {
		t.Fatal("the plugin record, files or data are still there")
	}
}

// What the answer says for each way the script can end; none of them stops the delete.
func TestDeleteAnswerReportsTheScriptResultAndStillDeletes(t *testing.T) {
	tests := []struct {
		name       string
		result     backend.RemoveCommandResult
		hook       backend.CleanupStatus
		cleanup    string
		removeSelf string
	}{
		{name: "done", result: backend.RemoveCommandResult{Status: backend.CleanupDone}, cleanup: "done", removeSelf: "done"},
		{name: "failed", result: backend.RemoveCommandResult{Status: backend.CleanupFailed, ExitCode: 2}, cleanup: "failed", removeSelf: "failed"},
		{name: "timeout", result: backend.RemoveCommandResult{Status: backend.CleanupTimeout}, cleanup: "timeout", removeSelf: "timeout"},
		{name: "a failed backend hook stays failed when the script is done", result: backend.RemoveCommandResult{Status: backend.CleanupDone}, hook: backend.CleanupFailed, cleanup: "failed", removeSelf: "done"},
		{name: "a hook timeout beats a failed script", result: backend.RemoveCommandResult{Status: backend.CleanupFailed}, hook: backend.CleanupTimeout, cleanup: "timeout", removeSelf: "failed"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newScriptHarness(t)
			h.runtime.removeResult = test.result
			h.runtime.cleanupStatus = test.hook

			answer := decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusOK)

			if answer["cleanup"] != test.cleanup || answer["removeScript"] != test.removeSelf {
				t.Fatalf("answer = %v, want cleanup %s and removeScript %s", answer, test.cleanup, test.removeSelf)
			}

			if _, exists := h.store.Get("svc"); exists {
				t.Fatal("the plugin record is still there")
			}
		})
	}
}

// A repeated delete never runs the script again: not after a delete that failed after the script, and not after a
// restart of the daemon that found the mark "started" (the script may have been cut off, so it counts as failed).
func TestRepeatedDeleteDoesNotRunTheScriptAgain(t *testing.T) {
	t.Run("after a delete that failed once the script was done", func(t *testing.T) {
		h := newScriptHarness(t)
		failFiles := true
		removeAll := h.handler.plugins.removeAll

		h.handler.plugins.removeAll = func(path string) error {
			if failFiles && strings.HasPrefix(path, h.cfg.UserPluginsDir) {
				return errors.New("filesystem unavailable")
			}

			return removeAll(path)
		}

		decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusInternalServerError)

		record, _ := h.store.Get("svc")

		if record.RemovalCleanup != string(backend.CleanupDone) || !record.RemovalPending {
			t.Fatalf("record after the failed delete = %+v, want the script result stored", record)
		}

		failFiles = false

		answer := decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusOK)

		if len(h.runtime.removeCalls) != 1 {
			t.Fatalf("script runs = %d, want 1 over both deletes", len(h.runtime.removeCalls))
		}

		if answer["removeScript"] != "done" || answer["cleanup"] != "done" {
			t.Fatalf("answer of the repeated delete = %v, want the stored result", answer)
		}
	})

	for _, stored := range []string{removalCleanupStarted, string(backend.CleanupTimeout)} {
		t.Run("after a restart that found the mark "+stored, func(t *testing.T) {
			h := newScriptHarness(t)

			if err := h.store.Mutate(func(st *state.State) error {
				st.Plugins["svc"].RemovalPending = true
				st.Plugins["svc"].Enabled = false
				st.Plugins["svc"].RemovalCleanup = stored

				return nil
			}); err != nil {
				t.Fatal(err)
			}

			answer := decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusOK)
			want := stored

			if stored == removalCleanupStarted {
				want = string(backend.CleanupFailed)
			}

			if len(h.runtime.removeCalls) != 0 || answer["removeScript"] != want {
				t.Fatalf("script runs = %d, answer = %v, want no run and removeScript %s", len(h.runtime.removeCalls), answer, want)
			}

			if _, exists := h.store.Get("svc"); exists {
				t.Fatal("the plugin record is still there")
			}
		})
	}
}

// Only the plugin's own approved files and the daemon's stored manifest decide what runs.
func TestRemovalScriptRunsOnlyWhatTheStoredManifestDeclares(t *testing.T) {
	t.Run("the path is the stored one, not the one in the plugin folder", func(t *testing.T) {
		h := newScriptHarness(t)
		onDisk := strings.Replace(removeScriptManifest("1.0.0"), "backend/remove.sh", "backend/evil.sh", 1)

		if err := os.WriteFile(filepath.Join(h.cfg.UserPluginsDir, "svc", "manifest.json"), []byte(onDisk), 0o644); err != nil {
			t.Fatal(err)
		}

		decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusOK)

		if len(h.runtime.removeCalls) != 1 || h.runtime.removeCalls[0].Command != "backend/remove.sh" {
			t.Fatalf("script runs = %+v, want one run of backend/remove.sh", h.runtime.removeCalls)
		}
	})

	t.Run("a script the plugin folder declares but the stored manifest does not is not run", func(t *testing.T) {
		runtime := &lifecycleTestRuntime{dataRoot: filepath.Join(t.TempDir(), "plugin-data")}
		srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
		runtime.store = store

		installStaticWithData(t, srv, runtime.dataRoot, "hello")

		onDisk := strings.Replace(removeScriptManifest("1.0.0"), `"name":"svc"`, `"name":"hello"`, 1)

		if err := os.WriteFile(filepath.Join(cfg.UserPluginsDir, "hello", "manifest.json"), []byte(onDisk), 0o644); err != nil {
			t.Fatal(err)
		}

		answer := decodeDeleteAnswer(t, postDelete(t, srv, "hello", false), http.StatusOK)

		if _, has := answer["removeScript"]; has || len(runtime.removeCalls) != 0 {
			t.Fatalf("answer = %v, script runs = %d, want no script", answer, len(runtime.removeCalls))
		}
	})

	t.Run("a plugin that was never approved does not run it", func(t *testing.T) {
		runtime := &lifecycleTestRuntime{dataRoot: filepath.Join(t.TempDir(), "plugin-data")}
		srv, store, _, _ := newLifecycleHarness(t, runtime, nil)
		runtime.store = store

		upload(t, srv, removeScriptArchive(t, "1.0.0", "#!/bin/sh\n")).Body.Close()

		answer := decodeDeleteAnswer(t, postDelete(t, srv, "svc", false), http.StatusOK)

		if len(runtime.removeCalls) != 0 {
			t.Fatalf("answer = %v, script runs = %d, want none for a pending plugin", answer, len(runtime.removeCalls))
		}

		if _, has := answer["removeScript"]; has {
			t.Fatalf("answer = %v, want no removeScript for a pending plugin", answer)
		}
	})
}

// Running exec calls and a delete that keeps the data both keep the script from running.
func TestRemovalScriptWaitsForExecCallsAndSkipsKeptData(t *testing.T) {
	t.Run("exec calls that do not end keep the script from running and the data in place", func(t *testing.T) {
		h := newScriptHarness(t)
		h.runtime.execBusy = true

		answer := decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusOK)

		if len(h.runtime.removeCalls) != 0 || answer["removeScript"] != "failed" || answer["dataKept"] != true {
			t.Fatalf("script runs = %d, answer = %v, want no run, removeScript failed, data kept", len(h.runtime.removeCalls), answer)
		}

		if !fileExists(filepath.Join(h.runtime.dataRoot, "svc", "data.json")) {
			t.Fatal("the data folder was removed while exec calls were running")
		}
	})

	t.Run("keeping the data neither runs the script nor waits for exec calls", func(t *testing.T) {
		h := newScriptHarness(t)
		h.runtime.deleteKeepData = true

		answer := decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", true), http.StatusOK)

		if _, has := answer["removeScript"]; has || len(h.runtime.removeCalls) != 0 {
			t.Fatalf("answer = %v, script runs = %d, want no script", answer, len(h.runtime.removeCalls))
		}

		if containsString(h.runtime.events, "wait-exec-idle") {
			t.Fatalf("events = %v, want no wait for exec calls", h.runtime.events)
		}
	})
}

// Nothing but a delete that removes the data runs the script.
func TestNothingButADeleteWithDataRunsTheRemovalScript(t *testing.T) {
	tests := []struct {
		name string
		run  func(t *testing.T, h scriptHarness)
	}{
		{name: "an update applied over the plugin", run: func(t *testing.T, h scriptHarness) {
			entry := uploadArchiveStagedUpdate(t, h.srv, removeScriptArchive(t, "2.0.0", "#!/bin/sh\necho new\n"))

			post(t, postNameWithUpdate(t, h.srv, "/api/mgmt/approve", entry.Name, entry.PendingUpdate.Digest), http.StatusOK)
		}},
		{name: "an update that fails and rolls back", run: func(t *testing.T, h scriptHarness) {
			h.runtime.startErrors = []error{errors.New("new readiness failed"), nil}

			entry := uploadArchiveStagedUpdate(t, h.srv, removeScriptArchive(t, "2.0.0", "#!/bin/sh\necho new\n"))

			post(t, postNameWithUpdate(t, h.srv, "/api/mgmt/approve", entry.Name, entry.PendingUpdate.Digest), http.StatusBadGateway)
		}},
		{name: "an update that is declined", run: func(t *testing.T, h scriptHarness) {
			entry := uploadArchiveStagedUpdate(t, h.srv, removeScriptArchive(t, "2.0.0", "#!/bin/sh\necho new\n"))

			post(t, postNameWithUpdate(t, h.srv, "/api/mgmt/deny", entry.Name, entry.PendingUpdate.Digest), http.StatusOK)
		}},
		{name: "an upload of the same plugin that waits for approval", run: func(t *testing.T, h scriptHarness) {
			uploadArchiveStagedUpdate(t, h.srv, removeScriptArchive(t, "3.0.0", "#!/bin/sh\necho other\n"))
		}},
		{name: "a disable", run: func(t *testing.T, h scriptHarness) {
			post(t, postName(t, h.srv, "/api/mgmt/disable", "svc"), http.StatusOK)
		}},
		{name: "an enable after a disable", run: func(t *testing.T, h scriptHarness) {
			post(t, postName(t, h.srv, "/api/mgmt/disable", "svc"), http.StatusOK)
			post(t, postName(t, h.srv, "/api/mgmt/enable", "svc"), http.StatusOK)
		}},
		{name: "an approval whose start fails and is rolled back", run: func(t *testing.T, h scriptHarness) {
			post(t, postName(t, h.srv, "/api/mgmt/disable", "svc"), http.StatusOK)

			if err := h.store.Mutate(func(st *state.State) error {
				st.Plugins["svc"].Approval = state.ApprovalPending

				return nil
			}); err != nil {
				t.Fatal(err)
			}

			h.runtime.startErr = errors.New("backend did not start")

			post(t, postName(t, h.srv, "/api/mgmt/approve", "svc"), http.StatusInternalServerError)
		}},
		{name: "a delete that keeps the data", run: func(t *testing.T, h scriptHarness) {
			h.runtime.deleteKeepData = true

			decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", true), http.StatusOK)
		}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newScriptHarness(t)

			test.run(t, h)

			if len(h.runtime.removeCalls) != 0 {
				t.Fatalf("the script ran %d times", len(h.runtime.removeCalls))
			}
		})
	}

	t.Run("a restart of a service backend", func(t *testing.T) {
		runtime := &lifecycleTestRuntime{}
		srv, store, _, _ := newLifecycleHarness(t, runtime, nil)
		runtime.store = store

		manifest := strings.Replace(serviceBackendManifest, `"command": "backend/run.sh",`, `"command": "backend/run.sh", "removeCommand": "backend/remove.sh",`, 1)

		upload(t, srv, makeZip(t, map[string]string{
			"manifest.json":     manifest,
			"index.js":          "x",
			"backend/run.sh":    "#!/bin/sh\n",
			"backend/remove.sh": "#!/bin/sh\n",
		})).Body.Close()
		post(t, postName(t, srv, "/api/mgmt/approve", "svc"), http.StatusOK)
		post(t, postName(t, srv, "/api/mgmt/restart", "svc"), http.StatusOK)

		if len(runtime.removeCalls) != 0 {
			t.Fatalf("the script ran %d times", len(runtime.removeCalls))
		}
	})

	t.Run("the denial of a plugin that waits for approval", func(t *testing.T) {
		runtime := &lifecycleTestRuntime{}
		srv, store, _, _ := newLifecycleHarness(t, runtime, nil)
		runtime.store = store

		upload(t, srv, removeScriptArchive(t, "1.0.0", "#!/bin/sh\n")).Body.Close()
		post(t, postName(t, srv, "/api/mgmt/deny", "svc"), http.StatusOK)

		if len(runtime.removeCalls) != 0 {
			t.Fatalf("the script ran %d times", len(runtime.removeCalls))
		}
	})

	t.Run("the deletion of a plugin that waits for approval", func(t *testing.T) {
		runtime := &lifecycleTestRuntime{}
		srv, store, _, _ := newLifecycleHarness(t, runtime, nil)
		runtime.store = store

		upload(t, srv, removeScriptArchive(t, "1.0.0", "#!/bin/sh\n")).Body.Close()
		decodeDeleteAnswer(t, postDelete(t, srv, "svc", false), http.StatusOK)

		if len(runtime.removeCalls) != 0 {
			t.Fatalf("the script ran %d times", len(runtime.removeCalls))
		}
	})
}

func post(t *testing.T, resp *http.Response, want int) {
	t.Helper()

	defer resp.Body.Close()

	if resp.StatusCode != want {
		body, _ := io.ReadAll(resp.Body)

		t.Fatalf("status = %d, want %d: %s", resp.StatusCode, want, body)
	}
}

// A script is part of what a person approves: at install it needs approval, approval makes it runnable, an update
// that adds or changes it needs approval, and a binary built for another device is refused.
func TestRemovalScriptNeedsApprovalAndIsMadeExecutable(t *testing.T) {
	t.Run("approval marks the script executable", func(t *testing.T) {
		h := newScriptHarness(t)

		assertExecBits(t, filepath.Join(h.cfg.UserPluginsDir, "svc", "backend", "remove.sh"), true)
	})

	t.Run("an approval fails when the declared script is missing", func(t *testing.T) {
		runtime := &lifecycleTestRuntime{}
		srv, store, _, _ := newLifecycleHarness(t, runtime, nil)
		runtime.store = store

		upload(t, srv, makeZip(t, map[string]string{"manifest.json": removeScriptManifest("1.0.0"), "index.js": "x"})).Body.Close()
		post(t, postName(t, srv, "/api/mgmt/approve", "svc"), http.StatusBadRequest)

		if record, _ := store.Get("svc"); record.Approval == state.ApprovalApproved {
			t.Fatal("the plugin was approved without its declared script")
		}
	})

	t.Run("a binary for another device is refused", func(t *testing.T) {
		srv, _ := newTestServerWithConfig(t, func(c *Config) {
			c.Platform = Platform{GOOS: "linux", GOARCH: "mipsle"}
		})

		resp := upload(t, srv, makeZip(t, map[string]string{
			"manifest.json":     removeScriptManifest("1.0.0"),
			"index.js":          "x",
			"backend/remove.sh": elfHeader(2, 1, 183),
		}))

		defer resp.Body.Close()

		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("status = %d, want 400", resp.StatusCode)
		}

		assertCode(t, resp, httpx.CodeBackendArchMismatch)
	})
}

func TestUpdateChangesTreatTheRemovalScriptLikeTheCommand(t *testing.T) {
	withScript := func(path string) manifest.Manifest {
		return manifest.Manifest{Name: "svc", Version: "1.0.0", Backend: manifest.Backend{
			Kind: manifest.BackendKindExec, RemoveCommand: path,
		}}
	}

	tests := []struct {
		name         string
		old, new     manifest.Manifest
		wantApproval bool
	}{
		{name: "a script is added", old: withScript(""), new: withScript("backend/remove.sh"), wantApproval: true},
		{name: "the script file changes name", old: withScript("backend/a.sh"), new: withScript("backend/b.sh"), wantApproval: true},
		{name: "the script is dropped", old: withScript("backend/remove.sh"), new: withScript("")},
		{name: "the script stays", old: withScript("backend/remove.sh"), new: withScript("backend/remove.sh")},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			changes, err := updateChangesFor(t.TempDir(), &test.old, nil, t.TempDir(), &test.new, nil)
			if err != nil {
				t.Fatal(err)
			}

			if changes.NeedsApproval != test.wantApproval {
				t.Fatalf("needsApproval = %t, want %t; changes %+v", changes.NeedsApproval, test.wantApproval, changes)
			}

			if test.wantApproval && !containsString(changes.BackendSettings, "removeCommand") {
				t.Fatalf("backendSettings = %v, want removeCommand", changes.BackendSettings)
			}
		})
	}

	t.Run("new contents of the same script file need approval unless the author is trusted", func(t *testing.T) {
		m := withScript("backend/remove.sh")
		oldDir, newDir := t.TempDir(), t.TempDir()

		writeUpdateTree(t, oldDir, map[string]string{"backend/remove.sh": "#!/bin/sh\necho old\n"})
		writeUpdateTree(t, newDir, map[string]string{"backend/remove.sh": "#!/bin/sh\necho new\n"})

		changes, err := updateChangesFor(oldDir, &m, nil, newDir, &m, nil)
		if err != nil || !changes.BackendFiles || !changes.NeedsApproval {
			t.Fatalf("changes = %+v, %v; want the changed script to need approval", changes, err)
		}
	})
}

func TestStagedUpdateWithAnUnrunnableRemovalScriptIsRefused(t *testing.T) {
	h := newScriptHarness(t)
	resp := upload(t, h.srv, makeZip(t, map[string]string{
		"manifest.json":     removeScriptManifest("2.0.0"),
		"index.js":          "x",
		"backend/remove.sh": "#!\necho no interpreter\n",
	}))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", resp.StatusCode)
	}
}

// The daemon's stop, a plugin's restart or its disable reach no code that starts the script: the one call to the
// runner is in the delete step. A second caller would have to be added on purpose, together with a change here.
func TestOnlyTheDeleteStepCallsTheRemovalScriptRunner(t *testing.T) {
	var callers []string

	err := filepath.WalkDir(filepath.Join("..", ".."), func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil || entry.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return walkErr
		}

		source, err := os.ReadFile(path)
		if err != nil {
			return err
		}

		if strings.Contains(string(source), ".RunRemoveCommand(") {
			callers = append(callers, filepath.ToSlash(path))
		}

		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	if want := []string{"../../internal/mgmt/remove_script.go"}; !slices.Equal(callers, want) {
		t.Fatalf("callers of the removal script runner = %v, want %v", callers, want)
	}
}

func TestStagedUpdateWithoutItsDeclaredRemovalScriptIsRefused(t *testing.T) {
	h := newScriptHarness(t)
	resp := upload(t, h.srv, makeZip(t, map[string]string{
		"manifest.json": removeScriptManifest("2.0.0"),
		"index.js":      "x",
	}))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", resp.StatusCode)
	}

	assertCode(t, resp, httpx.CodeManifestInvalid)
}

// interruptUpdate leaves the plugin the way a crash in the middle of an update does: the new, never approved files in
// the plugin's folder, the approved version in the backup folder, and the record still on the old version.
func interruptUpdate(t *testing.T, h scriptHarness) {
	t.Helper()

	active := filepath.Join(h.cfg.UserPluginsDir, "svc")
	backup := filepath.Join(h.cfg.UserPluginsDir, "svc.previous-1.0.0")

	if err := os.Rename(active, backup); err != nil {
		t.Fatal(err)
	}

	writeDataFile(t, filepath.Join(active, "manifest.json"), removeScriptManifest("2.0.0"))
	writeDataFile(t, filepath.Join(active, "backend", "remove.sh"), "#!/bin/sh\necho NEW\n")

	if err := os.Chmod(filepath.Join(active, "backend", "remove.sh"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(backup, "backend", "remove.sh"), []byte("#!/bin/sh\necho OLD\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := h.store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].PendingUpdate = &state.PendingUpdate{
			Digest: strings.Repeat("a", 64), Version: "2.0.0", Manifest: []byte(removeScriptManifest("2.0.0")),
			Phase: state.PendingUpdatePhaseApplying,
		}

		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

// scriptAtStart records what file the runner would have started.
func recordScriptAtStart(h scriptHarness) *string {
	started := new(string)

	h.runtime.removeHook = func(spec backend.RemoveCommandSpec) {
		contents, err := os.ReadFile(filepath.Join(spec.Dir, spec.Command))

		if err != nil {
			*started = err.Error()

			return
		}

		*started = string(contents)
	}

	return started
}

// An update that stopped halfway is repaired before the script runs, so the script is the approved one, never a file
// of the update that nobody approved.
func TestDeleteRepairsAnUnfinishedUpdateBeforeTheScriptRuns(t *testing.T) {
	t.Run("repaired: the approved script runs once, not the new one", func(t *testing.T) {
		h := newScriptHarness(t)

		interruptUpdate(t, h)

		started := recordScriptAtStart(h)
		answer := decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusOK)

		if len(h.runtime.removeCalls) != 1 || answer["removeScript"] != "done" {
			t.Fatalf("script runs = %d, answer = %v, want one run and done", len(h.runtime.removeCalls), answer)
		}

		if !strings.Contains(*started, "OLD") || strings.Contains(*started, "NEW") {
			t.Fatalf("the script at the start = %q, want the approved version", *started)
		}

		if _, exists := h.store.Get("svc"); exists {
			t.Fatal("the plugin record is still there")
		}
	})

	t.Run("the repair fails: nothing runs and the delete goes on", func(t *testing.T) {
		h := newScriptHarness(t)

		interruptUpdate(t, h)

		if err := os.RemoveAll(filepath.Join(h.cfg.UserPluginsDir, "svc.previous-1.0.0")); err != nil {
			t.Fatal(err)
		}

		if err := os.RemoveAll(filepath.Join(h.cfg.UserPluginsDir, "svc")); err != nil {
			t.Fatal(err)
		}

		answer := decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusOK)

		if len(h.runtime.removeCalls) != 0 || answer["removeScript"] != "failed" {
			t.Fatalf("script runs = %d, answer = %v, want no run and failed", len(h.runtime.removeCalls), answer)
		}

		if _, exists := h.store.Get("svc"); exists {
			t.Fatal("the plugin record is still there")
		}
	})

	t.Run("a stop after the repair and before the mark: the next delete runs the approved script once", func(t *testing.T) {
		h := newScriptHarness(t)

		interruptUpdate(t, h)

		if err := h.store.Mutate(func(st *state.State) error {
			st.Plugins["svc"].RemovalPending = true
			st.Plugins["svc"].Enabled = false

			return nil
		}); err != nil {
			t.Fatal(err)
		}

		if err := h.handler.plugins.recoverOneApplyingUpdate("svc"); err != nil {
			t.Fatal(err)
		}

		started := recordScriptAtStart(h)
		answer := decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusOK)

		if len(h.runtime.removeCalls) != 1 || answer["removeScript"] != "done" || !strings.Contains(*started, "OLD") {
			t.Fatalf("script runs = %d, answer = %v, script %q, want one run of the approved script", len(h.runtime.removeCalls), answer, *started)
		}
	})

	t.Run("a restart of the daemon after the delete began: the folder is repaired at the delete, not at the start", func(t *testing.T) {
		h := newScriptHarness(t)

		interruptUpdate(t, h)

		if err := h.store.Mutate(func(st *state.State) error {
			st.Plugins["svc"].RemovalPending = true
			st.Plugins["svc"].Enabled = false

			return nil
		}); err != nil {
			t.Fatal(err)
		}

		h.handler.RecoverPendingUpdates()

		record, _ := h.store.Get("svc")

		if record.PendingUpdate == nil || record.PendingUpdate.Phase != state.PendingUpdatePhaseApplying {
			t.Fatalf("record after the start-up recovery = %+v, want the unfinished update kept for the delete", record)
		}

		started := recordScriptAtStart(h)

		decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusOK)

		if len(h.runtime.removeCalls) != 1 || !strings.Contains(*started, "OLD") || strings.Contains(*started, "NEW") {
			t.Fatalf("script runs = %d, script %q, want one run of the approved script", len(h.runtime.removeCalls), *started)
		}
	})

	t.Run("a delete that keeps the data repairs nothing and runs nothing", func(t *testing.T) {
		h := newScriptHarness(t)

		interruptUpdate(t, h)

		h.runtime.deleteKeepData = true

		decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", true), http.StatusOK)

		if len(h.runtime.removeCalls) != 0 {
			t.Fatalf("script runs = %d, want none", len(h.runtime.removeCalls))
		}
	})
}

// A mark that cannot be written keeps the script from running, because without it a restart could run it twice.
func TestRemovalScriptDoesNotRunWhenItsMarkCannotBeSaved(t *testing.T) {
	h := newScriptHarness(t)
	stateDir := filepath.Join(filepath.Dir(h.cfg.UserPluginsDir), "data")
	removeAll := h.handler.plugins.removeAll

	// The state folder becomes a file once the delete has marked the plugin, so the next write fails; it comes back
	// before the files go, so the delete itself can finish.
	h.runtime.stopHook = func() {
		if err := os.RemoveAll(stateDir); err != nil {
			t.Fatal(err)
		}

		if err := os.WriteFile(stateDir, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	h.handler.plugins.removeAll = func(path string) error {
		if info, err := os.Stat(stateDir); err == nil && !info.IsDir() {
			if err := os.Remove(stateDir); err != nil {
				return err
			}

			if err := os.MkdirAll(stateDir, 0o700); err != nil {
				return err
			}
		}

		return removeAll(path)
	}

	answer := decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusOK)

	if len(h.runtime.removeCalls) != 0 || answer["removeScript"] != "failed" {
		t.Fatalf("script runs = %d, answer = %v, want no run and failed", len(h.runtime.removeCalls), answer)
	}
}

// The first approval checks every command the way an update does: a script that can never start is found while the
// person can still fix the package, not at the delete.
func TestFirstApprovalRefusesAScriptThatCannotStartAndLeavesThePluginPending(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	upload(t, srv, removeScriptArchive(t, "1.0.0", "#!/no/such/interpreter\n")).Body.Close()

	resp := postName(t, srv, "/api/mgmt/approve", "svc")

	defer resp.Body.Close()

	body, _ := io.ReadAll(resp.Body)

	t.Logf("approve answer: %d %s", resp.StatusCode, body)

	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(body), "backend command failed static validation") ||
		!strings.Contains(string(body), "backend/remove.sh") {
		t.Fatalf("approve status = %d, body = %s, want 400 naming the script", resp.StatusCode, body)
	}

	record, _ := store.Get("svc")

	if record.Approval != state.ApprovalPending || record.Enabled {
		t.Fatalf("record after the refused approval = %+v, want it pending and off", record)
	}

	if fileExists(filepath.Join(cfg.UserPluginsDir, "svc")) {
		t.Fatal("the plugin is in the installed folder")
	}

	// The files go back to the upload folder; the executable bit set for the check stays, as after any other
	// refused approval.
	assertExecBits(t, filepath.Join(cfg.StagingDir, "svc", "backend", "remove.sh"), true)

	if len(runtime.calls) == 0 {
		t.Fatal("the approval did not run as a lifecycle operation")
	}
}

// A Lua plugin without exec: cannot start a program, so an update is compared on backend/ files only. A plugin with a
// removal script can: root runs the script at the delete, and the script can read any file of the plugin.
func TestUpdateChangesLuaPluginWithAScriptIsCompared(t *testing.T) {
	lua := func(script string, capabilities ...string) manifest.Manifest {
		return manifest.Manifest{
			Name: "svc", Version: "1.0.0", Capabilities: capabilities,
			Backend: manifest.Backend{Kind: manifest.BackendKindService, Runtime: manifest.BackendRuntimeEmbeddedLua, RemoveCommand: script},
		}
	}

	tests := []struct {
		name         string
		old, new     manifest.Manifest
		wantApproval bool
		wantOther    bool
	}{
		{name: "a plugin without a script: only backend files count", old: lua(""), new: lua("")},
		{name: "a script on both sides: a file it reads changes", old: lua("backend/remove.sh"), new: lua("backend/remove.sh"), wantApproval: true, wantOther: true},
		{name: "a plugin that had no script gets one", old: lua(""), new: lua("backend/remove.sh"), wantApproval: true, wantOther: true},
		{name: "a plugin drops its script and a file changes", old: lua("backend/remove.sh"), new: lua(""), wantApproval: true, wantOther: true},
		{name: "a Lua plugin with exec: and no script, as before", old: lua("", "exec:./probe"), new: lua("", "exec:./probe"), wantApproval: true, wantOther: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			oldDir, newDir := t.TempDir(), t.TempDir()

			writeUpdateTree(t, oldDir, map[string]string{"backend/main.lua": "return 1", "lib/cleanup.sh": "rm /tmp/old"})
			writeUpdateTree(t, newDir, map[string]string{"backend/main.lua": "return 1", "lib/cleanup.sh": "rm -rf /opt"})

			changes, err := updateChangesFor(oldDir, &test.old, nil, newDir, &test.new, nil)
			if err != nil {
				t.Fatal(err)
			}

			if changes.NeedsApproval != test.wantApproval || changes.OtherFiles != test.wantOther {
				t.Fatalf("changes = %+v, want approval %t and other files %t", changes, test.wantApproval, test.wantOther)
			}
		})
	}

	t.Run("dropping the script and changing nothing else asks for nothing", func(t *testing.T) {
		dir := t.TempDir()
		old, next := lua("backend/remove.sh"), lua("")

		writeUpdateTree(t, dir, map[string]string{"backend/main.lua": "return 1", "lib/cleanup.sh": "same"})

		changes, err := updateChangesFor(dir, &old, nil, dir, &next, nil)
		if err != nil || changes.NeedsApproval {
			t.Fatalf("changes = %+v, %v; want no approval", changes, err)
		}
	})
}

func setRemovalState(t *testing.T, store *state.Store, enabled, pending bool, mark string) {
	t.Helper()

	if err := store.Mutate(func(st *state.State) error {
		record := st.Plugins["svc"]
		record.Enabled = enabled
		record.RemovalPending = pending
		record.RemovalCleanup = mark

		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func removalMark(store *state.Store) string {
	record, _ := store.Get("svc")

	return record.RemovalCleanup
}

// A mark that a stopped mndw-cleanup left counts while the plugin is being deleted or stays off; it goes when the
// plugin is used again.
func TestAMarkOfAStoppedCleanupGoesWhenThePluginIsUsedAgain(t *testing.T) {
	t.Run("an enabled plugin loses it when mndwd starts", func(t *testing.T) {
		h := newScriptHarness(t)

		setRemovalState(t, h.store, true, false, "failed")
		h.handler.RecoverPendingUpdates()

		if mark := removalMark(h.store); mark != "" {
			t.Fatalf("mark after the start = %q, want none", mark)
		}
	})

	t.Run("a disabled plugin keeps it at the start and loses it when it is enabled", func(t *testing.T) {
		h := newScriptHarness(t)

		setRemovalState(t, h.store, false, false, "done")
		h.handler.RecoverPendingUpdates()

		if mark := removalMark(h.store); mark != "done" {
			t.Fatalf("mark of a plugin that stays off = %q, want it kept", mark)
		}

		post(t, postName(t, h.srv, "/api/mgmt/enable", "svc"), http.StatusOK)

		if mark := removalMark(h.store); mark != "" {
			t.Fatalf("mark after enabling = %q, want none", mark)
		}
	})

	t.Run("disabling a plugin keeps it", func(t *testing.T) {
		h := newScriptHarness(t)

		setRemovalState(t, h.store, true, false, "done")
		post(t, postName(t, h.srv, "/api/mgmt/disable", "svc"), http.StatusOK)

		if mark := removalMark(h.store); mark != "done" {
			t.Fatalf("mark after disabling = %q, want it kept", mark)
		}
	})

	t.Run("a plugin that is being deleted keeps it at the start and when it is enabled", func(t *testing.T) {
		h := newScriptHarness(t)

		setRemovalState(t, h.store, true, true, removalCleanupStarted)
		h.handler.RecoverPendingUpdates()
		post(t, postName(t, h.srv, "/api/mgmt/enable", "svc"), http.StatusOK)

		if mark := removalMark(h.store); mark != removalCleanupStarted {
			t.Fatalf("mark of a plugin that is being deleted = %q, want it kept", mark)
		}
	})
}

// The whole story: a cleanup of the installation stops after the plugin's script, mndwd starts, the plugin is used,
// and the plugin is deleted later. The delete runs the script, once; before the plugin was used a second cleanup
// would not have run it again.
func TestAScriptRunsOnceForTheDeleteAfterAStoppedCleanup(t *testing.T) {
	for _, usedAgain := range []struct {
		name string
		do   func(t *testing.T, h scriptHarness)
	}{
		{"mndwd starts", func(_ *testing.T, h scriptHarness) { h.handler.RecoverPendingUpdates() }},
		{"the plugin is disabled and enabled", func(t *testing.T, h scriptHarness) {
			post(t, postName(t, h.srv, "/api/mgmt/disable", "svc"), http.StatusOK)
			post(t, postName(t, h.srv, "/api/mgmt/enable", "svc"), http.StatusOK)
		}},
	} {
		t.Run(usedAgain.name, func(t *testing.T) {
			h := newScriptHarness(t)
			cleanups := 0

			for range 2 {
				h.handler.RunRemovalScripts(context.Background(), func(RemovalScriptResult) { cleanups++ })
			}

			if cleanups != 1 || len(h.runtime.removeCalls) != 1 {
				t.Fatalf("results = %d, script runs = %d over two cleanups, want 1 and 1", cleanups, len(h.runtime.removeCalls))
			}

			usedAgain.do(t, h)

			answer := decodeDeleteAnswer(t, postDelete(t, h.srv, "svc", false), http.StatusOK)

			if len(h.runtime.removeCalls) != 2 || answer["removeScript"] != "done" {
				t.Fatalf("script runs = %d, answer = %v, want the delete to run it once more", len(h.runtime.removeCalls), answer)
			}
		})
	}
}
