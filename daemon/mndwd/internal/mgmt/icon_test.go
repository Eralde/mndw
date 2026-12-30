package mgmt

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"mndwd/internal/manifest"
	"mndwd/internal/pluginrepo"
	"mndwd/internal/state"
)

const iconPath = "assets/icon.svg"

func iconManifest() string {
	return `{"manifestVersion":1,"name":"hello","version":"1.0.0","type":"widget","label":"Hello","entry":"index.js",` +
		`"icon":"` + iconPath + `","size":{"w":4,"h":3}}`
}

// corpusSVG reads one file of the shared menu icon corpus, so these tests judge the same bytes as svgcheck's own.
func corpusSVG(t *testing.T, name string) string {
	t.Helper()

	contents, err := os.ReadFile(filepath.Join("fixtures", "mgmt", "menu-svg", name))
	if err != nil {
		t.Fatalf("read corpus file %s: %v", name, err)
	}

	return string(contents)
}

func iconArchive(t *testing.T, files map[string]string) (*zip.Reader, *manifest.Manifest) {
	t.Helper()

	data := makeZip(t, files)
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatalf("open archive: %v", err)
	}

	m, err := manifest.Validate([]byte(files["manifest.json"]))
	if err != nil {
		t.Fatalf("validate manifest: %v", err)
	}

	return zr, m
}

func TestValidateIconArchive(t *testing.T) {
	tests := []struct {
		name  string
		files map[string]string
		want  string
	}{
		{
			name:  "icon of exactly the size limit",
			files: map[string]string{"manifest.json": iconManifest(), iconPath: corpusSVG(t, "valid/max-size.svg")},
		},
		{
			name:  "icon missing from the archive",
			files: map[string]string{"manifest.json": iconManifest(), "index.js": "x"},
			want:  `icon is missing at "assets/icon.svg"`,
		},
		{
			name:  "icon refused by the svg check",
			files: map[string]string{"manifest.json": iconManifest(), iconPath: corpusSVG(t, "invalid/script-element.svg")},
			want:  `icon at "assets/icon.svg" is invalid: element-not-allowed`,
		},
		{
			name:  "icon above the size limit",
			files: map[string]string{"manifest.json": iconManifest(), iconPath: corpusSVG(t, "invalid/too-large.svg")},
			want:  `icon at "assets/icon.svg" is invalid: too-large`,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			zr, m := iconArchive(t, test.files)
			err := validateIconArchive(zr, m)

			if test.want == "" {
				if err != nil {
					t.Fatalf("validateIconArchive() = %v, want nil", err)
				}

				return
			}

			if err == nil || err.Error() != test.want {
				t.Fatalf("validateIconArchive() = %v, want %q", err, test.want)
			}
		})
	}
}

func TestValidateIconArchiveReadsOnlyTheSizeLimit(t *testing.T) {
	zr, m := iconArchive(t, map[string]string{
		"manifest.json": iconManifest(), iconPath: string(make([]byte, 32<<20)),
	})

	var before, after runtime.MemStats

	runtime.ReadMemStats(&before)

	err := validateIconArchive(zr, m)

	runtime.ReadMemStats(&after)

	if err == nil || !strings.HasSuffix(err.Error(), "is invalid: too-large") {
		t.Fatalf("validateIconArchive() = %v, want too-large", err)
	}

	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 1<<20 {
		t.Fatalf("validateIconArchive allocated %d bytes for a 32 MiB entry, want a read bounded by the size limit", allocated)
	}
}

func TestUploadRefusesBadIconAndWritesNothing(t *testing.T) {
	srv, cfg := newTestServer(t)
	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": iconManifest(), "index.js": "x", iconPath: corpusSVG(t, "invalid/no-viewbox.svg"),
	}))

	defer closeResponseBody(t, resp.Body)

	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", resp.StatusCode)
	}

	var body struct {
		Error struct {
			Code   string `json:"code"`
			Detail string `json:"detail"`
		} `json:"error"`
	}

	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode refusal: %v", err)
	}

	wantDetail := `icon at "assets/icon.svg" is invalid: no-viewbox`

	if body.Error.Code != "MANIFEST_INVALID" || body.Error.Detail != wantDetail {
		t.Fatalf("refusal = %+v, want MANIFEST_INVALID with detail %q", body.Error, wantDetail)
	}

	for _, dir := range []string{cfg.StagingDir, cfg.UserPluginsDir} {
		if entries, err := os.ReadDir(dir); err == nil && len(entries) != 0 {
			t.Fatalf("%s holds %d entries after the refusal", dir, len(entries))
		}
	}

	if _, ok := findEntry(listPlugins(t, srv, "/api/mgmt/list"), "hello"); ok {
		t.Fatal("refused plugin appears in the list")
	}
}

func TestStageUpdateRefusesBadIconAndKeepsThePlugin(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, cfg := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	var document map[string]any

	if err := json.Unmarshal([]byte(serviceUpdateManifest(t, "2.0.0", 1, nil, nil)), &document); err != nil {
		t.Fatalf("decode update manifest: %v", err)
	}

	document["icon"] = iconPath

	encoded, err := json.Marshal(document)
	if err != nil {
		t.Fatalf("encode update manifest: %v", err)
	}

	data := serviceUpdateArchive(t, string(encoded), "new")
	_, apiErr := handler.plugins.stageUpdate(parseServiceUpdate(t, data), installOrigin{source: state.SourceUpload})

	if apiErr == nil || apiErr.Status != http.StatusBadRequest || apiErr.Detail != `icon is missing at "assets/icon.svg"` {
		t.Fatalf("stage error = %+v, want 400 saying the icon is missing", apiErr)
	}

	record, _ := store.Get("svc")

	if record.Version != "1.0.0" || record.PendingUpdate != nil {
		t.Fatalf("plugin after the refused update = %+v", record)
	}

	if entries, err := os.ReadDir(cfg.StagingDir); err == nil && len(entries) != 0 {
		t.Fatalf("staging after the refused update = %v", entries)
	}
}

func TestRepositoryInstallRefusesBadIcon(t *testing.T) {
	key, keyID := readRepositoryKey(t, "test.pub")
	manifestText := strings.Replace(repositoryManifest("plug", "1.0.0", false), `"entry":"index.js"`, `"entry":"index.js","icon":"`+iconPath+`"`, 1)
	archive := makeZip(t, map[string]string{"manifest.json": manifestText, "index.js": "x"})
	version := repositoryVersion("plug", "1.0.0", "0.7", "aarch64", manifestText, archive)
	service := &fakeRepositoryService{
		index:    repositoryIndex("plug", "a-team", version),
		status:   pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: keyID},
		download: archive,
	}
	server, store, _, _ := newRepositoryHandler(t, service, pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{key}}, "0.7.0", "aarch64")

	defer server.Close()

	response := postRepositoryJSON(t, server, "/api/mgmt/repository/install", map[string]string{"name": "plug", "version": "1.0.0"})

	defer closeResponseBody(t, response.Body)

	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("install status = %d, want 400", response.StatusCode)
	}

	assertCode(t, response, "MANIFEST_INVALID")

	if _, exists := store.Get("plug"); exists {
		t.Fatal("refused repository plugin was stored")
	}
}

func TestInstalledPluginWithoutItsIconFileStillLoads(t *testing.T) {
	srv, cfg := newTestServer(t)
	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": iconManifest(), "index.js": "x", iconPath: corpusSVG(t, "valid/minimal.svg"),
	}))

	closeResponseBody(t, resp.Body)

	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", resp.StatusCode)
	}

	approveName(t, srv, "hello")

	installed := filepath.Join(cfg.UserPluginsDir, "hello", filepath.FromSlash(iconPath))

	if _, err := os.Stat(installed); err != nil {
		t.Fatalf("icon was not unpacked: %v", err)
	}

	if err := os.Remove(installed); err != nil {
		t.Fatalf("remove icon: %v", err)
	}

	entry, ok := findEntry(listPlugins(t, srv, "/api/mgmt/list"), "hello")

	if !ok || entry.Icon != iconPath {
		t.Fatalf("list entry = %+v, want the declared icon path although the file is gone", entry)
	}
}
