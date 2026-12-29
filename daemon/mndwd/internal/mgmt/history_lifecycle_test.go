package mgmt

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"mndwd/internal/backend"
	"mndwd/internal/manifest"
	"mndwd/internal/state"
	historyapi "mndwd/internal/telemetry/history/api"
	historystore "mndwd/internal/telemetry/history/store"
)

const historyWanSeries = `{"id":"wan","kind":"gauge","step":"1m","fields":[{"name":"up","unit":"ratio"}]}`

var historyManifest = strings.Replace(
	serviceBackendManifest,
	`"backend": {`,
	`"history":{"series":[`+historyWanSeries+`]},"backend": {`,
	1,
)

// stopFailingRuntime runs a delete with a backend that does not stop.
type stopFailingRuntime struct {
	passthroughRuntime
}

type stopFailingControl struct {
	passthroughControl
}

func (stopFailingControl) StopServiceForRemoval() (backend.CleanupResult, error) {
	return backend.CleanupResult{}, errors.New("backend did not stop")
}

func (stopFailingRuntime) ExecuteDeleteLifecycle(
	_ string,
	_ bool,
	work func(context.Context, backend.LifecycleControl) error,
) error {
	return work(context.Background(), stopFailingControl{})
}

// deleteFailingStore is a history store that cannot delete a plugin's data.
type deleteFailingStore struct {
	historyapi.DataStore
}

func (deleteFailingStore) DeletePlugin(context.Context, string) error {
	return errors.New("injected history delete failure")
}

type historyHarness struct {
	srv         *httptest.Server
	state       *state.Store
	handler     *Handler
	history     *historyapi.Service
	socketPath  string
	userPlugins string
}

func newHistoryHarness(t *testing.T, runtime PluginRuntime, wrapStore func(historyapi.DataStore) historyapi.DataStore) historyHarness {
	t.Helper()

	root := t.TempDir()
	history := historyapi.NewService(filepath.Join(root, "runtime"), true, discardLogger())
	dataStore, err := historystore.Open(historystore.Config{
		Dir: filepath.Join(root, "history"), BootID: [16]byte{1},
		BootNowMs: func() int64 { return 600_000 }, LimitBytes: historystore.DefaultLimitBytes,
	})

	if err != nil {
		t.Fatalf("open history store: %v", err)
	}

	var attached historyapi.DataStore = dataStore

	if wrapStore != nil {
		attached = wrapStore(dataStore)
	}

	// A wrapper that returns nil models a store that is not open yet.
	if attached != nil {
		if err := history.SetStore(context.Background(), attached); err != nil {
			t.Fatalf("set history store: %v", err)
		}
	}

	t.Cleanup(func() { _ = history.Close() })

	srv, stateStore, handler, cfg := newLifecycleHarnessWith(t, runtime, nil, func(config *Config) {
		config.History = history
	})

	return historyHarness{
		srv: srv, state: stateStore, handler: handler, history: history,
		socketPath:  filepath.Join(root, "runtime", "svc", "history.sock"),
		userPlugins: cfg.UserPluginsDir,
	}
}

func (h historyHarness) install(t *testing.T) {
	t.Helper()

	h.installManifest(t, historyManifest)
}

func (h historyHarness) installManifest(t *testing.T, pluginManifest string) {
	t.Helper()

	installed := upload(t, h.srv, makeZip(t, map[string]string{
		"manifest.json": pluginManifest, "index.js": "x", "backend/run.sh": "#!/bin/sh\n",
	}))

	closeTestBody(t, installed.Body)

	if installed.StatusCode != http.StatusAccepted {
		t.Fatalf("upload status = %d, want 202", installed.StatusCode)
	}

	approved := postName(t, h.srv, "/api/mgmt/approve", "svc")

	closeTestBody(t, approved.Body)

	if approved.StatusCode != http.StatusOK {
		t.Fatalf("approve status = %d, want 200", approved.StatusCode)
	}
}

func (h historyHarness) socketOpen() bool {
	connection, err := net.Dial("unix", h.socketPath)

	if err != nil {
		return false
	}

	_ = connection.Close()

	return true
}

func TestFailedDeleteClosesTheHistorySocket(t *testing.T) {
	harness := newHistoryHarness(t, stopFailingRuntime{}, nil)

	harness.install(t)

	if !harness.socketOpen() {
		t.Fatal("history socket is not open for an approved plugin")
	}

	response := postName(t, harness.srv, "/api/mgmt/delete", "svc")

	closeTestBody(t, response.Body)

	if response.StatusCode == http.StatusOK {
		t.Fatal("delete succeeded although the backend did not stop")
	}

	record, exists := harness.state.Get("svc")

	if !exists || !record.RemovalPending {
		t.Fatalf("record after failed delete = %+v, %v; want a plugin marked for removal", record, exists)
	}

	if harness.socketOpen() {
		t.Fatal("history socket of a plugin marked for removal stays open after the delete failed")
	}
}

func TestDeleteGoesOnWhenTheHistoryCannotBeRemoved(t *testing.T) {
	harness := newHistoryHarness(t, passthroughRuntime{}, func(dataStore historyapi.DataStore) historyapi.DataStore {
		return deleteFailingStore{DataStore: dataStore}
	})

	harness.install(t)

	response := postName(t, harness.srv, "/api/mgmt/delete", "svc")

	defer closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusOK {
		t.Fatalf("delete status = %d, want 200", response.StatusCode)
	}

	var answer map[string]any

	if err := json.NewDecoder(response.Body).Decode(&answer); err != nil {
		t.Fatalf("decode delete answer: %v", err)
	}

	if answer["historyKept"] != true {
		t.Fatalf("delete answer = %v, want historyKept true", answer)
	}

	if _, exists := harness.state.Get("svc"); exists {
		t.Fatal("plugin record is still there after the delete")
	}

	if _, err := os.Stat(filepath.Join(harness.userPlugins, "svc")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("plugin files after delete = %v, want removed", err)
	}
}

func TestRecoveredUpdateRestoresTheSeriesOfTheRestoredManifest(t *testing.T) {
	harness := newHistoryHarness(t, passthroughRuntime{}, nil)

	harness.install(t)

	// The failed update declared another series; the rollback that should have undone it did not finish.
	lanManifest, err := manifest.Validate([]byte(strings.Replace(historyManifest, `"id":"wan"`, `"id":"lan"`, 1)))

	if err != nil {
		t.Fatalf("validate the manifest of the failed update: %v", err)
	}

	if err := harness.history.ConfigurePlugin(context.Background(), "svc", lanManifest.History.Series, true); err != nil {
		t.Fatalf("configure the series of the failed update: %v", err)
	}

	if !harness.history.HasActiveSeries("svc", "lan") || harness.history.HasActiveSeries("svc", "wan") {
		t.Fatal("test setup: the failed update's series are not the active ones")
	}

	if err := harness.state.Mutate(func(st *state.State) error {
		st.Plugins["svc"].PendingUpdate = &state.PendingUpdate{
			Digest: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
			Phase:  state.PendingUpdatePhaseApplying,
		}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	if err := harness.handler.plugins.recoverOneApplyingUpdate("svc"); err != nil {
		t.Fatalf("recover update: %v", err)
	}

	if !harness.history.HasActiveSeries("svc", "wan") || harness.history.HasActiveSeries("svc", "lan") {
		t.Fatal("recovery left the series of the failed update active instead of the restored manifest's")
	}
}

func deleteAnswer(t *testing.T, harness historyHarness) map[string]any {
	t.Helper()

	response := postName(t, harness.srv, "/api/mgmt/delete", "svc")

	defer closeTestBody(t, response.Body)

	var answer map[string]any

	if err := json.NewDecoder(response.Body).Decode(&answer); err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("delete answer = %v, %v, status %d", answer, err, response.StatusCode)
	}

	return answer
}

func TestDeleteAnswerHistoryKeptSaysWhatIsTrueForThisPlugin(t *testing.T) {
	failing := func(dataStore historyapi.DataStore) historyapi.DataStore {
		return deleteFailingStore{DataStore: dataStore}
	}
	notOpen := func(historyapi.DataStore) historyapi.DataStore { return nil }

	for _, test := range []struct {
		name     string
		wrap     func(historyapi.DataStore) historyapi.DataStore
		manifest string
		want     bool
	}{
		{name: "store not open yet, plugin with history", wrap: notOpen, manifest: historyManifest, want: true},
		{name: "store cannot delete, plugin with history", wrap: failing, manifest: historyManifest, want: true},
		{name: "store cannot delete, plugin without history", wrap: failing, manifest: serviceBackendManifest, want: false},
		{name: "store healthy, plugin with history", manifest: historyManifest, want: false},
	} {
		t.Run(test.name, func(t *testing.T) {
			harness := newHistoryHarness(t, passthroughRuntime{}, test.wrap)

			harness.installManifest(t, test.manifest)

			_, present := deleteAnswer(t, harness)["historyKept"]

			if present != test.want {
				t.Fatalf("historyKept present = %v, want %v", present, test.want)
			}
		})
	}
}

// socketProbeRuntime looks at the history socket while the backend is being stopped for a delete.
type socketProbeRuntime struct {
	passthroughRuntime
	probe *func() bool
	open  *bool
}

type socketProbeControl struct {
	passthroughControl
	runtime socketProbeRuntime
}

func (c socketProbeControl) StopServiceForRemoval() (backend.CleanupResult, error) {
	*c.runtime.open = (*c.runtime.probe)()

	return c.passthroughControl.StopServiceForRemoval()
}

func (r socketProbeRuntime) ExecuteDeleteLifecycle(
	_ string,
	_ bool,
	work func(context.Context, backend.LifecycleControl) error,
) error {
	return work(context.Background(), socketProbeControl{runtime: r})
}

func TestHistorySocketStaysOpenWhileTheBackendStopsForADelete(t *testing.T) {
	var probe func() bool

	open := false
	harness := newHistoryHarness(t, socketProbeRuntime{probe: &probe, open: &open}, nil)
	probe = harness.socketOpen

	harness.install(t)

	deleteAnswer(t, harness)

	if !open {
		t.Fatal("the history socket was closed before the backend stopped: its shutdown hook cannot write")
	}

	if harness.socketOpen() {
		t.Fatal("the history socket is still open after the delete")
	}
}

func TestRecoveredUpdateKeepsADisabledPluginFromWriting(t *testing.T) {
	for _, test := range []struct {
		name    string
		enabled bool
	}{
		{name: "enabled plugin writes again", enabled: true},
		{name: "disabled plugin stays off", enabled: false},
	} {
		t.Run(test.name, func(t *testing.T) {
			harness := newHistoryHarness(t, passthroughRuntime{}, nil)

			harness.install(t)

			if err := harness.state.Mutate(func(st *state.State) error {
				st.Plugins["svc"].Enabled = test.enabled
				st.Plugins["svc"].PendingUpdate = &state.PendingUpdate{
					Digest: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
					Phase:  state.PendingUpdatePhaseApplying,
				}

				return nil
			}); err != nil {
				t.Fatal(err)
			}

			if err := harness.handler.plugins.recoverOneApplyingUpdate("svc"); err != nil {
				t.Fatalf("recover update: %v", err)
			}

			if !harness.history.HasActiveSeries("svc", "wan") {
				t.Fatal("the series are not declared after the recovery")
			}

			if got := harness.history.CanWrite("svc"); got != test.enabled {
				t.Fatalf("CanWrite after recovery = %v, want %v", got, test.enabled)
			}
		})
	}
}
