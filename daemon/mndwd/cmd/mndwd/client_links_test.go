package main

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Without a session service the route still answers (the host asks before it knows), and starting or closing the
// memory is a no-op.
func TestClientLinksRouteAnswersOffWithoutASession(t *testing.T) {
	core := daemonCore{
		cfg:    Config{DataDir: t.TempDir()},
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	mux := http.NewServeMux()
	links := assembleClientLinks(core, mux, rciSessionAssembly{})

	links.start(context.Background())

	recorder := httptest.NewRecorder()

	mux.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/mndw/client-links", nil))

	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), `"state":"off"`) {
		t.Fatalf("GET = %d %s, want 200 with state off", recorder.Code, recorder.Body.String())
	}

	if err := links.close(context.Background()); err != nil {
		t.Fatalf("close: %v", err)
	}
}
