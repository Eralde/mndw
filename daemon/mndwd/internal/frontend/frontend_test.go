package frontend

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func setup(t *testing.T) (*Handler, string, string) {
	t.Helper()

	fdir := t.TempDir()
	udir := t.TempDir()

	if err := os.WriteFile(filepath.Join(fdir, "index.html"), []byte("<spa/>"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(filepath.Join(fdir, "plugins", "demo"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(fdir, "plugins", "demo", "app.js"), []byte("console.log(1)"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(filepath.Join(fdir, "plugins", "demo", "backend"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(fdir, "plugins", "demo", "backend", "private.bin"), []byte("private"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(filepath.Join(udir, "myplugin"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(udir, "myplugin", "u.js"), []byte("// user"), 0o644); err != nil {
		t.Fatal(err)
	}

	h, err := New(fdir, udir)
	if err != nil {
		t.Fatal(err)
	}

	return h, fdir, udir
}

func serve(h *Handler, method, target string) *httptest.ResponseRecorder {
	mux := http.NewServeMux()

	h.Register(mux)

	rec := httptest.NewRecorder()

	mux.ServeHTTP(rec, httptest.NewRequest(method, target, nil))

	return rec
}

func assertStaticHeaders(t *testing.T, rec *httptest.ResponseRecorder, wantContentType string) {
	t.Helper()

	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
	}

	if wantContentType != "" {
		if got := rec.Header().Get("Content-Type"); got != wantContentType {
			t.Errorf("Content-Type = %q, want %q", got, wantContentType)
		}
	}
}

func TestServesExistingFile(t *testing.T) {
	h, _, _ := setup(t)
	rec := serve(h, http.MethodGet, "/plugins/demo/app.js")

	if rec.Code != http.StatusOK || rec.Body.String() != "console.log(1)" {
		t.Fatalf("got %d %q", rec.Code, rec.Body.String())
	}
}

func TestSPAFallbackForUnknownGet(t *testing.T) {
	h, _, _ := setup(t)
	rec := serve(h, http.MethodGet, "/dashboard/settings")

	if rec.Code != http.StatusOK || rec.Body.String() != "<spa/>" {
		t.Fatalf("got %d %q, want index.html", rec.Code, rec.Body.String())
	}
}

func TestMissingPluginAssetReturns404(t *testing.T) {
	h, fdir, _ := setup(t)

	if err := os.MkdirAll(filepath.Join(fdir, "plugins", "demo", "i18n"), 0o755); err != nil {
		t.Fatal(err)
	}

	for _, target := range []string{"/plugins/demo/index.css", "/plugins/demo/i18n", "/user-plugins/myplugin/index.css"} {
		rec := serve(h, http.MethodGet, target)

		if rec.Code != http.StatusNotFound || strings.Contains(rec.Body.String(), "<spa/>") {
			t.Errorf("%s got %d %q, want 404 without the SPA page", target, rec.Code, rec.Body.String())
		}
	}
}

func TestNonGetUnknownReturns404(t *testing.T) {
	h, _, _ := setup(t)
	rec := serve(h, http.MethodPost, "/dashboard/settings")

	if rec.Code != http.StatusNotFound {
		t.Fatalf("got %d, want 404", rec.Code)
	}
}

func TestIndexHTMLNoStore(t *testing.T) {
	h, _, _ := setup(t)
	rec := serve(h, http.MethodGet, "/")

	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("index Cache-Control = %q, want no-store", rec.Header().Get("Cache-Control"))
	}
}

func TestStaticResponsesSetNosniffAndCorrectContentType(t *testing.T) {
	h, fdir, _ := setup(t)

	assets := []struct {
		name        string
		contentType string
	}{
		{name: "assets/host.js", contentType: "text/javascript; charset=utf-8"},
		{name: "assets/module.mjs", contentType: "text/javascript; charset=utf-8"},
		{name: "assets/site.css", contentType: "text/css; charset=utf-8"},
		{name: "assets/config.json", contentType: "application/json"},
		{name: "assets/icon.svg", contentType: "image/svg+xml"},
		{name: "favicon.ico", contentType: "image/x-icon"},
		{name: "apple-touch-icon.png", contentType: "image/png"},
		{name: "assets/module.wasm", contentType: "application/wasm"},
		{name: "assets/font.woff2", contentType: "font/woff2"},
		{name: "assets/document.html", contentType: "text/html; charset=utf-8"},
	}

	for _, asset := range assets {
		full := filepath.Join(fdir, filepath.FromSlash(asset.name))

		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}

		if err := os.WriteFile(full, []byte("asset body"), 0o644); err != nil {
			t.Fatal(err)
		}

		rec := serve(h, http.MethodGet, "/"+asset.name)

		if rec.Code != http.StatusOK {
			t.Errorf("%s status = %d, want 200", asset.name, rec.Code)
		}

		assertStaticHeaders(t, rec, asset.contentType)
	}

	for _, route := range []struct {
		path        string
		contentType string
	}{
		{path: "/", contentType: "text/html; charset=utf-8"},
		{path: "/plugins/demo/app.js", contentType: "text/javascript; charset=utf-8"},
		{path: "/user-plugins/myplugin/u.js", contentType: "text/javascript; charset=utf-8"},
	} {
		rec := serve(h, http.MethodGet, route.path)

		if rec.Code != http.StatusOK {
			t.Errorf("%s status = %d, want 200", route.path, rec.Code)
		}

		assertStaticHeaders(t, rec, route.contentType)
	}

	writeGzipOnly(t, fdir, "assets/only.json", `{"ok":true}`)

	for _, test := range []struct {
		acceptEncoding  string
		contentEncoding string
	}{
		{acceptEncoding: "", contentEncoding: ""},
		{acceptEncoding: "gzip", contentEncoding: "gzip"},
	} {
		rec := serveWith(h, http.MethodGet, "/assets/only.json", map[string]string{"Accept-Encoding": test.acceptEncoding})

		if rec.Code != http.StatusOK {
			t.Errorf("Accept-Encoding %q status = %d, want 200", test.acceptEncoding, rec.Code)
		}

		if got := rec.Header().Get("Content-Encoding"); got != test.contentEncoding {
			t.Errorf("Accept-Encoding %q Content-Encoding = %q, want %q", test.acceptEncoding, got, test.contentEncoding)
		}

		assertStaticHeaders(t, rec, "application/json")
	}

	first := serve(h, http.MethodGet, "/assets/host.js")
	conditional := serveWith(h, http.MethodGet, "/assets/host.js", map[string]string{"If-None-Match": first.Header().Get("ETag")})

	if conditional.Code != http.StatusNotModified {
		t.Errorf("conditional status = %d, want 304", conditional.Code)
	}

	assertStaticHeaders(t, conditional, "")

	rangeResponse := serveWith(h, http.MethodGet, "/assets/host.js", map[string]string{"Range": "bytes=0-2"})

	if rangeResponse.Code != http.StatusPartialContent {
		t.Errorf("range status = %d, want 206", rangeResponse.Code)
	}

	assertStaticHeaders(t, rangeResponse, "text/javascript; charset=utf-8")

	missing := serve(h, http.MethodGet, "/assets/missing.js")

	assertStaticHeaders(t, missing, "")
}

func TestUserPluginsAlias(t *testing.T) {
	h, _, _ := setup(t)
	rec := serve(h, http.MethodGet, "/user-plugins/myplugin/u.js")

	if rec.Code != http.StatusOK || rec.Body.String() != "// user" {
		t.Fatalf("got %d %q", rec.Code, rec.Body.String())
	}
}

func TestUserPluginsAliasRejectsBackendBackupsAndInvalidNames(t *testing.T) {
	h, _, udir := setup(t)

	for _, entry := range []struct {
		path string
		body string
	}{
		{path: "myplugin/backend/x", body: "private backend"},
		{path: "myplugin.previous-1.0.0/index.js", body: "old version"},
		{path: "Name/index.js", body: "invalid name"},
	} {
		full := filepath.Join(udir, filepath.FromSlash(entry.path))

		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}

		if err := os.WriteFile(full, []byte(entry.body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	for _, target := range []string{
		"/user-plugins/myplugin/backend/x",
		"/user-plugins/myplugin/backend",
		"/user-plugins/myplugin.previous-1.0.0/index.js",
		"/user-plugins/Name/index.js",
		"/user-plugins/myplugin",
		"/user-plugins/myplugin/",
	} {
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			rec := serve(h, method, target)

			if rec.Code != http.StatusNotFound {
				t.Errorf("%s %s = %d %q, want 404", method, target, rec.Code, rec.Body.String())
			}
		}
	}
}

func TestBuiltinBackendFilesAreNotServed(t *testing.T) {
	h, _, _ := setup(t)

	for _, method := range []string{http.MethodGet, http.MethodHead} {
		rec := serve(h, method, "/plugins/demo/backend/private.bin")

		if rec.Code != http.StatusNotFound {
			t.Errorf("%s builtin backend = %d %q, want 404", method, rec.Code, rec.Body.String())
		}
	}
}

func TestDisabledPluginAssetsAreNotServed(t *testing.T) {
	_, fdir, udir := setup(t)
	disabled, err := New(fdir, udir, func(string) bool { return false })
	if err != nil {
		t.Fatal(err)
	}

	for _, target := range []string{
		"/plugins/demo/app.js",
		"/user-plugins/myplugin/u.js",
	} {
		rec := serve(disabled, http.MethodGet, target)

		if rec.Code != http.StatusNotFound {
			t.Errorf("%s = %d %q, want 404", target, rec.Code, rec.Body.String())
		}
	}
}

func TestPluginSymlinkAliasesCannotExposeDeniedFiles(t *testing.T) {
	h, fdir, udir := setup(t)

	userBackend := filepath.Join(udir, "myplugin", "backend")

	if err := os.MkdirAll(userBackend, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(userBackend, "private.bin"), []byte("user private"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink("backend", filepath.Join(udir, "myplugin", "public")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	builtinDir := filepath.Join(fdir, "plugins", "demo")

	if err := os.Symlink("backend", filepath.Join(builtinDir, "public")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	backup := filepath.Join(udir, "demo.previous-1.0.0")

	if err := os.MkdirAll(backup, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(backup, "index.js"), []byte("backup"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink("../demo.previous-1.0.0", filepath.Join(udir, "myplugin", "old")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	siblingPlugin := filepath.Join(udir, "sibling")

	if err := os.MkdirAll(siblingPlugin, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(siblingPlugin, "index.js"), []byte("sibling"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink("../sibling", filepath.Join(udir, "myplugin", "other")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	builtinSibling := filepath.Join(fdir, "plugins", "sibling")

	if err := os.MkdirAll(builtinSibling, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(builtinSibling, "index.js"), []byte("builtin sibling"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink("../sibling", filepath.Join(builtinDir, "other")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	for _, test := range []struct {
		name    string
		handler http.HandlerFunc
		path    string
	}{
		{name: "user backend alias", handler: h.serveUserPlugin, path: "/user-plugins/myplugin/public/private.bin"},
		{name: "builtin backend alias", handler: h.serveStatic, path: "/plugins/demo/public/private.bin"},
		{name: "user backup alias", handler: h.serveUserPlugin, path: "/user-plugins/myplugin/old/index.js"},
		{name: "user sibling plugin alias", handler: h.serveUserPlugin, path: "/user-plugins/myplugin/other/index.js"},
		{name: "builtin sibling plugin alias", handler: h.serveStatic, path: "/plugins/demo/other/index.js"},
		{name: "encoded backend segment", handler: h.serveUserPlugin, path: "/user-plugins/myplugin/%62ackend/private.bin"},
		{name: "double slash before backend", handler: h.serveUserPlugin, path: "/user-plugins/myplugin//backend/private.bin"},
		{name: "trailing slash directory", handler: h.serveUserPlugin, path: "/user-plugins/myplugin/"},
	} {
		t.Run(test.name, func(t *testing.T) {
			for _, method := range []string{http.MethodGet, http.MethodHead} {
				req := httptest.NewRequest(method, test.path, nil)
				rec := httptest.NewRecorder()

				test.handler(rec, req)

				if rec.Code != http.StatusNotFound {
					t.Errorf("%s %s = %d %q, want 404", method, test.path, rec.Code, rec.Body.String())
				}
			}
		})
	}
}

func TestUserPluginPackageRootSymlinkStillServesIndex(t *testing.T) {
	h, _, udir := setup(t)

	devPlugin := filepath.Join(udir, "dev", "myplugin")

	if err := os.MkdirAll(devPlugin, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(devPlugin, "index.js"), []byte("dev plugin"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.RemoveAll(filepath.Join(udir, "myplugin")); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink(filepath.Join("dev", "myplugin"), filepath.Join(udir, "myplugin")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	rec := serve(h, http.MethodGet, "/user-plugins/myplugin/index.js")

	if rec.Code != http.StatusOK || rec.Body.String() != "dev plugin" {
		t.Fatalf("GET symlinked package index = %d %q, want 200 %q", rec.Code, rec.Body.String(), "dev plugin")
	}
}

func TestTraversalRejected(t *testing.T) {
	h, _, _ := setup(t)
	rec := serve(h, http.MethodGet, "/../../etc/passwd")

	if rec.Code == http.StatusOK {
		t.Fatalf("traversal not rejected: %d", rec.Code)
	}
}

func TestTraversalGuardReturns404(t *testing.T) {
	h, _, _ := setup(t)
	mux := http.NewServeMux()

	h.Register(mux)

	guarded := TraversalGuard(mux)

	for _, target := range []string{
		"http://x/../../etc/passwd",
		"http://x/%2e%2e/%2e%2e/etc/passwd",
		"http://x/plugins/../../etc/passwd",
	} {
		req := httptest.NewRequest(http.MethodGet, target, nil)
		rec := httptest.NewRecorder()

		guarded.ServeHTTP(rec, req)

		if rec.Code != http.StatusNotFound {
			t.Fatalf("guard on %q = %d, want 404", target, rec.Code)
		}
	}
}

func TestDirectoryListingDisabled(t *testing.T) {
	h, _, _ := setup(t)
	rec := serve(h, http.MethodGet, "/plugins/demo/")

	if rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), "app.js") {
		t.Fatalf("directory listing leaked: %q", rec.Body.String())
	}
}

func TestNewRejectsMissingDir(t *testing.T) {
	if _, err := New("", t.TempDir()); err == nil {
		t.Fatal("expected error for empty frontendDir")
	}

	if _, err := New(filepath.Join(t.TempDir(), "nope"), t.TempDir()); err == nil {
		t.Fatal("expected error for non-existent frontendDir")
	}
}

func TestServesETagAndConditionalGet(t *testing.T) {
	h, _, _ := setup(t)
	first := serve(h, http.MethodGet, "/plugins/demo/app.js")
	etag := first.Header().Get("ETag")

	if etag == "" {
		t.Fatal("expected ETag on asset response")
	}

	mux := http.NewServeMux()

	h.Register(mux)

	req := httptest.NewRequest(http.MethodGet, "/plugins/demo/app.js", nil)

	req.Header.Set("If-None-Match", etag)

	rec := httptest.NewRecorder()

	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusNotModified {
		t.Fatalf("If-None-Match got %d, want 304", rec.Code)
	}
}

func TestETagsHashContentAndStayStableAcrossHandlers(t *testing.T) {
	h, fdir, udir := setup(t)
	assetDir := filepath.Join(fdir, "assets")

	if err := os.MkdirAll(assetDir, 0o755); err != nil {
		t.Fatal(err)
	}

	stamp := time.Unix(1_700_000_000, 0)

	for name, content := range map[string]string{"first.bin": "alpha", "second.bin": "bravo"} {
		fullPath := filepath.Join(assetDir, name)

		if err := os.WriteFile(fullPath, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}

		if err := os.Chtimes(fullPath, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}

	firstETag := serve(h, http.MethodGet, "/assets/first.bin").Header().Get("ETag")
	secondETag := serve(h, http.MethodGet, "/assets/second.bin").Header().Get("ETag")

	if firstETag == "" || secondETag == "" || firstETag == secondETag {
		t.Fatalf("same-size, same-mtime files with different content need different ETags: first %q second %q", firstETag, secondETag)
	}

	firstHandlerETag := serve(h, http.MethodGet, "/plugins/demo/app.js").Header().Get("ETag")
	restarted, err := New(fdir, udir)
	if err != nil {
		t.Fatal(err)
	}

	restartedETag := serve(restarted, http.MethodGet, "/plugins/demo/app.js").Header().Get("ETag")

	if firstHandlerETag == "" || firstHandlerETag != restartedETag {
		t.Fatalf("same content changed ETag across handlers: first %q restarted %q", firstHandlerETag, restartedETag)
	}
}

func TestIfNoneMatchReturnsCurrentContentAfterSameSizeReplacement(t *testing.T) {
	h, fdir, _ := setup(t)
	assetPath := filepath.Join(fdir, "plugins", "demo", "app.js")
	first := serve(h, http.MethodGet, "/plugins/demo/app.js")
	oldETag := first.Header().Get("ETag")
	oldInfo, err := os.Stat(assetPath)
	if err != nil {
		t.Fatal(err)
	}

	replacementPath := filepath.Join(filepath.Dir(assetPath), "app.js.next")

	if err = os.WriteFile(replacementPath, []byte("console.log(2)"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err = os.Chtimes(replacementPath, oldInfo.ModTime(), oldInfo.ModTime()); err != nil {
		t.Fatal(err)
	}

	if err = os.Rename(replacementPath, assetPath); err != nil {
		t.Fatal(err)
	}

	replacement := serveWith(h, http.MethodGet, "/plugins/demo/app.js", map[string]string{"If-None-Match": oldETag})

	if replacement.Code != http.StatusOK || replacement.Body.String() != "console.log(2)" {
		t.Fatalf("old If-None-Match after replacement got %d %q, want current content", replacement.Code, replacement.Body.String())
	}

	newETag := replacement.Header().Get("ETag")

	if oldETag == "" || newETag == "" || oldETag == newETag {
		t.Fatalf("same-size replacement kept ETag: old %q new %q", oldETag, newETag)
	}

	current := serveWith(h, http.MethodGet, "/plugins/demo/app.js", map[string]string{"If-None-Match": newETag})

	if current.Code != http.StatusNotModified {
		t.Fatalf("current If-None-Match got %d, want 304", current.Code)
	}

	gzipAssetPath := filepath.Join(fdir, "assets", "bundle.js.gz")
	replacementBody := strings.Replace(precompressedBody, "42", "43", 1)
	oldCompressed := gzipBytes(t, precompressedBody, gzip.NoCompression)
	newCompressed := gzipBytes(t, replacementBody, gzip.NoCompression)

	if len(oldCompressed) != len(newCompressed) {
		t.Fatalf("same-size gzip fixture has lengths %d and %d", len(oldCompressed), len(newCompressed))
	}

	if err = os.MkdirAll(filepath.Dir(gzipAssetPath), 0o755); err != nil {
		t.Fatal(err)
	}

	if err = os.WriteFile(gzipAssetPath, oldCompressed, 0o644); err != nil {
		t.Fatal(err)
	}

	gzipInfo, err := os.Stat(gzipAssetPath)
	if err != nil {
		t.Fatal(err)
	}

	oldGzipETag := serveWith(h, http.MethodGet, "/assets/bundle.js", map[string]string{"Accept-Encoding": "gzip"}).Header().Get("ETag")
	oldIdentityETag := serve(h, http.MethodGet, "/assets/bundle.js").Header().Get("ETag")

	replacementGzipPath := filepath.Join(fdir, "assets", "bundle.js.next.gz")

	if err = os.WriteFile(replacementGzipPath, newCompressed, 0o644); err != nil {
		t.Fatal(err)
	}

	if err = os.Chtimes(replacementGzipPath, gzipInfo.ModTime(), gzipInfo.ModTime()); err != nil {
		t.Fatal(err)
	}

	if err = os.Rename(replacementGzipPath, gzipAssetPath); err != nil {
		t.Fatal(err)
	}

	gzipReplacement := serveWith(h, http.MethodGet, "/assets/bundle.js", map[string]string{
		"Accept-Encoding": "gzip",
		"If-None-Match":   oldGzipETag,
	})

	if gzipReplacement.Code != http.StatusOK || gunzipBody(t, gzipReplacement.Body.Bytes()) != replacementBody {
		t.Fatalf("old gzip If-None-Match after replacement got %d, want current gzip content", gzipReplacement.Code)
	}

	if newGzipETag := gzipReplacement.Header().Get("ETag"); newGzipETag == "" || newGzipETag == oldGzipETag {
		t.Fatalf("same-size gzip replacement kept ETag: old %q new %q", oldGzipETag, newGzipETag)
	}

	identityReplacement := serveWith(h, http.MethodGet, "/assets/bundle.js", map[string]string{"If-None-Match": oldIdentityETag})

	if identityReplacement.Code != http.StatusOK || identityReplacement.Body.String() != replacementBody {
		t.Fatalf("old identity If-None-Match after gzip replacement got %d %q", identityReplacement.Code, identityReplacement.Body.String())
	}

	if newIdentityETag := identityReplacement.Header().Get("ETag"); newIdentityETag == "" || newIdentityETag == oldIdentityETag {
		t.Fatalf("same-size gzip replacement kept identity ETag: old %q new %q", oldIdentityETag, newIdentityETag)
	}
}

func TestETagCacheInvalidatesInPlaceWriteWithRestoredTimestamp(t *testing.T) {
	h, fdir, _ := setup(t)
	assetPath := filepath.Join(fdir, "plugins", "demo", "app.js")
	first := serve(h, http.MethodGet, "/plugins/demo/app.js")
	oldETag := first.Header().Get("ETag")
	oldInfo, err := os.Stat(assetPath)
	if err != nil {
		t.Fatal(err)
	}

	if _, ok := fileIdentityOf(oldInfo); !ok {
		t.Skip("filesystem does not expose ctime identity")
	}

	oldIdentity, _ := fileIdentityOf(oldInfo)
	deadline := time.NewTimer(time.Second)

	defer deadline.Stop()

	poll := time.NewTicker(time.Millisecond)

	defer poll.Stop()

	for {
		bumpTime := oldInfo.ModTime().Add(time.Second)

		if err = os.Chtimes(assetPath, bumpTime, bumpTime); err != nil {
			t.Fatal(err)
		}

		if err = os.Chtimes(assetPath, oldInfo.ModTime(), oldInfo.ModTime()); err != nil {
			t.Fatal(err)
		}

		bumpedInfo, statErr := os.Stat(assetPath)

		if statErr != nil {
			t.Fatal(statErr)
		}

		bumpedIdentity, _ := fileIdentityOf(bumpedInfo)

		if bumpedIdentity != oldIdentity {
			break
		}

		select {
		case <-deadline.C:
			t.Fatal("filesystem did not advance ctime before deadline")
		case <-poll.C:
		}
	}

	if err = os.WriteFile(assetPath, []byte("console.log(2)"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err = os.Chtimes(assetPath, oldInfo.ModTime(), oldInfo.ModTime()); err != nil {
		t.Fatal(err)
	}

	newInfo, err := os.Stat(assetPath)
	if err != nil {
		t.Fatal(err)
	}

	newIdentity, _ := fileIdentityOf(newInfo)

	if oldIdentity == newIdentity {
		t.Fatal("in-place write did not update ctime identity")
	}

	replacement := serveWith(h, http.MethodGet, "/plugins/demo/app.js", map[string]string{"If-None-Match": oldETag})

	if replacement.Code != http.StatusOK || replacement.Body.String() != "console.log(2)" {
		t.Fatalf("old If-None-Match after in-place write got %d %q, want current content", replacement.Code, replacement.Body.String())
	}

	if newETag := replacement.Header().Get("ETag"); newETag == "" || newETag == oldETag {
		t.Fatalf("in-place write kept ETag: old %q new %q", oldETag, newETag)
	}
}

func TestUserPluginResponsesAreNoCache(t *testing.T) {
	h, _, _ := setup(t)
	first := serve(h, http.MethodGet, "/user-plugins/myplugin/u.js")

	if first.Code != http.StatusOK {
		t.Fatalf("GET status = %d, want 200", first.Code)
	}

	if got := first.Header().Get("Cache-Control"); got != "no-cache" {
		t.Fatalf("GET Cache-Control = %q, want no-cache", got)
	}

	etag := first.Header().Get("ETag")

	if etag == "" {
		t.Fatal("expected ETag on user plugin asset")
	}

	mux := http.NewServeMux()

	h.Register(mux)

	req := httptest.NewRequest(http.MethodGet, "/user-plugins/myplugin/u.js", nil)

	req.Header.Set("If-None-Match", etag)

	rec := httptest.NewRecorder()

	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusNotModified {
		t.Fatalf("conditional GET status = %d, want 304", rec.Code)
	}

	if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
		t.Fatalf("304 Cache-Control = %q, want no-cache", got)
	}
}

func TestServesRange(t *testing.T) {
	h, _, _ := setup(t)
	mux := http.NewServeMux()

	h.Register(mux)

	req := httptest.NewRequest(http.MethodGet, "/plugins/demo/app.js", nil)

	req.Header.Set("Range", "bytes=0-3")

	rec := httptest.NewRecorder()

	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusPartialContent {
		t.Fatalf("Range got %d, want 206", rec.Code)
	}

	if rec.Body.Len() != 4 {
		t.Fatalf("Range body len = %d, want 4", rec.Body.Len())
	}
}

func TestHeadServesNoBody(t *testing.T) {
	h, _, _ := setup(t)
	rec := serve(h, http.MethodHead, "/plugins/demo/app.js")

	if rec.Code != http.StatusOK {
		t.Fatalf("HEAD got %d, want 200", rec.Code)
	}

	if rec.Body.Len() != 0 {
		t.Fatalf("HEAD body len = %d, want 0", rec.Body.Len())
	}
}

func TestSymlinkEscapeRejected(t *testing.T) {
	h, fdir, _ := setup(t)
	outside := filepath.Join(t.TempDir(), "secret.txt")

	if err := os.WriteFile(outside, []byte("TOP SECRET"), 0o644); err != nil {
		t.Fatal(err)
	}

	link := filepath.Join(fdir, "leak.txt")

	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	rec := serve(h, http.MethodGet, "/leak.txt")

	if rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), "TOP SECRET") {
		t.Fatalf("symlink escape served secret: %q", rec.Body.String())
	}
}

func TestSafeJoinRejectsTraversalAndAbsolutePaths(t *testing.T) {
	root := t.TempDir()

	for _, relative := range []string{"../secret.txt", filepath.Join(string(filepath.Separator), "secret.txt")} {
		if _, ok := safeJoin(root, relative); ok {
			t.Errorf("safeJoin(%q) accepted an unsafe path", relative)
		}
	}
}

func TestUserPluginSymlinkEscapeRejected(t *testing.T) {
	h, _, userDir := setup(t)
	outside := t.TempDir()

	if err := os.WriteFile(filepath.Join(outside, "secret.js"), []byte("outside secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink(outside, filepath.Join(userDir, "myplugin", "public")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	rec := serve(h, http.MethodGet, "/user-plugins/myplugin/public/secret.js")

	if rec.Code != http.StatusNotFound {
		t.Fatalf("symlink escape status = %d, want 404: %q", rec.Code, rec.Body.String())
	}
}

func TestSymlinkedIndexEscapeRejected(t *testing.T) {
	h, fdir, _ := setup(t)
	outside := filepath.Join(t.TempDir(), "outside-index.html")

	if err := os.WriteFile(outside, []byte("TOP SECRET INDEX"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.Remove(filepath.Join(fdir, "index.html")); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink(outside, filepath.Join(fdir, "index.html")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	rec := serve(h, http.MethodGet, "/")

	if rec.Code == http.StatusOK && strings.Contains(rec.Body.String(), "TOP SECRET INDEX") {
		t.Fatalf("symlinked index escaped docroot: %q", rec.Body.String())
	}
}

const precompressedBody = "export const answer = 42; // precompressed asset body, long enough to be a plausible bundle"

// writeGzipOnly stores a gzip-only asset: <rel>.gz exists, <rel> does not.
func writeGzipOnly(t *testing.T, root, rel, body string) []byte {
	t.Helper()

	compressed := gzipBytes(t, body, gzip.DefaultCompression)
	full := filepath.Join(root, filepath.FromSlash(rel)+".gz")

	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(full, compressed, 0o644); err != nil {
		t.Fatal(err)
	}

	return compressed
}

func gzipBytes(t *testing.T, body string, level int) []byte {
	t.Helper()

	var buf bytes.Buffer
	zw, err := gzip.NewWriterLevel(&buf, level)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := zw.Write([]byte(body)); err != nil {
		t.Fatal(err)
	}

	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}

	return buf.Bytes()
}

func serveWith(h *Handler, method, target string, headers map[string]string) *httptest.ResponseRecorder {
	mux := http.NewServeMux()

	h.Register(mux)

	req := httptest.NewRequest(method, target, nil)

	for name, value := range headers {
		req.Header.Set(name, value)
	}

	rec := httptest.NewRecorder()

	mux.ServeHTTP(rec, req)

	return rec
}

func gunzipBody(t *testing.T, body []byte) string {
	t.Helper()

	zr, err := gzip.NewReader(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("body is not gzip: %v", err)
	}

	plain, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}

	return string(plain)
}

func TestPrecompressedGzipResponse(t *testing.T) {
	h, fdir, _ := setup(t)
	compressed := writeGzipOnly(t, fdir, "assets/app.js", precompressedBody)
	rec := serveWith(h, http.MethodGet, "/assets/app.js", map[string]string{"Accept-Encoding": "gzip"})

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}

	if got := rec.Header().Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", got)
	}

	if got := rec.Header().Get("Vary"); got != "Accept-Encoding" {
		t.Fatalf("Vary = %q, want Accept-Encoding", got)
	}

	if got := rec.Header().Get("Content-Type"); !strings.Contains(got, "javascript") {
		t.Fatalf("Content-Type = %q, want the type of the plain name", got)
	}

	if got := rec.Header().Get("Content-Length"); got != strconv.Itoa(len(compressed)) {
		t.Fatalf("Content-Length = %q, want %d", got, len(compressed))
	}

	if got := gunzipBody(t, rec.Body.Bytes()); got != precompressedBody {
		t.Fatalf("decoded body = %q", got)
	}
}

func TestPrecompressedIdentityResponse(t *testing.T) {
	h, fdir, _ := setup(t)

	writeGzipOnly(t, fdir, "assets/app.js", precompressedBody)

	for _, acceptEncoding := range []string{"", "identity", "br", "gzip;q=0", "gzip; q=0.0, br"} {
		rec := serveWith(h, http.MethodGet, "/assets/app.js", map[string]string{"Accept-Encoding": acceptEncoding})

		if rec.Code != http.StatusOK || rec.Body.String() != precompressedBody {
			t.Fatalf("Accept-Encoding %q: got %d %q", acceptEncoding, rec.Code, rec.Body.String())
		}

		if got := rec.Header().Get("Content-Encoding"); got != "" {
			t.Fatalf("Accept-Encoding %q: Content-Encoding = %q, want none", acceptEncoding, got)
		}

		if got := rec.Header().Get("Vary"); got != "Accept-Encoding" {
			t.Fatalf("Accept-Encoding %q: Vary = %q", acceptEncoding, got)
		}

		if got := rec.Header().Get("Content-Length"); got != strconv.Itoa(len(precompressedBody)) {
			t.Fatalf("Accept-Encoding %q: Content-Length = %q, want %d", acceptEncoding, got, len(precompressedBody))
		}
	}
}

func TestPrecompressedAcceptEncodingForms(t *testing.T) {
	h, fdir, _ := setup(t)

	writeGzipOnly(t, fdir, "assets/app.js", precompressedBody)

	for _, acceptEncoding := range []string{"gzip, deflate, br", "br;q=1, gzip;q=0.5", "*", "GZIP", "identity, gzip;q=0.1"} {
		rec := serveWith(h, http.MethodGet, "/assets/app.js", map[string]string{"Accept-Encoding": acceptEncoding})

		if got := rec.Header().Get("Content-Encoding"); got != "gzip" {
			t.Fatalf("Accept-Encoding %q: Content-Encoding = %q, want gzip", acceptEncoding, got)
		}
	}
}

func TestPrecompressedETagsPerEncoding(t *testing.T) {
	h, fdir, _ := setup(t)

	writeGzipOnly(t, fdir, "assets/app.js", precompressedBody)

	gzipHeaders := map[string]string{"Accept-Encoding": "gzip"}
	identityHeaders := map[string]string{}
	gzipETag := serveWith(h, http.MethodGet, "/assets/app.js", gzipHeaders).Header().Get("ETag")
	identityETag := serveWith(h, http.MethodGet, "/assets/app.js", identityHeaders).Header().Get("ETag")

	if gzipETag == "" || identityETag == "" || gzipETag == identityETag {
		t.Fatalf("ETags must exist and differ per encoding: gzip %q identity %q", gzipETag, identityETag)
	}

	if !strings.HasSuffix(gzipETag, "-gz\"") || !strings.HasSuffix(identityETag, "-id\"") {
		t.Fatalf("encoding suffixes were lost: gzip %q identity %q", gzipETag, identityETag)
	}

	cases := []struct {
		name    string
		headers map[string]string
		etag    string
		other   string
	}{
		{"gzip", gzipHeaders, gzipETag, identityETag},
		{"identity", identityHeaders, identityETag, gzipETag},
	}

	for _, tc := range cases {
		match := map[string]string{"If-None-Match": tc.etag}
		other := map[string]string{"If-None-Match": tc.other}

		for name, value := range tc.headers {
			match[name] = value
			other[name] = value
		}

		rec := serveWith(h, http.MethodGet, "/assets/app.js", match)

		if rec.Code != http.StatusNotModified {
			t.Fatalf("%s: matching If-None-Match got %d, want 304", tc.name, rec.Code)
		}

		if got := rec.Header().Get("Vary"); got != "Accept-Encoding" {
			t.Fatalf("%s: 304 Vary = %q, want Accept-Encoding", tc.name, got)
		}

		if got := rec.Header().Get("Content-Encoding"); got != "" {
			t.Fatalf("%s: 304 Content-Encoding = %q, want none", tc.name, got)
		}

		if rec := serveWith(h, http.MethodGet, "/assets/app.js", other); rec.Code != http.StatusOK {
			t.Fatalf("%s: other encoding's ETag got %d, want 200", tc.name, rec.Code)
		}
	}
}

func TestPrecompressedHead(t *testing.T) {
	h, fdir, _ := setup(t)
	compressed := writeGzipOnly(t, fdir, "assets/app.js", precompressedBody)

	gzipRec := serveWith(h, http.MethodHead, "/assets/app.js", map[string]string{"Accept-Encoding": "gzip"})

	if gzipRec.Code != http.StatusOK || gzipRec.Body.Len() != 0 ||
		gzipRec.Header().Get("Content-Encoding") != "gzip" ||
		gzipRec.Header().Get("Content-Length") != strconv.Itoa(len(compressed)) {
		t.Fatalf("gzip HEAD: %d len=%d headers=%v", gzipRec.Code, gzipRec.Body.Len(), gzipRec.Header())
	}

	identityRec := serveWith(h, http.MethodHead, "/assets/app.js", nil)

	if identityRec.Code != http.StatusOK || identityRec.Body.Len() != 0 ||
		identityRec.Header().Get("Content-Encoding") != "" ||
		identityRec.Header().Get("Content-Length") != strconv.Itoa(len(precompressedBody)) {
		t.Fatalf("identity HEAD: %d len=%d headers=%v", identityRec.Code, identityRec.Body.Len(), identityRec.Header())
	}
}

func TestPrecompressedRange(t *testing.T) {
	h, fdir, _ := setup(t)
	compressed := writeGzipOnly(t, fdir, "assets/app.js", precompressedBody)

	gzipRec := serveWith(h, http.MethodGet, "/assets/app.js", map[string]string{"Accept-Encoding": "gzip", "Range": "bytes=2-9"})

	if gzipRec.Code != http.StatusPartialContent || !bytes.Equal(gzipRec.Body.Bytes(), compressed[2:10]) {
		t.Fatalf("gzip range: %d %x, want 206 of the compressed bytes %x", gzipRec.Code, gzipRec.Body.Bytes(), compressed[2:10])
	}

	if gzipRec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatal("gzip range lost Content-Encoding")
	}

	identityRec := serveWith(h, http.MethodGet, "/assets/app.js", map[string]string{"Range": "bytes=7-12"})

	if identityRec.Code != http.StatusPartialContent || identityRec.Body.String() != precompressedBody[7:13] {
		t.Fatalf("identity range: %d %q, want 206 %q", identityRec.Code, identityRec.Body.String(), precompressedBody[7:13])
	}
}

// Every range on the decode path would inflate the file again from byte 0, so a request with many ranges
// could pin the CPU of a router. Multi-range requests there get the whole body; the gzip path keeps them
// because each range is only a seek over the stored bytes.
func TestPrecompressedMultiRangeIsNotServedOnDecodePath(t *testing.T) {
	h, fdir, _ := setup(t)

	writeGzipOnly(t, fdir, "assets/app.js", precompressedBody)

	identity := serveWith(h, http.MethodGet, "/assets/app.js", map[string]string{"Range": "bytes=0-0,5-5"})

	if identity.Code != http.StatusOK || identity.Body.String() != precompressedBody ||
		strings.HasPrefix(identity.Header().Get("Content-Type"), "multipart/") {
		t.Fatalf("identity multi-range: %d %q %v, want 200 with the full decoded body", identity.Code, identity.Body.String(), identity.Header())
	}

	gzipRec := serveWith(h, http.MethodGet, "/assets/app.js", map[string]string{"Accept-Encoding": "gzip", "Range": "bytes=0-0,5-5"})

	if gzipRec.Code != http.StatusPartialContent || !strings.HasPrefix(gzipRec.Header().Get("Content-Type"), "multipart/byteranges") {
		t.Fatalf("gzip multi-range: %d %v, want 206 multipart", gzipRec.Code, gzipRec.Header())
	}
}

func TestPrecompressedPrefersPlainForIdentityAndFallsBackWithoutGz(t *testing.T) {
	h, fdir, _ := setup(t)

	if err := os.WriteFile(filepath.Join(fdir, "assets-plain.js"), []byte("plain copy"), 0o644); err != nil {
		t.Fatal(err)
	}

	writeGzipOnly(t, fdir, "assets-plain.js", precompressedBody)

	identity := serveWith(h, http.MethodGet, "/assets-plain.js", nil)

	if identity.Body.String() != "plain copy" || identity.Header().Get("Content-Encoding") != "" {
		t.Fatalf("identity with both copies: %q %v", identity.Body.String(), identity.Header())
	}

	if got := identity.Header().Get("Vary"); got != "Accept-Encoding" {
		t.Fatalf("identity from the plain copy next to a .gz: Vary = %q, want Accept-Encoding", got)
	}

	if got := gunzipBody(t, serveWith(h, http.MethodGet, "/assets-plain.js", map[string]string{"Accept-Encoding": "gzip"}).Body.Bytes()); got != precompressedBody {
		t.Fatalf("gzip with both copies decoded to %q", got)
	}

	// app.js under plugins/demo has no .gz: it must be served exactly as before, with no Vary.
	plain := serveWith(h, http.MethodGet, "/plugins/demo/app.js", map[string]string{"Accept-Encoding": "gzip"})

	if plain.Body.String() != "console.log(1)" || plain.Header().Get("Content-Encoding") != "" || plain.Header().Get("Vary") != "" {
		t.Fatalf("file without .gz: %q %v", plain.Body.String(), plain.Header())
	}
}

func TestPrecompressedIndexAndSPAFallback(t *testing.T) {
	h, fdir, _ := setup(t)

	if err := os.Remove(filepath.Join(fdir, "index.html")); err != nil {
		t.Fatal(err)
	}

	writeGzipOnly(t, fdir, "index.html", "<spa-compressed/>")

	for _, target := range []string{"/", "/dashboard/settings", "/missing.js"} {
		gzipRec := serveWith(h, http.MethodGet, target, map[string]string{"Accept-Encoding": "gzip"})

		if gzipRec.Header().Get("Content-Encoding") != "gzip" || gunzipBody(t, gzipRec.Body.Bytes()) != "<spa-compressed/>" {
			t.Fatalf("%s gzip: %d %v", target, gzipRec.Code, gzipRec.Header())
		}

		if gzipRec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s Cache-Control = %q, want no-store", target, gzipRec.Header().Get("Cache-Control"))
		}

		if identityRec := serveWith(h, http.MethodGet, target, nil); identityRec.Body.String() != "<spa-compressed/>" {
			t.Fatalf("%s identity body = %q", target, identityRec.Body.String())
		}
	}
}

func TestPrecompressedGateAndRoutingRulesStillApply(t *testing.T) {
	fdir := t.TempDir()

	if err := os.WriteFile(filepath.Join(fdir, "index.html"), []byte("<spa/>"), 0o644); err != nil {
		t.Fatal(err)
	}

	writeGzipOnly(t, fdir, "plugins/off/index.js", precompressedBody)
	writeGzipOnly(t, fdir, "plugins/off/backend/tool.js", precompressedBody)
	writeGzipOnly(t, fdir, "plugins/on/backend/tool.js", precompressedBody)

	h, err := New(fdir, t.TempDir(), func(name string) bool { return name == "on" })
	if err != nil {
		t.Fatal(err)
	}

	for _, target := range []string{"/plugins/off/index.js", "/plugins/off/backend/tool.js", "/plugins/on/backend/tool.js"} {
		rec := serveWith(h, http.MethodGet, target, map[string]string{"Accept-Encoding": "gzip"})

		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s got %d, want 404", target, rec.Code)
		}
	}

	// The sibling lookup itself must keep the plugin gate and the backend rule: a .gz symlink inside an
	// enabled plugin that points at a disabled plugin's or a backend file must not be followed.
	for link, target := range map[string]string{
		"plugins/on/x.js.gz": "../off/index.js.gz",
		"plugins/on/y.js.gz": "backend/tool.js.gz",
	} {
		if err := os.Symlink(target, filepath.Join(fdir, filepath.FromSlash(link))); err != nil {
			t.Skipf("symlinks unavailable: %v", err)
		}
	}

	for _, target := range []string{"/plugins/on/x.js", "/plugins/on/y.js"} {
		rec := serveWith(h, http.MethodGet, target, map[string]string{"Accept-Encoding": "gzip"})

		if rec.Header().Get("Content-Encoding") != "" || rec.Code != http.StatusNotFound {
			t.Fatalf("%s followed a .gz symlink out of its plugin: %d %v %q", target, rec.Code, rec.Header(), rec.Body.String())
		}
	}
}

func TestPrecompressedSymlinkedGzIsIgnored(t *testing.T) {
	h, fdir, _ := setup(t)
	outside := t.TempDir()

	writeGzipOnly(t, outside, "secret.js", "outside secret")

	if err := os.Symlink(filepath.Join(outside, "secret.js.gz"), filepath.Join(fdir, "leak.js.gz")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	rec := serveWith(h, http.MethodGet, "/leak.js", map[string]string{"Accept-Encoding": "gzip"})

	if strings.Contains(rec.Body.String(), "outside secret") || rec.Header().Get("Content-Encoding") != "" || rec.Body.String() != "<spa/>" {
		t.Fatalf("symlinked .gz served: %d %v %q", rec.Code, rec.Header(), rec.Body.String())
	}
}

func TestUserPluginsIgnoreGzSiblings(t *testing.T) {
	h, _, udir := setup(t)

	writeGzipOnly(t, udir, "myplugin/u.js", "shadow")
	writeGzipOnly(t, udir, "myplugin/only.js", "gzip only")

	rec := serveWith(h, http.MethodGet, "/user-plugins/myplugin/u.js", map[string]string{"Accept-Encoding": "gzip"})

	if rec.Body.String() != "// user" || rec.Header().Get("Content-Encoding") != "" || rec.Header().Get("Vary") != "" {
		t.Fatalf("user plugin .gz sibling was used: %q %v", rec.Body.String(), rec.Header())
	}

	if rec := serveWith(h, http.MethodGet, "/user-plugins/myplugin/only.js", map[string]string{"Accept-Encoding": "gzip"}); rec.Code != http.StatusNotFound {
		t.Fatalf("user plugin gzip-only file got %d, want 404", rec.Code)
	}
}

func TestPrecompressedIdentityRestartsAfterContentSniff(t *testing.T) {
	h, fdir, _ := setup(t)
	body := strings.Repeat("sniffed payload ", 64)

	// An extension without a registered type makes ServeContent read the head of the body and seek back.
	writeGzipOnly(t, fdir, "assets/blob.zzunknown", body)

	rec := serveWith(h, http.MethodGet, "/assets/blob.zzunknown", nil)

	if rec.Code != http.StatusOK || rec.Body.String() != body {
		t.Fatalf("got %d, body len %d, want 200 with the full %d bytes", rec.Code, rec.Body.Len(), len(body))
	}
}
