package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mndwd/internal/authz"
	"mndwd/internal/httpx"
	"mndwd/internal/palette"
	"mndwd/internal/rcisession"
	"mndwd/internal/state"
)

func newFrontDoorIPv4Server(handler http.Handler) *httptest.Server {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}

	server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: handler}}

	server.Start()

	return server
}

func frontDoorTestConfig(t *testing.T, frontendDir, deviceURL string) Config {
	t.Helper()

	root := t.TempDir()

	return Config{
		FrontendDir:                frontendDir,
		FrontendListen:             "127.0.0.1",
		DataDir:                    filepath.Join(root, "data"),
		SelfUpdateStateDir:         filepath.Join(root, "self-update"),
		SelfUpdateHelper:           filepath.Join(root, "self-update-helper.sh"),
		RCISessionStateDir:         filepath.Join(root, "rci"),
		RCISessionKeyDir:           filepath.Join(root, "rci-secrets"),
		PluginRuntimeRoot:          filepath.Join(root, "runtime"),
		BuiltinPluginsDir:          filepath.Join(root, "builtins"),
		UserPluginsDir:             filepath.Join(root, "plugins"),
		DeviceURL:                  deviceURL,
		ControllerURL:              rcisession.DefaultControllerURL,
		Dev:                        true,
		Opkg:                       "stub",
		Service:                    "stub",
		ExecTimeout:                time.Second,
		ServiceHTTPTimeout:         time.Second,
		ServiceStopTimeout:         time.Second,
		FinalReapTimeout:           time.Second,
		RCIProxyOperationTimeout:   time.Second,
		RCIProxyMaxResponseBytes:   rcisession.DefaultMaxResponseBytes,
		MaxConcurrentExecTotal:     1,
		MaxConcurrentExecPerPlugin: 1,
		MaxSupervisedServices:      1,
	}
}

func TestFrontDoorAssembly(t *testing.T) {
	frontendDir := t.TempDir()

	if err := os.WriteFile(filepath.Join(frontendDir, "index.html"), []byte("<spa/>"), 0o644); err != nil {
		t.Fatal(err)
	}

	device := newFrontDoorIPv4Server(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/ndmConstants.json" {
			writer.Header().Set("Content-Type", "application/json")

			_, _ = io.WriteString(writer, `{"PORTS_MAP":{"WAN":{"index":0,"name":"0","maxSpeed":1000}}}`)

			return
		}

		if request.URL.Path == "/rci/own-policy" {
			writer.Header().Set("Content-Security-Policy", "default-src 'none'")
		}

		_, _ = io.WriteString(writer, "device:"+request.URL.Path)
	}))

	defer device.Close()

	cfg := frontDoorTestConfig(t, frontendDir, device.URL)

	if err := os.MkdirAll(cfg.UserPluginsDir, 0o700); err != nil {
		t.Fatal(err)
	}

	store, err := state.Open(cfg.StateFile())
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	paletteStore, err := palette.Open(cfg.PaletteFile())
	if err != nil {
		t.Fatalf("palette.Open: %v", err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	verifier := authz.New(cfg.DeviceURL, cfg.Dev, logger, authz.Options{})

	c, err := assemble(cfg, store, paletteStore, verifier, logger, context.Background())
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}

	t.Cleanup(func() { _ = c.Close(context.Background()) })

	server := newFrontDoorIPv4Server(c.handler)

	defer server.Close()

	get := func(target string) (int, string) {
		response, getErr := http.Get(server.URL + target)

		if getErr != nil {
			t.Fatalf("GET %s: %v", target, getErr)
		}

		defer func() { _ = response.Body.Close() }()

		body, _ := io.ReadAll(response.Body)

		return response.StatusCode, string(body)
	}

	if _, body := get("/some/client/route"); body != "<spa/>" {
		t.Fatalf("SPA fallback body = %q, want <spa/>", body)
	}

	contentPolicy, reportOnlyPolicy, _ := httpx.ContentSecurityPolicyHeaders("enforce", nil)

	// Every kind of response leaves mndwd with both policies, except one that brings its own.
	for target, want := range map[string]string{
		"/some/client/route":           contentPolicy,
		"/api/mgmt/self-update/status": contentPolicy,
		"/api/does-not-exist":          contentPolicy,
		"/rci/show":                    contentPolicy,
		"/rci/own-policy":              "default-src 'none'",
	} {
		response, err := http.Get(server.URL + target)
		if err != nil {
			t.Fatalf("GET %s: %v", target, err)
		}

		_ = response.Body.Close()

		if got := response.Header.Values("Content-Security-Policy"); len(got) != 1 || got[0] != want {
			t.Errorf("%s Content-Security-Policy = %q, want one value %q", target, got, want)
		}

		wantReport := reportOnlyPolicy

		if target == "/rci/own-policy" {
			wantReport = ""
		}

		if got := response.Header.Values("Content-Security-Policy-Report-Only"); wantReport == "" && len(got) != 0 || wantReport != "" && (len(got) != 1 || got[0] != wantReport) {
			t.Errorf("%s Content-Security-Policy-Report-Only = %q, want %q", target, got, wantReport)
		}
	}

	if _, body := get("/rci/show"); body != "device:/rci/show" {
		t.Fatalf("device proxy body = %q, want device:/rci/show", body)
	}

	if _, body := get("/api/mgmt/plugins"); body == "<spa/>" {
		t.Fatalf("/api path incorrectly captured by SPA fallback")
	}

	if code, body := get("/api/does-not-exist"); code != http.StatusNotFound || body == "<spa/>" {
		t.Fatalf("unknown /api path = %d %q, want 404 and not SPA", code, body)
	}

	if code, body := get("/ws/does-not-exist"); code != http.StatusNotFound || body == "<spa/>" {
		t.Fatalf("unknown /ws path = %d %q, want 404 and not SPA", code, body)
	}

	if code, body := get("/api/mgmt/self-update/status"); code != http.StatusOK || body == "" {
		t.Fatalf("self-update status = %d %q, want 200", code, body)
	}

	if code, body := get("/api/mgmt/device-hardware"); code != http.StatusOK || !strings.Contains(body, `"id":"WAN"`) {
		t.Fatalf("device ports = %d %q, want normalized 200 response", code, body)
	}

	post := func(withCSRF bool) (int, string) {
		request, err := http.NewRequest(http.MethodPost, server.URL+"/api/mgmt/self-update/apply", strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}

		if withCSRF {
			request.Header.Set("X-Mndw-Csrf", "1")
		}

		response, err := http.DefaultClient.Do(request)
		if err != nil {
			t.Fatal(err)
		}

		defer func() { _ = response.Body.Close() }()

		body, _ := io.ReadAll(response.Body)

		return response.StatusCode, string(body)
	}

	if code, body := post(false); code != http.StatusForbidden || !strings.Contains(body, "CSRF_REQUIRED") {
		t.Fatalf("self-update apply without CSRF = %d %q", code, body)
	}

	if code, body := post(true); code == http.StatusForbidden || !strings.Contains(body, "SELF_UPDATE_NOT_AVAILABLE") {
		t.Fatalf("self-update apply with CSRF = %d %q", code, body)
	}
}

func TestFrontDoorAssemblyCSPOff(t *testing.T) {
	frontendDir := t.TempDir()

	if err := os.WriteFile(filepath.Join(frontendDir, "index.html"), []byte("<spa/>"), 0o644); err != nil {
		t.Fatal(err)
	}

	device := newFrontDoorIPv4Server(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/ndmConstants.json" {
			writer.Header().Set("Content-Type", "application/json")

			_, _ = io.WriteString(writer, `{"PORTS_MAP":{"WAN":{"index":0,"name":"0","maxSpeed":1000}}}`)

			return
		}

		if request.URL.Path == "/rci/own-policy" {
			writer.Header().Set("Content-Security-Policy", "default-src 'none'")
		}

		_, _ = io.WriteString(writer, "device:"+request.URL.Path)
	}))

	defer device.Close()

	cfg := frontDoorTestConfig(t, frontendDir, device.URL)
	cfg.CSP = "off"

	if err := os.MkdirAll(cfg.UserPluginsDir, 0o700); err != nil {
		t.Fatal(err)
	}

	store, err := state.Open(cfg.StateFile())
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	paletteStore, err := palette.Open(cfg.PaletteFile())
	if err != nil {
		t.Fatalf("palette.Open: %v", err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	verifier := authz.New(cfg.DeviceURL, cfg.Dev, logger, authz.Options{})
	c, err := assemble(cfg, store, paletteStore, verifier, logger, context.Background())
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}

	t.Cleanup(func() { _ = c.Close(context.Background()) })

	server := newFrontDoorIPv4Server(c.handler)

	defer server.Close()

	for _, target := range []string{
		"/some/client/route",
		"/api/mgmt/self-update/status",
		"/api/does-not-exist",
		"/rci/show",
	} {
		response, getErr := http.Get(server.URL + target)

		if getErr != nil {
			t.Fatalf("GET %s: %v", target, getErr)
		}

		_ = response.Body.Close()

		for _, name := range []string{"Content-Security-Policy", "Content-Security-Policy-Report-Only"} {
			if got := response.Header.Values(name); len(got) != 0 {
				t.Errorf("%s %s = %q, want no values", target, name, got)
			}
		}
	}

	response, err := http.Get(server.URL + "/rci/own-policy")
	if err != nil {
		t.Fatalf("GET /rci/own-policy: %v", err)
	}

	_ = response.Body.Close()

	if got := response.Header.Values("Content-Security-Policy"); len(got) != 1 || got[0] != "default-src 'none'" {
		t.Fatalf("/rci/own-policy Content-Security-Policy = %q, want own policy", got)
	}

	if got := response.Header.Values("Content-Security-Policy-Report-Only"); len(got) != 0 {
		t.Fatalf("/rci/own-policy Content-Security-Policy-Report-Only = %q, want no values", got)
	}
}

func TestFrontDoorUserPluginAssetsRequireSession(t *testing.T) {
	frontendDir := t.TempDir()

	if err := os.WriteFile(filepath.Join(frontendDir, "index.html"), []byte("<spa/>"), 0o644); err != nil {
		t.Fatal(err)
	}

	device := newFrontDoorIPv4Server(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/auth" {
			if request.Header.Get("Cookie") == "session=valid" {
				writer.WriteHeader(http.StatusOK)
			} else {
				http.Error(writer, "unauthorized", http.StatusUnauthorized)
			}

			return
		}

		writer.WriteHeader(http.StatusNotFound)
	}))

	defer device.Close()

	cfg := frontDoorTestConfig(t, frontendDir, device.URL)
	cfg.Dev = false
	pluginDir := filepath.Join(cfg.UserPluginsDir, "demo")

	if err := os.MkdirAll(pluginDir, 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(pluginDir, "index.js"), []byte("export const loaded = true"), 0o600); err != nil {
		t.Fatal(err)
	}

	store, err := state.Open(cfg.StateFile())
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["demo"] = &state.Plugin{
			Name: "demo", Source: state.SourceUpload, Type: "widget", Version: "1.0.0",
			Label: "Demo", Approval: state.ApprovalApproved, Enabled: true,
			Manifest:    []byte(`{"manifestVersion":1,"name":"demo","version":"1.0.0","type":"widget","label":"Demo","entry":"index.js","size":{"w":4,"h":3}}`),
			InstalledAt: time.Now().UTC(),
		}

		return nil
	}); err != nil {
		t.Fatalf("store.Mutate: %v", err)
	}

	paletteStore, err := palette.Open(cfg.PaletteFile())
	if err != nil {
		t.Fatalf("palette.Open: %v", err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	verifier := authz.New(cfg.DeviceURL, false, logger, authz.Options{})
	c, err := assemble(cfg, store, paletteStore, verifier, logger, context.Background())
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}

	t.Cleanup(func() { _ = c.Close(context.Background()) })

	server := newFrontDoorIPv4Server(c.handler)

	defer server.Close()

	request := func(cookie string) (int, string) {
		req, err := http.NewRequest(http.MethodGet, server.URL+"/user-plugins/demo/index.js", nil)
		if err != nil {
			t.Fatal(err)
		}

		if cookie != "" {
			req.Header.Set("Cookie", cookie)
		}

		response, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET user plugin: %v", err)
		}

		defer response.Body.Close()

		body, _ := io.ReadAll(response.Body)

		return response.StatusCode, string(body)
	}

	if code, body := request(""); code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated user plugin request = %d %q, want 401", code, body)
	}

	if code, body := request("session=valid"); code != http.StatusOK || body != "export const loaded = true" {
		t.Fatalf("authenticated user plugin request = %d %q, want 200 with asset", code, body)
	}
}

// frontDoorSender is a request to the assembled daemon with a valid session, answering the status and the body.
type frontDoorSender func(method, path string, body []byte, contentType string) (int, string)

// assembleFrontDoor starts the daemon the way the entry point does, on a device that accepts the cookie
// `session=valid`. seed runs before the daemon starts, with the configuration and the opened state.
func assembleFrontDoor(t *testing.T, seed func(cfg Config, store *state.Store)) frontDoorSender {
	t.Helper()

	frontendDir := t.TempDir()

	if err := os.WriteFile(filepath.Join(frontendDir, "index.html"), []byte("<spa/>"), 0o644); err != nil {
		t.Fatal(err)
	}

	device := newFrontDoorIPv4Server(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/auth" && request.Header.Get("Cookie") == "session=valid" {
			writer.WriteHeader(http.StatusOK)

			return
		}

		http.Error(writer, "unauthorized", http.StatusUnauthorized)
	}))

	t.Cleanup(device.Close)

	cfg := frontDoorTestConfig(t, frontendDir, device.URL)
	cfg.Dev = false
	store, err := state.Open(cfg.StateFile())
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	seed(cfg, store)

	paletteStore, err := palette.Open(cfg.PaletteFile())
	if err != nil {
		t.Fatalf("palette.Open: %v", err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	verifier := authz.New(cfg.DeviceURL, false, logger, authz.Options{})
	c, err := assemble(cfg, store, paletteStore, verifier, logger, context.Background())
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}

	t.Cleanup(func() { _ = c.Close(context.Background()) })

	server := newFrontDoorIPv4Server(c.handler)

	t.Cleanup(server.Close)

	return func(method, path string, body []byte, contentType string) (int, string) {
		request, requestErr := http.NewRequest(method, server.URL+path, bytes.NewReader(body))

		if requestErr != nil {
			t.Fatal(requestErr)
		}

		request.Header.Set("Cookie", "session=valid")
		request.Header.Set("X-Mndw-Csrf", "1")

		if contentType != "" {
			request.Header.Set("Content-Type", contentType)
		}

		response, doErr := http.DefaultClient.Do(request)

		if doErr != nil {
			t.Fatalf("%s %s: %v", method, path, doErr)
		}

		defer func() { _ = response.Body.Close() }()

		answer, _ := io.ReadAll(response.Body)

		return response.StatusCode, string(answer)
	}
}

const frontDoorDemoManifest = `{"manifestVersion":1,"name":"demo","version":"1.0.0","type":"widget","label":"Demo","entry":"index.js","size":{"w":4,"h":3}}`

// frontDoorFilePaths are the addresses that could carry a file of the plugin `demo`.
var frontDoorFilePaths = []string{
	"/user-plugins/demo/index.js",
	"/user-plugins/demo/manifest.json",
	"/user-plugins/demo/index.js.gz",
	"/api/plugins/demo/index.js",
	"/api/plugins/demo/_mndw/status",
}

func assertNothingServed(t *testing.T, send frontDoorSender, when string) {
	t.Helper()

	for _, path := range frontDoorFilePaths {
		if code, body := send(http.MethodGet, path, nil, ""); code == http.StatusOK || strings.Contains(body, "loaded") {
			t.Fatalf("GET %s %s = %d %q, want nothing served", path, when, code, body)
		}
	}
}

// TestFrontDoorServesNoFileOfAPluginBeforeItsApproval installs a plugin without a backend through the daemon's own
// upload route and asks for its files by every address that could carry them: nothing comes out before the approval.
func TestFrontDoorServesNoFileOfAPluginBeforeItsApproval(t *testing.T) {
	send := assembleFrontDoor(t, func(Config, *state.Store) {})

	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)

	for name, contents := range map[string]string{
		"manifest.json": frontDoorDemoManifest,
		"index.js":      "export const loaded = true",
	} {
		file, createErr := writer.Create(name)

		if createErr != nil {
			t.Fatal(createErr)
		}

		if _, writeErr := file.Write([]byte(contents)); writeErr != nil {
			t.Fatal(writeErr)
		}
	}

	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	code, body := send(http.MethodPost, "/api/mgmt/upload", archive.Bytes(), "application/zip")

	if code != http.StatusAccepted {
		t.Fatalf("upload = %d %s, want 202", code, body)
	}

	var uploaded struct {
		InstallDigest string `json:"installDigest"`
	}

	if err := json.Unmarshal([]byte(body), &uploaded); err != nil || uploaded.InstallDigest == "" {
		t.Fatalf("upload entry = %s, want install digest: %v", body, err)
	}

	assertNothingServed(t, send, "before the approval")

	approval, err := json.Marshal(map[string]string{"name": "demo", "install": uploaded.InstallDigest})
	if err != nil {
		t.Fatal(err)
	}

	if code, body := send(http.MethodPost, "/api/mgmt/approve", approval, "application/json"); code != http.StatusOK {
		t.Fatalf("approve = %d %s, want 200", code, body)
	}

	if code, body := send(http.MethodGet, "/user-plugins/demo/index.js", nil, ""); code != http.StatusOK || body != "export const loaded = true" {
		t.Fatalf("GET after the approval = %d %q, want the file", code, body)
	}
}

// TestFrontDoorServesNothingOfAWaitingPluginWhoseFilesAlreadyMoved is the state a stop during the approval leaves:
// the files are in the plugin folder and the record still waits. The front door's own check is the only protection
// then, so the files must not be served.
func TestFrontDoorServesNothingOfAWaitingPluginWhoseFilesAlreadyMoved(t *testing.T) {
	send := assembleFrontDoor(t, func(cfg Config, store *state.Store) {
		pluginDir := filepath.Join(cfg.UserPluginsDir, "demo")

		if err := os.MkdirAll(pluginDir, 0o755); err != nil {
			t.Fatal(err)
		}

		for name, contents := range map[string]string{
			"manifest.json": frontDoorDemoManifest,
			"index.js":      "export const loaded = true",
			"index.js.gz":   "loaded",
		} {
			if err := os.WriteFile(filepath.Join(pluginDir, name), []byte(contents), 0o644); err != nil {
				t.Fatal(err)
			}
		}

		if err := store.Mutate(func(st *state.State) error {
			st.Plugins["demo"] = &state.Plugin{
				Name: "demo", Source: state.SourceUpload, Type: "widget", Version: "1.0.0", Label: "Demo",
				Approval: state.ApprovalPending, Enabled: false, Manifest: []byte(frontDoorDemoManifest),
				InstalledAt: time.Now().UTC(), InstalledVersion: "1.0.0",
			}

			return nil
		}); err != nil {
			t.Fatalf("seed waiting plugin: %v", err)
		}
	})

	assertNothingServed(t, send, "of a waiting plugin")
}
