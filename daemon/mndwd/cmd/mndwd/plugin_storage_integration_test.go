package main

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mndwd/internal/authz"
	"mndwd/internal/palette"
	"mndwd/internal/state"
)

const storageIntegrationManifest = `{"manifestVersion":1,"name":"NAME","version":"1.0.0","type":"widget","label":"Storage test","entry":"index.js","size":{"w":4,"h":3}}`

func TestPluginStorageUsesAssembledRoutesAndLifecycle(t *testing.T) {
	device := newFrontDoorIPv4Server(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/auth" && request.Header.Get("Cookie") == "session=valid" {
			writer.WriteHeader(http.StatusOK)

			return
		}

		writer.WriteHeader(http.StatusUnauthorized)
	}))

	t.Cleanup(device.Close)

	cfg := frontDoorTestConfig(t, "", device.URL)
	cfg.Dev = false
	writePlugin := func(root, name string) []byte {
		t.Helper()

		manifest := []byte(strings.ReplaceAll(storageIntegrationManifest, "NAME", name))
		dir := filepath.Join(root, name)

		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}

		if err := os.WriteFile(filepath.Join(dir, "manifest.json"), manifest, 0o644); err != nil {
			t.Fatal(err)
		}

		if err := os.WriteFile(filepath.Join(dir, "index.js"), []byte("export default {};"), 0o644); err != nil {
			t.Fatal(err)
		}

		return manifest
	}

	writePlugin(cfg.BuiltinPluginsDir, "built")

	store, err := state.Open(cfg.StateFile())
	if err != nil {
		t.Fatal(err)
	}

	addPlugin := func(name string, enabled, removalPending bool) {
		manifest := writePlugin(cfg.UserPluginsDir, name)

		mutateErr := store.Mutate(func(current *state.State) error {
			current.Plugins[name] = &state.Plugin{
				Name: name, Source: state.SourceUpload, Type: "widget", Version: "1.0.0", Label: "Storage test",
				Approval: state.ApprovalApproved, Enabled: enabled, RemovalPending: removalPending,
				Manifest: manifest, InstalledAt: time.Now(),
			}

			return nil
		})
		if mutateErr != nil {
			t.Fatal(mutateErr)
		}
	}

	addPlugin("off", false, false)
	addPlugin("removing", false, true)

	paletteStore, err := palette.Open(cfg.PaletteFile())
	if err != nil {
		t.Fatal(err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	verifier := authz.New(cfg.DeviceURL, false, logger, authz.Options{Client: device.Client()})
	components, err := assemble(cfg, store, paletteStore, verifier, logger, context.Background())
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		if err := components.Close(context.Background()); err != nil {
			t.Errorf("close components: %v", err)
		}
	})

	server := newFrontDoorIPv4Server(components.handler)

	t.Cleanup(server.Close)

	request := func(method, path, cookie string, csrf bool, body string) *http.Response {
		t.Helper()

		req, err := http.NewRequest(method, server.URL+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}

		if cookie != "" {
			req.Header.Set("Cookie", cookie)
		}

		if csrf {
			req.Header.Set("X-Mndw-Csrf", "1")
		}

		response, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}

		return response
	}
	responseBody := func(response *http.Response) string {
		t.Helper()

		defer func() { _ = response.Body.Close() }()

		data, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}

		return string(data)
	}
	const session = "session=valid"

	unauthenticated := request(http.MethodGet, "/api/mgmt/plugin-storage/off", "", false, "")

	if body := responseBody(unauthenticated); unauthenticated.StatusCode != http.StatusUnauthorized || !strings.Contains(body, "UNAUTHORIZED") {
		t.Fatalf("GET without session = %d %q, want 401", unauthenticated.StatusCode, body)
	}

	withoutCSRF := request(http.MethodPatch, "/api/mgmt/plugin-storage/off", session, false, "{\"id\":\"\",\"ops\":[]}")

	if body := responseBody(withoutCSRF); withoutCSRF.StatusCode != http.StatusForbidden || !strings.Contains(body, "CSRF_REQUIRED") {
		t.Fatalf("PATCH without CSRF = %d %q, want 403", withoutCSRF.StatusCode, body)
	}

	largeImport := "{\"plugins\":{\"off\":{\"setting\":\"" + strings.Repeat("v", 70_000) + "\"}}}"
	imported := request(http.MethodPost, "/api/mgmt/plugin-storage/import", session, true, largeImport)

	if body := responseBody(imported); imported.StatusCode != http.StatusOK || !strings.Contains(body, "\"reason\":\"quota\"") {
		t.Fatalf("import body over 64 KiB = %d %q, want 200 with quota skip", imported.StatusCode, body)
	}

	largePatch := "{\"id\":\"\",\"ops\":[{\"key\":\"setting\",\"value\":\"" + strings.Repeat("v", 65_529) + "\"}]}"
	patched := request(http.MethodPatch, "/api/mgmt/plugin-storage/off", session, true, largePatch)

	if body := responseBody(patched); patched.StatusCode != http.StatusOK || !strings.Contains(body, "\"rejected\":[]") {
		t.Fatalf("PATCH body over 64 KiB = %d %q, want 200", patched.StatusCode, body)
	}

	for _, name := range []string{"off", "built"} {
		response := request(http.MethodPatch, "/api/mgmt/plugin-storage/"+name, session, true, "{\"id\":\"\",\"ops\":[{\"key\":\"small\",\"value\":\"yes\"}]}")

		if body := responseBody(response); response.StatusCode != http.StatusOK {
			t.Fatalf("PATCH %s = %d %q, want 200", name, response.StatusCode, body)
		}
	}

	for _, method := range []string{http.MethodGet, http.MethodPatch} {
		body := ""

		if method == http.MethodPatch {
			body = "{\"id\":\"\",\"ops\":[]}"
		}

		response := request(method, "/api/mgmt/plugin-storage/removing", session, method == http.MethodPatch, body)

		if responseBody(response); response.StatusCode != http.StatusNotFound {
			t.Fatalf("%s removal-pending plugin = %d, want 404", method, response.StatusCode)
		}
	}

	dataPath := filepath.Join(cfg.PluginStorageDir(), "off.json")

	if _, err := os.Stat(dataPath); err != nil {
		t.Fatalf("shared file in configured directory: %v", err)
	}

	deleted := request(http.MethodPost, "/api/mgmt/delete", session, true, "{\"name\":\"off\"}")

	if body := responseBody(deleted); deleted.StatusCode != http.StatusOK {
		t.Fatalf("delete off plugin = %d %q, want 200", deleted.StatusCode, body)
	}

	if _, err := os.Stat(dataPath); !os.IsNotExist(err) {
		t.Fatalf("shared file after delete = %v, want removed", err)
	}
}
