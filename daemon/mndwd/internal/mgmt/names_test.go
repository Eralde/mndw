package mgmt

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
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
	"mndwd/internal/manifest"
	"mndwd/internal/state"
)

const namesManifestTemplate = `{"manifestVersion":1,"name":"NAME","version":"VERSION","type":"widget","label":"Manifest NAME","description":"Manifest description","removalNote":"Manifest removal note","entry":"index.js","size":{"w":4,"h":3},"i18n":{"defaultLocale":"en","locales":{"en":"i18n/en.json","ru":"i18n/ru.json"}}}`

func namesManifest(name, version string) string {
	return strings.NewReplacer("NAME", name, "VERSION", version).Replace(namesManifestTemplate)
}

func newNamesHarness(t *testing.T) (*httptest.Server, *state.Store, Config, *lockedBuffer) {
	t.Helper()

	logs := &lockedBuffer{}
	srv, store, _, cfg := newLifecycleHarnessWith(t, passthroughRuntime{}, nil, func(cfg *Config) {
		cfg.Logger = slog.New(slog.NewTextHandler(logs, nil))
	})

	return srv, store, cfg, logs
}

func writeCatalog(t *testing.T, dir, locale, contents string) {
	t.Helper()

	path := filepath.Join(dir, "i18n", locale+".json")

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(path, []byte(contents), 0o644); err != nil {
		t.Fatal(err)
	}
}

func writeCatalogGzip(t *testing.T, dir, locale, contents string) {
	t.Helper()

	path := filepath.Join(dir, "i18n", locale+".json.gz")

	writeGzipFile(t, path, contents)
}

func writeGzipFile(t *testing.T, path, contents string) int64 {
	t.Helper()

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}

	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}

	writer := gzip.NewWriter(file)

	if _, err := io.WriteString(writer, contents); err != nil {
		t.Fatal(err)
	}

	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	if err := file.Close(); err != nil {
		t.Fatal(err)
	}

	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	return info.Size()
}

func TestReadCatalogNameDropsRemovalNoteOverLimit(t *testing.T) {
	dir := t.TempDir()

	writeCatalog(t, dir, "en", `{"manifest.label":"English","manifest.removalNote":"`+strings.Repeat("x", 401)+`"}`)

	name, err := readCatalogName(dir, "i18n/en.json")
	if err != nil {
		t.Fatalf("read oversized removal note catalog: %v", err)
	}

	if name != (PluginName{Label: "English"}) {
		t.Fatalf("oversized removal note = %+v, want it treated as missing", name)
	}

	note := strings.Repeat("😀", 400)

	writeCatalog(t, dir, "en", `{"manifest.removalNote":"`+note+`"}`)

	name, err = readCatalogName(dir, "i18n/en.json")
	if err != nil {
		t.Fatalf("read 400-rune removal note catalog: %v", err)
	}

	if name.RemovalNote != note {
		t.Fatalf("400-rune removal note was not kept: got %d runes", len([]rune(name.RemovalNote)))
	}
}

func TestReadPluginNamesFromBuiltinWithOnlyGzipCatalog(t *testing.T) {
	name := "gzip-builtin"
	dir := filepath.Join(t.TempDir(), "www", "plugins", name)
	manifestJSON := strings.Replace(namesManifest(name, "1.0.0"), `,"ru":"i18n/ru.json"`, "", 1)

	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(manifestJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	m, err := manifest.Validate([]byte(manifestJSON))
	if err != nil {
		t.Fatal(err)
	}

	writeCatalogGzip(t, dir, "en", `{"manifest.label":"English"}`)

	logs := &lockedBuffer{}
	logger := slog.New(slog.NewTextHandler(logs, nil))
	entry := readPluginNames(logger, name, dir, m, &nameCacheEntry{})

	assertNames(t, entry.names, map[string]PluginName{"en": {Label: "English"}})

	if got := logs.String(); got != "" {
		t.Fatalf("logged a warning for gzip-only catalog: %s", got)
	}
}

func TestReadPluginNamesMixesPlainAndGzipCatalogs(t *testing.T) {
	name := "mixed-catalogs"
	dir := filepath.Join(t.TempDir(), "plugins", name)
	m, err := manifest.Validate([]byte(namesManifest(name, "1.0.0")))
	if err != nil {
		t.Fatal(err)
	}

	writeCatalog(t, dir, "en", `{"manifest.label":"English"}`)
	writeCatalogGzip(t, dir, "ru", `{"manifest.label":"Русский"}`)

	logs := &lockedBuffer{}
	entry := readPluginNames(slog.New(slog.NewTextHandler(logs, nil)), name, dir, m, &nameCacheEntry{})

	assertNames(t, entry.names, map[string]PluginName{"en": {Label: "English"}, "ru": {Label: "Русский"}})

	if got := logs.String(); got != "" {
		t.Fatalf("logged a warning for mixed plain and gzip catalogs: %s", got)
	}
}

func TestReadPluginNamesRejectsOversizedGzipCatalog(t *testing.T) {
	name := "oversized-gzip-catalog"
	dir := filepath.Join(t.TempDir(), "plugins", name)
	m, err := manifest.Validate([]byte(namesManifest(name, "1.0.0")))
	if err != nil {
		t.Fatal(err)
	}

	writeCatalog(t, dir, "en", `{"manifest.label":"English"}`)

	oversized := `{"manifest.label":"` + strings.Repeat("x", maxNameCatalogBytes) + `"}`

	writeCatalogGzip(t, dir, "ru", oversized)

	compressedPath := filepath.Join(dir, "i18n", "ru.json.gz")
	info, err := os.Stat(compressedPath)
	if err != nil {
		t.Fatal(err)
	}

	if info.Size() >= maxNameCatalogBytes {
		t.Fatalf("compressed test catalog is %d bytes, want less than %d", info.Size(), maxNameCatalogBytes)
	}

	entry := readPluginNames(nil, name, dir, m, &nameCacheEntry{})

	assertNames(t, entry.names, map[string]PluginName{"en": {Label: "English"}})

	if entry.missing["ru"] {
		t.Fatal("oversized gzip catalog was treated as missing")
	}
}

func TestReadPluginNamesRejectsCorruptGzipAndLogsOnce(t *testing.T) {
	name := "corrupt-gzip-catalog"
	dir := filepath.Join(t.TempDir(), "www", "plugins", name)
	m, err := manifest.Validate([]byte(namesManifest(name, "1.0.0")))
	if err != nil {
		t.Fatal(err)
	}

	writeCatalog(t, dir, "en", `{"manifest.label":"English"}`)

	corruptPath := filepath.Join(dir, "i18n", "ru.json.gz")

	if err := os.MkdirAll(filepath.Dir(corruptPath), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(corruptPath, []byte("not gzip"), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := readCatalogName(dir, "i18n/ru.json"); err == nil || errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("corrupt gzip catalog error = %v, want non-missing read error", err)
	}

	logs := &lockedBuffer{}
	api := &pluginsAPI{
		logger:          slog.New(slog.NewTextHandler(logs, nil)),
		names:           newNameCache(),
		activationGates: backend.NewActivationGateRegistry(),
	}
	var entry ListEntry

	for range 3 {
		entry = api.entryFrom(m, state.SourceBuiltin, state.ApprovalApproved, false, dir, time.Time{})

		assertNames(t, entry.Names, map[string]PluginName{"en": {Label: "English"}})
	}

	if entry.Label != "Manifest "+name || entry.Description != "Manifest description" || entry.RemovalNote != "Manifest removal note" {
		t.Fatalf("corrupt gzip catalog did not preserve manifest strings: %+v", entry)
	}

	if api.names.entries[name].missing["ru"] {
		t.Fatal("corrupt gzip catalog was treated as missing")
	}

	if got := strings.Count(logs.String(), "plugin catalog names unavailable"); got != 1 {
		t.Fatalf("logged %d times for corrupt gzip catalog, want once:\n%s", got, logs.String())
	}
}

func listNames(t *testing.T, srv *httptest.Server) map[string]map[string]PluginName {
	t.Helper()

	resp, err := http.Get(srv.URL + "/api/mgmt/list")
	if err != nil {
		t.Fatalf("GET list: %v", err)
	}

	var body struct {
		Plugins []struct {
			Name  string                `json:"name"`
			Names map[string]PluginName `json:"names"`
		} `json:"plugins"`
	}

	if err := json.Unmarshal(readBody(t, resp, http.StatusOK), &body); err != nil {
		t.Fatalf("decode list: %v", err)
	}

	out := make(map[string]map[string]PluginName, len(body.Plugins))

	for _, plugin := range body.Plugins {
		out[plugin.Name] = plugin.Names
	}

	return out
}

func assertNames(t *testing.T, got map[string]PluginName, want map[string]PluginName) {
	t.Helper()

	if !reflect.DeepEqual(got, want) {
		t.Fatalf("names = %#v, want %#v", got, want)
	}
}

// Every listed plugin carries its translated names whatever its state: running, disabled, and pending in staging,
// which the daemon does not serve as static files.
func TestListEntryCarriesTranslatedNamesInEveryState(t *testing.T) {
	srv, store, cfg, _ := newNamesHarness(t)
	installedAt := time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)

	seedGoldenPlugin(t, store, "on", state.ApprovalApproved, true, namesManifest("on", "1.0.0"), installedAt)
	seedGoldenPlugin(t, store, "off", state.ApprovalApproved, false, namesManifest("off", "1.0.0"), installedAt)
	seedGoldenPlugin(t, store, "waiting", state.ApprovalPending, false, namesManifest("waiting", "1.0.0"), installedAt)

	for _, dir := range []string{
		filepath.Join(cfg.UserPluginsDir, "on"),
		filepath.Join(cfg.UserPluginsDir, "off"),
		filepath.Join(cfg.StagingDir, "waiting"),
	} {
		writeCatalog(t, dir, "en", `{"manifest":{"label":"English","description":"English description","removalNote":"English removal note"}}`)
		writeCatalog(t, dir, "ru", `{"manifest.label":"Русский"}`)
	}

	names := listNames(t, srv)
	want := map[string]PluginName{
		"en": {Label: "English", Description: "English description", RemovalNote: "English removal note"},
		"ru": {Label: "Русский"},
	}

	for _, plugin := range []string{"on", "off", "waiting"} {
		t.Run(plugin, func(t *testing.T) {
			assertNames(t, names[plugin], want)
		})
	}
}

func TestStagedUpdateListProjectionCachesNamesSeparatelyWithoutRuntimeState(t *testing.T) {
	const name = "cached-update"
	manifestFor := func(version string) string {
		return strings.TrimSuffix(namesManifest(name, version), "}") +
			`,"capabilities":["persistent-rci-session:write"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`
	}
	srv, store, handler, cfg := newLifecycleHarnessWith(t, &goldenRuntime{}, &capabilityTestController{available: true}, func(cfg *Config) {
		cfg.ActivationGates = unmetWriteActivationGates()
	})
	installedAt := time.Date(2026, 12, 13, 9, 0, 0, 0, time.UTC)
	updateAt := installedAt.Add(time.Hour)
	oldManifest := manifestFor("1.0.0")
	newManifest := manifestFor("2.0.0")

	seedGoldenPlugin(t, store, name, state.ApprovalApproved, true, oldManifest, installedAt)

	digest := strings.Repeat("a", 64)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins[name].PendingUpdate = &state.PendingUpdate{
			Digest: digest, Version: "2.0.0", Manifest: json.RawMessage(newManifest), UploadedAt: updateAt,
			Size: 100, Changes: json.RawMessage(`{"needsApproval":true}`), Phase: state.PendingUpdatePhaseStaged,
		}

		return nil
	}); err != nil {
		t.Fatalf("seed staged update: %v", err)
	}

	activeDir := filepath.Join(cfg.UserPluginsDir, name)
	stagedDir := filepath.Join(cfg.StagingDir, updateStageName(name, digest))

	writeCatalog(t, activeDir, "en", `{"manifest.label":"Installed English"}`)
	writeCatalog(t, activeDir, "ru", `{"manifest.label":"Установленное"}`)
	writeCatalog(t, stagedDir, "en", `{"manifest.label":"Staged English"}`)
	writeCatalog(t, stagedDir, "ru", `{"manifest.label":"Новая версия"}`)

	if err := store.SetCapabilityGrant(name, "persistent-rci-session:write", true); err != nil {
		t.Fatalf("grant installed capability: %v", err)
	}

	for i := 0; i < 2; i++ {
		entry, found := findEntry(listPlugins(t, srv, "/api/mgmt/list"), name)

		if !found || entry.PendingUpdate == nil {
			t.Fatalf("list entry = %+v, found=%t; want staged update", entry, found)
		}

		if entry.Names["en"].Label != "Installed English" || entry.PendingUpdate.Entry.Names["en"].Label != "Staged English" {
			t.Fatalf("installed/staged names = %+v / %+v", entry.Names, entry.PendingUpdate.Entry.Names)
		}

		if entry.PendingUpdate.Entry.Runtime != nil || entry.PendingUpdate.Entry.CapabilityGrants != nil ||
			len(entry.PendingUpdate.Entry.ActivationBlockers) != 0 || entry.PendingUpdate.Entry.InstalledAt != "" {
			t.Fatalf("staged projection includes installed runtime state: %+v", entry.PendingUpdate.Entry)
		}

		if i == 0 {
			writeCatalog(t, activeDir, "en", `{"manifest.label":"Changed Installed"}`)
			writeCatalog(t, stagedDir, "en", `{"manifest.label":"Changed Staged"}`)
		}
	}

	if handler.plugins.names.size() != 2 {
		t.Fatalf("name cache size = %d, want separate installed and staged entries", handler.plugins.names.size())
	}
}

func TestListEntryOmitsNamesWithoutCatalogNames(t *testing.T) {
	srv, store, cfg, _ := newNamesHarness(t)

	seedGoldenPlugin(t, store, "plain", state.ApprovalApproved, true, capabilityManifest("plain"), time.Time{})
	seedGoldenPlugin(t, store, "keys-only", state.ApprovalApproved, true, namesManifest("keys-only", "1.0.0"), time.Time{})
	writeCatalog(t, filepath.Join(cfg.UserPluginsDir, "keys-only"), "en", `{"title":"Other text","manifest.label":""}`)
	writeCatalog(t, filepath.Join(cfg.UserPluginsDir, "keys-only"), "ru", `{}`)

	resp, err := http.Get(srv.URL + "/api/mgmt/list")
	if err != nil {
		t.Fatalf("GET list: %v", err)
	}

	body := readBody(t, resp, http.StatusOK)

	if bytes.Contains(body, []byte(`"names"`)) {
		t.Fatalf("list carries names without catalog names: %s", body)
	}
}

// A broken catalog falls back to the manifest strings for that locale and is logged once, not on every list.
func TestListEntryNamesFallBackPerLocaleAndLogBrokenCatalogOnce(t *testing.T) {
	cases := map[string]string{
		"not json":         `{`,
		"not an object":    `["manifest.label"]`,
		"non-string value": `{"manifest":{"label":7}}`,
		"null value":       `{"manifest.label":null}`,
		"duplicate key":    `{"manifest.label":"A","manifest":{"label":"B"}}`,
		"too big":          `{"manifest.label":"` + strings.Repeat("x", maxNameCatalogBytes) + `"}`,
	}

	for name, broken := range cases {
		t.Run(name, func(t *testing.T) {
			srv, store, cfg, logs := newNamesHarness(t)
			dir := filepath.Join(cfg.UserPluginsDir, "half")

			seedGoldenPlugin(t, store, "half", state.ApprovalApproved, false, namesManifest("half", "1.0.0"), time.Time{})
			writeCatalog(t, dir, "en", `{"manifest.label":"English"}`)
			writeCatalog(t, dir, "ru", broken)

			for range 3 {
				assertNames(t, listNames(t, srv)["half"], map[string]PluginName{"en": {Label: "English"}})
			}

			if got := strings.Count(logs.String(), "plugin catalog names unavailable"); got != 1 {
				t.Fatalf("logged %d times, want once:\n%s", got, logs.String())
			}
		})
	}
}

// Names are read once per plugin revision: a later list does not reread the files, a new revision does.
func TestListEntryNamesAreCachedByRevision(t *testing.T) {
	srv, store, cfg, _ := newNamesHarness(t)
	dir := filepath.Join(cfg.UserPluginsDir, "cached")
	first := time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC)

	seedGoldenPlugin(t, store, "cached", state.ApprovalApproved, false, namesManifest("cached", "1.0.0"), first)
	writeCatalog(t, dir, "en", `{"manifest.label":"First"}`)
	writeCatalog(t, dir, "ru", `{"manifest.label":"Первый"}`)

	want := map[string]PluginName{"en": {Label: "First"}, "ru": {Label: "Первый"}}

	assertNames(t, listNames(t, srv)["cached"], want)

	writeCatalog(t, dir, "en", `{"manifest.label":"Second"}`)
	writeCatalog(t, dir, "ru", `{"manifest.label":"Второй"}`)

	assertNames(t, listNames(t, srv)["cached"], want)

	seedGoldenPlugin(t, store, "cached", state.ApprovalApproved, false, namesManifest("cached", "1.0.1"), first.Add(time.Hour))

	assertNames(t, listNames(t, srv)["cached"], map[string]PluginName{"en": {Label: "Second"}, "ru": {Label: "Второй"}})
}

// A missing catalog file is read again by the next list (an approval moves files between directories), and its
// absence is logged once.
func TestListEntryNamesRetryMissingCatalog(t *testing.T) {
	srv, store, cfg, logs := newNamesHarness(t)
	dir := filepath.Join(cfg.UserPluginsDir, "late")

	seedGoldenPlugin(t, store, "late", state.ApprovalApproved, false, namesManifest("late", "1.0.0"), time.Time{})
	writeCatalog(t, dir, "en", `{"manifest.label":"English"}`)

	assertNames(t, listNames(t, srv)["late"], map[string]PluginName{"en": {Label: "English"}})
	assertNames(t, listNames(t, srv)["late"], map[string]PluginName{"en": {Label: "English"}})

	if got := strings.Count(logs.String(), "plugin catalog names unavailable"); got != 1 {
		t.Fatalf("logged %d times, want once:\n%s", got, logs.String())
	}

	writeCatalog(t, dir, "ru", `{"manifest.label":"Русский"}`)

	assertNames(t, listNames(t, srv)["late"], map[string]PluginName{"en": {Label: "English"}, "ru": {Label: "Русский"}})
}

// A catalog path cannot read outside the plugin directory, even through a symlink.
func TestListEntryNamesStayInsidePluginDirectory(t *testing.T) {
	srv, store, cfg, _ := newNamesHarness(t)
	dir := filepath.Join(cfg.UserPluginsDir, "escape")
	outside := filepath.Join(t.TempDir(), "secret.json")

	if err := os.WriteFile(outside, []byte(`{"manifest.label":"Secret"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	seedGoldenPlugin(t, store, "escape", state.ApprovalApproved, false, namesManifest("escape", "1.0.0"), time.Time{})
	writeCatalog(t, dir, "en", `{"manifest.label":"English"}`)

	if err := os.Symlink(outside, filepath.Join(dir, "i18n", "ru.json")); err != nil {
		t.Fatal(err)
	}

	assertNames(t, listNames(t, srv)["escape"], map[string]PluginName{"en": {Label: "English"}})
}

// The cache holds only listed plugins.
func TestListEntryNamesCacheDropsRemovedPlugins(t *testing.T) {
	srv, store, cfg, _ := newNamesHarness(t)
	handler := New(cfg)

	seedGoldenPlugin(t, store, "gone", state.ApprovalApproved, false, namesManifest("gone", "1.0.0"), time.Time{})
	writeCatalog(t, filepath.Join(cfg.UserPluginsDir, "gone"), "en", `{"manifest.label":"English"}`)

	if _, err := handler.plugins.buildList(); err != nil {
		t.Fatalf("buildList: %v", err)
	}

	if got := handler.plugins.names.size(); got != 1 {
		t.Fatalf("cache size = %d, want 1", got)
	}

	if err := store.Mutate(func(st *state.State) error {
		delete(st.Plugins, "gone")

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := handler.plugins.buildList(); err != nil {
		t.Fatalf("buildList: %v", err)
	}

	if got := handler.plugins.names.size(); got != 0 {
		t.Fatalf("cache size = %d after removal, want 0", got)
	}

	_ = srv
}
