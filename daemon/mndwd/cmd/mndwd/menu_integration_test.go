package main

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"mndwd/internal/authz"
	"mndwd/internal/palette"
	"mndwd/internal/state"
)

func TestMenuRoutesUseManagementSessionAndCSRFGuards(t *testing.T) {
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
	if got, want := cfg.MenuFile(), filepath.Join(cfg.DataDir, "menu.json"); got != want {
		t.Fatalf("menu path = %q, want %q", got, want)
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
	verifier := authz.New(cfg.DeviceURL, false, logger, authz.Options{Client: device.Client()})
	components, err := assemble(cfg, store, paletteStore, verifier, logger, context.Background())
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}
	t.Cleanup(func() {
		if err := components.Close(context.Background()); err != nil {
			t.Errorf("close components: %v", err)
		}
	})

	server := newFrontDoorIPv4Server(components.handler)
	t.Cleanup(server.Close)

	request := func(method, cookie string, csrf bool, body string) (int, string) {
		t.Helper()
		request, err := http.NewRequest(method, server.URL+"/api/mgmt/menu", strings.NewReader(body))
		if err != nil {
			t.Fatalf("build %s request: %v", method, err)
		}
		if cookie != "" {
			request.Header.Set("Cookie", cookie)
		}
		if csrf {
			request.Header.Set("X-Mndw-Csrf", "1")
		}
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatalf("%s menu: %v", method, err)
		}
		defer func() { _ = response.Body.Close() }()
		data, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatalf("read %s response: %v", method, err)
		}
		return response.StatusCode, string(data)
	}

	if status, body := request(http.MethodGet, "", false, ""); status != http.StatusUnauthorized || !strings.Contains(body, "UNAUTHORIZED") {
		t.Fatalf("unauthenticated GET = %d %q, want 401", status, body)
	}
	if status, body := request(http.MethodGet, "session=valid", false, ""); status != http.StatusOK || !strings.Contains(body, `"menu":null`) {
		t.Fatalf("authenticated GET = %d %q, want empty layout", status, body)
	}
	if status, body := request(http.MethodPut, "", false, `{"version":1,"items":[]}`); status != http.StatusUnauthorized || !strings.Contains(body, "UNAUTHORIZED") {
		t.Fatalf("PUT without session = %d %q, want 401", status, body)
	}
	if status, body := request(http.MethodDelete, "", false, ""); status != http.StatusUnauthorized || !strings.Contains(body, "UNAUTHORIZED") {
		t.Fatalf("DELETE without session = %d %q, want 401", status, body)
	}
	if status, body := request(http.MethodPut, "session=valid", false, `{"version":1,"items":[]}`); status != http.StatusForbidden || !strings.Contains(body, "CSRF_REQUIRED") {
		t.Fatalf("PUT without CSRF = %d %q, want CSRF_REQUIRED", status, body)
	}
	if status, body := request(http.MethodDelete, "session=valid", false, ""); status != http.StatusForbidden || !strings.Contains(body, "CSRF_REQUIRED") {
		t.Fatalf("DELETE without CSRF = %d %q, want CSRF_REQUIRED", status, body)
	}
	if status, body := request(http.MethodPut, "session=valid", true, `{"version":1,"items":[{"kind":"item","id":"host:dashboard"}]}`); status != http.StatusNoContent {
		t.Fatalf("PUT with session and CSRF = %d %q, want 204", status, body)
	}
	if status, body := request(http.MethodDelete, "session=valid", true, ""); status != http.StatusNoContent {
		t.Fatalf("DELETE with session and CSRF = %d %q, want 204", status, body)
	}
}
