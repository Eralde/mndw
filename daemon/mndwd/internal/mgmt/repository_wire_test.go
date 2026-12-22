package mgmt

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"mndwd/internal/pluginrepo"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

func TestRepositoryWireGoldenFixtures(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	checkedAt := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	expiresAt := time.Date(2027, 6, 18, 10, 0, 0, 0, time.UTC)
	status := pluginrepo.Status{Result: pluginrepo.ResultOK, CheckedAt: &checkedAt, ExpiresAt: &expiresAt, KeyID: "7af2c35dafbd16ba"}
	server, _, _, _ := newRepositoryHandler(t, &fakeRepositoryService{status: status},
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")
	defer server.Close()
	assertRepositoryStatusGolden(t, server, "repository-status.json")

	neverServer, neverStore, _, _ := newRepositoryHandler(t, &fakeRepositoryService{status: pluginrepo.Status{Result: pluginrepo.ResultNever}},
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")
	defer neverServer.Close()
	if err := neverStore.Mutate(func(st *state.State) error {
		st.Settings.Repository = &state.RepositorySettings{URL: "https://mirror.example.org/plugins/", PublicKey: key}
		return nil
	}); err != nil {
		t.Fatalf("set repository override: %v", err)
	}
	assertRepositoryStatusGolden(t, neverServer, "repository-status-never.json")

	staleCheckedAt := time.Date(2027, 7, 1, 8, 30, 0, 0, time.UTC)
	staleStatus := pluginrepo.Status{
		Result: pluginrepo.ResultUnreachable, CheckedAt: &staleCheckedAt, ExpiresAt: &expiresAt,
		Stale: true, KeyID: "7af2c35dafbd16ba",
	}
	staleServer, _, _, _ := newRepositoryHandler(t, &fakeRepositoryService{status: staleStatus},
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")
	defer staleServer.Close()
	assertRepositoryStatusGolden(t, staleServer, "repository-status-stale.json")

	emptyServer, _, _, _ := newRepositoryHandler(t, &fakeRepositoryService{status: pluginrepo.Status{Result: pluginrepo.ResultNever}},
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")
	defer emptyServer.Close()
	assertRepositoryCatalogGolden(t, emptyServer, "repository-catalog-empty.json")

	catalogServer, store, handler, _ := newRepositoryHandler(t, &fakeRepositoryService{},
		pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")
	defer catalogServer.Close()
	fixture := readWireFixture(t, "repository-catalog.json")
	var expected repositoryCatalogResponse
	if err := json.Unmarshal(fixture, &expected); err != nil {
		t.Fatalf("decode repository catalog fixture: %v", err)
	}
	index := repositoryIndexFromCatalogFixture(t, expected)
	if err := seedCatalogWireRecords(store, expected, keyID); err != nil {
		t.Fatalf("seed catalog state: %v", err)
	}
	handler.plugins.pluginSource = repositoryBuiltinSource{plugins: []*registry.Plugin{{Name: "sample-builtin"}}}
	handler.plugins.repository = &fakeRepositoryService{
		index:  index,
		status: pluginrepo.Status{Result: pluginrepo.ResultOK, CheckedAt: &checkedAt, ExpiresAt: &expiresAt},
	}
	assertRepositoryCatalogGolden(t, catalogServer, "repository-catalog.json")

	enums := map[string]any{
		"results":        []string{"never", "ok", "not-configured", "unreachable", "tls-roots-missing", "clock-not-set", "bad-signature", "invalid", "unsupported-format", "older-than-seen"},
		"compatibility":  []string{"ok", "built-for-older-mndw", "needs-newer-mndw", "no-archive-for-this-device"},
		"archiveTargets": []string{"aarch64", "mips", "mipsel", "any"},
		"errorCodes": []string{
			"REPOSITORY_NOT_CONFIGURED", "REPOSITORY_UNAVAILABLE", "REPOSITORY_VERSION_NOT_FOUND",
			"REPOSITORY_INCOMPATIBLE", "REPOSITORY_DOWNLOAD_FAILED", "REPOSITORY_ARCHIVE_MISMATCH",
		},
		"installStates": []string{"not-installed", "installed", "installed-from-file", "other-repository", "builtin"},
	}
	enumJSON, err := json.Marshal(enums)
	if err != nil {
		t.Fatal(err)
	}
	assertWireGolden(t, "repository-enums.json", enumJSON)
}

func assertRepositoryStatusGolden(t *testing.T, server *httptest.Server, fixture string) {
	t.Helper()
	response, err := http.Get(server.URL + "/api/mgmt/repository")
	if err != nil {
		t.Fatalf("GET repository status: %v", err)
	}
	assertWireGolden(t, fixture, readBody(t, response, http.StatusOK))
}

func assertRepositoryCatalogGolden(t *testing.T, server *httptest.Server, fixture string) {
	t.Helper()
	response, err := http.Get(server.URL + "/api/mgmt/repository/catalog")
	if err != nil {
		t.Fatalf("GET repository catalog: %v", err)
	}
	assertWireGolden(t, fixture, readBody(t, response, http.StatusOK))
}

func repositoryIndexFromCatalogFixture(t *testing.T, fixture repositoryCatalogResponse) *pluginrepo.Index {
	t.Helper()
	index := &pluginrepo.Index{Plugins: make([]pluginrepo.Plugin, 0, len(fixture.Plugins))}
	for _, row := range fixture.Plugins {
		version := pluginrepo.Version{
			Name: row.Name, Version: row.Version, Mndw: row.Mndw,
			Manifest: json.RawMessage(repositoryManifest(row.Name, row.Version, row.Archive != nil && row.Archive.Target != "any")),
			Texts:    row.Texts, Archives: map[string]pluginrepo.Archive{},
		}
		if row.Archive == nil {
			version.Archives["mips"] = pluginrepo.Archive{
				Path: "archives/" + row.Name + "/" + row.Version + "/mips.zip", Size: 1, SHA256: strings.Repeat("a", 64),
			}
		} else {
			version.Archives[row.Archive.Target] = pluginrepo.Archive{
				Path: row.Archive.Path, Size: row.Archive.Size, SHA256: row.Archive.SHA256,
			}
		}
		plugin := pluginrepo.Plugin{Name: row.Name, Author: row.Author, Source: row.Source, License: row.License, Versions: []pluginrepo.Version{version}}
		if row.Name == "sample-lines" {
			secondManifest := repositoryManifest(row.Name, "1.3.0", false)
			second := repositoryVersion(row.Name, "1.3.0", "0.8", "any", secondManifest, []byte("other"))
			plugin.Versions = append(plugin.Versions, second)
		}
		index.Plugins = append(index.Plugins, plugin)
	}

	return index
}

func seedCatalogWireRecords(store *state.Store, fixture repositoryCatalogResponse, keyID string) error {
	return store.Mutate(func(st *state.State) error {
		for _, row := range fixture.Plugins {
			if row.InstallState == "not-installed" {
				continue
			}
			version := row.InstalledVersion
			if version == nil {
				version = stringPointer("1.0.0")
			}
			source := state.SourceUpload
			var origin *state.PluginOrigin
			if row.InstallState == "installed" {
				source = state.SourceRegistry
				origin = &state.PluginOrigin{KeyID: keyID, AuthorID: row.Author.ID, SHA256: strings.Repeat("a", 64)}
			} else if row.InstallState == "other-repository" {
				source = state.SourceRegistry
				origin = &state.PluginOrigin{KeyID: "ffffffffffffffff", AuthorID: row.Author.ID, SHA256: strings.Repeat("b", 64)}
			} else if row.InstallState == "builtin" {
				source = state.SourceBuiltin
			}
			st.Plugins[row.Name] = &state.Plugin{
				Name: row.Name, Source: source, Type: "widget", Version: *version, Label: row.Name,
				Approval: state.ApprovalApproved, Enabled: true,
				Manifest: json.RawMessage(repositoryManifest(row.Name, *version, false)), Origin: origin,
			}
		}
		return nil
	})
}
