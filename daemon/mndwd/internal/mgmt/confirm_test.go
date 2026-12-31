package mgmt

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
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
	"mndwd/internal/opkg"
	"mndwd/internal/pluginrepo"
	"mndwd/internal/state"
)

// installRecorder records the packages a plugin approval asks for; the rest of the package manager is the stub.
type installRecorder struct {
	opkg.Manager
	installs [][]string
}

func (r *installRecorder) Install(_ context.Context, packages []string) error {
	r.installs = append(r.installs, packages)

	return nil
}

type confirmHarness struct {
	srv       *httptest.Server
	store     *state.Store
	handler   *Handler
	cfg       Config
	runtime   *lifecycleTestRuntime
	packages  *installRecorder
	publisher *failingManagementEventPublisher
	root      string
}

// newConfirmHarness starts a daemon on the folders under root. A second call with the same root is a restart: the
// state is read from its file again and the recovery that runs at startup runs again.
func newConfirmHarness(t *testing.T, root string) *confirmHarness {
	t.Helper()

	return newConfirmHarnessWith(t, root, nil)
}

// approveFailingRuntime fails the run of an approval with an error the supervisor makes up, as a stopped supervisor
// does, and lets every other operation through.
type approveFailingRuntime struct {
	*lifecycleTestRuntime
	err error
}

func (r approveFailingRuntime) ExecuteLifecycle(
	name string,
	op backend.Operation,
	intent backend.Intent,
	work func(context.Context, backend.LifecycleControl) error,
) error {
	if intent == backend.IntentRun {
		return r.err
	}

	return r.lifecycleTestRuntime.ExecuteLifecycle(name, op, intent, work)
}

func newConfirmHarnessWith(t *testing.T, root string, approveError error) *confirmHarness {
	t.Helper()

	runtime := &lifecycleTestRuntime{}
	packages := &installRecorder{Manager: opkg.NewStub(discardLogger())}
	publisher := &failingManagementEventPublisher{}
	cfg := Config{
		StagingDir:     filepath.Join(root, "staging"),
		UserPluginsDir: filepath.Join(root, "user-plugins"),
		MaxUploadBytes: 10 << 20,
		Runtime:        runtime,
		OpkgManager:    packages,
		EventPublisher: publisher,
		Logger:         discardLogger(),
	}

	if approveError != nil {
		cfg.Runtime = approveFailingRuntime{lifecycleTestRuntime: runtime, err: approveError}
	}

	store, err := state.Open(filepath.Join(root, "data", "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	runtime.store = store
	cfg.Store = store

	withPluginRegistry(&cfg, store, filepath.Join(root, "builtin"))

	handler := New(cfg)

	handler.RecoverPendingUpdates()

	mux := http.NewServeMux()

	handler.Register(mux)

	srv := httptest.NewServer(mux)

	t.Cleanup(srv.Close)

	return &confirmHarness{
		srv: srv, store: store, handler: handler, cfg: cfg, runtime: runtime, packages: packages, publisher: publisher,
		root: root,
	}
}

func noBackendArchive(t *testing.T, version, index string) []byte {
	t.Helper()

	return makeZip(t, map[string]string{
		"manifest.json": strings.Replace(noBackendManifest, `"1.0.0"`, `"`+version+`"`, 1),
		"index.js":      index,
	})
}

func readTestFile(t *testing.T, path string) string {
	t.Helper()

	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}

	return string(contents)
}

func assertMissing(t *testing.T, path string) {
	t.Helper()

	if _, err := os.Stat(path); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("%s exists (stat error: %v)", path, err)
	}
}

// assertNotServed says that the plugin's files are not served and its backend is not reachable: the front door lets a
// plugin's files out only for a plugin that is approved and enabled.
func (h *confirmHarness) assertNotServed(t *testing.T, name string) {
	t.Helper()

	plugin, found := h.cfg.PluginSource.Resolve(name)

	if found && plugin.BackendServable() == nil {
		t.Fatalf("%s is servable: approval=%s enabled=%t", name, plugin.Approval, plugin.Enabled)
	}
}

func (h *confirmHarness) assertServed(t *testing.T, name string) {
	t.Helper()

	plugin, found := h.cfg.PluginSource.Resolve(name)

	if !found || plugin.BackendServable() != nil {
		t.Fatalf("%s is not servable: found=%t", name, found)
	}
}

func (h *confirmHarness) lastAudit(t *testing.T) state.AuditEntry {
	t.Helper()

	audit := h.store.Snapshot().Audit

	if len(audit) == 0 {
		t.Fatal("audit is empty")
	}

	return audit[len(audit)-1]
}

// The answer to an upload is read from the folder the files are in. The dialog that opens next shows the stylesheet
// flag and the SDK version warning from it, so a folder without the files would show a plugin without them.
func TestUploadAnswerIsReadFromTheFolderOfTheStagedFiles(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())
	response := upload(t, h.srv, makeZip(t, map[string]string{
		"manifest.json":  noBackendManifest,
		"index.js":       "x",
		"index.css":      "body{}",
		"mndw.lock.json": `{"lockVersion":1,"sdkVersion":"1.4.0","sharedDependencies":{"rxjs":"7.8.2"}}`,
	}))

	defer closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", response.StatusCode)
	}

	var entry ListEntry

	if err := json.NewDecoder(response.Body).Decode(&entry); err != nil {
		t.Fatalf("decode upload entry: %v", err)
	}

	if entry.Stylesheet == nil || !*entry.Stylesheet {
		t.Fatalf("upload entry stylesheet = %v, want true", entry.Stylesheet)
	}

	if entry.Lock == nil || entry.Lock.SDKVersion != "1.4.0" {
		t.Fatalf("upload entry lock = %+v, want the SDK version of the staged lock file", entry.Lock)
	}
}

func TestUploadWithoutBackendWaitsForConfirmation(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())
	archive := noBackendArchive(t, "1.0.0", "first")
	response := upload(t, h.srv, archive)

	defer closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", response.StatusCode)
	}

	var entry ListEntry

	if err := json.NewDecoder(response.Body).Decode(&entry); err != nil {
		t.Fatalf("decode upload entry: %v", err)
	}

	if entry.Approval != state.ApprovalPending || entry.Enabled {
		t.Fatalf("upload entry = approval %s, enabled %t; want pending and not enabled", entry.Approval, entry.Enabled)
	}

	record, exists := h.store.Get("hello")

	if !exists || record.Approval != state.ApprovalPending || record.Enabled || record.ActiveVersion != "" || record.ActiveVersionDir != "" {
		t.Fatalf("stored record = %+v, exists=%t; want pending, not enabled, no active version", record, exists)
	}

	digest := sha256.Sum256(archive)
	wantDigest := hex.EncodeToString(digest[:])

	if entry.InstallDigest != wantDigest || record.InstallDigest != wantDigest {
		t.Fatalf("install digests = response %q, record %q; want %q", entry.InstallDigest, record.InstallDigest, wantDigest)
	}

	if got := readTestFile(t, filepath.Join(installStagePath(h.cfg.StagingDir, record), "index.js")); got != "first" {
		t.Fatalf("staged file = %q, want first", got)
	}

	assertMissing(t, filepath.Join(h.cfg.UserPluginsDir, "hello"))
	h.assertNotServed(t, "hello")

	wantCall := lifecycleTestCall{name: "hello", op: backend.OpInstalling, intent: backend.IntentStop}

	if !reflect.DeepEqual(h.runtime.calls, []lifecycleTestCall{wantCall}) || len(h.runtime.startVersions) != 0 {
		t.Fatalf("lifecycle calls = %+v, starts = %v; want one stopped install and no start", h.runtime.calls, h.runtime.startVersions)
	}

	if len(h.publisher.calls) != 0 {
		t.Fatalf("an upload that waits for the confirmation published %v", h.publisher.calls)
	}

	if audit := h.lastAudit(t); audit.Action != "upload" || audit.Detail != "no backend — awaiting approval" {
		t.Fatalf("audit = %+v, want upload / no backend — awaiting approval", audit)
	}

	pending, found := findEntry(pendingEntries(t, h.srv), "hello")

	if !found || pending.Runtime != nil {
		t.Fatalf("pending list entry = %+v, found=%t; want pending without a backend status", pending, found)
	}
}

func TestFirstInstallApprovalAndDenialRequireTheExactDigest(t *testing.T) {
	for _, path := range []string{"/api/mgmt/approve", "/api/mgmt/deny"} {
		for _, decision := range []string{"missing", "different"} {
			t.Run(strings.TrimPrefix(path, "/api/mgmt/")+"/"+decision, func(t *testing.T) {
				h := newConfirmHarness(t, t.TempDir())

				uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

				before, _ := h.store.Get("hello")
				stagedPath := confirmStagePath(t, h)
				auditCount := len(h.store.Snapshot().Audit)
				h.runtime.calls = nil

				request := map[string]string{"name": "hello"}

				if decision == "different" {
					request["install"] = strings.Repeat("f", 64)
				}

				response := postRequestBody(t, h.srv, path, request)

				defer closeTestBody(t, response.Body)

				if response.StatusCode != http.StatusConflict {
					t.Fatalf("%s status = %d, want 409", decision, response.StatusCode)
				}

				assertCode(t, response, httpx.CodeConflict)

				after, _ := h.store.Get("hello")

				if !reflect.DeepEqual(before, after) || len(h.store.Snapshot().Audit) != auditCount {
					t.Fatalf("plugin changed after stale %s: before=%+v after=%+v", decision, before, after)
				}

				if got := readTestFile(t, filepath.Join(stagedPath, "index.js")); got != "first" || len(h.runtime.calls) != 0 {
					t.Fatalf("staging/runtime after stale %s = %q / %+v", decision, got, h.runtime.calls)
				}
			})
		}
	}
}

func TestFirstInstallDecisionRejectsMixedAndUnrelatedDigests(t *testing.T) {
	for _, path := range []string{"/api/mgmt/approve", "/api/mgmt/deny"} {
		t.Run(strings.TrimPrefix(path, "/api/mgmt/")+"/mixed", func(t *testing.T) {
			h := newConfirmHarness(t, t.TempDir())

			uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

			record, _ := h.store.Get("hello")

			response := postRequestBody(t, h.srv, path, map[string]string{
				"name": "hello", "install": record.InstallDigest, "update": strings.Repeat("e", 64),
			})

			defer closeTestBody(t, response.Body)

			if response.StatusCode != http.StatusConflict {
				t.Fatalf("combined install/update status = %d, want 409", response.StatusCode)
			}

			assertCode(t, response, httpx.CodeConflict)

			if current, _ := h.store.Get("hello"); !reflect.DeepEqual(record, current) {
				t.Fatalf("record changed after combined decision: before=%+v after=%+v", record, current)
			}
		})

		t.Run(strings.TrimPrefix(path, "/api/mgmt/")+"/approved", func(t *testing.T) {
			h := newConfirmHarness(t, t.TempDir())
			archive := noBackendArchive(t, "1.0.0", "first")

			uploadPending(t, h.srv, archive, "hello")

			pending, _ := h.store.Get("hello")

			approveName(t, h.srv, "hello")

			approved, _ := h.store.Get("hello")

			response := postRequestBody(t, h.srv, path, map[string]string{
				"name": "hello", "install": archiveDigest(archive),
			})

			defer closeTestBody(t, response.Body)

			if response.StatusCode != http.StatusConflict {
				t.Fatalf("decision with an approved plugin status = %d, want 409", response.StatusCode)
			}

			assertCode(t, response, httpx.CodeConflict)

			if current, _ := h.store.Get("hello"); !reflect.DeepEqual(approved, current) || pending.InstallDigest == "" {
				t.Fatalf("approved record changed or had no original digest: pending=%+v approved=%+v current=%+v", pending, approved, current)
			}
		})
	}
}

func TestFirstInstallDenyCanRetryAfterFileRemovalFails(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

	stagedPath := confirmStagePath(t, h)
	removeAll := h.handler.plugins.removeAll
	removeAttempts := 0
	h.handler.plugins.removeAll = func(path string) error {
		if path == stagedPath {
			removeAttempts++

			if removeAttempts == 1 {
				return errors.New("staged files are busy")
			}
		}

		return removeAll(path)
	}

	first := postName(t, h.srv, "/api/mgmt/deny", "hello")

	closeTestBody(t, first.Body)

	if first.StatusCode != http.StatusInternalServerError {
		t.Fatalf("first deny status = %d, want 500", first.StatusCode)
	}

	listed, found := findEntry(pendingEntries(t, h.srv), "hello")

	if !found || listed.InstallDigest == "" {
		t.Fatalf("removal-pending list entry = %+v, found=%t; want its install digest", listed, found)
	}

	second := postName(t, h.srv, "/api/mgmt/deny", "hello")

	closeTestBody(t, second.Body)

	if second.StatusCode != http.StatusOK {
		t.Fatalf("retry deny status = %d, want 200", second.StatusCode)
	}

	assertMissing(t, stagedPath)

	if _, exists := h.store.Get("hello"); exists {
		t.Fatal("successful retry left the pending plugin record")
	}
}

func TestFirstInstallFailureClearsPartialStage(t *testing.T) {
	for _, test := range []struct {
		name       string
		status     int
		failBefore func(*testing.T, *confirmHarness)
	}{
		{
			name:   "extraction",
			status: http.StatusBadRequest,
			failBefore: func(_ *testing.T, h *confirmHarness) {
				h.handler.plugins.extractZip = func(_ *zip.Reader, destination string) error {
					if err := os.MkdirAll(destination, 0o755); err != nil {
						return err
					}

					if err := os.WriteFile(filepath.Join(destination, "partial"), []byte("partial"), 0o644); err != nil {
						return err
					}

					return errors.New("injected extraction failure")
				}
			},
		},
		{
			name:   "state record",
			status: http.StatusInternalServerError,
			failBefore: func(t *testing.T, h *confirmHarness) {
				stateDir := filepath.Join(h.root, "data")

				if err := os.RemoveAll(stateDir); err != nil {
					t.Fatalf("remove state directory: %v", err)
				}

				if err := os.WriteFile(stateDir, []byte("block state persistence"), 0o600); err != nil {
					t.Fatalf("block state persistence: %v", err)
				}
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			h := newConfirmHarness(t, t.TempDir())

			test.failBefore(t, h)

			archive := noBackendArchive(t, "1.0.0", "first")
			stagedPath := filepath.Join(h.cfg.StagingDir, installStageName("hello", archiveDigest(archive)))

			response := upload(t, h.srv, archive)

			closeTestBody(t, response.Body)

			if response.StatusCode != test.status {
				t.Fatalf("upload status = %d, want %d", response.StatusCode, test.status)
			}

			assertMissing(t, stagedPath)

			if _, exists := h.store.Get("hello"); exists {
				t.Fatal("failed first upload left a plugin record")
			}
		})
	}
}

func TestFirstUploadClearsOnlyUnownedPluginFilesAndStages(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())
	activePath := filepath.Join(h.cfg.UserPluginsDir, "hello")
	legacyStage := filepath.Join(h.cfg.StagingDir, "hello")
	orphanStage := filepath.Join(h.cfg.StagingDir, "hello.install-orphan")

	for path, contents := range map[string]string{
		filepath.Join(activePath, "index.js"):  "unowned active file",
		filepath.Join(legacyStage, "index.js"): "legacy orphan",
		filepath.Join(orphanStage, "index.js"): "digest orphan",
	} {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatalf("create orphan parent: %v", err)
		}

		if err := os.WriteFile(path, []byte(contents), 0o644); err != nil {
			t.Fatalf("write orphan: %v", err)
		}
	}

	archive := noBackendArchive(t, "1.0.0", "first")

	uploadPending(t, h.srv, archive, "hello")

	currentStage := filepath.Join(h.cfg.StagingDir, installStageName("hello", archiveDigest(archive)))

	assertMissing(t, activePath)
	assertMissing(t, legacyStage)
	assertMissing(t, orphanStage)

	if got := readTestFile(t, filepath.Join(currentStage, "index.js")); got != "first" {
		t.Fatalf("current staged file = %q, want first", got)
	}
}

func TestMalformedPendingInstallDigestCannotApproveButCanDeny(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

	currentStage := confirmStagePath(t, h)
	legacyStage := filepath.Join(h.cfg.StagingDir, "hello")

	if err := h.store.Mutate(func(st *state.State) error {
		st.Plugins["hello"].InstallDigest = "bad"

		return nil
	}); err != nil {
		t.Fatalf("seed malformed pending digest: %v", err)
	}

	if err := os.Rename(currentStage, legacyStage); err != nil {
		t.Fatalf("move stage to legacy path: %v", err)
	}

	listed, found := findEntry(pendingEntries(t, h.srv), "hello")

	if !found || listed.InstallDigest != "" {
		t.Fatalf("malformed digest list entry = %+v, found=%t; want omitted digest", listed, found)
	}

	approve := postName(t, h.srv, "/api/mgmt/approve", "hello")

	closeTestBody(t, approve.Body)

	if approve.StatusCode != http.StatusConflict {
		t.Fatalf("approve malformed digest status = %d, want 409", approve.StatusCode)
	}

	deny := postName(t, h.srv, "/api/mgmt/deny", "hello")

	closeTestBody(t, deny.Body)

	if deny.StatusCode != http.StatusOK {
		t.Fatalf("deny malformed digest status = %d, want 200", deny.StatusCode)
	}

	assertMissing(t, legacyStage)

	if _, exists := h.store.Get("hello"); exists {
		t.Fatal("denial left the malformed pending plugin record")
	}
}

func TestUpdateDigestIsRejectedWithoutPendingUpdate(t *testing.T) {
	for _, path := range []string{"/api/mgmt/approve", "/api/mgmt/deny"} {
		t.Run(strings.TrimPrefix(path, "/api/mgmt/"), func(t *testing.T) {
			h := newConfirmHarness(t, t.TempDir())

			uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

			before, _ := h.store.Get("hello")

			response := postRequestBody(t, h.srv, path, map[string]string{
				"name": "hello", "update": strings.Repeat("a", 64),
			})

			if response.StatusCode != http.StatusConflict {
				t.Fatalf("update decision status = %d, want 409", response.StatusCode)
			}

			assertCode(t, response, httpx.CodeConflict)
			closeTestBody(t, response.Body)

			if after, _ := h.store.Get("hello"); !reflect.DeepEqual(before, after) {
				t.Fatalf("record changed after an update without a pending update: before=%+v after=%+v", before, after)
			}
		})
	}
}

func TestFirstInstallDigestLockRejectsASecondUploadDuringApproval(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

	record, _ := h.store.Get("hello")
	stagedPath := installStagePath(h.cfg.StagingDir, record)

	if !h.handler.plugins.nameLocks.tryLock("hello") {
		t.Fatal("failed to hold the first-install name lock")
	}

	defer h.handler.plugins.nameLocks.unlock("hello")

	response := upload(t, h.srv, noBackendArchive(t, "2.0.0", "second"))

	defer closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusConflict {
		t.Fatalf("same-name upload status = %d, want 409", response.StatusCode)
	}

	assertCode(t, response, httpx.CodeBackendMaintenance)

	if current, _ := h.store.Get("hello"); !reflect.DeepEqual(record, current) {
		t.Fatalf("record changed during approval lock: before=%+v after=%+v", record, current)
	}

	if got := readTestFile(t, filepath.Join(stagedPath, "index.js")); got != "first" {
		t.Fatalf("staged file after refused upload = %q, want first", got)
	}
}

func TestUploadCannotReplaceAFirstInstallMarkedForRemoval(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

	if err := h.store.Mutate(func(st *state.State) error {
		st.Plugins["hello"].RemovalPending = true

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	before, _ := h.store.Get("hello")
	stagedPath := installStagePath(h.cfg.StagingDir, before)
	response := upload(t, h.srv, noBackendArchive(t, "2.0.0", "second"))

	defer closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusConflict {
		t.Fatalf("replacement upload status = %d, want 409", response.StatusCode)
	}

	assertCode(t, response, httpx.CodeConflict)

	if current, _ := h.store.Get("hello"); !reflect.DeepEqual(before, current) {
		t.Fatalf("record changed after refused replacement: before=%+v after=%+v", before, current)
	}

	if got := readTestFile(t, filepath.Join(stagedPath, "index.js")); got != "first" {
		t.Fatalf("staged file after refused replacement = %q, want first", got)
	}
}

func TestApproveRefusesFirstInstallMarkedForRemoval(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

	if err := h.store.Mutate(func(st *state.State) error {
		st.Plugins["hello"].RemovalPending = true

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	before, _ := h.store.Get("hello")
	response := postName(t, h.srv, "/api/mgmt/approve", "hello")

	if response.StatusCode != http.StatusConflict {
		t.Fatalf("approve removal-pending first install status = %d, want 409", response.StatusCode)
	}

	assertCode(t, response, httpx.CodeConflict)
	closeTestBody(t, response.Body)

	if after, _ := h.store.Get("hello"); !reflect.DeepEqual(before, after) {
		t.Fatalf("record changed after refused approval: before=%+v after=%+v", before, after)
	}
}

func TestFailedReplacementRestoresTheRecordAndItsStagingFiles(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadAndApprove(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

	if err := h.store.Mutate(func(st *state.State) error {
		st.Plugins["hello"].RemovalPending = true

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	before, _ := h.store.Get("hello")
	h.runtime.dropErr = errors.New("service record could not be dropped")
	response := upload(t, h.srv, noBackendArchive(t, "2.0.0", "second"))

	defer closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusInternalServerError {
		t.Fatalf("replacement upload status = %d, want 500", response.StatusCode)
	}

	after, _ := h.store.Get("hello")

	if !reflect.DeepEqual(before, after) {
		t.Fatalf("record after failed replacement: before=%+v after=%+v", before, after)
	}

	if got := readTestFile(t, filepath.Join(h.cfg.UserPluginsDir, "hello", "index.js")); got != "first" {
		t.Fatalf("active file after failed replacement = %q, want first", got)
	}

	if entries, err := os.ReadDir(h.cfg.StagingDir); err != nil || len(entries) != 0 {
		t.Fatalf("staging after failed replacement = %v, %v; want empty", entries, err)
	}
}

func TestFailedRecordRestoreKeepsTheNewDigestStageAcrossRestart(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadAndApprove(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

	if err := h.store.Mutate(func(st *state.State) error {
		st.Plugins["hello"].RemovalPending = true

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	statePath := filepath.Join(h.root, "data", "state.json")
	stateDir := filepath.Dir(statePath)
	var stateAfterNewRecord []byte
	var hookErr error
	h.runtime.dropErr = errors.New("service record could not be dropped")
	h.runtime.dropHook = func() {
		stateAfterNewRecord, hookErr = os.ReadFile(statePath)

		if hookErr != nil {
			return
		}

		hookErr = os.RemoveAll(stateDir)

		if hookErr != nil {
			return
		}

		hookErr = os.WriteFile(stateDir, []byte("block state persistence"), 0o600)
	}

	archive := noBackendArchive(t, "2.0.0", "second")
	newStage := filepath.Join(h.cfg.StagingDir, installStageName("hello", archiveDigest(archive)))
	response := upload(t, h.srv, archive)

	closeTestBody(t, response.Body)

	if hookErr != nil {
		t.Fatalf("inject failed state rollback: %v", hookErr)
	}

	if response.StatusCode != http.StatusInternalServerError {
		t.Fatalf("replacement upload status = %d, want 500", response.StatusCode)
	}

	current, exists := h.store.Get("hello")

	if !exists || current.Version != "2.0.0" || current.InstallDigest != archiveDigest(archive) {
		t.Fatalf("record after failed rollback = %+v, exists=%t; want new pending record", current, exists)
	}

	assertMissing(t, filepath.Join(h.cfg.UserPluginsDir, "hello"))

	if got := readTestFile(t, filepath.Join(newStage, "index.js")); got != "second" {
		t.Fatalf("stage after failed rollback = %q, want second", got)
	}

	if err := os.Remove(stateDir); err != nil {
		t.Fatalf("remove state blocker: %v", err)
	}

	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		t.Fatalf("restore state directory: %v", err)
	}

	if err := os.WriteFile(statePath, stateAfterNewRecord, 0o600); err != nil {
		t.Fatalf("restore state file: %v", err)
	}

	restarted := newConfirmHarness(t, h.root)

	if got := readTestFile(t, filepath.Join(confirmStagePath(t, restarted), "index.js")); got != "second" {
		t.Fatalf("stage after restart = %q, want second", got)
	}

	approveName(t, restarted.srv, "hello")

	if got := readTestFile(t, filepath.Join(h.cfg.UserPluginsDir, "hello", "index.js")); got != "second" {
		t.Fatalf("approved file after restart = %q, want second", got)
	}
}

func TestLegacyPendingFirstInstallStillUsesItsNameStagingDirectory(t *testing.T) {
	for _, path := range []string{"/api/mgmt/approve", "/api/mgmt/deny"} {
		t.Run(strings.TrimPrefix(path, "/api/mgmt/"), func(t *testing.T) {
			h := newConfirmHarness(t, t.TempDir())

			if err := h.store.Mutate(func(st *state.State) error {
				st.Plugins["hello"] = &state.Plugin{
					Name: "hello", Source: state.SourceUpload, Type: "widget", Version: "1.0.0", Label: "Hello",
					Approval: state.ApprovalPending, Manifest: json.RawMessage(noBackendManifest),
				}

				return nil
			}); err != nil {
				t.Fatal(err)
			}

			if err := os.MkdirAll(filepath.Join(h.cfg.StagingDir, "hello"), 0o755); err != nil {
				t.Fatal(err)
			}

			if err := os.WriteFile(filepath.Join(h.cfg.StagingDir, "hello", "index.js"), []byte("legacy"), 0o644); err != nil {
				t.Fatal(err)
			}

			response := postRequestBody(t, h.srv, path, map[string]string{"name": "hello"})

			defer closeTestBody(t, response.Body)

			if response.StatusCode != http.StatusOK {
				t.Fatalf("legacy decision status = %d, want 200", response.StatusCode)
			}
		})
	}
}

func TestDeleteRemovesDigestStagedFirstInstall(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

	stagedPath := confirmStagePath(t, h)

	response := postName(t, h.srv, "/api/mgmt/delete", "hello")

	defer closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusOK {
		t.Fatalf("delete pending first install status = %d, want 200", response.StatusCode)
	}

	assertMissing(t, stagedPath)

	if _, exists := h.store.Get("hello"); exists {
		t.Fatal("delete left the first-install record")
	}
}

func TestApprovingAPluginWithoutBackendOnlyMovesItsFiles(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

	stagedPath := confirmStagePath(t, h)

	h.runtime.calls = nil
	h.runtime.events = nil

	resp := postName(t, h.srv, "/api/mgmt/approve", "hello")

	defer closeTestBody(t, resp.Body)

	var entry ListEntry

	if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&entry) != nil {
		t.Fatalf("approve status = %d, want 200 with an entry", resp.StatusCode)
	}

	if entry.Approval != state.ApprovalApproved || !entry.Enabled {
		t.Fatalf("approve entry = approval %s, enabled %t", entry.Approval, entry.Enabled)
	}

	record, _ := h.store.Get("hello")

	if record.Approval != state.ApprovalApproved || !record.Enabled || record.ActiveVersion != "1.0.0" ||
		record.ActiveVersionDir != filepath.Join(h.cfg.UserPluginsDir, "hello") {
		t.Fatalf("record after approval = %+v", record)
	}

	if got := readTestFile(t, filepath.Join(h.cfg.UserPluginsDir, "hello", "index.js")); got != "first" {
		t.Fatalf("installed file = %q, want first", got)
	}

	assertMissing(t, stagedPath)
	h.assertServed(t, "hello")

	if len(h.packages.installs) != 0 || len(h.runtime.startVersions) != 0 {
		t.Fatalf("packages installed = %v, backend starts = %v; want none for a plugin without a backend", h.packages.installs, h.runtime.startVersions)
	}

	for _, event := range h.runtime.events {
		if strings.HasPrefix(event, "start") {
			t.Fatalf("approval started a backend: %v", h.runtime.events)
		}
	}

	if !reflect.DeepEqual(h.publisher.calls, []string{"plugin.installed", "plugin.approved"}) {
		t.Fatalf("published events = %v, want plugin.installed then plugin.approved", h.publisher.calls)
	}

	if audit := h.lastAudit(t); audit.Action != "approve" || audit.Detail != "plugin approved" {
		t.Fatalf("audit = %+v, want approve / plugin approved", audit)
	}

	again := postName(t, h.srv, "/api/mgmt/approve", "hello")

	defer closeTestBody(t, again.Body)

	if again.StatusCode != http.StatusConflict {
		t.Fatalf("second approve status = %d, want 409", again.StatusCode)
	}
}

func TestApprovalOfABackendPluginKeepsItsOwnAuditText(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadPending(t, h.srv, makeZip(t, map[string]string{
		"manifest.json":  backendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	}), "svc")
	approveName(t, h.srv, "svc")

	if audit := h.lastAudit(t); audit.Action != "approve" || audit.Detail != "backend approved and activated" {
		t.Fatalf("audit = %+v, want approve / backend approved and activated", audit)
	}

	if len(h.packages.installs) != 1 || !reflect.DeepEqual(h.packages.installs[0], []string{"curl"}) {
		t.Fatalf("packages installed = %v, want curl", h.packages.installs)
	}
}

func TestFailedApprovalNamesWhatItWas(t *testing.T) {
	cases := []struct {
		name    string
		archive func(t *testing.T) []byte
		plugin  string
		want    string
	}{
		{
			name:    "without a backend",
			archive: func(t *testing.T) []byte { return noBackendArchive(t, "1.0.0", "first") },
			plugin:  "hello",
			want:    "plugin activation failed",
		},
		{
			name: "with a backend",
			archive: func(t *testing.T) []byte {
				return makeZip(t, map[string]string{
					"manifest.json":  backendManifest,
					"index.js":       "x",
					"backend/run.sh": "#!/bin/sh\n",
				})
			},
			plugin: "svc",
			want:   "backend activation failed",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newConfirmHarnessWith(t, t.TempDir(), errors.New("supervisor stopped"))

			uploadPending(t, h.srv, tc.archive(t), tc.plugin)

			resp := postName(t, h.srv, "/api/mgmt/approve", tc.plugin)

			defer closeTestBody(t, resp.Body)

			var body struct {
				Error struct {
					Message string `json:"message"`
				} `json:"error"`
			}

			if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
				t.Fatalf("decode answer: %v", err)
			}

			if resp.StatusCode != http.StatusBadGateway || body.Error.Message != tc.want {
				t.Fatalf("approve answer = %d %q, want 502 %q", resp.StatusCode, body.Error.Message, tc.want)
			}

			record, _ := h.store.Get(tc.plugin)

			if record.Approval != state.ApprovalPending || record.Enabled {
				t.Fatalf("record after a failed approval = %+v, want pending and not enabled", record)
			}
		})
	}
}

func TestApprovalThatCannotMoveTheFilesLeavesThePluginPending(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

	if err := os.RemoveAll(confirmStagePath(t, h)); err != nil {
		t.Fatal(err)
	}

	resp := postName(t, h.srv, "/api/mgmt/approve", "hello")

	defer closeTestBody(t, resp.Body)

	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("approve without files status = %d, want 500", resp.StatusCode)
	}

	record, _ := h.store.Get("hello")

	if record.Approval != state.ApprovalPending || record.Enabled {
		t.Fatalf("record after a failed approval = %+v, want pending and not enabled", record)
	}

	h.assertNotServed(t, "hello")

	// A plugin whose files are gone can still be turned down, and nothing stays behind.
	deny := postName(t, h.srv, "/api/mgmt/deny", "hello")

	closeTestBody(t, deny.Body)

	if deny.StatusCode != http.StatusOK {
		t.Fatalf("deny without files status = %d, want 200", deny.StatusCode)
	}

	if _, exists := h.store.Get("hello"); exists {
		t.Fatal("record stays after a deny")
	}
}

func TestDenyingAPluginWithoutBackendLeavesNothingBehind(t *testing.T) {
	root := t.TempDir()
	h := newConfirmHarness(t, root)

	uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

	h.runtime.calls = nil
	h.runtime.events = nil
	h.publisher.calls = nil

	resp := postName(t, h.srv, "/api/mgmt/deny", "hello")

	closeTestBody(t, resp.Body)

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("deny status = %d, want 200", resp.StatusCode)
	}

	if _, exists := h.store.Get("hello"); exists {
		t.Fatal("the record of a denied plugin stays")
	}

	snapshot := h.store.Snapshot()

	if _, granted := snapshot.CapabilityGrants["hello"]; granted || len(snapshot.Plugins) != 0 {
		t.Fatalf("state after a deny: plugins=%v grants=%v", snapshot.Plugins, snapshot.CapabilityGrants)
	}

	assertMissing(t, filepath.Join(h.cfg.UserPluginsDir, "hello"))
	assertMissing(t, filepath.Join(root, "plugin-data", "hello"))

	if entries, err := os.ReadDir(h.cfg.StagingDir); err != nil || len(entries) != 0 {
		t.Fatalf("staging after a deny = %v, %v; want empty", entries, err)
	}

	if len(h.runtime.startVersions) != 0 || len(h.publisher.calls) != 0 || len(h.packages.installs) != 0 {
		t.Fatalf("a deny started %v, published %v, installed %v", h.runtime.startVersions, h.publisher.calls, h.packages.installs)
	}

	if audit := h.lastAudit(t); audit.Action != "deny" || audit.Detail != "upload denied by operator" {
		t.Fatalf("audit = %+v, want deny / upload denied by operator", audit)
	}

	// The name is free again.
	uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "again"), "hello")
}

func TestPendingPluginWithoutBackendSurvivesARestart(t *testing.T) {
	root := t.TempDir()
	first := newConfirmHarness(t, root)

	uploadPending(t, first.srv, noBackendArchive(t, "1.0.0", "first"), "hello")
	first.srv.Close()

	second := newConfirmHarness(t, root)

	record, exists := second.store.Get("hello")

	if !exists || record.Approval != state.ApprovalPending || record.Enabled {
		t.Fatalf("record after a restart = %+v, exists=%t; want still pending", record, exists)
	}

	if got := readTestFile(t, filepath.Join(confirmStagePath(t, second), "index.js")); got != "first" {
		t.Fatalf("staged file after a restart = %q, want first", got)
	}

	second.assertNotServed(t, "hello")

	if _, found := findEntry(pendingEntries(t, second.srv), "hello"); !found {
		t.Fatal("the plugin is not in the pending list after a restart")
	}

	approveName(t, second.srv, "hello")
	second.assertServed(t, "hello")
	second.srv.Close()

	third := newConfirmHarness(t, root)

	approved, _ := third.store.Get("hello")

	if approved.Approval != state.ApprovalApproved || !approved.Enabled {
		t.Fatalf("record after the second restart = %+v, want approved and enabled", approved)
	}

	third.assertServed(t, "hello")
}

func TestPendingPluginWithoutBackendCanBeDeniedAfterARestart(t *testing.T) {
	root := t.TempDir()
	first := newConfirmHarness(t, root)

	uploadPending(t, first.srv, noBackendArchive(t, "1.0.0", "first"), "hello")
	first.srv.Close()

	second := newConfirmHarness(t, root)
	resp := postName(t, second.srv, "/api/mgmt/deny", "hello")

	closeTestBody(t, resp.Body)

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("deny after a restart status = %d, want 200", resp.StatusCode)
	}

	if entries, err := os.ReadDir(second.cfg.StagingDir); err != nil || len(entries) != 0 {
		t.Fatalf("staging after a deny = %v, %v; want empty", entries, err)
	}

	if _, exists := second.store.Get("hello"); exists {
		t.Fatal("the record stays after a deny")
	}
}

// seedInstalledWithoutBackend writes what an mndwd from before the confirmation left behind for a plugin without a
// backend: an approved and enabled record, and the files in the plugin folder.
func seedInstalledWithoutBackend(t *testing.T, root string) {
	t.Helper()

	dir := filepath.Join(root, "user-plugins", "hello")

	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte("older"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(noBackendManifest), 0o644); err != nil {
		t.Fatal(err)
	}

	store, err := state.Open(filepath.Join(root, "data", "state.json"))
	if err != nil {
		t.Fatal(err)
	}

	err = store.Mutate(func(st *state.State) error {
		st.Plugins["hello"] = &state.Plugin{
			Name: "hello", Source: state.SourceUpload, Type: "widget", Version: "1.0.0", Label: "Hello",
			Approval: state.ApprovalApproved, Enabled: true, Manifest: json.RawMessage(noBackendManifest),
			InstalledAt: time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC), InstalledVersion: "1.0.0",
			ActiveVersion: "1.0.0", ActiveVersionDir: dir,
		}

		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestPluginsInstalledWithoutBackendBeforeTheConfirmationStayApprovedAndEnabled(t *testing.T) {
	root := t.TempDir()

	seedInstalledWithoutBackend(t, root)

	before, err := os.ReadFile(filepath.Join(root, "data", "state.json"))
	if err != nil {
		t.Fatal(err)
	}

	h := newConfirmHarness(t, root)

	record, exists := h.store.Get("hello")

	if !exists || record.Approval != state.ApprovalApproved || !record.Enabled {
		t.Fatalf("record after the upgrade = %+v, exists=%t; want approved and enabled", record, exists)
	}

	entry, found := findEntry(listPlugins(t, h.srv, "/api/mgmt/list"), "hello")

	if !found || entry.Approval != state.ApprovalApproved || !entry.Enabled {
		t.Fatalf("list entry after the upgrade = %+v, found=%t", entry, found)
	}

	if pending := pendingEntries(t, h.srv); len(pending) != 0 {
		t.Fatalf("pending after the upgrade = %+v, want none", pending)
	}

	h.assertServed(t, "hello")

	if got := readTestFile(t, filepath.Join(h.cfg.UserPluginsDir, "hello", "index.js")); got != "older" {
		t.Fatalf("installed file after the upgrade = %q, want older", got)
	}

	after, err := os.ReadFile(filepath.Join(root, "data", "state.json"))
	if err != nil {
		t.Fatal(err)
	}

	var decodedBefore, decodedAfter state.State

	if json.Unmarshal(before, &decodedBefore) != nil || json.Unmarshal(after, &decodedAfter) != nil ||
		!reflect.DeepEqual(decodedBefore.Plugins["hello"], decodedAfter.Plugins["hello"]) {
		t.Fatalf("the record changed at startup:\nbefore %s\nafter  %s", before, after)
	}
}

func TestSecondUploadOfAPendingNameIsRefusedAndKeepsTheFirst(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadPending(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")

	auditCount := len(h.store.Snapshot().Audit)
	resp := upload(t, h.srv, noBackendArchive(t, "2.0.0", "second"))

	defer closeTestBody(t, resp.Body)

	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("second upload status = %d, want 409", resp.StatusCode)
	}

	assertCode(t, resp, httpx.CodeConflict)

	record, _ := h.store.Get("hello")

	if record.Version != "1.0.0" || record.Approval != state.ApprovalPending {
		t.Fatalf("record after the second upload = %+v, want the first, still pending", record)
	}

	if got := readTestFile(t, filepath.Join(confirmStagePath(t, h), "index.js")); got != "first" {
		t.Fatalf("staged file = %q, want the first upload", got)
	}

	if len(h.store.Snapshot().Audit) != auditCount {
		t.Fatalf("a refused upload wrote to the audit: %+v", h.store.Snapshot().Audit[auditCount:])
	}
}

func TestInstallWhileThePluginIsRefusedChangesNothingAndDeleteMakesRoom(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadAndApprove(t, h.srv, noBackendArchive(t, "1.0.0", "first"), "hello")
	refuseStoredManifest(t, h.store, "hello", "1.0.0", "Hello")

	before, _ := h.store.Get("hello")
	resp := upload(t, h.srv, noBackendArchive(t, "2.0.0", "second"))

	defer closeTestBody(t, resp.Body)

	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("install over a refused plugin status = %d, want 500", resp.StatusCode)
	}

	after, _ := h.store.Get("hello")

	if !reflect.DeepEqual(before, after) {
		t.Fatalf("record changed:\nbefore %+v\nafter  %+v", before, after)
	}

	if got := readTestFile(t, filepath.Join(h.cfg.UserPluginsDir, "hello", "index.js")); got != "first" {
		t.Fatalf("installed file = %q, want first", got)
	}

	if entries, err := os.ReadDir(h.cfg.StagingDir); err == nil && len(entries) != 0 {
		t.Fatalf("staging after a refused install = %v, want empty", entries)
	}

	if list, _ := getListWithRefused(t, h.srv); len(list.Refused) != 1 {
		t.Fatalf("refused after the install = %+v, want the plugin still listed", list.Refused)
	}

	deleteResp := postName(t, h.srv, "/api/mgmt/delete", "hello")

	closeTestBody(t, deleteResp.Body)

	if deleteResp.StatusCode != http.StatusOK {
		t.Fatalf("delete of the refused plugin status = %d, want 200", deleteResp.StatusCode)
	}

	// With the refused plugin gone the new version is a first install, and it waits for the confirmation.
	uploadPending(t, h.srv, noBackendArchive(t, "2.0.0", "second"), "hello")

	record, _ := h.store.Get("hello")

	if record.Approval != state.ApprovalPending || record.Version != "2.0.0" {
		t.Fatalf("record after the new install = %+v, want pending 2.0.0", record)
	}
}

func TestBuiltinPluginsAreNeverPending(t *testing.T) {
	root := t.TempDir()
	h := newConfirmHarness(t, root)

	writeBuiltinFixture(t, h.cfg, "core-demo")

	entry, found := findEntry(listPlugins(t, h.srv, "/api/mgmt/list"), "core-demo")

	if !found || entry.Source != state.SourceBuiltin || entry.Approval != state.ApprovalApproved || !entry.Enabled {
		t.Fatalf("builtin entry = %+v, found=%t; want approved and enabled from its folder alone", entry, found)
	}

	if _, hasRecord := h.store.Get("core-demo"); hasRecord {
		t.Fatal("listing a builtin wrote a state record")
	}

	h.assertServed(t, "core-demo")

	resp := upload(t, h.srv, makeZip(t, map[string]string{
		"manifest.json": strings.Replace(noBackendManifest, `"hello"`, `"core-demo"`, 1),
		"index.js":      "x",
	}))

	closeTestBody(t, resp.Body)

	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("upload over a builtin status = %d, want 409", resp.StatusCode)
	}

	if pending := pendingEntries(t, h.srv); len(pending) != 0 {
		t.Fatalf("pending after a refused upload over a builtin = %+v", pending)
	}

	h.assertServed(t, "core-demo")
}

func mustManifest(t *testing.T, text string) *manifest.Manifest {
	t.Helper()

	m, err := manifest.Validate([]byte(text))
	if err != nil {
		t.Fatalf("manifest: %v", err)
	}

	return m
}

func TestUpdateOfAPluginWithoutBackendAsksOnlyWhenTheRulesSay(t *testing.T) {
	origin := func(keyID, authorID string) *state.PluginOrigin {
		return &state.PluginOrigin{KeyID: keyID, AuthorID: authorID, SHA256: strings.Repeat("a", 64)}
	}
	installed := origin("0123456789abcdef", "a-team")

	for _, test := range []struct {
		name          string
		oldOrigin     *state.PluginOrigin
		newOrigin     *state.PluginOrigin
		addCapability bool
		wantApproval  bool
		wantAuthor    bool
		wantSource    bool
		wantAdded     bool
	}{
		{name: "same author and source, new files only", oldOrigin: installed, newOrigin: origin("0123456789abcdef", "a-team")},
		{name: "same author and source, a new capability", oldOrigin: installed, newOrigin: origin("0123456789abcdef", "a-team"),
			addCapability: true, wantApproval: true, wantAdded: true},
		{name: "another author of the same repository", oldOrigin: installed, newOrigin: origin("0123456789abcdef", "a-other"),
			wantApproval: true, wantAuthor: true},
		{name: "another repository key", oldOrigin: installed, newOrigin: origin("fedcba9876543210", "a-team"),
			wantApproval: true, wantSource: true},
		{name: "repository plugin replaced by a file", oldOrigin: installed, wantApproval: true, wantSource: true},
		{name: "file plugin replaced by a repository archive", newOrigin: installed, wantApproval: true, wantSource: true},
		// A file replaced by a file has no source to compare. Today this asks nothing for a plugin without a backend,
		// while a plugin with a backend asks because its backend files changed; the report names this difference.
		{name: "file replaced by a file, new files only"},
		{name: "file replaced by a file, a new capability", addCapability: true, wantApproval: true, wantAdded: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			oldManifest := mustManifest(t, noBackendManifest)
			newManifest := mustManifest(t, strings.Replace(noBackendManifest, `"1.0.0"`, `"2.0.0"`, 1))

			if test.addCapability {
				newManifest.Capabilities = []string{"exec:./probe"}
			}

			oldDir := t.TempDir()
			newDir := t.TempDir()

			writeUpdateTree(t, oldDir, map[string]string{"index.js": "one"})
			writeUpdateTree(t, newDir, map[string]string{"index.js": "two"})

			changes, err := updateChangesFor(oldDir, oldManifest, test.oldOrigin, newDir, newManifest, test.newOrigin)
			if err != nil {
				t.Fatalf("updateChangesFor: %v", err)
			}

			if changes.NeedsApproval != test.wantApproval || changes.AuthorChanged != test.wantAuthor ||
				changes.SourceChanged != test.wantSource || (len(changes.AddedCapabilities) > 0) != test.wantAdded {
				t.Fatalf("changes = %+v; want approval=%t author=%t source=%t added=%t",
					changes, test.wantApproval, test.wantAuthor, test.wantSource, test.wantAdded)
			}
		})
	}
}

func TestUpdateOfAPluginWithoutBackendIsOnlyStagedUntilItIsConfirmed(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadAndApprove(t, h.srv, noBackendArchive(t, "1.0.0", "old"), "hello")

	staged := uploadArchiveStagedUpdate(t, h.srv, noBackendArchive(t, "2.0.0", "new"))

	if staged.PendingUpdate == nil || staged.PendingUpdate.NeedsApproval || staged.PendingUpdate.Version != "2.0.0" {
		t.Fatalf("staged update = %+v; want version 2.0.0 without a full review", staged.PendingUpdate)
	}

	if got := readTestFile(t, filepath.Join(h.cfg.UserPluginsDir, "hello", "index.js")); got != "old" {
		t.Fatalf("installed file before the confirmation = %q, want old", got)
	}

	if record, _ := h.store.Get("hello"); record.Version != "1.0.0" {
		t.Fatalf("version before the confirmation = %s, want 1.0.0", record.Version)
	}

	confirm := postNameWithUpdate(t, h.srv, "/api/mgmt/approve", "hello", staged.PendingUpdate.Digest)

	closeTestBody(t, confirm.Body)

	if confirm.StatusCode != http.StatusOK {
		t.Fatalf("confirm status = %d, want 200", confirm.StatusCode)
	}

	if got := readTestFile(t, filepath.Join(h.cfg.UserPluginsDir, "hello", "index.js")); got != "new" {
		t.Fatalf("installed file after the confirmation = %q, want new", got)
	}
}

func TestUpdateOfAPluginWithoutBackendThatAsksForANewCapabilityNeedsTheFullReview(t *testing.T) {
	h := newConfirmHarness(t, t.TempDir())

	uploadAndApprove(t, h.srv, noBackendArchive(t, "1.0.0", "old"), "hello")

	withCapability := strings.Replace(noBackendManifest, `"1.0.0"`, `"2.0.0"`, 1)
	withCapability = strings.Replace(withCapability, `"size": {"w": 4, "h": 3}`, `"size": {"w": 4, "h": 3}, "capabilities": ["exec:./probe"]`, 1)
	staged := uploadArchiveStagedUpdate(t, h.srv, makeZip(t, map[string]string{
		"manifest.json": withCapability,
		"index.js":      "new",
	}))

	if staged.PendingUpdate == nil || !staged.PendingUpdate.NeedsApproval ||
		!reflect.DeepEqual(staged.PendingUpdate.Changes.AddedCapabilities, []string{"exec:./probe"}) {
		t.Fatalf("staged update = %+v; want a full review naming the new capability", staged.PendingUpdate)
	}
}

func TestCatalogInstallOfAPluginWithoutBackendWaitsForTheConfirmation(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	manifestText := repositoryManifest("plug", "1.0.0", false)
	archive := makeZip(t, map[string]string{"manifest.json": manifestText, "index.js": "x"})
	version := repositoryVersion("plug", "1.0.0", "0.7", "aarch64", manifestText, archive)
	service := &fakeRepositoryService{
		index:    repositoryIndex("plug", "a-team", version),
		status:   pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID},
		download: archive,
	}
	server, store, _, cfg := newRepositoryHandler(t, service,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

	defer server.Close()

	response := postRepositoryJSON(t, server, "/api/mgmt/repository/install", map[string]string{"name": "plug", "version": "1.0.0"})

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("catalog install status = %d, want 202: the click is not the confirmation", response.StatusCode)
	}

	var entry ListEntry

	if err := json.NewDecoder(response.Body).Decode(&entry); err != nil {
		t.Fatalf("decode catalog install entry: %v", err)
	}

	record, exists := store.Get("plug")

	if !exists || record.Approval != state.ApprovalPending || record.Enabled || record.Source != state.SourceRegistry ||
		record.InstallDigest != archiveDigest(archive) || entry.InstallDigest != archiveDigest(archive) {
		t.Fatalf("record after a catalog install = %+v, exists=%t; want pending, not enabled, from the repository", record, exists)
	}

	assertMissing(t, filepath.Join(cfg.UserPluginsDir, "plug"))

	if got := readTestFile(t, filepath.Join(installStagePath(cfg.StagingDir, record), "index.js")); got != "x" {
		t.Fatalf("staged file = %q, want x", got)
	}
}

func TestCatalogOffersNoUpdateForAPluginThatWaitsForTheConfirmation(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	oldManifest := repositoryManifest("hello", "1.0.0", false)
	oldArchive := makeZip(t, map[string]string{"manifest.json": oldManifest, "index.js": "old"})
	newManifest := repositoryManifest("hello", "2.0.0", false)
	newArchive := makeZip(t, map[string]string{"manifest.json": newManifest, "index.js": "new"})
	newVersion := repositoryVersion("hello", "2.0.0", "0.7", "aarch64", newManifest, newArchive)
	service := &fakeRepositoryService{
		index:    repositoryIndex("hello", "a-team", newVersion),
		status:   pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID},
		download: newArchive,
	}
	repo := pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}
	server, _, handler, _ := newRepositoryHandler(t, service, repo, "0.7.0", "aarch64")

	defer server.Close()

	origin := testPluginOriginForArchive(oldArchive)
	origin.KeyID = keyID
	origin.AuthorID = "a-team"
	installed := httptest.NewRecorder()

	handler.plugins.install(installed, oldArchive, installOrigin{source: state.SourceRegistry, origin: origin})

	if installed.Code != http.StatusAccepted {
		t.Fatalf("install status = %d, want 202", installed.Code)
	}

	catalogOf := func() repositoryCatalogEntry {
		catalog, apiErr := handler.plugins.buildRepositoryCatalog(service.index, service.status, repo)

		if apiErr != nil || len(catalog.Plugins) != 1 {
			t.Fatalf("catalog = %+v, err %v", catalog, apiErr)
		}

		return catalog.Plugins[0]
	}

	waiting := catalogOf()

	if waiting.InstallState != "installed" || waiting.UpdateAvailable {
		t.Fatalf("catalog entry of a plugin that waits = state %q, updateAvailable %t; want no update to offer", waiting.InstallState, waiting.UpdateAvailable)
	}

	approveName(t, server, "hello")

	if approved := catalogOf(); !approved.UpdateAvailable {
		t.Fatalf("catalog entry of an approved plugin = %+v; want the update offered", approved)
	}
}
