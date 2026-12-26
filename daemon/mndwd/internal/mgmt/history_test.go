package mgmt

import (
	"context"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	historyapi "mndwd/internal/telemetry/history/api"
	historystore "mndwd/internal/telemetry/history/store"
)

func TestHistorySettingsReadAndUpdateLimitWithCSRF(t *testing.T) {
	root := t.TempDir()
	history := historyapi.NewService(filepath.Join(root, "runtime"), true, discardLogger())
	dataStore, openErr := historystore.Open(historystore.Config{
		Dir: filepath.Join(root, "history"), BootID: [16]byte{1},
		BootNowMs: func() int64 { return 600_000 }, LimitBytes: historystore.DefaultLimitBytes,
	})

	if openErr != nil {
		t.Fatalf("open history store: %v", openErr)
	}

	if err := history.SetStore(context.Background(), dataStore); err != nil {
		t.Fatalf("set history store: %v", err)
	}

	t.Cleanup(func() { _ = history.Close() })

	srv, stateStore, _, _ := newLifecycleHarnessWith(t, passthroughRuntime{}, nil, func(config *Config) {
		config.History = history
	})

	get, err := http.Get(srv.URL + "/api/mgmt/history")
	if err != nil {
		t.Fatal(err)
	}

	closeTestBody(t, get.Body)

	if get.StatusCode != http.StatusOK {
		t.Fatalf("GET history settings status = %d, want 200", get.StatusCode)
	}

	noCSRFRequest, err := http.NewRequest(http.MethodPut, srv.URL+"/api/mgmt/history", strings.NewReader(`{"limitBytes":33554432}`))
	if err != nil {
		t.Fatal(err)
	}

	noCSRFRequest.Header.Set("Content-Type", "application/json")

	noCSRF, err := http.DefaultClient.Do(noCSRFRequest)
	if err != nil {
		t.Fatal(err)
	}

	closeTestBody(t, noCSRF.Body)

	if noCSRF.StatusCode != http.StatusForbidden {
		t.Fatalf("PUT without CSRF status = %d, want 403", noCSRF.StatusCode)
	}

	request, err := http.NewRequest(http.MethodPut, srv.URL+"/api/mgmt/history", strings.NewReader(`{"limitBytes":33554432}`))
	if err != nil {
		t.Fatal(err)
	}

	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Mndw-Csrf", "1")

	updated, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}

	closeTestBody(t, updated.Body)

	if updated.StatusCode != http.StatusOK {
		t.Fatalf("PUT history settings status = %d, want 200", updated.StatusCode)
	}

	if got := stateStore.Snapshot().Settings.HistoryLimitBytes; got != 32<<20 {
		t.Fatalf("persisted history limit = %d, want %d", got, int64(32<<20))
	}

	status, err := history.ManagementStatus(context.Background())
	if err != nil || status.Status.LimitBytes != 32<<20 {
		t.Fatalf("store history limit = %d, %v; want %d", status.Status.LimitBytes, err, int64(32<<20))
	}
}
