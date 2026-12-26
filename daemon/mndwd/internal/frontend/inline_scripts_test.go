package frontend

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

type inlineScriptFixture struct {
	Cases []struct {
		Name   string   `json:"name"`
		HTML   string   `json:"html"`
		Hashes []string `json:"hashes"`
	} `json:"cases"`
}

func TestInlineScriptHashesUsesSharedFixture(t *testing.T) {
	fixtureBytes, err := os.ReadFile("testdata/csp/inline-scripts.json")
	if err != nil {
		t.Fatal(err)
	}

	var fixture inlineScriptFixture

	if err := json.Unmarshal(fixtureBytes, &fixture); err != nil {
		t.Fatal(err)
	}

	for _, test := range fixture.Cases {
		t.Run(test.Name, func(t *testing.T) {
			if got := inlineScriptHashes(test.HTML); !reflect.DeepEqual(got, test.Hashes) {
				t.Fatalf("inlineScriptHashes() = %q, want %q", got, test.Hashes)
			}
		})
	}
}

func TestIndexPolicyHashesPlainHTML(t *testing.T) {
	html := "<script>plain()</script>"
	h := newFrontendWithCSP(t, html, "enforce")
	record := serveWith(h, http.MethodGet, "/index.html", nil)
	want := "frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; worker-src 'self' blob:; script-src 'self' 'wasm-unsafe-eval' 'sha256-2qbcHoZcHars+JteemePMzfNJsZx8rfI1BbMg7bwhco='"

	if got := record.Header().Get("Content-Security-Policy"); got != want {
		t.Fatalf("Content-Security-Policy = %q, want %q", got, want)
	}

	if got := record.Body.String(); got != html {
		t.Fatalf("index body = %q, want %q", got, html)
	}
}

func TestIndexPolicyHashesPrecompressedHTML(t *testing.T) {
	html := "<script type=\"importmap\">{\"imports\":{}}</script>"
	root := t.TempDir()

	writeGzipOnly(t, root, "index.html", html)

	h, err := NewWithCSP(root, t.TempDir(), "enforce")
	if err != nil {
		t.Fatal(err)
	}

	record := serveWith(h, http.MethodGet, "/", map[string]string{"Accept-Encoding": "gzip"})

	if record.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", record.Header().Get("Content-Encoding"))
	}

	assertIndexPolicyHashes(t, record.Header().Get("Content-Security-Policy"), inlineScriptHashes(html))
}

func TestIndexPolicyReportModeKeepsFrameProtectionAndHashesScripts(t *testing.T) {
	html := "<script>report()</script>"
	h := newFrontendWithCSP(t, html, "report")
	record := serveWith(h, http.MethodGet, "/", nil)
	hashes := inlineScriptHashes(html)

	if got := record.Header().Get("Content-Security-Policy"); got != "frame-ancestors 'self'" {
		t.Fatalf("Content-Security-Policy = %q, want frame protection", got)
	}

	reportOnly := record.Header().Get("Content-Security-Policy-Report-Only")

	if !strings.Contains(reportOnly, strings.Join(hashes, " ")) || !strings.Contains(reportOnly, "'wasm-unsafe-eval'") {
		t.Fatalf("Content-Security-Policy-Report-Only = %q, want script hashes and WebAssembly permission", reportOnly)
	}
}

func TestIndexPolicyHashesFollowReplacementWhileHandlerRuns(t *testing.T) {
	root := t.TempDir()
	firstHTML := "<script>first()</script>"

	if err := os.WriteFile(filepath.Join(root, "index.html"), []byte(firstHTML), 0o644); err != nil {
		t.Fatal(err)
	}

	h, err := NewWithCSP(root, t.TempDir(), "enforce")
	if err != nil {
		t.Fatal(err)
	}

	first := serveWith(h, http.MethodGet, "/", nil)

	assertIndexPolicyHashes(t, first.Header().Get("Content-Security-Policy"), inlineScriptHashes(firstHTML))

	secondHTML := "<script>second()</script>"

	if err := os.WriteFile(filepath.Join(root, "index.html"), []byte(secondHTML), 0o644); err != nil {
		t.Fatal(err)
	}

	second := serveWith(h, http.MethodGet, "/", nil)

	assertIndexPolicyHashes(t, second.Header().Get("Content-Security-Policy"), inlineScriptHashes(secondHTML))
}

func TestIndexPolicyIsAbsentInOffMode(t *testing.T) {
	h := newFrontendWithCSP(t, "<script>boot()</script>", "off")

	for _, path := range []string{"/", "/index.html"} {
		record := serveWith(h, http.MethodGet, path, nil)

		for _, name := range []string{"Content-Security-Policy", "Content-Security-Policy-Report-Only"} {
			if got := record.Header().Values(name); len(got) != 0 {
				t.Errorf("%s %s = %q, want no values", path, name, got)
			}
		}
	}
}

func newFrontendWithCSP(t *testing.T, html, mode string) *Handler {
	t.Helper()

	root := t.TempDir()

	if err := os.WriteFile(filepath.Join(root, "index.html"), []byte(html), 0o644); err != nil {
		t.Fatal(err)
	}

	h, err := NewWithCSP(root, t.TempDir(), mode)
	if err != nil {
		t.Fatal(err)
	}

	return h
}

func assertIndexPolicyHashes(t *testing.T, policy string, hashes []string) {
	t.Helper()

	if len(hashes) == 0 {
		t.Fatalf("test expected at least one inline script hash")
	}

	if !strings.HasSuffix(policy, strings.Join(hashes, " ")) {
		t.Fatalf("Content-Security-Policy = %q, want hashes %q at end", policy, hashes)
	}

	if !strings.Contains(policy, "'wasm-unsafe-eval'") {
		t.Fatalf("Content-Security-Policy = %q, want WebAssembly permission", policy)
	}
}
