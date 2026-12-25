package menu

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testHandler(t *testing.T) (*Store, http.Handler) {
	t.Helper()
	store, err := Open(filepath.Join(t.TempDir(), "menu.json"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	mux := http.NewServeMux()
	NewHandler(store, nil).RegisterProtected(mux)
	return store, mux
}

func performRequest(handler http.Handler, method, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, "/api/mgmt/menu", strings.NewReader(body))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

func TestHandlerGetPutAndDelete(t *testing.T) {
	store, handler := testHandler(t)

	get := performRequest(handler, http.MethodGet, "")
	if get.Code != http.StatusOK || strings.TrimSpace(get.Body.String()) != `{"menu":null}` {
		t.Fatalf("empty GET = %d %q", get.Code, get.Body.String())
	}
	if get.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", get.Header().Get("Cache-Control"))
	}

	put := performRequest(handler, http.MethodPut, `{"version":1,"items":[{"kind":"group","id":"g-network","title":"Network","icon":"wifi","items":[{"kind":"item","id":"plugin:router"},{"kind":"separator","id":"s-break"}]}]}`)
	if put.Code != http.StatusNoContent {
		t.Fatalf("PUT = %d %q, want 204", put.Code, put.Body.String())
	}

	get = performRequest(handler, http.MethodGet, "")
	if get.Code != http.StatusOK || !strings.Contains(get.Body.String(), `"title":"Network"`) {
		t.Fatalf("stored GET = %d %q", get.Code, get.Body.String())
	}

	remove := performRequest(handler, http.MethodDelete, "")
	if remove.Code != http.StatusNoContent {
		t.Fatalf("DELETE = %d %q, want 204", remove.Code, remove.Body.String())
	}
	if _, ok := store.Get(); ok {
		t.Fatal("DELETE did not clear the stored layout")
	}
}

func TestHandlerRejectsMalformedAndInvalidPutBodies(t *testing.T) {
	_, handler := testHandler(t)
	tests := []struct {
		name string
		body string
	}{
		{name: "malformed json", body: `{"version":`},
		{name: "unknown layout field", body: `{"version":1,"items":[],"extra":true}`},
		{name: "case changed layout field", body: `{"Version":1,"items":[]}`},
		{name: "unknown entry field", body: `{"version":1,"items":[{"kind":"item","id":"host:dashboard","extra":true}]}`},
		{name: "entry fields from another kind", body: `{"version":1,"items":[{"kind":"item","id":"host:dashboard","title":"Dashboard"}]}`},
		{name: "trailing json", body: `{"version":1,"items":[]} {"version":1,"items":[]}`},
		{name: "invalid layout", body: `{"version":1,"items":[{"kind":"item","id":"host:settings"}]}`},
		{name: "untrimmed title", body: `{"version":1,"items":[{"kind":"group","id":"g-a","title":"\uFEFFA\uFEFF","items":[]}]}`},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			response := performRequest(handler, http.MethodPut, test.body)
			if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), `"code":"BAD_REQUEST"`) {
				t.Fatalf("PUT = %d %q, want BAD_REQUEST", response.Code, response.Body.String())
			}
		})
	}
}

func TestHandlerEnforcesBodyLimitAndRejectsTrailingWhitespaceOverflow(t *testing.T) {
	_, handler := testHandler(t)
	response := performRequest(handler, http.MethodPut, strings.Repeat(" ", MaxBodyBytes+1))
	if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "too large") {
		t.Fatalf("oversized PUT = %d %q", response.Code, response.Body.String())
	}
}

func TestHandlerReportsSaveFailure(t *testing.T) {
	path := filepath.Join(t.TempDir(), "menu.json")
	store, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	NewHandler(store, nil).RegisterProtected(mux)
	response := performRequest(mux, http.MethodPut, `{"version":1,"items":[]}`)
	if response.Code != http.StatusInternalServerError || !strings.Contains(response.Body.String(), `"code":"INTERNAL"`) {
		t.Fatalf("failed save = %d %q", response.Code, response.Body.String())
	}
}

func TestHandlerBodyCloseAfterRead(t *testing.T) {
	_, handler := testHandler(t)
	body := &closeTrackingBody{Reader: strings.NewReader(`{"version":1,"items":[]}`)}
	request := httptest.NewRequest(http.MethodPut, "/api/mgmt/menu", nil)
	request.Body = body
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if !body.closed {
		t.Fatal("PUT body was not closed")
	}
}

type closeTrackingBody struct {
	io.Reader
	closed bool
}

func (body *closeTrackingBody) Close() error {
	body.closed = true
	return nil
}
