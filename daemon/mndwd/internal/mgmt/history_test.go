package mgmt

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"mndwd/internal/state"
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

	var answer map[string]any

	decodeErr := json.NewDecoder(get.Body).Decode(&answer)

	closeTestBody(t, get.Body)

	if get.StatusCode != http.StatusOK || decodeErr != nil {
		t.Fatalf("GET history settings = %d, %v; want 200", get.StatusCode, decodeErr)
	}

	// The daemon has no USB archive, so it says nothing about one.
	if _, exists := answer["usb"]; exists || answer["limitBytes"] != float64(historystore.DefaultLimitBytes) {
		t.Fatalf("GET history settings = %v, want limitBytes and no usb", answer)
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

// keepHistoryRemoved installs the history plugin and deletes it with its history kept.
func keepHistoryRemoved(t *testing.T, harness historyHarness) {
	t.Helper()

	harness.install(t)

	response, err := http.Post(harness.srv.URL+"/api/mgmt/delete", "application/json", strings.NewReader(`{"name":"svc","deleteHistory":false}`))
	if err != nil {
		t.Fatal(err)
	}

	closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusOK {
		t.Fatalf("delete with the history kept: status = %d, want 200", response.StatusCode)
	}
}

func deleteKeptHistory(t *testing.T, harness historyHarness, name string, csrf bool) (int, map[string]any) {
	t.Helper()

	request, err := http.NewRequest(http.MethodDelete, harness.srv.URL+"/api/mgmt/history/"+name, nil)
	if err != nil {
		t.Fatal(err)
	}

	if csrf {
		request.Header.Set("X-Mndw-Csrf", "1")
	}

	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}

	var answer map[string]any

	_ = json.NewDecoder(response.Body).Decode(&answer)

	closeTestBody(t, response.Body)

	return response.StatusCode, answer
}

func historyRowFor(t *testing.T, harness historyHarness, name string) bool {
	t.Helper()

	status, err := harness.history.ManagementStatus(context.Background())
	if err != nil {
		t.Fatalf("history status: %v", err)
	}

	for _, usage := range status.Plugins {
		if usage.PluginID == name {
			return true
		}
	}

	return false
}

func TestDeleteKeptHistoryOfARemovedPlugin(t *testing.T) {
	harness := newHistoryHarness(t, passthroughRuntime{}, nil)

	keepHistoryRemoved(t, harness)

	if !historyRowFor(t, harness, "svc") {
		t.Fatal("test setup: the removed plugin's history has no row")
	}

	if status, _ := deleteKeptHistory(t, harness, "svc", false); status != http.StatusForbidden {
		t.Fatalf("without CSRF status = %d, want 403", status)
	}

	if status, _ := deleteKeptHistory(t, harness, "nobody", true); status != http.StatusNotFound {
		t.Fatalf("unknown id status = %d, want 404", status)
	}

	status, answer := deleteKeptHistory(t, harness, "svc", true)

	if status != http.StatusOK || answer["historyKept"] != false {
		t.Fatalf("delete = %d %v, want 200 with historyKept false", status, answer)
	}

	if historyRowFor(t, harness, "svc") {
		t.Fatal("the history of the removed plugin is still listed after the delete")
	}
}

func TestDeleteKeptHistoryRefusesAnInstalledPlugin(t *testing.T) {
	harness := newHistoryHarness(t, passthroughRuntime{}, nil)

	harness.install(t)

	// Off and waiting for approval count as installed: their history goes with the plugin's own delete.
	if err := harness.state.Mutate(func(st *state.State) error {
		st.Plugins["svc"].Enabled = false

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	if status, _ := deleteKeptHistory(t, harness, "svc", true); status != http.StatusConflict {
		t.Fatalf("installed plugin status = %d, want 409", status)
	}

	if !historyRowFor(t, harness, "svc") {
		t.Fatal("the history of an installed plugin was deleted")
	}
}

func TestDeleteKeptHistoryStaysQueuedWhenTheStoreCannotDeleteIt(t *testing.T) {
	harness := newHistoryHarness(t, passthroughRuntime{}, func(dataStore historyapi.DataStore) historyapi.DataStore {
		return deleteFailingStore{DataStore: dataStore}
	})

	keepHistoryRemoved(t, harness)

	status, answer := deleteKeptHistory(t, harness, "svc", true)

	if status != http.StatusOK || answer["historyKept"] != true {
		t.Fatalf("delete = %d %v, want 200 with historyKept true", status, answer)
	}
}

func TestDeleteKeptHistoryWaitsForALifecycleOperationOfTheSameName(t *testing.T) {
	harness := newHistoryHarness(t, passthroughRuntime{}, nil)

	keepHistoryRemoved(t, harness)

	if !harness.handler.plugins.nameLocks.tryLock("svc") {
		t.Fatal("test setup: the name is locked already")
	}

	defer harness.handler.plugins.nameLocks.unlock("svc")

	if status, _ := deleteKeptHistory(t, harness, "svc", true); status != http.StatusConflict {
		t.Fatalf("status while an install of the name runs = %d, want 409", status)
	}

	if !historyRowFor(t, harness, "svc") {
		t.Fatal("the history was deleted while another operation held the name")
	}
}
