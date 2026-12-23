package pluginrepo

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type mutableRepository struct {
	mu                sync.RWMutex
	index             []byte
	sig               []byte
	indexStatus       int
	signatureStatus   int
	omitETag          bool
	serveNotModified  bool
	indexRequests     int
	signatureRequests int
}

func (m *mutableRepository) serve(writer http.ResponseWriter, request *http.Request) {
	m.mu.Lock()

	defer m.mu.Unlock()

	switch request.URL.Path {
	case "/index.json":
		m.indexRequests++

		if !m.omitETag {
			writer.Header().Set("ETag", `"catalog"`)
		}

		if m.serveNotModified && request.Header.Get("If-None-Match") == `"catalog"` {
			writer.WriteHeader(http.StatusNotModified)

			return
		}

		if m.indexStatus != 0 {
			writer.WriteHeader(m.indexStatus)

			return
		}

		_, _ = writer.Write(m.index)
	case "/index.json.sig":
		m.signatureRequests++

		if m.signatureStatus != 0 {
			writer.WriteHeader(m.signatureStatus)

			return
		}

		_, _ = writer.Write(m.sig)
	default:
		http.NotFound(writer, request)
	}
}

func (m *mutableRepository) set(index, signature []byte) {
	m.mu.Lock()

	m.index = append([]byte(nil), index...)
	m.sig = append([]byte(nil), signature...)
	m.serveNotModified = false
	m.indexStatus = 0
	m.signatureStatus = 0

	m.mu.Unlock()
}

func newTestService(t *testing.T, config Config) *Service {
	t.Helper()

	if config.Dir == "" {
		config.Dir = t.TempDir()
	}

	service, err := New(config)
	if err != nil {
		t.Fatal(err)
	}

	return service
}

func TestRefreshVerifiesStoresCatalogAnd304DoesNotRewriteFiles(t *testing.T) {
	indexBytes := indexWithSerial(t, 42)
	repository := &mutableRepository{index: indexBytes, sig: signedIndex(t, indexBytes, "test")}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	now := time.Date(2026, time.December, 22, 10, 0, 0, 0, time.UTC)
	service := newTestService(t, Config{Now: func() time.Time { return now }})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}
	status := service.Refresh(context.Background(), repo)

	if status.Result != ResultOK || status.KeyID != "7af2c35dafbd16ba" || status.Stale {
		t.Fatalf("first refresh status = %+v", status)
	}

	index, snapshotStatus := service.Snapshot()

	if index == nil || index.Serial != 42 || snapshotStatus.Result != ResultOK {
		t.Fatalf("snapshot = %#v, %+v", index, snapshotStatus)
	}

	paths := storePaths(service.cfg.Dir)

	for _, path := range paths {
		if err := os.Chtimes(path, now.Add(-time.Hour), now.Add(-time.Hour)); err != nil {
			t.Fatal(err)
		}
	}

	before := captureFiles(t, paths)

	repository.mu.Lock()

	repository.serveNotModified = true

	repository.mu.Unlock()

	now = now.Add(time.Minute)
	status = service.Refresh(context.Background(), repo)

	if status.Result != ResultOK || status.CheckedAt == nil || !status.CheckedAt.Equal(now) {
		t.Fatalf("304 status = %+v", status)
	}

	assertFilesUnchanged(t, paths, before)
	repository.mu.RLock()

	indexRequests, signatureRequests := repository.indexRequests, repository.signatureRequests

	repository.mu.RUnlock()

	if indexRequests != 2 || signatureRequests != 1 {
		t.Fatalf("requests: index=%d signature=%d; want 2 and 1", indexRequests, signatureRequests)
	}
}

func TestRefreshUnchanged200WithoutETagDoesNotRewriteStore(t *testing.T) {
	indexBytes := indexWithSerial(t, 12)
	repository := &mutableRepository{index: indexBytes, sig: signedIndex(t, indexBytes, "test"), omitETag: true}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	service := newTestService(t, Config{})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("initial refresh = %+v", status)
	}

	paths := storePaths(service.cfg.Dir)
	oldTime := time.Date(2020, time.January, 1, 0, 0, 0, 0, time.UTC)

	for _, path := range paths {
		if err := os.Chtimes(path, oldTime, oldTime); err != nil {
			t.Fatal(err)
		}
	}

	before := captureFiles(t, paths)

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("identical refresh = %+v", status)
	}

	assertFilesUnchanged(t, paths, before)
}

type fileSnapshot struct {
	data    []byte
	modTime time.Time
}

func storePaths(dir string) []string {
	return []string{filepath.Join(dir, indexFilename), filepath.Join(dir, signatureFilename), filepath.Join(dir, metaFilename)}
}

func captureFiles(t *testing.T, paths []string) map[string]fileSnapshot {
	t.Helper()

	result := make(map[string]fileSnapshot, len(paths))

	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}

		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}

		result[path] = fileSnapshot{data: data, modTime: info.ModTime()}
	}

	return result
}

func assertFilesUnchanged(t *testing.T, paths []string, before map[string]fileSnapshot) {
	t.Helper()

	after := captureFiles(t, paths)

	for _, path := range paths {
		if !bytes.Equal(after[path].data, before[path].data) || !after[path].modTime.Equal(before[path].modTime) {
			t.Errorf("store file %q changed during unchanged refresh", filepath.Base(path))
		}
	}
}

func TestRefreshRejectsLowerSerialEqualSerialDifferentBytesAndRevokedKeys(t *testing.T) {
	initial := indexWithSerial(t, 9)
	repository := &mutableRepository{index: initial, sig: signedIndex(t, initial, "test")}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	storeDir := t.TempDir()
	service := newTestService(t, Config{Dir: storeDir})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub"), repositoryPublicKey(t, "other.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("initial refresh = %+v", status)
	}

	service = newTestService(t, Config{Dir: storeDir, ActiveRepo: repo})

	lower := indexWithSerial(t, 8)

	repository.set(lower, signedIndex(t, lower, "test"))

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOlderThanSeen {
		t.Fatalf("lower serial refresh = %+v", status)
	}

	stored, _, _ := service.store.snapshot()

	if stored == nil || stored.Serial != 9 {
		t.Fatalf("lower serial replaced last index: %#v", stored)
	}

	equalDifferent := updateIndexJSON(t, indexWithSerial(t, 9), func(index map[string]any) {
		index["repository"].(map[string]any)["name"] = "different bytes"
	})

	repository.set(equalDifferent, signedIndex(t, equalDifferent, "test"))

	if status := service.Refresh(context.Background(), repo); status.Result != ResultInvalid {
		t.Fatalf("equal serial with different bytes = %+v", status)
	}

	otherKeyID, err := PublicKeyID(repositoryPublicKey(t, "other.pub"))
	if err != nil {
		t.Fatal(err)
	}

	revokingIndex := updateIndexJSON(t, indexWithSerial(t, 10), func(index map[string]any) {
		index["revokedKeys"] = []string{otherKeyID}
	})

	repository.set(revokingIndex, signedIndex(t, revokingIndex, "test"))

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("revocation refresh = %+v", status)
	}

	service = newTestService(t, Config{Dir: storeDir, ActiveRepo: repo})
	otherSigned := indexWithSerial(t, 11)

	repository.set(otherSigned, signedIndex(t, otherSigned, "other"))

	if status := service.Refresh(context.Background(), repo); status.Result != ResultBadSignature {
		t.Fatalf("revoked key refresh = %+v", status)
	}
}

func TestBadSignatureThen304KeepsVerifiedKeyID(t *testing.T) {
	index := indexWithSerial(t, 6)
	repository := &mutableRepository{index: index, sig: signedIndex(t, index, "test")}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	service := newTestService(t, Config{})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("initial refresh = %+v", status)
	}

	verifiedID := service.Status().KeyID

	repository.set(index, signedIndex(t, index, "other"))

	if status := service.Refresh(context.Background(), repo); status.Result != ResultBadSignature || status.KeyID != verifiedID {
		t.Fatalf("bad signature status = %+v, verified key id %q", status, verifiedID)
	}

	repository.mu.Lock()

	repository.serveNotModified = true

	repository.mu.Unlock()

	status := service.Refresh(context.Background(), repo)

	if status.Result != ResultOK || status.KeyID != verifiedID || service.Status().KeyID != verifiedID {
		t.Fatalf("304 status after refused signature = %+v, stored status = %+v", status, service.Status())
	}
}

func TestFailedChecksKeepVerifiedCatalogFilesAndKeyID(t *testing.T) {
	initial := indexWithSerial(t, 42)
	repository := &mutableRepository{index: initial, sig: signedIndex(t, initial, "test")}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	service := newTestService(t, Config{})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("initial refresh = %+v", status)
	}

	keyID := service.Status().KeyID
	paths := storePaths(service.cfg.Dir)
	before := captureFiles(t, paths)

	badSignatureIndex := indexWithSerial(t, 43)
	badSignature := signedIndex(t, badSignatureIndex, "other")
	invalidIndex := []byte("not json")
	unsupportedIndex := updateIndexJSON(t, indexWithSerial(t, 44), func(index map[string]any) {
		index["formatVersion"] = 2
	})
	tests := []struct {
		name       string
		index      []byte
		signature  []byte
		indexCode  int
		sigCode    int
		wantResult Result
	}{
		{name: "bad signature", index: badSignatureIndex, signature: badSignature, wantResult: ResultBadSignature},
		{name: "invalid index", index: invalidIndex, signature: signedIndex(t, invalidIndex, "test"), wantResult: ResultInvalid},
		{name: "unsupported format", index: unsupportedIndex, signature: signedIndex(t, unsupportedIndex, "test"), wantResult: ResultUnsupportedFormat},
		{name: "unreachable", index: initial, signature: signedIndex(t, initial, "test"), indexCode: http.StatusServiceUnavailable, wantResult: ResultUnreachable},
		{name: "oversized index", index: bytes.Repeat([]byte("x"), int(maxIndexBytes+1)), signature: []byte("sig"), wantResult: ResultInvalid},
		{name: "oversized signature", index: initial, signature: bytes.Repeat([]byte("x"), int(maxSignatureBytes+1)), wantResult: ResultBadSignature},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			repository.set(test.index, test.signature)
			repository.mu.Lock()

			repository.indexStatus = test.indexCode
			repository.signatureStatus = test.sigCode

			repository.mu.Unlock()

			status := service.Refresh(context.Background(), repo)

			if status.Result != test.wantResult || status.KeyID != keyID {
				t.Fatalf("refresh status = %+v, want result %q and key id %q", status, test.wantResult, keyID)
			}

			index, snapshotStatus := service.Snapshot()

			if index == nil || index.Serial != 42 || snapshotStatus.KeyID != keyID {
				t.Fatalf("failed check replaced stored snapshot: %#v, %+v", index, snapshotStatus)
			}

			assertFilesUnchanged(t, paths, before)
		})
	}
}

func TestSerialFloorCoversEveryConfiguredKey(t *testing.T) {
	repository := &mutableRepository{}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	service := newTestService(t, Config{})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub"), repositoryPublicKey(t, "other.pub")}}
	first := indexWithSerial(t, 42)

	repository.set(first, signedIndex(t, first, "test"))

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("K1 serial 42 = %+v", status)
	}

	second := indexWithSerial(t, 50)

	repository.set(second, signedIndex(t, second, "other"))

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("K2 serial 50 = %+v", status)
	}

	service = newTestService(t, Config{Dir: service.cfg.Dir, ActiveRepo: repo})

	repository.set(first, signedIndex(t, first, "test"))

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOlderThanSeen {
		t.Fatalf("K1 replay = %+v, want older-than-seen", status)
	}

	index, _ := service.Snapshot()

	if index == nil || index.Serial != 50 {
		t.Fatalf("replay changed stored serial: %#v", index)
	}
}

func TestNotModifiedWithoutRequestETagIsInvalid(t *testing.T) {
	firstIndex := indexWithSerial(t, 1)
	firstRepository := &mutableRepository{index: firstIndex, sig: signedIndex(t, firstIndex, "test")}
	firstServer := httptest.NewServer(http.HandlerFunc(firstRepository.serve))

	defer firstServer.Close()

	service := newTestService(t, Config{})
	firstRepo := Repo{URL: firstServer.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), firstRepo); status.Result != ResultOK {
		t.Fatalf("first refresh = %+v", status)
	}

	secondServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusNotModified)
	}))

	defer secondServer.Close()

	secondRepo := Repo{URL: secondServer.URL + "/", Keys: firstRepo.Keys}

	if status := service.Refresh(context.Background(), secondRepo); status.Result != ResultInvalid {
		t.Fatalf("unsolicited 304 = %+v, want invalid", status)
	}

	index, status := service.Snapshot()

	if index != nil || status.Result != ResultInvalid {
		t.Fatalf("snapshot leaked other repository after switch: %#v, %+v", index, status)
	}
}

func TestForgetAndRestartWithDifferentRepositoryHideStoredCatalog(t *testing.T) {
	index := updateIndexJSON(t, indexWithSerial(t, 5), func(index map[string]any) {
		index["revokedKeys"] = []string{"1edfc8533db5c487"}
	})
	repository := &mutableRepository{index: index, sig: signedIndex(t, index, "test")}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	storeDir := t.TempDir()
	service := newTestService(t, Config{Dir: storeDir})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("initial refresh = %+v", status)
	}

	otherRepo := Repo{URL: "http://example.org/", Keys: repo.Keys}
	restarted := newTestService(t, Config{Dir: storeDir, ActiveRepo: otherRepo})

	if index, status := restarted.Snapshot(); index != nil || status.Result != ResultNever {
		t.Fatalf("restart exposed catalog for prior flags: %#v, %+v", index, status)
	}

	if err := restarted.Forget(); err != nil {
		t.Fatal(err)
	}

	if index, status := restarted.Snapshot(); index != nil || status.Result != ResultNever {
		t.Fatalf("forgotten snapshot = %#v, %+v", index, status)
	}

	_, _, meta := restarted.store.snapshot()

	if _, exists := meta.Serials["7af2c35dafbd16ba"]; !exists {
		t.Fatal("Forget() removed per-key serial memory")
	}

	if len(meta.Revoked["1edfc8533db5c487"]) == 0 {
		t.Fatal("Forget() removed revocation memory")
	}

	for _, path := range storePaths(storeDir) {
		if _, err := os.Stat(path); err == nil {
			if filepath.Base(path) != metaFilename {
				t.Errorf("Forget() left %s on disk", filepath.Base(path))
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			t.Error(err)
		}
	}
}

func TestForgetRepoPreservesOtherCatalogAndClearsStaleStatus(t *testing.T) {
	index := indexWithSerial(t, 7)
	repository := &mutableRepository{index: index, sig: signedIndex(t, index, "test")}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	service := newTestService(t, Config{})
	repoB := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repoB); status.Result != ResultOK {
		t.Fatalf("repository B refresh = %+v", status)
	}

	repoA := Repo{URL: "http://stale.example.org/", Keys: repoB.Keys}

	if err := service.ForgetRepo(repoA); err != nil {
		t.Fatalf("forget stale repository A: %v", err)
	}

	if snapshot, status := service.Snapshot(); snapshot == nil || snapshot.Serial != 7 || status.Result != ResultOK {
		t.Fatalf("repository B snapshot after stale ForgetRepo = %#v, %+v", snapshot, status)
	}

	if err := service.Forget(); err != nil {
		t.Fatalf("clear repository B before failed stale refresh: %v", err)
	}

	failedServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusServiceUnavailable)
	}))

	defer failedServer.Close()

	repoA.URL = failedServer.URL + "/"

	if status := service.Refresh(context.Background(), repoA); status.Result != ResultUnreachable {
		t.Fatalf("failed repository A refresh = %+v, want unreachable", status)
	}

	if status := service.Status(); status.Result != ResultUnreachable {
		t.Fatalf("repository A status before stale cleanup = %+v, want unreachable", status)
	}

	if err := service.ForgetRepo(repoA); err != nil {
		t.Fatalf("forget failed stale repository A: %v", err)
	}

	if index, status := service.Snapshot(); index != nil || status.Result != ResultNever {
		t.Fatalf("snapshot after failed stale cleanup = %#v, %+v, want never", index, status)
	}

	if status := service.Status(); status.Result != ResultNever || status.CheckedAt != nil {
		t.Fatalf("status after failed stale cleanup = %+v, want never", status)
	}
}

func TestForgetWaitsForRunningRefreshAndClearsActiveRepository(t *testing.T) {
	index := indexWithSerial(t, 3)
	signature := signedIndex(t, index, "test")
	var blockNext atomic.Bool
	entered := make(chan struct{})
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/index.json" {
			if blockNext.Swap(false) {
				close(entered)
				<-release
			}

			writer.Header().Set("ETag", `"catalog"`)

			_, _ = writer.Write(index)

			return
		}

		_, _ = writer.Write(signature)
	}))

	defer server.Close()

	storeDir := t.TempDir()
	service := newTestService(t, Config{Dir: storeDir})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("initial refresh = %+v", status)
	}

	blockNext.Store(true)

	refreshDone := make(chan Status, 1)

	go func() { refreshDone <- service.Refresh(context.Background(), repo) }()

	<-entered

	forgetStarted := make(chan struct{})
	forgetDone := make(chan error, 1)

	go func() {
		close(forgetStarted)

		forgetDone <- service.Forget()
	}()

	<-forgetStarted

	select {
	case err := <-forgetDone:
		t.Fatalf("Forget() returned before refresh completed: %v", err)
	case <-time.After(20 * time.Millisecond):
	}

	close(release)

	if status := <-refreshDone; status.Result != ResultOK {
		t.Fatalf("running refresh = %+v", status)
	}

	if err := <-forgetDone; err != nil {
		t.Fatal(err)
	}

	if index, status := service.Snapshot(); index != nil || status.Result != ResultNever {
		t.Fatalf("snapshot after Forget() = %#v, %+v", index, status)
	}

	service.mu.Lock()

	activeRepoHash := service.activeRepoHash

	service.mu.Unlock()

	if activeRepoHash != "" {
		t.Fatalf("active repo hash after Forget() = %q", activeRepoHash)
	}
}

func TestForgetWaitsForRunningNotModifiedRefresh(t *testing.T) {
	index := indexWithSerial(t, 3)
	repository := &mutableRepository{index: index, sig: signedIndex(t, index, "test")}
	var blockNext atomic.Bool
	entered := make(chan struct{})
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/index.json" && blockNext.Swap(false) {
			close(entered)
			<-release
		}

		repository.serve(writer, request)
	}))

	defer server.Close()

	service := newTestService(t, Config{})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("initial refresh = %+v", status)
	}

	repository.mu.Lock()

	repository.serveNotModified = true

	repository.mu.Unlock()
	blockNext.Store(true)

	refreshDone := make(chan Status, 1)

	go func() { refreshDone <- service.Refresh(context.Background(), repo) }()

	<-entered

	forgetStarted := make(chan struct{})
	forgetDone := make(chan error, 1)

	go func() {
		close(forgetStarted)

		forgetDone <- service.Forget()
	}()

	<-forgetStarted

	select {
	case err := <-forgetDone:
		t.Fatalf("Forget() returned before 304 refresh completed: %v", err)
	case <-time.After(20 * time.Millisecond):
	}

	close(release)

	if status := <-refreshDone; status.Result != ResultOK {
		t.Fatalf("304 refresh = %+v", status)
	}

	if err := <-forgetDone; err != nil {
		t.Fatal(err)
	}

	if index, status := service.Snapshot(); index != nil || status.Result != ResultNever {
		t.Fatalf("snapshot after waiting Forget() = %#v, %+v", index, status)
	}
}

func TestForgetErrorStillClearsActiveBindingAndStatus(t *testing.T) {
	index := indexWithSerial(t, 3)
	repository := &mutableRepository{index: index, sig: signedIndex(t, index, "test")}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	service := newTestService(t, Config{})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("initial refresh = %+v", status)
	}

	indexPath := filepath.Join(service.cfg.Dir, indexFilename)
	backupPath := filepath.Join(service.cfg.Dir, "index.backup")

	if err := os.Rename(indexPath, backupPath); err != nil {
		t.Fatal(err)
	}

	if err := os.Mkdir(indexPath, 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(indexPath, "held"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := service.Forget(); err == nil {
		t.Fatal("Forget() succeeded while index path was a non-empty directory")
	}

	if index, status := service.Snapshot(); index != nil || status.Result != ResultNever {
		t.Fatalf("snapshot after failed Forget() = %#v, %+v", index, status)
	}

	service.mu.Lock()

	activeRepoHash, lastStatus, lastStatusRepoHash := service.activeRepoHash, service.lastStatus, service.lastStatusRepoHash

	service.mu.Unlock()

	if activeRepoHash != "" || lastStatus.Result != ResultNever || lastStatusRepoHash != "" {
		t.Fatalf("Forget() retained service state: active=%q status=%+v status-repo=%q", activeRepoHash, lastStatus, lastStatusRepoHash)
	}
}

func TestFailedSwitchRefreshKeepsResultForCurrentAddress(t *testing.T) {
	index := indexWithSerial(t, 1)
	firstRepository := &mutableRepository{index: index, sig: signedIndex(t, index, "test")}
	firstServer := httptest.NewServer(http.HandlerFunc(firstRepository.serve))

	defer firstServer.Close()

	secondServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusServiceUnavailable)
	}))

	defer secondServer.Close()

	service := newTestService(t, Config{})
	firstRepo := Repo{URL: firstServer.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}
	secondRepo := Repo{URL: secondServer.URL + "/", Keys: firstRepo.Keys}

	if status := service.Refresh(context.Background(), firstRepo); status.Result != ResultOK {
		t.Fatalf("first refresh = %+v", status)
	}

	if status := service.Refresh(context.Background(), secondRepo); status.Result != ResultUnreachable {
		t.Fatalf("failed switch refresh = %+v", status)
	}

	snapshot, status := service.Snapshot()

	if snapshot != nil || status.Result != ResultUnreachable {
		t.Fatalf("status after failed switch = %#v, %+v", snapshot, status)
	}
}

func TestRefreshUsesOneDeadlineForIndexAndSignature(t *testing.T) {
	index := indexWithSerial(t, 2)
	repository := &mutableRepository{index: index, sig: signedIndex(t, index, "test")}
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/index.json.sig" {
			<-request.Context().Done()

			return
		}

		repository.serve(writer, request)
	}))

	defer server.Close()

	service := newTestService(t, Config{IndexTimeout: 60 * time.Millisecond})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}
	started := time.Now()
	status := service.Refresh(context.Background(), repo)
	elapsed := time.Since(started)

	if status.Result != ResultUnreachable {
		t.Fatalf("slow signature status = %+v", status)
	}

	if elapsed > 300*time.Millisecond {
		t.Fatalf("refresh took %s, expected one 60ms deadline", elapsed)
	}
}

func TestRevocationScopeAndCap(t *testing.T) {
	defaultIndex := indexWithSerial(t, 10)
	defaultRepository := &mutableRepository{index: defaultIndex, sig: signedIndex(t, defaultIndex, "test")}
	defaultServer := httptest.NewServer(http.HandlerFunc(defaultRepository.serve))

	defer defaultServer.Close()

	foreignIndex := updateIndexJSON(t, indexWithSerial(t, 20), func(index map[string]any) {
		index["revokedKeys"] = []string{"7af2c35dafbd16ba"}
	})
	foreignRepository := &mutableRepository{index: foreignIndex, sig: signedIndex(t, foreignIndex, "other")}
	foreignServer := httptest.NewServer(http.HandlerFunc(foreignRepository.serve))

	defer foreignServer.Close()

	service := newTestService(t, Config{})
	defaultRepo := Repo{URL: defaultServer.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}
	foreignRepo := Repo{URL: foreignServer.URL + "/", Keys: []string{repositoryPublicKey(t, "other.pub")}}

	if status := service.Refresh(context.Background(), defaultRepo); status.Result != ResultOK {
		t.Fatalf("default baseline = %+v", status)
	}

	if status := service.Refresh(context.Background(), foreignRepo); status.Result != ResultOK {
		t.Fatalf("foreign revocation = %+v", status)
	}

	nextDefault := indexWithSerial(t, 11)

	defaultRepository.set(nextDefault, signedIndex(t, nextDefault, "test"))

	if status := service.Refresh(context.Background(), defaultRepo); status.Result != ResultOK {
		t.Fatalf("foreign revocation blocked default key: %+v", status)
	}

	tooMany := make([]string, maxStoredRevocations+1)

	for index := range tooMany {
		tooMany[index] = fmt.Sprintf("%016x", index)
	}

	largeRevocationIndex := updateIndexJSON(t, indexWithSerial(t, 12), func(index map[string]any) {
		index["revokedKeys"] = tooMany
	})

	defaultRepository.set(largeRevocationIndex, signedIndex(t, largeRevocationIndex, "test"))

	if status := service.Refresh(context.Background(), defaultRepo); status.Result != ResultInvalid {
		t.Fatalf("oversized revocation state = %+v, want invalid", status)
	}
}

func TestForeignRevocationsDoNotConsumeActiveCapAcrossRestart(t *testing.T) {
	defaultIndex := indexWithSerial(t, 10)
	defaultRepository := &mutableRepository{index: defaultIndex, sig: signedIndex(t, defaultIndex, "test")}
	defaultServer := httptest.NewServer(http.HandlerFunc(defaultRepository.serve))

	defer defaultServer.Close()

	foreignKey, _, foreignSign := generatedRepositoryKey("foreign-repository")
	foreignIndex := updateIndexJSON(t, indexWithSerial(t, 1), func(index map[string]any) {
		revoked := make([]string, maxStoredRevocations)

		for i := range revoked {
			revoked[i] = fmt.Sprintf("%016x", 0x3000+i)
		}

		index["revokedKeys"] = revoked
	})
	foreignRepository := &mutableRepository{index: foreignIndex, sig: foreignSign(foreignIndex)}
	foreignServer := httptest.NewServer(http.HandlerFunc(foreignRepository.serve))

	defer foreignServer.Close()

	storeDir := t.TempDir()
	service := newTestService(t, Config{Dir: storeDir})
	defaultRepo := Repo{URL: defaultServer.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub"), repositoryPublicKey(t, "other.pub")}}
	foreignRepo := Repo{URL: foreignServer.URL + "/", Keys: []string{foreignKey}}

	if status := service.Refresh(context.Background(), defaultRepo); status.Result != ResultOK {
		t.Fatalf("default baseline = %+v", status)
	}

	if status := service.Refresh(context.Background(), foreignRepo); status.Result != ResultOK {
		t.Fatalf("foreign 64-id revocation list = %+v", status)
	}

	service = newTestService(t, Config{Dir: storeDir, ActiveRepo: defaultRepo})
	keyOneID, err := PublicKeyID(defaultRepo.Keys[0])
	if err != nil {
		t.Fatal(err)
	}

	nextDefault := updateIndexJSON(t, indexWithSerial(t, 11), func(index map[string]any) {
		index["revokedKeys"] = []string{keyOneID}
	})

	defaultRepository.set(nextDefault, signedIndex(t, nextDefault, "other"))

	if status := service.Refresh(context.Background(), defaultRepo); status.Result != ResultOK {
		t.Fatalf("K2 revocation after foreign cap = %+v, want ok", status)
	}

	service = newTestService(t, Config{Dir: storeDir, ActiveRepo: defaultRepo})
	keyOneReplay := indexWithSerial(t, 12)

	defaultRepository.set(keyOneReplay, signedIndex(t, keyOneReplay, "test"))

	if status := service.Refresh(context.Background(), defaultRepo); status.Result != ResultBadSignature {
		t.Fatalf("K1 signature after restart = %+v, want bad-signature", status)
	}
}

func TestDefaultRevocationsSurviveForeignMapPruningAndRestart(t *testing.T) {
	previousDefaultKeys := append([]string(nil), DefaultKeys...)
	defaultKeys := []string{repositoryPublicKey(t, "test.pub"), repositoryPublicKey(t, "other.pub")}
	DefaultKeys = append([]string(nil), defaultKeys...)

	defer func() { DefaultKeys = previousDefaultKeys }()

	defaultIndex := indexWithSerial(t, 10)
	defaultRepository := &mutableRepository{index: defaultIndex, sig: signedIndex(t, defaultIndex, "test")}
	defaultServer := httptest.NewServer(http.HandlerFunc(defaultRepository.serve))

	defer defaultServer.Close()

	storeDir := t.TempDir()
	service := newTestService(t, Config{Dir: storeDir})
	defaultRepo := Repo{URL: defaultServer.URL + "/", Keys: defaultKeys}

	if status := service.Refresh(context.Background(), defaultRepo); status.Result != ResultOK {
		t.Fatalf("default baseline = %+v", status)
	}

	keyOneID, err := PublicKeyID(defaultKeys[0])
	if err != nil {
		t.Fatal(err)
	}

	revokingIndex := updateIndexJSON(t, indexWithSerial(t, 11), func(index map[string]any) {
		index["revokedKeys"] = []string{keyOneID}
	})

	defaultRepository.set(revokingIndex, signedIndex(t, revokingIndex, "other"))

	if status := service.Refresh(context.Background(), defaultRepo); status.Result != ResultOK {
		t.Fatalf("default K2 revocation = %+v", status)
	}

	for repositoryIndex := 0; repositoryIndex < 4; repositoryIndex++ {
		foreignKey, _, foreignSign := generatedRepositoryKey(fmt.Sprintf("foreign-prune-%d", repositoryIndex))
		foreignIndex := updateIndexJSON(t, indexWithSerial(t, 1), func(index map[string]any) {
			revoked := make([]string, maxStoredRevocations)

			for revokedIndex := range revoked {
				revoked[revokedIndex] = fmt.Sprintf("%016x", 0x8000+repositoryIndex*100+revokedIndex)
			}

			index["revokedKeys"] = revoked
		})
		foreignRepository := &mutableRepository{index: foreignIndex, sig: foreignSign(foreignIndex)}
		foreignServer := httptest.NewServer(http.HandlerFunc(foreignRepository.serve))

		defer foreignServer.Close()

		foreignRepo := Repo{URL: foreignServer.URL + "/", Keys: []string{foreignKey}}

		if status := service.Refresh(context.Background(), foreignRepo); status.Result != ResultOK {
			t.Fatalf("foreign repository %d = %+v", repositoryIndex, status)
		}
	}

	_, _, meta := service.store.snapshot()

	if len(meta.Revoked) > maxStoredRevocationEntries || len(meta.Revoked[keyOneID]) == 0 {
		t.Fatalf("default revocation lost during prune: stored=%d keys=%v", len(meta.Revoked), meta.Revoked[keyOneID])
	}

	service = newTestService(t, Config{Dir: storeDir, ActiveRepo: defaultRepo})
	keyOneReplay := indexWithSerial(t, 12)

	defaultRepository.set(keyOneReplay, signedIndex(t, keyOneReplay, "test"))

	if status := service.Refresh(context.Background(), defaultRepo); status.Result != ResultBadSignature {
		t.Fatalf("K1 signature after New() = %+v, want bad-signature", status)
	}
}

func TestRefreshClockFloorSkipsExpiryAndTLSTimeFailureIsClockNotSet(t *testing.T) {
	indexBytes := updateIndexJSON(t, indexWithSerial(t, 1), func(index map[string]any) {
		index["expiresAt"] = "2024-01-01T00:00:00Z"
	})
	repository := &mutableRepository{index: indexBytes, sig: signedIndex(t, indexBytes, "test")}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	now := time.Date(2025, time.January, 1, 0, 0, 0, 0, time.UTC)
	service := newTestService(t, Config{Now: func() time.Time { return now }})
	status := service.Refresh(context.Background(), Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}})

	if status.Result != ResultClockNotSet || status.Stale {
		t.Fatalf("unset clock status = %+v; expiry warning must be skipped", status)
	}

	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		return nil, &url.Error{Op: "Get", URL: request.URL.String(), Err: &x509.CertificateInvalidError{Reason: x509.Expired}}
	})
	tlsService := newTestService(t, Config{Transport: transport, Now: func() time.Time { return now }})
	tlsStatus := tlsService.Refresh(context.Background(), Repo{URL: "https://example.org/", Keys: []string{repositoryPublicKey(t, "test.pub")}})

	if tlsStatus.Result != ResultClockNotSet {
		t.Fatalf("TLS certificate time error status = %+v", tlsStatus)
	}

	validClockService := newTestService(t, Config{Transport: transport, Now: func() time.Time {
		return time.Date(2027, time.January, 1, 0, 0, 0, 0, time.UTC)
	}})
	validClockStatus := validClockService.Refresh(context.Background(), Repo{URL: "https://example.org/", Keys: []string{repositoryPublicKey(t, "test.pub")}})

	if validClockStatus.Result != ResultUnreachable {
		t.Fatalf("expired certificate with set clock = %+v", validClockStatus)
	}
}

func TestStatusRecomputesClockAndExpiryAfterTimeChanges(t *testing.T) {
	index := indexWithSerial(t, 3)
	repository := &mutableRepository{index: index, sig: signedIndex(t, index, "test")}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	now := time.Date(2025, time.December, 31, 23, 0, 0, 0, time.UTC)
	service := newTestService(t, Config{Now: func() time.Time { return now }})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultClockNotSet {
		t.Fatalf("unset clock refresh = %+v", status)
	}

	now = time.Date(2026, time.December, 22, 10, 0, 0, 0, time.UTC)
	status := service.Status()

	if status.Result != ResultOK {
		t.Fatalf("status after clock set = %+v", status)
	}

	now = time.Date(2027, time.June, 19, 0, 0, 0, 0, time.UTC)

	if status := service.Status(); status.Result != ResultOK || !status.Stale {
		t.Fatalf("status after expiry = %+v", status)
	}
}

func TestRefreshMissingTLSRootsAndNotConfiguredStates(t *testing.T) {
	service := newTestService(t, Config{RootsFile: filepath.Join(t.TempDir(), "missing.pem")})
	status := service.Refresh(context.Background(), Repo{URL: "https://example.org/", Keys: []string{repositoryPublicKey(t, "test.pub")}})

	if status.Result != ResultTLSRootsMissing {
		t.Fatalf("missing roots result = %q", status.Result)
	}

	status = service.Refresh(context.Background(), Repo{})

	if status.Result != ResultNotConfigured {
		t.Fatalf("empty repository result = %q", status.Result)
	}
}

func TestRefreshTimeoutReturnsUnreachable(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		<-request.Context().Done()
	}))

	defer server.Close()

	service := newTestService(t, Config{IndexTimeout: 25 * time.Millisecond})
	status := service.Refresh(context.Background(), Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}})

	if status.Result != ResultUnreachable {
		t.Fatalf("timeout result = %q, want unreachable", status.Result)
	}
}

func TestDownloadTimeoutReturnsDownloadFailed(t *testing.T) {
	indexBytes := indexWithSerial(t, 12)
	signature := signedIndex(t, indexBytes, "test")
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/index.json":
			_, _ = writer.Write(indexBytes)
		case "/index.json.sig":
			_, _ = writer.Write(signature)
		default:
			<-request.Context().Done()
		}
	}))

	defer server.Close()

	service := newTestService(t, Config{ArchiveTimeout: 25 * time.Millisecond})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("refresh = %+v", status)
	}

	index, _ := service.Snapshot()
	version := index.Plugins[0].Versions[0]
	_, err := service.Download(context.Background(), repo, version.Name, version.Version, "aarch64")
	if !errors.Is(err, ErrDownloadFailed) {
		t.Fatalf("Download() error = %v, want timeout failure", err)
	}
}

func TestDownloadRefusesSignedYankedVersion(t *testing.T) {
	index := updateIndexJSON(t, indexWithSerial(t, 3), func(index map[string]any) {
		version := index["plugins"].([]any)[0].(map[string]any)["versions"].([]any)[0].(map[string]any)
		version["yanked"] = map[string]any{"reason": "withdrawn", "security": false}
	})
	repository := &mutableRepository{index: index, sig: signedIndex(t, index, "test")}
	var archiveRequests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/index.json" || request.URL.Path == "/index.json.sig" {
			repository.serve(writer, request)

			return
		}

		archiveRequests.Add(1)
		http.NotFound(writer, request)
	}))

	defer server.Close()

	service := newTestService(t, Config{})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("refresh = %+v", status)
	}

	stored, _, _ := service.store.snapshot()
	signedVersion := stored.Plugins[0].Versions[0]

	if _, err := service.Download(context.Background(), repo, signedVersion.Name, signedVersion.Version, "aarch64"); !errors.Is(err, ErrDownloadFailed) {
		t.Fatalf("yanked download error = %v, want download failure", err)
	}

	if got := archiveRequests.Load(); got != 0 {
		t.Fatalf("yanked archive requests = %d, want none", got)
	}
}

type notifiedContext struct {
	context.Context
	once   sync.Once
	joined chan struct{}
}

func (c *notifiedContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.joined) })

	return c.Context.Done()
}

func TestRefreshConcurrentCallsShareOneFetch(t *testing.T) {
	indexBytes := indexWithSerial(t, 2)
	signature := signedIndex(t, indexBytes, "test")
	entered := make(chan struct{})
	release := make(chan struct{})
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/index.json" {
			requests.Add(1)
			close(entered)
			<-release

			_, _ = writer.Write(indexBytes)

			return
		}

		if request.URL.Path == "/index.json.sig" {
			_, _ = writer.Write(signature)

			return
		}

		http.NotFound(writer, request)
	}))

	defer server.Close()

	service := newTestService(t, Config{})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}
	firstDone := make(chan Status, 1)

	go func() { firstDone <- service.Refresh(context.Background(), repo) }()

	<-entered

	joined := make(chan struct{})
	secondDone := make(chan Status, 1)
	secondContext := &notifiedContext{Context: context.Background(), joined: joined}

	go func() { secondDone <- service.Refresh(secondContext, repo) }()

	<-joined
	close(release)

	firstStatus := <-firstDone
	secondStatus := <-secondDone

	if firstStatus.Result != ResultOK || secondStatus.Result != ResultOK {
		t.Fatalf("statuses = %+v, %+v", firstStatus, secondStatus)
	}

	if got := requests.Load(); got != 1 {
		t.Fatalf("index request count = %d, want one shared fetch", got)
	}
}

func TestRefreshPanicReleasesSingleFlight(t *testing.T) {
	service := newTestService(t, Config{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
		panic("simulated transport panic")
	})})
	repo := Repo{URL: "http://example.org/", Keys: []string{repositoryPublicKey(t, "test.pub")}}
	panicDone := make(chan struct{})

	go func() {
		defer func() {
			_ = recover()

			close(panicDone)
		}()

		service.Refresh(context.Background(), repo)
	}()

	<-panicDone
	service.mu.Lock()

	flight := service.flight
	service.flight = nil

	service.mu.Unlock()

	if flight != nil {
		t.Fatal("panic left a refresh flight installed")
	}

	service.transport = roundTripFunc(func(request *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusServiceUnavailable, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(nil)), Request: request}, nil
	})

	if status := service.Refresh(context.Background(), repo); status.Result != ResultUnreachable {
		t.Fatalf("refresh after panic = %+v", status)
	}
}

func TestSharedRefreshSurvivesFirstCallerCancellation(t *testing.T) {
	index := indexWithSerial(t, 2)
	signature := signedIndex(t, index, "test")
	entered := make(chan struct{})
	release := make(chan struct{})
	requestCanceled := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/index.json" {
			close(entered)

			go func() {
				<-request.Context().Done()

				requestCanceled <- struct{}{}
			}()

			<-release

			_, _ = writer.Write(index)

			return
		}

		_, _ = writer.Write(signature)
	}))

	defer server.Close()

	service := newTestService(t, Config{})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}
	firstContext, cancelFirst := context.WithCancel(context.Background())
	firstDone := make(chan Status, 1)

	go func() { firstDone <- service.Refresh(firstContext, repo) }()

	<-entered

	joined := make(chan struct{})
	secondContext := &notifiedContext{Context: context.Background(), joined: joined}
	secondDone := make(chan Status, 1)

	go func() { secondDone <- service.Refresh(secondContext, repo) }()

	<-joined
	cancelFirst()

	select {
	case <-requestCanceled:
		t.Fatal("shared request inherited first caller cancellation")
	case <-time.After(20 * time.Millisecond):
	}

	close(release)

	firstStatus := <-firstDone
	secondStatus := <-secondDone

	if firstStatus.Result != ResultOK || secondStatus.Result != ResultOK {
		t.Fatalf("statuses after first caller canceled = %+v, %+v", firstStatus, secondStatus)
	}
}

func TestReplayMemorySurvivesStoreWriteFailure(t *testing.T) {
	initial := indexWithSerial(t, 1)
	repository := &mutableRepository{index: initial, sig: signedIndex(t, initial, "test")}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	storeDir := t.TempDir()
	service := newTestService(t, Config{Dir: storeDir})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("initial refresh = %+v", status)
	}

	backupDir := filepath.Join(t.TempDir(), "store-backup")

	if err := os.Rename(storeDir, backupDir); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(storeDir, []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}

	revokedID := "1edfc8533db5c487"
	next := updateIndexJSON(t, indexWithSerial(t, 2), func(index map[string]any) {
		index["revokedKeys"] = []string{revokedID}
	})

	repository.set(next, signedIndex(t, next, "test"))

	if status := service.Refresh(context.Background(), repo); status.Result != ResultUnreachable {
		t.Fatalf("failed store write = %+v", status)
	}

	_, _, meta := service.store.snapshot()

	if meta.Serials["7af2c35dafbd16ba"].Serial != 2 || len(meta.Revoked[revokedID]) == 0 {
		t.Fatalf("failed write lost replay state: serials=%v revocations=%v", meta.Serials, meta.Revoked)
	}
}

func TestDownloadUsesArchiveBaseAndVerifiesArchive(t *testing.T) {
	var indexBytes []byte
	var signature []byte
	var archiveData []byte
	var archiveRequests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/index.json":
			_, _ = writer.Write(indexBytes)
		case "/index.json.sig":
			_, _ = writer.Write(signature)
		case "/cdn/archive.zip":
			archiveRequests.Add(1)

			_, _ = writer.Write(archiveData)
		default:
			http.NotFound(writer, request)
		}
	}))

	defer server.Close()

	var fixture map[string]any

	if err := json.Unmarshal(readRepositoryFixture(t, "index/valid/complete.json"), &fixture); err != nil {
		t.Fatal(err)
	}

	manifestBytes, err := json.Marshal(fixture["plugins"].([]any)[0].(map[string]any)["versions"].([]any)[0].(map[string]any)["manifest"])
	if err != nil {
		t.Fatal(err)
	}

	archiveData = makeZipArchive(t, string(manifestBytes))
	archiveHash := sha256.Sum256(archiveData)
	repositoryObject := fixture["repository"].(map[string]any)
	repositoryObject["archiveBase"] = server.URL + "/cdn/"
	versionObject := fixture["plugins"].([]any)[0].(map[string]any)["versions"].([]any)[0].(map[string]any)
	versionObject["archives"] = map[string]any{
		"aarch64": map[string]any{"path": "archive.zip", "size": len(archiveData), "sha256": hex.EncodeToString(archiveHash[:])},
	}
	indexBytes, err = json.Marshal(fixture)
	if err != nil {
		t.Fatal(err)
	}

	signature = signedIndex(t, indexBytes, "test")

	service := newTestService(t, Config{})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("refresh = %+v", status)
	}

	index, _ := service.Snapshot()
	version := index.Plugins[0].Versions[0]
	wrongRepo := repo
	wrongRepo.URL = "http://example.org/"

	if _, err := service.Download(context.Background(), wrongRepo, version.Name, version.Version, "aarch64"); !errors.Is(err, ErrDownloadFailed) {
		t.Fatalf("Download() with a different repository = %v, want failure", err)
	}

	data, err := service.Download(context.Background(), repo, version.Name, version.Version, "aarch64")
	if err != nil || !bytes.Equal(data, archiveData) {
		t.Fatalf("Download() error = %v, matching data = %t", err, bytes.Equal(data, archiveData))
	}

	if got := archiveRequests.Load(); got != 1 {
		t.Fatalf("archive requests = %d, want one archiveBase request", got)
	}
}

func TestDownloadCutsBodyAtDeclaredSizePlusOne(t *testing.T) {
	manifest := `{"manifestVersion":1,"name":"sample-widget","version":"1.2.3","type":"widget","label":"Sample","entry":"index.js"}`
	archiveData := makeZipArchive(t, manifest)
	declaredSize := int64(len(archiveData) - 1)
	archiveHash := sha256.Sum256(archiveData)
	indexBytes := updateIndexJSON(t, indexWithSerial(t, 3), func(index map[string]any) {
		delete(index["repository"].(map[string]any), "archiveBase")

		plugin := index["plugins"].([]any)[0].(map[string]any)
		version := plugin["versions"].([]any)[0].(map[string]any)
		version["manifest"] = json.RawMessage(manifest)
		version["archives"] = map[string]any{
			"aarch64": map[string]any{"path": "archive.zip", "size": declaredSize, "sha256": hex.EncodeToString(archiveHash[:])},
		}
	})
	signature := signedIndex(t, indexBytes, "test")
	var archiveBody *countingBody
	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		var body io.ReadCloser

		switch request.URL.Path {
		case "/index.json":
			body = io.NopCloser(bytes.NewReader(indexBytes))
		case "/index.json.sig":
			body = io.NopCloser(bytes.NewReader(signature))
		case "/archive.zip":
			archiveBody = &countingBody{data: archiveData}
			body = archiveBody
		default:
			return &http.Response{StatusCode: http.StatusNotFound, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(nil)), Request: request}, nil
		}

		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: body, Request: request}, nil
	})
	service := newTestService(t, Config{Transport: transport})
	repo := Repo{URL: "http://example.org/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("refresh = %+v", status)
	}

	index, _ := service.Snapshot()
	version := index.Plugins[0].Versions[0]
	_, err := service.Download(context.Background(), repo, version.Name, version.Version, "aarch64")
	if !errors.Is(err, ErrDownloadFailed) {
		t.Fatalf("Download() error = %v, want download failure for overlong body", err)
	}

	if archiveBody == nil || int64(archiveBody.read) != declaredSize+1 {
		t.Fatalf("archive body read %v bytes, want declared size plus one (%d)", archiveBody, declaredSize+1)
	}
}

func TestRefreshMapsOversizedIndexToInvalid(t *testing.T) {
	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		body := bytes.Repeat([]byte("x"), int(maxIndexBytes+1))

		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(body)), Request: request}, nil
	})
	service := newTestService(t, Config{Transport: transport})
	status := service.Refresh(context.Background(), Repo{URL: "http://example.org/", Keys: []string{repositoryPublicKey(t, "test.pub")}})

	if status.Result != ResultInvalid {
		t.Fatalf("oversized index result = %q", status.Result)
	}
}

func TestHTTPRepositoryWorksWithMissingRootsFile(t *testing.T) {
	index := indexWithSerial(t, 1)
	repository := &mutableRepository{index: index, sig: signedIndex(t, index, "test")}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	service := newTestService(t, Config{RootsFile: filepath.Join(t.TempDir(), "missing-roots.pem")})
	status := service.Refresh(context.Background(), Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}})

	if status.Result != ResultOK {
		t.Fatalf("HTTP refresh with missing roots = %+v", status)
	}
}

func TestArchiveLimitRefusesBeforeRequest(t *testing.T) {
	index := indexWithSerial(t, 1)
	var archiveRequests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if strings.HasPrefix(request.URL.Path, "/archives/") {
			archiveRequests.Add(1)
			writer.WriteHeader(http.StatusOK)

			return
		}

		(&mutableRepository{index: index, sig: signedIndex(t, index, "test")}).serve(writer, request)
	}))

	defer server.Close()

	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}
	service := newTestService(t, Config{MaxArchiveBytes: 1 << 20})

	if status := service.Refresh(context.Background(), repo); status.Result != ResultOK {
		t.Fatalf("refresh = %+v", status)
	}

	stored, _, _ := service.store.snapshot()
	plugin := stored.Plugins[0]
	version := plugin.Versions[0]

	if _, err := service.Download(context.Background(), repo, version.Name, version.Version, "aarch64"); !errors.Is(err, ErrDownloadFailed) {
		t.Fatalf("oversized declared archive error = %v", err)
	}

	if got := archiveRequests.Load(); got != 0 {
		t.Fatalf("archive requests = %d, want no request", got)
	}
}

func TestInvalidIndexDebugMessageIncludesPathOnly(t *testing.T) {
	repository := &mutableRepository{index: []byte(`{"serial":1}`), sig: signedIndex(t, []byte(`{"serial":1}`), "test")}
	server := httptest.NewServer(http.HandlerFunc(repository.serve))

	defer server.Close()

	var message string
	service := newTestService(t, Config{Debugf: func(format string, values ...any) {
		message = fmt.Sprintf(format, values...)
	}})
	repo := Repo{URL: server.URL + "/", Keys: []string{repositoryPublicKey(t, "test.pub")}}

	if status := service.Refresh(context.Background(), repo); status.Result != ResultInvalid {
		t.Fatalf("invalid refresh = %+v", status)
	}

	if !strings.Contains(message, "formatVersion") || strings.Contains(message, server.URL) {
		t.Fatalf("debug message = %q, want contract path without URL", message)
	}
}

func TestFingerprintNormalizesPublicKeyEncoding(t *testing.T) {
	keyFile := repositoryPublicKey(t, "test.pub")
	parts := strings.SplitN(keyFile, "\n", 2)

	if len(parts) != 2 {
		t.Fatal("test public key does not contain a comment and payload")
	}

	bareKey := strings.TrimSpace(parts[1])

	if fingerprintRepo(Repo{URL: "http://example.org/", Keys: []string{keyFile}}) != fingerprintRepo(Repo{URL: "http://example.org/", Keys: []string{bareKey}}) {
		t.Fatal("equivalent public-key encodings produced different fingerprints")
	}
}

func TestDownloadClientErrorsWrapDownloadFailure(t *testing.T) {
	repo := Repo{URL: "http://example.org/", Keys: []string{repositoryPublicKey(t, "test.pub")}}
	service := newTestService(t, Config{ActiveRepo: repo})
	raw := readRepositoryFixture(t, "index/valid/complete.json")
	index, err := ParseIndex(raw)
	if err != nil {
		t.Fatal(err)
	}

	meta := storeMeta{RepoHash: fingerprintRepo(repo), KeyID: "7af2c35dafbd16ba", Serials: map[string]storedSerial{}}

	if err := service.store.save(index, raw, readRepositoryFixture(t, "signatures/valid.sig"), meta); err != nil {
		t.Fatal(err)
	}

	originalTransport := http.DefaultTransport
	http.DefaultTransport = roundTripFunc(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("unusable default transport")
	})

	t.Cleanup(func() { http.DefaultTransport = originalTransport })

	version := index.Plugins[0].Versions[0]

	if _, err := service.Download(context.Background(), repo, version.Name, version.Version, "aarch64"); !errors.Is(err, ErrDownloadFailed) {
		t.Fatalf("Download() error = %v, want wrapped download failure", err)
	}
}
