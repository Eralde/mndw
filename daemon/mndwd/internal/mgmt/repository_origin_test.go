package mgmt

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"mndwd/internal/pluginrepo"
	"mndwd/internal/state"
)

func repositoryOriginTestArchive(t *testing.T, script string) ([]byte, *pluginrepo.Index) {
	t.Helper()

	manifestText := noBackendManifest
	archive := makeZip(t, map[string]string{
		"manifest.json": manifestText,
		"index.js":      script,
	})
	indexedVersion := repositoryVersion("hello", "1.0.0", "0.8", "aarch64", manifestText, archive)

	return archive, repositoryIndex("hello", "a-7k2m9x", indexedVersion)
}

func newRepositoryOriginTestServer(
	t *testing.T,
	index *pluginrepo.Index,
	storedKeyID string,
) (*httptest.Server, *state.Store, *Handler, string) {
	t.Helper()

	key, activeKeyID := readRepositoryKey(t, "test.pub")

	if storedKeyID == "" {
		storedKeyID = activeKeyID
	}

	service := &fakeRepositoryService{
		index:  index,
		status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: storedKeyID},
	}
	server, store, handler, _ := newRepositoryHandler(
		t,
		service,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}},
		"0.8.0",
		"aarch64",
	)

	return server, store, handler, activeKeyID
}

func TestUploadMatchingRepositoryArchiveIsRecognized(t *testing.T) {
	archive, index := repositoryOriginTestArchive(t, "indexed")
	server, store, _, keyID := newRepositoryOriginTestServer(t, index, "")

	response := upload(t, server, archive)

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", response.StatusCode)
	}

	var entry ListEntry

	if err := json.NewDecoder(response.Body).Decode(&entry); err != nil {
		t.Fatalf("decode upload response: %v", err)
	}

	digest := sha256.Sum256(archive)
	wantOrigin := &state.PluginOrigin{
		KeyID: keyID, AuthorID: "a-7k2m9x", AuthorName: "author", SHA256: hex.EncodeToString(digest[:]),
	}
	record, exists := store.Get("hello")

	if entry.Source != state.SourceRegistry || entry.Origin == nil || *entry.Origin != *wantOrigin ||
		!exists || record.Source != state.SourceRegistry || record.Origin == nil || *record.Origin != *wantOrigin {
		t.Fatalf("recognized provenance: entry=%+v record=%+v exists=%t, want registry origin %+v", entry, record, exists, wantOrigin)
	}
}

func TestUploadWithDifferentBytesRemainsUpload(t *testing.T) {
	_, index := repositoryOriginTestArchive(t, "indexed")
	uploadedArchive, _ := repositoryOriginTestArchive(t, "different")
	server, store, _, _ := newRepositoryOriginTestServer(t, index, "")

	response := upload(t, server, uploadedArchive)

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", response.StatusCode)
	}

	record, exists := store.Get("hello")

	if !exists || record.Source != state.SourceUpload || record.Origin != nil {
		t.Fatalf("upload provenance = %+v, exists=%t; want unrecognized upload", record, exists)
	}
}

func TestUploadMatchingYankedRepositoryArchiveRemainsUpload(t *testing.T) {
	archive, index := repositoryOriginTestArchive(t, "indexed")
	index.Plugins[0].Versions[0].Yanked = &pluginrepo.Yanked{Reason: "security issue", Security: true}
	server, store, _, _ := newRepositoryOriginTestServer(t, index, "")

	response := upload(t, server, archive)

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", response.StatusCode)
	}

	record, exists := store.Get("hello")

	if !exists || record.Source != state.SourceUpload || record.Origin != nil {
		t.Fatalf("upload provenance = %+v, exists=%t; want unrecognized upload", record, exists)
	}
}

func TestUploadMatchingAnyTargetRepositoryArchiveIsRecognized(t *testing.T) {
	archive, index := repositoryOriginTestArchive(t, "indexed")
	indexedArchive := index.Plugins[0].Versions[0].Archives["aarch64"]
	index.Plugins[0].Versions[0].Archives = map[string]pluginrepo.Archive{"any": indexedArchive}
	server, store, _, keyID := newRepositoryOriginTestServer(t, index, "")

	response := upload(t, server, archive)

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", response.StatusCode)
	}

	record, exists := store.Get("hello")

	if !exists || record.Source != state.SourceRegistry || record.Origin == nil || record.Origin.KeyID != keyID {
		t.Fatalf("upload provenance = %+v, exists=%t; want repository origin for any target", record, exists)
	}
}

func TestUploadMatchingOtherTargetRepositoryArchiveRemainsUpload(t *testing.T) {
	archive, index := repositoryOriginTestArchive(t, "indexed")
	indexedArchive := index.Plugins[0].Versions[0].Archives["aarch64"]
	index.Plugins[0].Versions[0].Archives = map[string]pluginrepo.Archive{"mips": indexedArchive}
	server, store, _, _ := newRepositoryOriginTestServer(t, index, "")

	response := upload(t, server, archive)

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", response.StatusCode)
	}

	record, exists := store.Get("hello")

	if !exists || record.Source != state.SourceUpload || record.Origin != nil {
		t.Fatalf("upload provenance = %+v, exists=%t; want unrecognized upload", record, exists)
	}
}

func TestUploadWithIndexedManifestMismatchRemainsUpload(t *testing.T) {
	archive, index := repositoryOriginTestArchive(t, "indexed")
	manifestText := strings.Replace(
		string(index.Plugins[0].Versions[0].Manifest),
		`"label": "Hello"`,
		`"label": "Other"`,
		1,
	)

	if manifestText == string(index.Plugins[0].Versions[0].Manifest) {
		t.Fatal("test manifest replacement did not change the indexed manifest")
	}

	index.Plugins[0].Versions[0].Manifest = json.RawMessage(manifestText)
	server, store, _, _ := newRepositoryOriginTestServer(t, index, "")

	response := upload(t, server, archive)

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", response.StatusCode)
	}

	record, exists := store.Get("hello")

	if !exists || record.Source != state.SourceUpload || record.Origin != nil {
		t.Fatalf("upload provenance = %+v, exists=%t; want unrecognized upload", record, exists)
	}
}

func TestUploadWithInactiveRepositoryKeyRemainsUpload(t *testing.T) {
	archive, index := repositoryOriginTestArchive(t, "indexed")
	_, inactiveKeyID := readRepositoryKey(t, "other.pub")
	server, store, _, _ := newRepositoryOriginTestServer(t, index, inactiveKeyID)

	response := upload(t, server, archive)

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", response.StatusCode)
	}

	record, exists := store.Get("hello")

	if !exists || record.Source != state.SourceUpload || record.Origin != nil {
		t.Fatalf("upload provenance = %+v, exists=%t; want unrecognized upload", record, exists)
	}
}

func TestUploadWithoutRepositoryIndexRemainsUpload(t *testing.T) {
	archive, _ := repositoryOriginTestArchive(t, "indexed")
	server, store, _, _ := newRepositoryOriginTestServer(t, nil, "")

	response := upload(t, server, archive)

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", response.StatusCode)
	}

	record, exists := store.Get("hello")

	if !exists || record.Source != state.SourceUpload || record.Origin != nil {
		t.Fatalf("upload provenance = %+v, exists=%t; want unrecognized upload", record, exists)
	}
}

func TestUploadOverRepositoryPluginKeepsOriginAndRelaxedApproval(t *testing.T) {
	oldManifest := serviceBackendManifest
	newManifest := strings.Replace(serviceBackendManifest, `"1.0.0"`, `"1.1.0"`, 1)
	oldArchive := makeZip(t, map[string]string{
		"manifest.json":  oldManifest,
		"index.js":       "old",
		"backend/run.sh": "#!/bin/sh\necho old\n",
	})
	newArchive := makeZip(t, map[string]string{
		"manifest.json":  newManifest,
		"index.js":       "new",
		"backend/run.sh": "#!/bin/sh\necho new\n",
	})
	indexedVersion := repositoryVersion("svc", "1.1.0", "0.8", "aarch64", newManifest, newArchive)
	index := repositoryIndex("svc", "a-7k2m9x", indexedVersion)
	server, store, handler, keyID := newRepositoryOriginTestServer(t, index, "")
	oldDigest := sha256.Sum256(oldArchive)
	oldOrigin := &state.PluginOrigin{
		KeyID: keyID, AuthorID: "a-7k2m9x", AuthorName: "author", SHA256: hex.EncodeToString(oldDigest[:]),
	}
	initial := httptest.NewRecorder()

	handler.plugins.install(initial, oldArchive, installOrigin{source: state.SourceRegistry, origin: oldOrigin})

	if initial.Code != http.StatusAccepted {
		t.Fatalf("initial repository install status = %d, want 202: %s", initial.Code, initial.Body.String())
	}

	approval := postName(t, server, "/api/mgmt/approve", "svc")

	defer closeResponseBody(t, approval.Body)

	if approval.StatusCode != http.StatusOK {
		t.Fatalf("initial repository approval status = %d, want 200", approval.StatusCode)
	}

	response := upload(t, server, newArchive)

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload update status = %d, want 202", response.StatusCode)
	}

	var entry ListEntry

	if err := json.NewDecoder(response.Body).Decode(&entry); err != nil {
		t.Fatalf("decode staged update: %v", err)
	}

	newDigest := sha256.Sum256(newArchive)
	wantOrigin := &state.PluginOrigin{
		KeyID: keyID, AuthorID: "a-7k2m9x", AuthorName: "author", SHA256: hex.EncodeToString(newDigest[:]),
	}

	if entry.PendingUpdate == nil || entry.PendingUpdate.NeedsApproval ||
		!entry.PendingUpdate.Changes.BackendFiles || !entry.PendingUpdate.Changes.OtherFiles ||
		entry.PendingUpdate.Entry.Source != state.SourceRegistry ||
		entry.PendingUpdate.Entry.Origin == nil || *entry.PendingUpdate.Entry.Origin != *wantOrigin {
		t.Fatalf("staged upload update = %+v, want same repository origin and plain approval", entry.PendingUpdate)
	}

	record, exists := store.Get("svc")

	if !exists || record.PendingUpdate == nil || record.PendingUpdate.Origin == nil ||
		*record.PendingUpdate.Origin != *wantOrigin {
		t.Fatalf("stored staged origin = %+v, exists=%t, want %+v", record, exists, wantOrigin)
	}

	audit := store.Snapshot().Audit
	wantRecognizedDetail := "digest=" + hex.EncodeToString(newDigest[:]) + "; recognized as repository archive " + keyID

	if len(audit) == 0 || audit[len(audit)-1].Action != "update-staged" ||
		audit[len(audit)-1].Detail != wantRecognizedDetail {
		t.Fatalf("staged update audit = %+v, want detail %q", audit, wantRecognizedDetail)
	}

	handler.plugins.repositoryMu.Lock()

	repository := handler.plugins.repository
	handler.plugins.repository = nil

	handler.plugins.repositoryMu.Unlock()

	response = upload(t, server, newArchive)

	closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("unrecognized restage status = %d, want 202", response.StatusCode)
	}

	handler.plugins.repositoryMu.Lock()

	handler.plugins.repository = repository

	handler.plugins.repositoryMu.Unlock()

	response = upload(t, server, newArchive)

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("recognized restage status = %d, want 202", response.StatusCode)
	}

	audit = store.Snapshot().Audit

	if len(audit) == 0 || audit[len(audit)-1].Action != "update-origin" ||
		audit[len(audit)-1].Detail != wantRecognizedDetail {
		t.Fatalf("origin change audit = %+v, want detail %q", audit, wantRecognizedDetail)
	}
}

func TestRecognizedUploadAuditNamesRepositoryArchive(t *testing.T) {
	archive, index := repositoryOriginTestArchive(t, "indexed")
	server, store, _, keyID := newRepositoryOriginTestServer(t, index, "")

	response := upload(t, server, archive)

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", response.StatusCode)
	}

	audit := store.Snapshot().Audit
	wantDetail := "recognized as repository archive " + keyID

	if len(audit) == 0 || !strings.Contains(audit[len(audit)-1].Detail, wantDetail) {
		t.Fatalf("upload audit = %+v, want detail containing %q", audit, wantDetail)
	}
}
