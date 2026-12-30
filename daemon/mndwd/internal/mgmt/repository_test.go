package mgmt

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"mndwd/internal/httpx"
	"mndwd/internal/pluginrepo"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

type fakeRepositoryService struct {
	index       *pluginrepo.Index
	status      pluginrepo.Status
	download    []byte
	downloadErr error
	calls       []string

	lastRepo     pluginrepo.Repo
	lastName     string
	lastVersion  string
	lastTarget   string
	forgetHook   func()
	forgetErr    error
	downloadHook func()
}

func (s *fakeRepositoryService) Refresh(_ context.Context, repo pluginrepo.Repo) pluginrepo.Status {
	s.calls = append(s.calls, "refresh")
	s.lastRepo = repo

	return s.status
}

func (s *fakeRepositoryService) Status() pluginrepo.Status {
	return s.status
}

func (s *fakeRepositoryService) Snapshot() (*pluginrepo.Index, pluginrepo.Status) {
	return s.index, s.status
}

func (s *fakeRepositoryService) Download(_ context.Context, repo pluginrepo.Repo, name, version, target string) ([]byte, error) {
	s.calls = append(s.calls, "download")
	s.lastRepo = repo
	s.lastName = name
	s.lastVersion = version
	s.lastTarget = target

	if s.downloadHook != nil {
		s.downloadHook()
	}

	return s.download, s.downloadErr
}

func (s *fakeRepositoryService) Forget() error {
	s.calls = append(s.calls, "forget")
	s.index = nil
	s.status = pluginrepo.Status{Result: pluginrepo.ResultNever}

	if s.forgetHook != nil {
		s.forgetHook()
	}

	return s.forgetErr
}

func (s *fakeRepositoryService) ForgetRepo(repo pluginrepo.Repo) error {
	s.calls = append(s.calls, "forgetRepo")

	if sameRepository(s.lastRepo, repo) {
		s.index = nil
		s.status = pluginrepo.Status{Result: pluginrepo.ResultNever}
	}

	return s.forgetErr
}

type repositoryBuiltinSource struct {
	plugins      []*registry.Plugin
	resolvedName string
}

type gatedRefreshRepositoryService struct {
	*pluginrepo.Service
	gatedURL       string
	gateBefore     bool
	refreshStarted chan struct{}
	refreshRelease chan struct{}
}

func (s *gatedRefreshRepositoryService) Refresh(ctx context.Context, repo pluginrepo.Repo) pluginrepo.Status {
	if s.gateBefore {
		close(s.refreshStarted)
		<-s.refreshRelease
	}

	status := s.Service.Refresh(ctx, repo)

	if !s.gateBefore && repo.URL == s.gatedURL {
		close(s.refreshStarted)
		<-s.refreshRelease
	}

	return status
}

func (s repositoryBuiltinSource) ListBuiltins() ([]*registry.Plugin, error) {
	return s.plugins, nil
}

func (s repositoryBuiltinSource) Resolve(name string) (*registry.Plugin, bool) {
	if name != s.resolvedName {
		return nil, false
	}

	for _, plugin := range s.plugins {
		if plugin.Name == name {
			return plugin, true
		}
	}

	return nil, false
}

func readRepositoryKey(t *testing.T, name string) (string, string) {
	t.Helper()

	path := filepath.Join("..", "pluginrepo", "testdata", "repository", "signatures", name)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read key %s: %v", path, err)
	}

	key := string(data)
	keyID, err := pluginrepo.PublicKeyID(key)
	if err != nil {
		t.Fatalf("parse key %s: %v", path, err)
	}

	return key, keyID
}

func signRepositoryIndex(t *testing.T, index []byte) []byte {
	t.Helper()

	_, keyID := readRepositoryKey(t, "test.pub")
	secretPath := filepath.Join("..", "pluginrepo", "testdata", "repository", "signatures", "test.sec")
	secretData, err := os.ReadFile(secretPath)
	if err != nil {
		t.Fatalf("read test signing key: %v", err)
	}

	secretLines := strings.Split(strings.TrimSpace(string(secretData)), "\n")
	secretPayload, err := base64.StdEncoding.DecodeString(strings.TrimSpace(secretLines[len(secretLines)-1]))
	if err != nil || len(secretPayload) < ed25519.SeedSize+40 {
		t.Fatalf("decode test signing key: %v", err)
	}

	keyIDBytes, err := hex.DecodeString(keyID)
	if err != nil {
		t.Fatalf("decode test key id: %v", err)
	}

	privateKey := ed25519.NewKeyFromSeed(secretPayload[40 : 40+ed25519.SeedSize])
	signature := ed25519.Sign(privateKey, index)
	payload := append([]byte("Ed"), keyIDBytes...)
	payload = append(payload, signature...)

	return []byte("untrusted comment: repository race fixture\n" + base64.StdEncoding.EncodeToString(payload) + "\n")
}

func newRepositoryHandler(t *testing.T, service RepositoryService, repo pluginrepo.Repo, daemonVersion string, target string) (*httptest.Server, *state.Store, *Handler, Config) {
	t.Helper()

	server, store, handler, cfg := newLifecycleHarnessWith(t, passthroughRuntime{}, nil, func(cfg *Config) {
		cfg.RepositoryService = service
		cfg.DefaultRepository = repo
		cfg.DaemonVersion = daemonVersion
		cfg.RepositoryTarget = target
	})

	return server, store, handler, cfg
}

func postRepositoryJSON(t *testing.T, server *httptest.Server, path string, body any) *http.Response {
	t.Helper()

	data, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal repository request: %v", err)
	}

	request, err := http.NewRequest(http.MethodPost, server.URL+path, bytes.NewReader(data))
	if err != nil {
		t.Fatalf("create repository request: %v", err)
	}

	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Mndw-Csrf", "1")

	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("POST %s: %v", path, err)
	}

	return response
}

func closeResponseBody(t *testing.T, body io.Closer) {
	t.Helper()

	if err := body.Close(); err != nil {
		t.Errorf("close response body: %v", err)
	}
}

func repositoryManifest(name, version string, backend bool) string {
	manifest := fmt.Sprintf(`{"manifestVersion":1,"name":%q,"version":%q,"type":"widget","label":"%s","entry":"index.js","size":{"w":4,"h":3}`, name, version, name)

	if backend {
		manifest += `,"backend":{"kind":"exec","routes":[{"id":"run","transport":"http","method":"GET","path":"run","command":"backend/run.sh"}]}`
	}

	return manifest + `}`
}

func repositoryVersion(name, version, level, target, manifestText string, archiveData []byte) pluginrepo.Version {
	archiveHash := sha256.Sum256(archiveData)

	return pluginrepo.Version{
		Name: name, Version: version, Mndw: level, Manifest: json.RawMessage(manifestText),
		Texts: map[string]pluginrepo.VersionText{"en": {Label: name}, "ru": {Label: name}},
		Archives: map[string]pluginrepo.Archive{target: {
			Path: "archives/" + name + "/" + version + "/" + name + "-" + version + "-" + target + ".zip",
			Size: int64(len(archiveData)), SHA256: hex.EncodeToString(archiveHash[:]),
		}},
	}
}

func repositoryIndex(pluginName, authorID string, versions ...pluginrepo.Version) *pluginrepo.Index {
	return &pluginrepo.Index{Plugins: []pluginrepo.Plugin{{
		Name: pluginName, Author: pluginrepo.Author{ID: authorID, Name: "author"},
		Source: "https://example.org/source", License: "MIT", Versions: versions,
	}}}
}

func TestRepositoryCatalogCompatibilityTable(t *testing.T) {
	key, _ := readRepositoryKey(t, "test.pub")
	archive := []byte("archive")
	cases := []struct {
		name          string
		level         string
		target        string
		manifest      string
		version       string
		want          string
		wantArchive   string
		daemonVersion string
	}{
		{name: "same level", level: "0.7", target: "aarch64", manifest: repositoryManifest("plug", "1.0.0", false), version: "1.0.0", want: "ok", wantArchive: "aarch64", daemonVersion: "0.7.0"},
		{name: "lower level", level: "0.6", target: "aarch64", manifest: repositoryManifest("plug", "1.0.0", false), version: "1.0.0", want: "built-for-older-mndw", wantArchive: "aarch64", daemonVersion: "0.7.0"},
		{name: "higher level", level: "0.8", target: "aarch64", manifest: repositoryManifest("plug", "1.0.0", false), version: "1.0.0", want: "needs-newer-mndw", wantArchive: "aarch64", daemonVersion: "0.7.0"},
		{name: "manifest refused by this validator", level: "0.7", target: "aarch64", manifest: strings.TrimSuffix(repositoryManifest("plug", "1.0.0", false), "}") + `,"futureField":true}`, version: "1.0.0", want: "needs-newer-mndw", wantArchive: "aarch64", daemonVersion: "0.7.0"},
		{name: "dev still refuses an invalid manifest", level: "0.7", target: "aarch64", manifest: strings.TrimSuffix(repositoryManifest("plug", "1.0.0", false), "}") + `,"futureField":true}`, version: "1.0.0", want: "needs-newer-mndw", wantArchive: "aarch64", daemonVersion: "dev"},
		{name: "no archive for target", level: "0.7", target: "mips", manifest: repositoryManifest("plug", "1.0.0", false), version: "1.0.0", want: "no-archive-for-this-device", daemonVersion: "0.7.0"},
		{name: "any archive matches", level: "0.7", target: "any", manifest: repositoryManifest("plug", "1.0.0", false), version: "1.0.0", want: "ok", wantArchive: "any", daemonVersion: "0.7.0"},
		{name: "dev accepts every level", level: "0.9", target: "aarch64", manifest: repositoryManifest("plug", "1.0.0", false), version: "1.0.0", want: "ok", wantArchive: "aarch64", daemonVersion: "dev"},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			version := repositoryVersion("plug", test.version, test.level, test.target, test.manifest, archive)
			service := &fakeRepositoryService{index: repositoryIndex("plug", "author", version), status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: "0123456789abcdef"}}
			_, _, handler, _ := newRepositoryHandler(t, service, pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, test.daemonVersion, "aarch64")

			catalog, apiErr := handler.plugins.buildRepositoryCatalog(service.index, service.status, pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}})

			if apiErr != nil {
				t.Fatalf("buildRepositoryCatalog() error = %v", apiErr)
			}

			if len(catalog.Plugins) != 1 || catalog.Plugins[0].Compatibility != test.want {
				t.Fatalf("catalog = %+v, want compatibility %q", catalog.Plugins, test.want)
			}

			if test.wantArchive == "" {
				if catalog.Plugins[0].Archive != nil {
					t.Fatalf("archive = %+v, want null", catalog.Plugins[0].Archive)
				}
			} else if catalog.Plugins[0].Archive == nil || catalog.Plugins[0].Archive.Target != test.wantArchive {
				t.Fatalf("archive = %+v, want target %q", catalog.Plugins[0].Archive, test.wantArchive)
			}
		})
	}
}

func TestRepositoryWireTimesAreWholeSecondUTC(t *testing.T) {
	key, _ := readRepositoryKey(t, "test.pub")
	checkedAt := time.Date(2026, time.December, 22, 21, 40, 1, 950_000_000, time.FixedZone("device", 3600))
	want := checkedAt.UTC().Truncate(time.Second)
	service := &fakeRepositoryService{
		index:  repositoryIndex("plug", "author"),
		status: pluginrepo.Status{Result: pluginrepo.ResultOK, CheckedAt: &checkedAt},
	}
	server, _, _, _ := newRepositoryHandler(t, service,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

	defer server.Close()

	for _, path := range []string{"/api/mgmt/repository", "/api/mgmt/repository/catalog"} {
		t.Run(path, func(t *testing.T) {
			response, err := http.Get(server.URL + path)
			if err != nil {
				t.Fatalf("GET %s: %v", path, err)
			}

			defer closeResponseBody(t, response.Body)

			if response.StatusCode != http.StatusOK {
				t.Fatalf("GET %s status = %d", path, response.StatusCode)
			}

			var body struct {
				CheckedAt *time.Time `json:"checkedAt"`
			}

			if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
				t.Fatalf("decode %s: %v", path, err)
			}

			if body.CheckedAt == nil || !body.CheckedAt.Equal(want) || body.CheckedAt.Location() != time.UTC {
				t.Fatalf("checkedAt = %v, want %s", body.CheckedAt, want.Format(time.RFC3339))
			}
		})
	}
}

func TestRepositoryCatalogHandlesNonSemverInstalledVersion(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	indexArchive := []byte("archive")
	version := repositoryVersion("plug", "0.9.0", "0.7", "aarch64", repositoryManifest("plug", "0.9.0", false), indexArchive)
	service := &fakeRepositoryService{
		index:  repositoryIndex("plug", "author", version),
		status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID},
	}
	server, store, _, _ := newRepositoryHandler(t, service,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

	defer server.Close()

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["plug"] = &state.Plugin{
			Name: "plug", Source: state.SourceRegistry, Type: "widget", Version: "1.0", Label: "plug",
			Approval: state.ApprovalApproved, Enabled: true,
			Manifest: json.RawMessage(repositoryManifest("plug", "1.0", false)),
			Origin:   &state.PluginOrigin{KeyID: keyID, AuthorID: "author", SHA256: strings.Repeat("a", 64)},
		}

		return nil
	}); err != nil {
		t.Fatalf("seed installed plugin: %v", err)
	}

	response, err := http.Get(server.URL + "/api/mgmt/repository/catalog")
	if err != nil {
		t.Fatalf("GET repository catalog: %v", err)
	}

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusOK {
		t.Fatalf("catalog status = %d", response.StatusCode)
	}

	var catalog repositoryCatalogResponse

	if err := json.NewDecoder(response.Body).Decode(&catalog); err != nil {
		t.Fatalf("decode catalog: %v", err)
	}

	if len(catalog.Plugins) != 1 {
		t.Fatalf("catalog plugins = %+v, want one row", catalog.Plugins)
	}

	row := catalog.Plugins[0]

	if row.Version != "0.9.0" || row.InstallState != "installed" || row.InstalledVersion == nil || *row.InstalledVersion != "1.0" || row.UpdateAvailable {
		t.Fatalf("catalog row = %+v, want unfiltered offer, installed state, and updateAvailable false", row)
	}
}

func TestRepositoryCatalogPrefersInstallableArchiveOnMips(t *testing.T) {
	key, _ := readRepositoryKey(t, "test.pub")
	archive := []byte("archive")
	newerWithoutMips := repositoryVersion("plug", "1.1.0", "0.7", "aarch64", repositoryManifest("plug", "1.1.0", false), archive)
	olderWithMips := repositoryVersion("plug", "1.0.0", "0.7", "mips", repositoryManifest("plug", "1.0.0", false), archive)
	service := &fakeRepositoryService{index: repositoryIndex("plug", "author", newerWithoutMips, olderWithMips)}
	_, _, handler, _ := newRepositoryHandler(t, service,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "mips")

	catalog, apiErr := handler.plugins.buildRepositoryCatalog(service.index, service.status,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}})

	if apiErr != nil {
		t.Fatalf("buildRepositoryCatalog() error = %v", apiErr)
	}

	if len(catalog.Plugins) != 1 || catalog.Plugins[0].Version != "1.0.0" || catalog.Plugins[0].Compatibility != "ok" {
		t.Fatalf("catalog offer = %+v, want installable mips version 1.0.0", catalog.Plugins)
	}
}

func TestRepositoryCatalogOffersHighestCompatibleNonYankedVersionNotBelowInstalled(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	service := &fakeRepositoryService{status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID}}
	server, store, handler, _ := newRepositoryHandler(t, service, pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

	defer server.Close()

	installedManifest := repositoryManifest("plug", "1.0.0", false)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["plug"] = &state.Plugin{
			Name: "plug", Source: state.SourceUpload, Type: "widget", Version: "1.0.0", Label: "plug",
			Approval: state.ApprovalApproved, Enabled: true, Manifest: json.RawMessage(installedManifest),
		}

		return nil
	}); err != nil {
		t.Fatalf("seed installed plugin: %v", err)
	}

	archive := []byte("archive")
	older := repositoryVersion("plug", "0.9.0", "0.7", "aarch64", repositoryManifest("plug", "0.9.0", false), archive)
	currentYanked := repositoryVersion("plug", "1.0.0", "0.7", "aarch64", installedManifest, archive)
	currentYanked.Yanked = &pluginrepo.Yanked{Reason: "withdrawn"}
	newer := repositoryVersion("plug", "1.1.0", "0.7", "aarch64", repositoryManifest("plug", "1.1.0", false), archive)
	higherYanked := repositoryVersion("plug", "9.0.0", "0.8", "aarch64", repositoryManifest("plug", "9.0.0", false), archive)
	higherYanked.Yanked = &pluginrepo.Yanked{Reason: "withdrawn"}
	service.index = repositoryIndex("plug", "author", older, currentYanked, newer, higherYanked)

	catalog, apiErr := handler.plugins.buildRepositoryCatalog(service.index, service.status, pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}})

	if apiErr != nil {
		t.Fatalf("buildRepositoryCatalog() error = %v", apiErr)
	}

	if len(catalog.Plugins) != 1 || catalog.Plugins[0].Version != "1.1.0" || catalog.Plugins[0].InstallState != "installed-from-file" {
		t.Fatalf("catalog offer = %+v, want installed-from-file 1.1.0", catalog.Plugins)
	}
}

func TestRepositoryCatalogPrioritizesCompatibilityBeforeSemver(t *testing.T) {
	key, _ := readRepositoryKey(t, "test.pub")
	archive := []byte("archive")
	validManifest := func(version string) string {
		return repositoryManifest("plug", version, false)
	}
	refusedManifest := strings.TrimSuffix(validManifest("99.0.0"), "}") + `,"futureField":true}`
	cases := []struct {
		name           string
		versions       []pluginrepo.Version
		wantVersion    string
		wantCompatible string
	}{
		{
			name: "exact level wins and highest SemVer wins within that level",
			versions: []pluginrepo.Version{
				repositoryVersion("plug", "1.1.0", "0.7", "aarch64", validManifest("1.1.0"), archive),
				repositoryVersion("plug", "1.2.0", "0.7", "aarch64", validManifest("1.2.0"), archive),
				repositoryVersion("plug", "3.0.0", "0.6", "aarch64", validManifest("3.0.0"), archive),
				repositoryVersion("plug", "9.0.0", "0.8", "aarch64", validManifest("9.0.0"), archive),
				repositoryVersion("plug", "99.0.0", "0.7", "aarch64", refusedManifest, archive),
			},
			wantVersion: "1.2.0", wantCompatible: "ok",
		},
		{
			name: "lower level wins over higher level",
			versions: []pluginrepo.Version{
				repositoryVersion("plug", "3.0.0", "0.6", "aarch64", validManifest("3.0.0"), archive),
				repositoryVersion("plug", "9.0.0", "0.8", "aarch64", validManifest("9.0.0"), archive),
			},
			wantVersion: "3.0.0", wantCompatible: "built-for-older-mndw",
		},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			service := &fakeRepositoryService{status: pluginrepo.Status{Result: pluginrepo.ResultOK}}
			_, _, handler, _ := newRepositoryHandler(t, service,
				pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")
			index := repositoryIndex("plug", "author", test.versions...)
			catalog, apiErr := handler.plugins.buildRepositoryCatalog(index, service.status,
				pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}})

			if apiErr != nil {
				t.Fatalf("buildRepositoryCatalog() error = %v", apiErr)
			}

			if len(catalog.Plugins) != 1 || catalog.Plugins[0].Version != test.wantVersion ||
				catalog.Plugins[0].Compatibility != test.wantCompatible {
				t.Fatalf("catalog offer = %+v, want version %s with compatibility %s", catalog.Plugins,
					test.wantVersion, test.wantCompatible)
			}
		})
	}
}

func TestRepositoryCatalogInstallStates(t *testing.T) {
	_, activeKeyID := readRepositoryKey(t, "test.pub")
	_, otherKeyID := readRepositoryKey(t, "other.pub")
	activeKeys := map[string]struct{}{activeKeyID: {}}
	cases := []struct {
		name        string
		plugin      *state.Plugin
		builtins    map[string]struct{}
		wantState   string
		wantVersion *string
	}{
		{name: "not installed", wantState: "not-installed"},
		{name: "file", plugin: &state.Plugin{Source: state.SourceUpload, Version: "1.0.0"}, wantState: "installed-from-file", wantVersion: stringPointer("1.0.0")},
		{name: "same repository key", plugin: &state.Plugin{Source: state.SourceRegistry, Version: "1.0.0", Origin: &state.PluginOrigin{KeyID: activeKeyID}}, wantState: "installed", wantVersion: stringPointer("1.0.0")},
		{name: "different repository key", plugin: &state.Plugin{Source: state.SourceRegistry, Version: "1.0.0", Origin: &state.PluginOrigin{KeyID: otherKeyID}}, wantState: "other-repository", wantVersion: stringPointer("1.0.0")},
		{name: "builtin", plugin: &state.Plugin{Source: state.SourceBuiltin, Version: "1.0.0"}, wantState: "builtin"},
		{name: "builtin by name", builtins: map[string]struct{}{"plug": {}}, wantState: "builtin"},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			stateValue, installedVersion := catalogInstallState(test.plugin, "plug", test.builtins, activeKeys)

			if stateValue != test.wantState || (installedVersion == nil) != (test.wantVersion == nil) {
				t.Fatalf("install state = %q version=%v, want %q version=%v", stateValue, installedVersion, test.wantState, test.wantVersion)
			}

			if installedVersion != nil && *installedVersion != *test.wantVersion {
				t.Fatalf("installed version = %q, want %q", *installedVersion, *test.wantVersion)
			}
		})
	}
}

func stringPointer(value string) *string {
	return &value
}

func TestUnavailableRepositoryStoreHasStableInvalidStatus(t *testing.T) {
	key, _ := readRepositoryKey(t, "test.pub")
	server, _, handler, _ := newRepositoryHandler(t, &fakeRepositoryService{},
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

	defer server.Close()

	handler.plugins.repository = nil

	get := func(path string) repositoryStatusResponse {
		t.Helper()

		response, err := http.Get(server.URL + path)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}

		defer closeResponseBody(t, response.Body)

		if response.StatusCode != http.StatusOK {
			t.Fatalf("GET %s status = %d", path, response.StatusCode)
		}

		var status repositoryStatusResponse

		if err := json.NewDecoder(response.Body).Decode(&status); err != nil {
			t.Fatalf("decode %s: %v", path, err)
		}

		return status
	}

	if status := get("/api/mgmt/repository"); status.Result != pluginrepo.ResultInvalid {
		t.Fatalf("status result = %q, want invalid", status.Result)
	}

	refresh := postRepositoryJSON(t, server, "/api/mgmt/repository/refresh", nil)

	defer closeResponseBody(t, refresh.Body)

	if refresh.StatusCode != http.StatusOK {
		t.Fatalf("refresh status = %d, want 200", refresh.StatusCode)
	}

	var refreshStatus repositoryStatusResponse

	if err := json.NewDecoder(refresh.Body).Decode(&refreshStatus); err != nil {
		t.Fatalf("decode refresh status: %v", err)
	}

	if refreshStatus.Result != pluginrepo.ResultInvalid {
		t.Fatalf("refresh result = %q, want invalid", refreshStatus.Result)
	}

	install := postRepositoryJSON(t, server, "/api/mgmt/repository/install", map[string]string{"name": "plug", "version": "1.0.0"})

	defer closeResponseBody(t, install.Body)

	var envelope struct {
		Error struct {
			Code   string `json:"code"`
			Detail string `json:"detail"`
		} `json:"error"`
	}

	if err := json.NewDecoder(install.Body).Decode(&envelope); err != nil {
		t.Fatalf("decode unavailable install response: %v", err)
	}

	if install.StatusCode != http.StatusServiceUnavailable || envelope.Error.Code != httpx.CodeRepositoryUnavailable || envelope.Error.Detail != string(pluginrepo.ResultInvalid) {
		t.Fatalf("install response = %d %+v, want unavailable with invalid detail", install.StatusCode, envelope.Error)
	}
}

func TestTypedNilRepositoryServiceReturnsInvalidWithoutLockLeak(t *testing.T) {
	key, _ := readRepositoryKey(t, "test.pub")
	var service *pluginrepo.Service
	server, _, _, _ := newRepositoryHandler(t, service,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

	defer server.Close()

	for _, path := range []string{"/api/mgmt/repository", "/api/mgmt/repository/catalog"} {
		response, err := http.Get(server.URL + path)
		if err != nil {
			t.Fatalf("GET %s after typed nil service: %v", path, err)
		}

		var body struct {
			Result pluginrepo.Result `json:"result"`
		}

		if response.StatusCode != http.StatusOK {
			closeResponseBody(t, response.Body)
			t.Fatalf("GET %s status = %d", path, response.StatusCode)
		}

		if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
			closeResponseBody(t, response.Body)
			t.Fatalf("decode %s: %v", path, err)
		}

		closeResponseBody(t, response.Body)

		if body.Result != pluginrepo.ResultInvalid {
			t.Fatalf("GET %s result = %q, want invalid", path, body.Result)
		}
	}
}

func TestRepositoryInstallRefusesBuiltinBeforeDownload(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	archive := makeZip(t, map[string]string{"manifest.json": repositoryManifest("plug", "1.0.0", false), "index.js": "x"})
	version := repositoryVersion("plug", "1.0.0", "0.7", "aarch64", repositoryManifest("plug", "1.0.0", false), archive)
	service := &fakeRepositoryService{
		index: repositoryIndex("plug", "author", version), status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID}, download: archive,
	}
	server, _, handler, _ := newRepositoryHandler(t, service,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

	defer server.Close()

	handler.plugins.pluginSource = repositoryBuiltinSource{
		plugins: []*registry.Plugin{{Name: "plug"}}, resolvedName: "plug",
	}

	response := postRepositoryJSON(t, server, "/api/mgmt/repository/install", map[string]string{"name": "plug", "version": "1.0.0"})

	defer closeResponseBody(t, response.Body)

	var envelope struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}

	if err := json.NewDecoder(response.Body).Decode(&envelope); err != nil {
		t.Fatalf("decode builtin conflict response: %v", err)
	}

	if response.StatusCode != http.StatusConflict || envelope.Error.Code != httpx.CodeConflict {
		t.Fatalf("builtin response = %d code %q, want 409 CONFLICT", response.StatusCode, envelope.Error.Code)
	}

	for _, call := range service.calls {
		if call == "download" {
			t.Fatalf("builtin archive was downloaded: calls=%v", service.calls)
		}
	}
}

func TestRepositoryInstallErrorsMapToSixCodes(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	validManifest := repositoryManifest("plug", "1.0.0", false)
	validArchive := makeZip(t, map[string]string{"manifest.json": validManifest, "index.js": "x"})
	validVersion := repositoryVersion("plug", "1.0.0", "0.7", "aarch64", validManifest, validArchive)
	cases := []struct {
		name        string
		repo        pluginrepo.Repo
		index       *pluginrepo.Index
		status      pluginrepo.Status
		download    []byte
		downloadErr error
		wantStatus  int
		wantCode    string
	}{
		{name: "not configured", repo: pluginrepo.Repo{}, index: repositoryIndex("plug", "author", validVersion), status: pluginrepo.Status{Result: pluginrepo.ResultNotConfigured}, wantStatus: http.StatusConflict, wantCode: "REPOSITORY_NOT_CONFIGURED"},
		{name: "unavailable", repo: pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, status: pluginrepo.Status{Result: pluginrepo.ResultUnreachable}, wantStatus: http.StatusServiceUnavailable, wantCode: "REPOSITORY_UNAVAILABLE"},
		{name: "version not offered", repo: pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, index: repositoryIndex("plug", "author", validVersion), status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID}, wantStatus: http.StatusNotFound, wantCode: "REPOSITORY_VERSION_NOT_FOUND"},
		{name: "incompatible", repo: pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, index: repositoryIndex("plug", "author", repositoryVersion("plug", "1.0.0", "0.9", "aarch64", validManifest, validArchive)), status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID}, wantStatus: http.StatusUnprocessableEntity, wantCode: "REPOSITORY_INCOMPATIBLE"},
		{name: "download failed", repo: pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, index: repositoryIndex("plug", "author", validVersion), status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID}, downloadErr: pluginrepo.ErrDownloadFailed, wantStatus: http.StatusBadGateway, wantCode: "REPOSITORY_DOWNLOAD_FAILED"},
		{name: "download reports archive mismatch", repo: pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, index: repositoryIndex("plug", "author", validVersion), status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID}, downloadErr: pluginrepo.ErrArchiveMismatch, wantStatus: http.StatusBadGateway, wantCode: "REPOSITORY_ARCHIVE_MISMATCH"},
		{name: "archive mismatch", repo: pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, index: repositoryIndex("plug", "author", validVersion), status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID}, download: []byte("not a zip"), wantStatus: http.StatusBadGateway, wantCode: "REPOSITORY_ARCHIVE_MISMATCH"},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			download := validArchive

			if test.download != nil {
				download = test.download
			}

			service := &fakeRepositoryService{index: test.index, status: test.status, download: download, downloadErr: test.downloadErr}
			server, _, _, _ := newRepositoryHandler(t, service, test.repo, "0.7.0", "aarch64")

			defer server.Close()

			version := "1.0.0"

			if test.name == "version not offered" {
				version = "1.1.0"
			}

			response := postRepositoryJSON(t, server, "/api/mgmt/repository/install", map[string]string{"name": "plug", "version": version})

			defer closeResponseBody(t, response.Body)

			var envelope struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}

			if err := json.NewDecoder(response.Body).Decode(&envelope); err != nil {
				t.Fatalf("decode error response: %v", err)
			}

			if envelope.Error.Code != test.wantCode {
				t.Fatalf("error code = %q, want %q (status %d)", envelope.Error.Code, test.wantCode, response.StatusCode)
			}

			if response.StatusCode != test.wantStatus {
				t.Fatalf("HTTP status = %d, want %d for %s", response.StatusCode, test.wantStatus, test.wantCode)
			}
		})
	}
}

func TestRepositoryInstallReturnsUploadStatusesAndOrigin(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")

	for _, test := range []struct {
		name       string
		files      map[string]string
		status     int
		authorName string
		wantName   string
	}{
		{name: "frontend only", files: map[string]string{"manifest.json": repositoryManifest("plug", "1.0.0", false), "index.js": "x"}, status: http.StatusAccepted, wantName: "author"},
		{name: "author name over the cap is cut", files: map[string]string{"manifest.json": repositoryManifest("plug", "1.0.0", false), "index.js": "x"}, status: http.StatusAccepted,
			authorName: strings.Repeat("ж", 70), wantName: strings.Repeat("ж", 64)},
		{name: "backend", files: map[string]string{
			"manifest.json": repositoryManifest("plug", "1.0.0", true), "index.js": "x", "backend/run.sh": "#!/bin/sh\nexit 0\n",
		}, status: http.StatusAccepted, wantName: "author"},
	} {
		t.Run(test.name, func(t *testing.T) {
			archive := makeZip(t, test.files)
			manifestText := test.files["manifest.json"]
			version := repositoryVersion("plug", "1.0.0", "0.7", "aarch64", manifestText, archive)
			index := repositoryIndex("plug", "a-team", version)

			if test.authorName != "" {
				index.Plugins[0].Author.Name = test.authorName
			}

			service := &fakeRepositoryService{index: index, status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID}, download: archive}
			server, store, _, _ := newRepositoryHandler(t, service, pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

			defer server.Close()

			response := postRepositoryJSON(t, server, "/api/mgmt/repository/install", map[string]string{"name": "plug", "version": "1.0.0"})

			defer closeResponseBody(t, response.Body)

			if response.StatusCode != test.status {
				t.Fatalf("install status = %d, want %d", response.StatusCode, test.status)
			}

			var entry ListEntry

			if err := json.NewDecoder(response.Body).Decode(&entry); err != nil {
				t.Fatalf("decode install response: %v", err)
			}

			if entry.Source != state.SourceRegistry || entry.Origin == nil || entry.Origin.KeyID != keyID || entry.Origin.AuthorID != "a-team" ||
				entry.Origin.AuthorName != test.wantName {
				t.Fatalf("entry provenance = %+v source=%q, want author name %q", entry.Origin, entry.Source, test.wantName)
			}

			record, exists := store.Get("plug")

			if !exists || record.Source != state.SourceRegistry || record.Origin == nil || record.Origin.SHA256 != entry.Origin.SHA256 {
				t.Fatalf("stored repository provenance = %+v exists=%t", record, exists)
			}

			if service.lastName != "plug" || service.lastVersion != "1.0.0" || service.lastTarget != "aarch64" {
				t.Fatalf("Download arguments = %q %q %q", service.lastName, service.lastVersion, service.lastTarget)
			}
		})
	}
}

func TestRepositoryInstallAbortsWhenSettingsChangeDuringDownload(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	otherKey, _ := readRepositoryKey(t, "other.pub")
	manifestText := repositoryManifest("plug", "1.0.0", false)
	archive := makeZip(t, map[string]string{"manifest.json": manifestText, "index.js": "x"})
	version := repositoryVersion("plug", "1.0.0", "0.7", "aarch64", manifestText, archive)
	service := &fakeRepositoryService{
		index:    repositoryIndex("plug", "author", version),
		status:   pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID},
		download: archive,
	}
	server, store, _, _ := newRepositoryHandler(t, service,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

	defer server.Close()

	settingsStatus := 0
	service.downloadHook = func() {
		response := postRepositoryJSON(t, server, "/api/mgmt/repository/settings", map[string]string{
			"address": "https://mirror.example.org/plugins/", "publicKey": otherKey,
		})
		settingsStatus = response.StatusCode

		closeResponseBody(t, response.Body)
	}

	response := postRepositoryJSON(t, server, "/api/mgmt/repository/install", map[string]string{"name": "plug", "version": "1.0.0"})

	defer closeResponseBody(t, response.Body)

	var envelope struct {
		Error struct {
			Code   string `json:"code"`
			Detail string `json:"detail"`
		} `json:"error"`
	}

	if err := json.NewDecoder(response.Body).Decode(&envelope); err != nil {
		t.Fatalf("decode stale install response: %v", err)
	}

	if settingsStatus != http.StatusOK {
		t.Fatalf("settings switch during download status = %d, want 200", settingsStatus)
	}

	if response.StatusCode != http.StatusServiceUnavailable || envelope.Error.Code != httpx.CodeRepositoryUnavailable || envelope.Error.Detail != string(pluginrepo.ResultNever) {
		t.Fatalf("stale install response = %d %+v, want unavailable with never detail", response.StatusCode, envelope.Error)
	}

	if _, exists := store.Get("plug"); exists {
		t.Fatal("plugin installed after repository settings changed during download")
	}
}

func TestOtherRepositoryInstallStagesReplacementAndKeepsActiveData(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	_, oldKeyID := readRepositoryKey(t, "other.pub")
	oldManifest := repositoryManifest("hello", "1.0.0", false)
	oldArchive := makeZip(t, map[string]string{"manifest.json": oldManifest, "index.js": "old"})
	newManifest := repositoryManifest("hello", "2.0.0", false)
	newArchive := makeZip(t, map[string]string{"manifest.json": newManifest, "index.js": "new"})
	newVersion := repositoryVersion("hello", "2.0.0", "0.7", "aarch64", newManifest, newArchive)
	service := &fakeRepositoryService{index: repositoryIndex("hello", "a-team", newVersion), status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID}, download: newArchive}
	server, store, handler, cfg := newRepositoryHandler(t, service, pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

	defer server.Close()

	oldOrigin := testPluginOriginForArchive(oldArchive)
	oldOrigin.KeyID = oldKeyID
	oldInstall := httptest.NewRecorder()

	handler.plugins.install(oldInstall, oldArchive, installOrigin{source: state.SourceRegistry, origin: oldOrigin})

	if oldInstall.Code != http.StatusAccepted {
		t.Fatalf("initial repository install status = %d", oldInstall.Code)
	}

	approveName(t, server, "hello")

	dataDir := filepath.Join(filepath.Dir(cfg.UserPluginsDir), "plugin-data", "hello")

	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}

	dataFile := filepath.Join(dataDir, "kept.json")

	if err := os.WriteFile(dataFile, []byte("plugin data"), 0o600); err != nil {
		t.Fatal(err)
	}

	catalog, apiErr := handler.plugins.buildRepositoryCatalog(service.index, service.status, pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}})

	if apiErr != nil || len(catalog.Plugins) != 1 || catalog.Plugins[0].InstallState != "other-repository" {
		t.Fatalf("catalog before replacement = %+v, err %v", catalog, apiErr)
	}

	response := postRepositoryJSON(t, server, "/api/mgmt/repository/install", map[string]string{"name": "hello", "version": "2.0.0"})

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("replacement status = %d, want 202: %s", response.StatusCode, readResponseBody(t, response))
	}

	var entry ListEntry

	if err := json.NewDecoder(response.Body).Decode(&entry); err != nil {
		t.Fatalf("decode replacement response: %v", err)
	}

	if entry.PendingUpdate == nil || entry.PendingUpdate.Entry.Origin == nil || entry.PendingUpdate.Entry.Origin.KeyID != keyID {
		t.Fatalf("replacement response did not record new origin: %+v", entry.PendingUpdate)
	}

	if data, err := os.ReadFile(dataFile); err != nil || string(data) != "plugin data" {
		t.Fatalf("plugin data changed while replacement was staged: %q, %v", data, err)
	}

	record, exists := store.Get("hello")

	if !exists || record.PendingUpdate == nil || record.PendingUpdate.Origin == nil || record.PendingUpdate.Origin.KeyID != keyID {
		t.Fatalf("pending update did not store new origin: %+v exists=%t", record, exists)
	}
}

func TestInstalledFromFileRepositoryInstallStagesReplacement(t *testing.T) {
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
	server, store, handler, cfg := newRepositoryHandler(t, service,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

	defer server.Close()

	initial := httptest.NewRecorder()

	handler.plugins.install(initial, oldArchive, installOrigin{source: state.SourceUpload})

	if initial.Code != http.StatusAccepted {
		t.Fatalf("initial file install status = %d", initial.Code)
	}

	approveName(t, server, "hello")

	dataDir := filepath.Join(filepath.Dir(cfg.UserPluginsDir), "plugin-data", "hello")

	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}

	dataFile := filepath.Join(dataDir, "kept.json")

	if err := os.WriteFile(dataFile, []byte("plugin data"), 0o600); err != nil {
		t.Fatal(err)
	}

	catalog, apiErr := handler.plugins.buildRepositoryCatalog(service.index, service.status,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}})

	if apiErr != nil || len(catalog.Plugins) != 1 || catalog.Plugins[0].InstallState != "installed-from-file" {
		t.Fatalf("catalog before replacement = %+v, err %v", catalog, apiErr)
	}

	response := postRepositoryJSON(t, server, "/api/mgmt/repository/install", map[string]string{"name": "hello", "version": "2.0.0"})

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("file replacement status = %d, want 202: %s", response.StatusCode, readResponseBody(t, response))
	}

	var entry ListEntry

	if err := json.NewDecoder(response.Body).Decode(&entry); err != nil {
		t.Fatalf("decode file replacement response: %v", err)
	}

	if entry.PendingUpdate == nil || entry.PendingUpdate.Entry.Origin == nil || entry.PendingUpdate.Entry.Origin.KeyID != keyID {
		t.Fatalf("file replacement response did not record new origin: %+v", entry.PendingUpdate)
	}

	if data, err := os.ReadFile(dataFile); err != nil || string(data) != "plugin data" {
		t.Fatalf("plugin data changed while file replacement was staged: %q, %v", data, err)
	}

	if record, exists := store.Get("hello"); !exists || record.PendingUpdate == nil {
		t.Fatalf("file replacement did not stage pending update: %+v exists=%t", record, exists)
	}
}

func TestRepositorySettingsForgetBeforeFirstRefreshAfterSwitch(t *testing.T) {
	defaultKey, _ := readRepositoryKey(t, "test.pub")
	customKey, _ := readRepositoryKey(t, "other.pub")
	service := &fakeRepositoryService{index: &pluginrepo.Index{}, status: pluginrepo.Status{Result: pluginrepo.ResultOK}}
	server, store, _, _ := newRepositoryHandler(t, service,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{defaultKey}}, "0.7.0", "aarch64")

	defer server.Close()

	var settingsWrittenBeforeForget bool
	service.forgetHook = func() {
		settings := store.Snapshot().Settings.Repository
		settingsWrittenBeforeForget = settings != nil && settings.URL == "http://127.0.0.1:8181/plugins/" && settings.PublicKey == customKey
	}

	response := postRepositoryJSON(t, server, "/api/mgmt/repository/settings", map[string]string{
		"address": "http://127.0.0.1:8181/plugins/", "publicKey": customKey,
	})

	if response.StatusCode != http.StatusOK {
		defer closeResponseBody(t, response.Body)

		t.Fatalf("settings status = %d: %s", response.StatusCode, readResponseBody(t, response))
	}

	closeResponseBody(t, response.Body)

	if service.index != nil || service.status.Result != pluginrepo.ResultNever {
		t.Fatalf("Forget did not clear catalog: index=%v status=%+v", service.index, service.status)
	}

	if !settingsWrittenBeforeForget {
		t.Fatal("Forget ran before the new repository setting was persisted")
	}

	service.status = pluginrepo.Status{Result: pluginrepo.ResultUnreachable}
	refresh := postRepositoryJSON(t, server, "/api/mgmt/repository/refresh", nil)

	defer closeResponseBody(t, refresh.Body)

	if refresh.StatusCode != http.StatusOK {
		t.Fatalf("refresh status = %d", refresh.StatusCode)
	}

	var refreshStatus repositoryStatusResponse

	if err := json.NewDecoder(refresh.Body).Decode(&refreshStatus); err != nil {
		t.Fatalf("decode refresh status: %v", err)
	}

	if refreshStatus.Address == nil || *refreshStatus.Address != "http://127.0.0.1:8181/plugins/" ||
		refreshStatus.Result != pluginrepo.ResultUnreachable {
		t.Fatalf("refresh response = %+v, want configured address and unreachable result", refreshStatus)
	}

	if len(service.calls) != 2 || service.calls[0] != "forget" || service.calls[1] != "refresh" {
		t.Fatalf("repository calls = %v, want [forget refresh]", service.calls)
	}

	settings := store.Snapshot().Settings.Repository

	if settings == nil || settings.URL != "http://127.0.0.1:8181/plugins/" || settings.PublicKey != customKey {
		t.Fatalf("persisted repository setting = %+v", settings)
	}
}

func TestStaleRepositoryRefreshDoesNotForgetNewerCatalog(t *testing.T) {
	key, _ := readRepositoryKey(t, "test.pub")
	indexPath := filepath.Join("..", "pluginrepo", "testdata", "repository", "index", "valid", "complete.json")
	index, err := os.ReadFile(indexPath)
	if err != nil {
		t.Fatalf("read valid repository index: %v", err)
	}

	signature := signRepositoryIndex(t, index)
	serveIndex := http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/plugins/index.json":
			writer.WriteHeader(http.StatusOK)

			_, _ = writer.Write(index)
		case "/plugins/index.json.sig":
			writer.WriteHeader(http.StatusOK)

			_, _ = writer.Write(signature)
		default:
			http.NotFound(writer, request)
		}
	})
	repositoryServerA := httptest.NewServer(serveIndex)

	defer repositoryServerA.Close()

	repositoryServerB := httptest.NewServer(serveIndex)

	defer repositoryServerB.Close()

	repoA := pluginrepo.Repo{URL: repositoryServerA.URL + "/plugins/", Keys: []string{key}}
	repoB := pluginrepo.Repo{URL: repositoryServerB.URL + "/plugins/", Keys: []string{key}}
	realService, err := pluginrepo.New(pluginrepo.Config{Dir: filepath.Join(t.TempDir(), "repository"), ActiveRepo: repoA})
	if err != nil {
		t.Fatalf("open plugin repository service: %v", err)
	}

	gatedService := &gatedRefreshRepositoryService{
		Service: realService, gatedURL: repoA.URL, refreshStarted: make(chan struct{}), refreshRelease: make(chan struct{}),
	}
	server, _, handler, _ := newRepositoryHandler(t, gatedService, repoA, "0.7.0", "aarch64")

	defer server.Close()

	mux := http.NewServeMux()

	handler.Register(mux)

	var releaseOnce sync.Once
	releaseRefresh := func() {
		releaseOnce.Do(func() { close(gatedService.refreshRelease) })
	}

	defer releaseRefresh()

	refreshResponse := httptest.NewRecorder()
	refreshRequest := httptest.NewRequest(http.MethodPost, "/api/mgmt/repository/refresh", nil)

	refreshRequest.Header.Set("X-Mndw-Csrf", "1")

	refreshDone := make(chan struct{})

	go func() {
		mux.ServeHTTP(refreshResponse, refreshRequest)
		close(refreshDone)
	}()

	select {
	case <-gatedService.refreshStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("repository A refresh did not store its catalog")
	}

	settingsResponse := postRepositoryJSON(t, server, "/api/mgmt/repository/settings", map[string]string{"address": repoB.URL})

	if settingsResponse.StatusCode != http.StatusOK {
		defer closeResponseBody(t, settingsResponse.Body)

		t.Fatalf("settings switch status = %d, want 200: %s", settingsResponse.StatusCode, readResponseBody(t, settingsResponse))
	}

	closeResponseBody(t, settingsResponse.Body)

	newRefresh := postRepositoryJSON(t, server, "/api/mgmt/repository/refresh", nil)

	if newRefresh.StatusCode != http.StatusOK {
		defer closeResponseBody(t, newRefresh.Body)

		t.Fatalf("repository B refresh status = %d: %s", newRefresh.StatusCode, readResponseBody(t, newRefresh))
	}

	var newStatus repositoryStatusResponse

	if err := json.NewDecoder(newRefresh.Body).Decode(&newStatus); err != nil {
		closeResponseBody(t, newRefresh.Body)
		t.Fatalf("decode repository B status: %v", err)
	}

	closeResponseBody(t, newRefresh.Body)

	if newStatus.Address == nil || *newStatus.Address != repoB.URL || newStatus.Result != pluginrepo.ResultOK {
		t.Fatalf("repository B status = %+v, want successful mirror refresh", newStatus)
	}

	releaseRefresh()

	select {
	case <-refreshDone:
	case <-time.After(5 * time.Second):
		t.Fatal("stale refresh did not finish after release")
	}

	if refreshResponse.Code != http.StatusOK {
		t.Fatalf("stale refresh status = %d, want 200", refreshResponse.Code)
	}

	var refreshStatus repositoryStatusResponse

	if err := json.NewDecoder(refreshResponse.Body).Decode(&refreshStatus); err != nil {
		t.Fatalf("decode stale refresh response: %v", err)
	}

	if refreshStatus.Address == nil || *refreshStatus.Address != repoB.URL || refreshStatus.Result != pluginrepo.ResultOK || refreshStatus.KeyID == nil {
		t.Fatalf("stale refresh response = %+v, want current mirror status", refreshStatus)
	}

	catalogRecorder := httptest.NewRecorder()

	mux.ServeHTTP(catalogRecorder, httptest.NewRequest(http.MethodGet, "/api/mgmt/repository/catalog", nil))

	var catalog repositoryCatalogResponse

	if catalogRecorder.Code != http.StatusOK || json.NewDecoder(catalogRecorder.Body).Decode(&catalog) != nil {
		t.Fatalf("catalog response status = %d body=%s", catalogRecorder.Code, catalogRecorder.Body.String())
	}

	if catalog.Result != pluginrepo.ResultOK || len(catalog.Plugins) == 0 {
		t.Fatalf("catalog after stale refresh = %+v, want repository B catalog", catalog)
	}
}

func TestRepositoryRefreshDiscardsResultWhenSettingsSwitchDuringGap(t *testing.T) {
	key, _ := readRepositoryKey(t, "test.pub")
	indexPath := filepath.Join("..", "pluginrepo", "testdata", "repository", "index", "valid", "complete.json")
	index, err := os.ReadFile(indexPath)
	if err != nil {
		t.Fatalf("read valid repository index: %v", err)
	}

	signature := signRepositoryIndex(t, index)
	repositoryServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/plugins/index.json":
			writer.WriteHeader(http.StatusOK)

			_, _ = writer.Write(index)
		case "/plugins/index.json.sig":
			writer.WriteHeader(http.StatusOK)

			_, _ = writer.Write(signature)
		default:
			http.NotFound(writer, request)
		}
	}))

	defer repositoryServer.Close()

	repoA := pluginrepo.Repo{URL: repositoryServer.URL + "/plugins/", Keys: []string{key}}
	realService, err := pluginrepo.New(pluginrepo.Config{Dir: filepath.Join(t.TempDir(), "repository"), ActiveRepo: repoA})
	if err != nil {
		t.Fatalf("open plugin repository service: %v", err)
	}

	gatedService := &gatedRefreshRepositoryService{
		Service: realService, gateBefore: true, refreshStarted: make(chan struct{}), refreshRelease: make(chan struct{}),
	}
	server, _, handler, _ := newRepositoryHandler(t, gatedService, repoA, "0.7.0", "aarch64")

	defer server.Close()

	mux := http.NewServeMux()

	handler.Register(mux)

	var releaseOnce sync.Once
	releaseRefresh := func() {
		releaseOnce.Do(func() { close(gatedService.refreshRelease) })
	}

	defer releaseRefresh()

	refreshResponse := httptest.NewRecorder()
	refreshRequest := httptest.NewRequest(http.MethodPost, "/api/mgmt/repository/refresh", nil)

	refreshRequest.Header.Set("X-Mndw-Csrf", "1")

	refreshDone := make(chan struct{})

	go func() {
		mux.ServeHTTP(refreshResponse, refreshRequest)
		close(refreshDone)
	}()

	select {
	case <-gatedService.refreshStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("refresh did not reach the pre-refresh gate")
	}

	settingsResponse := postRepositoryJSON(t, server, "/api/mgmt/repository/settings", map[string]string{
		"address": "https://mirror.example.org/plugins/",
	})

	if settingsResponse.StatusCode != http.StatusOK {
		defer closeResponseBody(t, settingsResponse.Body)

		t.Fatalf("settings switch status = %d, want 200: %s", settingsResponse.StatusCode, readResponseBody(t, settingsResponse))
	}

	closeResponseBody(t, settingsResponse.Body)

	releaseRefresh()

	select {
	case <-refreshDone:
	case <-time.After(5 * time.Second):
		t.Fatal("stale refresh did not finish after release")
	}

	if refreshResponse.Code != http.StatusOK {
		t.Fatalf("stale refresh status = %d, want 200", refreshResponse.Code)
	}

	var refreshStatus repositoryStatusResponse

	if err := json.NewDecoder(refreshResponse.Body).Decode(&refreshStatus); err != nil {
		t.Fatalf("decode stale refresh response: %v", err)
	}

	if refreshStatus.Address == nil || *refreshStatus.Address != "https://mirror.example.org/plugins/" ||
		refreshStatus.Result != pluginrepo.ResultNever || refreshStatus.KeyID != nil {
		t.Fatalf("stale refresh response = %+v, want current mirror with never status", refreshStatus)
	}

	catalogRecorder := httptest.NewRecorder()

	mux.ServeHTTP(catalogRecorder, httptest.NewRequest(http.MethodGet, "/api/mgmt/repository/catalog", nil))

	var catalog repositoryCatalogResponse

	if catalogRecorder.Code != http.StatusOK || json.NewDecoder(catalogRecorder.Body).Decode(&catalog) != nil {
		t.Fatalf("catalog response status = %d body=%s", catalogRecorder.Code, catalogRecorder.Body.String())
	}

	if catalog.Result != pluginrepo.ResultNever || len(catalog.Plugins) != 0 {
		t.Fatalf("catalog after stale refresh = %+v, want empty never result", catalog)
	}
}

func TestRepositorySettingsAnswersSavedValueWhenForgetFails(t *testing.T) {
	defaultKey, _ := readRepositoryKey(t, "test.pub")
	customKey, _ := readRepositoryKey(t, "other.pub")
	service := &fakeRepositoryService{
		index: &pluginrepo.Index{}, status: pluginrepo.Status{Result: pluginrepo.ResultOK}, forgetErr: fmt.Errorf("store cleanup failed"),
	}
	server, store, _, _ := newRepositoryHandler(t, service,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{defaultKey}}, "0.7.0", "aarch64")

	defer server.Close()

	response := postRepositoryJSON(t, server, "/api/mgmt/repository/settings", map[string]string{
		"address": "https://mirror.example.org/plugins/", "publicKey": customKey,
	})

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusOK {
		t.Fatalf("settings status = %d, want saved settings with 200", response.StatusCode)
	}

	var status repositoryStatusResponse

	if err := json.NewDecoder(response.Body).Decode(&status); err != nil {
		t.Fatalf("decode settings response: %v", err)
	}

	if status.Address == nil || *status.Address != "https://mirror.example.org/plugins/" || status.IsDefault {
		t.Fatalf("settings response = %+v, want saved mirror settings", status)
	}

	if saved := store.Snapshot().Settings.Repository; saved == nil || saved.URL != *status.Address || saved.PublicKey != customKey {
		t.Fatalf("stored settings = %+v, want saved mirror settings", saved)
	}
}

func TestAddressOnlyRepositoryKeepsDefaultKeysForInstallState(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	archive := []byte("archive")
	index := repositoryIndex("plug", "author",
		repositoryVersion("plug", "1.0.0", "0.7", "aarch64", repositoryManifest("plug", "1.0.0", false), archive),
	)
	service := &fakeRepositoryService{status: pluginrepo.Status{Result: pluginrepo.ResultOK}}
	server, store, handler, _ := newRepositoryHandler(t, service,
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

	defer server.Close()

	response := postRepositoryJSON(t, server, "/api/mgmt/repository/settings", map[string]string{
		"address": "https://mirror.example.org/plugins/",
	})

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusOK {
		t.Fatalf("address-only settings status = %d: %s", response.StatusCode, readResponseBody(t, response))
	}

	var status repositoryStatusResponse

	if err := json.NewDecoder(response.Body).Decode(&status); err != nil {
		t.Fatalf("decode address-only settings response: %v", err)
	}

	if status.Address == nil || *status.Address != "https://mirror.example.org/plugins/" || status.IsDefault {
		t.Fatalf("address-only settings response = %+v, want saved mirror", status)
	}

	settings := store.Snapshot().Settings.Repository

	if settings == nil || settings.PublicKey != "" || len(service.calls) != 1 || service.calls[0] != "forget" ||
		handler.plugins.repositoryGeneration != 1 {
		t.Fatalf("address-only switch settings=%+v calls=%v generation=%d", settings, service.calls,
			handler.plugins.repositoryGeneration)
	}

	repo, isDefault := handler.plugins.activeRepository()

	if isDefault || repo.URL != settings.URL || len(repo.Keys) != 1 || repo.Keys[0] != key {
		t.Fatalf("active mirror = %+v, isDefault=%t, want compiled default key", repo, isDefault)
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["plug"] = &state.Plugin{
			Name: "plug", Source: state.SourceRegistry, Type: "widget", Version: "1.0.0", Label: "plug",
			Approval: state.ApprovalApproved, Enabled: true,
			Manifest: json.RawMessage(repositoryManifest("plug", "1.0.0", false)),
			Origin:   &state.PluginOrigin{KeyID: keyID, AuthorID: "author", SHA256: strings.Repeat("a", 64)},
		}

		return nil
	}); err != nil {
		t.Fatalf("save installed plugin: %v", err)
	}

	service.index = index
	service.status = pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID}
	catalog, apiErr := handler.plugins.buildRepositoryCatalog(index, service.status, repo)

	if apiErr != nil {
		t.Fatalf("build mirror catalog: %v", apiErr)
	}

	if len(catalog.Plugins) != 1 || catalog.Plugins[0].InstallState != "installed" {
		t.Fatalf("mirror install state = %+v, want installed with compiled default key", catalog.Plugins)
	}
}

func TestResolveRepository(t *testing.T) {
	defaultKey, _ := readRepositoryKey(t, "test.pub")
	customKey, _ := readRepositoryKey(t, "other.pub")
	defaultRepo := pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{defaultKey}}

	for _, test := range []struct {
		name      string
		settings  *state.RepositorySettings
		wantRepo  pluginrepo.Repo
		isDefault bool
	}{
		{name: "compiled default", wantRepo: defaultRepo, isDefault: true},
		{
			name: "address only", settings: &state.RepositorySettings{URL: "https://mirror.example.org/plugins/"},
			wantRepo: pluginrepo.Repo{URL: "https://mirror.example.org/plugins/", Keys: []string{defaultKey}},
		},
		{
			name: "address and key", settings: &state.RepositorySettings{URL: "https://mirror.example.org/plugins/", PublicKey: customKey},
			wantRepo: pluginrepo.Repo{URL: "https://mirror.example.org/plugins/", Keys: []string{customKey}},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			repo, isDefault := ResolveRepository(test.settings, defaultRepo)

			if !sameRepository(repo, test.wantRepo) || isDefault != test.isDefault {
				t.Fatalf("ResolveRepository() = %+v, %t; want %+v, %t", repo, isDefault, test.wantRepo, test.isDefault)
			}
		})
	}
}

func TestAddressOnlyRepositoryRequiresDefaultKey(t *testing.T) {
	server, _, _, _ := newRepositoryHandler(t, &fakeRepositoryService{}, pluginrepo.Repo{}, "dev", "aarch64")

	defer server.Close()

	response := postRepositoryJSON(t, server, "/api/mgmt/repository/settings", map[string]string{
		"address": "https://mirror.example.org/plugins/",
	})

	defer closeResponseBody(t, response.Body)

	var envelope struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
			Detail  string `json:"detail"`
		} `json:"error"`
	}

	if response.StatusCode != http.StatusBadRequest || json.NewDecoder(response.Body).Decode(&envelope) != nil {
		t.Fatalf("address-only settings status = %d body=%s", response.StatusCode, readResponseBody(t, response))
	}

	if envelope.Error.Code != httpx.CodeBadRequest || envelope.Error.Detail != "publicKey" ||
		envelope.Error.Message != "a public key is required because this device has no default repository key" {
		t.Fatalf("address-only settings error = %+v, want missing-default-key error", envelope.Error)
	}
}

func TestRepositorySettingsValidationAndDefaultClear(t *testing.T) {
	key, _ := readRepositoryKey(t, "test.pub")

	for _, test := range []struct {
		name       string
		body       map[string]any
		wantDetail string
	}{
		{name: "bad address", body: map[string]any{"address": "ftp://example.org/", "publicKey": key}, wantDetail: "address"},
		{name: "bad key", body: map[string]any{"address": "https://example.org/", "publicKey": "not-a-key"}, wantDetail: "publicKey"},
		{name: "empty key", body: map[string]any{"address": "https://example.org/", "publicKey": ""}, wantDetail: "publicKey"},
		{name: "non-string key", body: map[string]any{"address": "https://example.org/", "publicKey": 42}, wantDetail: "publicKey"},
		{name: "default combined with address", body: map[string]any{"useDefault": true, "address": "https://example.org/"}, wantDetail: "useDefault"},
		{name: "default false", body: map[string]any{"useDefault": false}, wantDetail: "useDefault"},
	} {
		t.Run(test.name, func(t *testing.T) {
			server, _, _, _ := newRepositoryHandler(t, &fakeRepositoryService{}, pluginrepo.Repo{}, "dev", "aarch64")

			defer server.Close()

			response := postRepositoryJSON(t, server, "/api/mgmt/repository/settings", test.body)

			defer closeResponseBody(t, response.Body)

			if response.StatusCode != http.StatusBadRequest {
				t.Fatalf("settings status = %d, want 400", response.StatusCode)
			}

			var envelope struct {
				Error struct {
					Detail string `json:"detail"`
				} `json:"error"`
			}

			if err := json.NewDecoder(response.Body).Decode(&envelope); err != nil {
				t.Fatalf("decode settings error: %v", err)
			}

			if envelope.Error.Detail != test.wantDetail {
				t.Fatalf("settings error detail = %q, want %q", envelope.Error.Detail, test.wantDetail)
			}
		})
	}

	service := &fakeRepositoryService{index: &pluginrepo.Index{}, status: pluginrepo.Status{Result: pluginrepo.ResultOK}}
	server, store, _, _ := newRepositoryHandler(t, service, pluginrepo.Repo{URL: "https://default.example.org/", Keys: []string{key}}, "dev", "aarch64")

	defer server.Close()

	if err := store.Mutate(func(st *state.State) error {
		st.Settings.Repository = &state.RepositorySettings{URL: "http://mirror.example.org/", PublicKey: key}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	response := postRepositoryJSON(t, server, "/api/mgmt/repository/settings", map[string]bool{"useDefault": true})

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusOK || store.Snapshot().Settings.Repository != nil || len(service.calls) != 1 || service.calls[0] != "forget" {
		t.Fatalf("default clear status=%d settings=%+v calls=%v", response.StatusCode, store.Snapshot().Settings.Repository, service.calls)
	}
}

func TestRepositoryPostRoutesRequireCSRF(t *testing.T) {
	service := &fakeRepositoryService{}
	server, _, _, _ := newRepositoryHandler(t, service, pluginrepo.Repo{}, "dev", "aarch64")

	defer server.Close()

	for _, path := range []string{
		"/api/mgmt/repository/settings", "/api/mgmt/repository/refresh", "/api/mgmt/repository/install",
	} {
		request, err := http.NewRequest(http.MethodPost, server.URL+path, strings.NewReader("{}"))
		if err != nil {
			t.Fatal(err)
		}

		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}

		closeResponseBody(t, response.Body)

		if response.StatusCode != http.StatusForbidden {
			t.Errorf("POST %s status = %d, want 403", path, response.StatusCode)
		}
	}
}

func readResponseBody(t *testing.T, response *http.Response) string {
	t.Helper()

	data, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}

	return string(data)
}
