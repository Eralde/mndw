package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/telemetry/history/store"
)

func TestConfigurePluginRetriesStoreSyncWhenUnavailable(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	dataStore, openErr := store.Open(store.Config{
		Dir: root, BootID: [16]byte{1}, BootNowMs: func() int64 { return 600_000 },
	})

	if openErr != nil {
		t.Fatalf("open history store: %v", openErr)
	}

	service := NewService(filepath.Join(root, "runtime"), true, nil)

	t.Cleanup(func() { _ = service.Close() })

	if err := service.ConfigurePlugin(ctx, "plain", nil, true); err != nil {
		t.Fatalf("configure plain plugin without history: %v", err)
	}

	if service.HasPlugin("plain") {
		t.Fatal("plain plugin was stored by the history service")
	}

	flakyStore := &unavailableSetSeriesStore{DataStore: dataStore, failAt: 2}

	if err := service.SetStore(ctx, flakyStore); err != nil {
		t.Fatalf("attach history store: %v", err)
	}

	series := []manifest.HistorySeries{{
		ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m",
		Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}},
	}}

	if err := service.ConfigurePlugin(ctx, "history", series, true); err != nil {
		t.Fatalf("configure plugin while store is unavailable: %v", err)
	}

	service.mu.Lock()

	syncErr := service.syncStoreLocked(ctx)

	service.mu.Unlock()

	if syncErr != nil {
		t.Fatalf("retry history declaration sync: %v", syncErr)
	}

	if flakyStore.setSeriesCalls != 3 || len(flakyStore.applied) != 1 ||
		flakyStore.applied[0].PluginID != "history" || flakyStore.applied[0].Series.ID != "wan" {
		t.Fatalf("SetSeries retry calls=%d declarations=%+v; want third call to apply history/wan", flakyStore.setSeriesCalls, flakyStore.applied)
	}
}

func TestRateLimitsUseTheSettableServiceClock(t *testing.T) {
	current := time.UnixMilli(1_800_000_000_000)
	service := NewService(t.TempDir(), true, nil)

	service.SetNow(func() time.Time { return current })
	t.Cleanup(func() { _ = service.Close() })

	for range 10 {
		if !service.AllowRequest("plugin") {
			t.Fatal("request was refused before the per-second limit")
		}
	}

	if service.AllowRequest("plugin") {
		t.Fatal("11th request was allowed inside one second")
	}

	current = current.Add(time.Second)

	if !service.AllowRequest("plugin") {
		t.Fatal("request was refused after the service clock advanced one second")
	}

	for range 60 {
		if !service.AllowEvent("plugin", "outages") {
			t.Fatal("event was refused before the per-minute limit")
		}
	}

	if service.AllowEvent("plugin", "outages") {
		t.Fatal("61st event was allowed inside one minute")
	}

	current = current.Add(time.Minute)

	if !service.AllowEvent("plugin", "outages") {
		t.Fatal("event was refused after the service clock advanced one minute")
	}
}

func TestRemovePluginWithoutStoreQueuesHistoryDeletion(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	series := []manifest.HistorySeries{{
		ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m",
		Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}},
	}}
	declarations := []store.SeriesDeclaration{{PluginID: "plug", Series: series[0]}}
	dataStore, openErr := store.Open(store.Config{
		Dir: root, BootID: [16]byte{1}, BootNowMs: func() int64 { return 600_000 }, Series: declarations,
	})

	if openErr != nil {
		t.Fatalf("open seeded history store: %v", openErr)
	}

	if err := dataStore.SetClockAnchor(ctx, true, 1_800_000_000_000); err != nil {
		_ = dataStore.Close(ctx)

		t.Fatalf("anchor seeded history store: %v", err)
	}

	if _, err := dataStore.EnqueueSamples(ctx, "plug", "wan", []store.Sample{{Values: map[string]float64{"up": 1}}}); err != nil {
		_ = dataStore.Close(ctx)

		t.Fatalf("enqueue seeded history: %v", err)
	}

	if err := dataStore.Close(ctx); err != nil {
		t.Fatalf("flush seeded history store: %v", err)
	}

	seriesDirectory := filepath.Join(root, "history", "plug", "wan")

	if _, err := os.Stat(seriesDirectory); err != nil {
		t.Fatalf("seeded history directory: %v", err)
	}

	service := NewService(filepath.Join(root, "runtime"), true, nil)

	t.Cleanup(func() { _ = service.Close() })

	if err := service.ConfigurePlugin(ctx, "plug", series, true); err != nil {
		t.Fatalf("configure plugin history: %v", err)
	}

	if _, err := service.RemovePlugin(ctx, "plug", true); err != nil {
		t.Fatalf("remove plugin without attached store: %v", err)
	}

	reopened, reopenErr := store.Open(store.Config{
		Dir: root, BootID: [16]byte{1}, BootNowMs: func() int64 { return 600_000 },
	})

	if reopenErr != nil {
		t.Fatalf("open store after queued delete: %v", reopenErr)
	}

	if err := service.SetStore(ctx, reopened); err != nil {
		_ = reopened.Close(ctx)

		t.Fatalf("attach store after queued delete: %v", err)
	}

	if _, err := os.Stat(seriesDirectory); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("history directory after queued delete = %v, want removed directory", err)
	}
}

func TestRetiredSeriesRemainQueryableAfterRestartAndLayoutReturns(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	retiredPath := filepath.Join(root, "history-retired.json")
	series := []manifest.HistorySeries{
		{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}}},
		{ID: "lan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}}},
	}
	first := NewService(filepath.Join(root, "runtime-one"), true, nil)

	if err := first.SetRetiredSeriesFile(retiredPath); err != nil {
		t.Fatalf("set retired series file: %v", err)
	}

	if err := first.ConfigurePlugin(ctx, "plug", series, false); err != nil {
		t.Fatalf("configure initial plugin: %v", err)
	}

	dataStore, openErr := store.Open(store.Config{
		Dir: dataDir, BootID: [16]byte{1}, BootNowMs: func() int64 { return 600_000 }, Series: first.Declarations(),
	})

	if openErr != nil {
		_ = first.Close()

		t.Fatalf("open initial history store: %v", openErr)
	}

	if err := first.SetStore(ctx, dataStore); err != nil {
		_ = dataStore.Close(ctx)
		_ = first.Close()

		t.Fatalf("attach initial history store: %v", err)
	}

	if err := first.SetClockAnchor(ctx, true, 1_800_000_000_000); err != nil {
		_ = first.Close()

		t.Fatalf("anchor initial history store: %v", err)
	}

	if _, err := first.Store().EnqueueSamples(ctx, "plug", "wan", []store.Sample{{Values: map[string]float64{"up": 1}}}); err != nil {
		_ = first.Close()

		t.Fatalf("enqueue retired series sample: %v", err)
	}

	if err := first.ConfigurePlugin(ctx, "plug", series[1:], false); err != nil {
		_ = first.Close()

		t.Fatalf("remove wan declaration: %v", err)
	}

	if err := first.Close(); err != nil {
		t.Fatalf("close first history service: %v", err)
	}

	second := NewService(filepath.Join(root, "runtime-two"), true, nil)

	t.Cleanup(func() { _ = second.Close() })

	if err := second.SetRetiredSeriesFile(retiredPath); err != nil {
		t.Fatalf("load retired series after restart: %v", err)
	}

	if err := second.ConfigurePlugin(ctx, "plug", series[1:], false); err != nil {
		t.Fatalf("configure plugin after restart: %v", err)
	}

	reopened, reopenErr := store.Open(store.Config{
		Dir: dataDir, BootID: [16]byte{1}, BootNowMs: func() int64 { return 600_000 }, Series: second.Declarations(),
	})

	if reopenErr != nil {
		t.Fatalf("reopen history store: %v", reopenErr)
	}

	if err := second.SetStore(ctx, reopened); err != nil {
		_ = reopened.Close(ctx)

		t.Fatalf("attach reopened history store: %v", err)
	}

	if err := second.SetClockAnchor(ctx, true, 1_800_000_000_000); err != nil {
		t.Fatalf("re-anchor reopened history store: %v", err)
	}

	result, err := second.Store().Query(ctx, "plug", "wan", store.QueryOptions{
		FromMs: 1_800_000_600_000, ToMs: 1_800_000_660_000, StepMs: 60_000,
	})
	if err != nil || len(result.Rows) != 1 || result.Rows[0].Gauge[0].Last != 1 {
		t.Fatalf("retired wan query after restart = %+v, %v; want persisted row", result.Rows, err)
	}

	newWan := manifest.HistorySeries{
		ID: "wan", Kind: manifest.HistoryKindCounter, Step: "5m",
		Fields: []manifest.HistoryField{{Name: "rx", Unit: "bytes"}},
	}

	if configureErr := second.ConfigurePlugin(ctx, "plug", []manifest.HistorySeries{series[1], newWan}, false); configureErr != nil {
		t.Fatalf("redeclare retired series with a new layout: %v", configureErr)
	}

	wanDirectory := filepath.Join(dataDir, "history", "plug", "wan")

	if _, statErr := os.Stat(wanDirectory); statErr != nil {
		t.Fatalf("retired series directory after layout change = %v, want retained files", statErr)
	}

	hidden, err := second.Store().Query(ctx, "plug", "wan", store.QueryOptions{
		FromMs: 1_800_000_600_000, ToMs: 1_800_000_660_000, StepMs: 300_000,
	})
	if err != nil || len(hidden.Rows) != 0 {
		t.Fatalf("new layout reads old rows = %+v, %v; want none", hidden.Rows, err)
	}

	if configureErr := second.ConfigurePlugin(ctx, "plug", []manifest.HistorySeries{series[1], series[0]}, false); configureErr != nil {
		t.Fatalf("restore retired layout declaration: %v", configureErr)
	}

	reappeared, err := second.Store().Query(ctx, "plug", "wan", store.QueryOptions{
		FromMs: 1_800_000_600_000, ToMs: 1_800_000_660_000, StepMs: 60_000,
	})
	if err != nil || len(reappeared.Rows) != 1 || reappeared.Rows[0].Gauge[0].Last != 1 {
		t.Fatalf("returned layout rows = %+v, %v; want old persisted row", reappeared.Rows, err)
	}

	if _, err := second.RemovePlugin(ctx, "plug", true); err != nil {
		t.Fatalf("delete plugin history: %v", err)
	}

	third := NewService(filepath.Join(root, "runtime-three"), true, nil)

	t.Cleanup(func() { _ = third.Close() })

	if err := third.SetRetiredSeriesFile(retiredPath); err != nil {
		t.Fatalf("load retired series after deleting plugin: %v", err)
	}

	if third.HasPlugin("plug") {
		t.Fatal("deleted plugin was restored from retired series file")
	}
}

func TestRetiredSeriesFileFailureDoesNotFailPluginLifecycle(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	rrdDir := filepath.Join(root, "rrd")

	if err := os.Mkdir(rrdDir, 0o700); err != nil {
		t.Fatal(err)
	}

	retiredPath := filepath.Join(rrdDir, "history-retired.json")
	retired := map[string][]manifest.HistorySeries{
		"plug": {{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}}}},
	}
	contents, err := json.Marshal(retired)
	if err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(retiredPath, contents, 0o600); err != nil {
		t.Fatal(err)
	}

	var logs bytes.Buffer
	service := NewService(filepath.Join(root, "runtime"), true, slog.New(slog.NewTextHandler(&logs, nil)))

	t.Cleanup(func() { _ = service.Close() })

	if err := service.SetRetiredSeriesFile(retiredPath); err != nil {
		t.Fatalf("load retired series file: %v", err)
	}

	if err := os.Chmod(rrdDir, 0o500); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.Chmod(rrdDir, 0o700) })

	if err := service.ConfigurePlugin(ctx, "plain", nil, true); err != nil {
		t.Fatalf("configure plugin without history in read-only RRD directory: %v", err)
	}

	lan := manifest.HistorySeries{ID: "lan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}}}

	if err := service.ConfigurePlugin(ctx, "plug", []manifest.HistorySeries{lan}, true); err != nil {
		t.Fatalf("configure history plugin in read-only RRD directory: %v", err)
	}

	if bytes.Contains(logs.Bytes(), []byte("retired history declarations will be retried")) {
		t.Fatalf("unchanged retired declarations triggered a file write: %s", logs.String())
	}

	if _, err := service.RemovePlugin(ctx, "plug", true); err != nil {
		t.Fatalf("delete plugin history in read-only RRD directory: %v", err)
	}

	if service.HasPlugin("plug") {
		t.Fatal("delete did not remove plugin state after retired-file write failed")
	}

	if !bytes.Contains(logs.Bytes(), []byte("retired history declarations will be retried")) {
		t.Fatalf("failed retired-file write did not log retry warning: %s", logs.String())
	}

	if err := os.Chmod(rrdDir, 0o700); err != nil {
		t.Fatal(err)
	}

	if err := service.ConfigurePlugin(ctx, "plain", nil, true); err != nil {
		t.Fatalf("retry retired-file write on next plugin change: %v", err)
	}

	if _, err := os.Stat(retiredPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("retired file after retry = %v, want removed file", err)
	}
}

func TestRetiredSeriesFileSkipsCorruptAndInvalidDeclarations(t *testing.T) {
	t.Run("corrupt json is repaired after a retirement change", func(t *testing.T) {
		ctx := context.Background()
		root := t.TempDir()
		retiredPath := filepath.Join(root, "history-retired.json")

		if err := os.WriteFile(retiredPath, []byte("{not json"), 0o600); err != nil {
			t.Fatal(err)
		}

		service := NewService(filepath.Join(root, "runtime"), false, nil)

		t.Cleanup(func() { _ = service.Close() })

		if err := service.SetRetiredSeriesFile(retiredPath); err != nil {
			t.Fatalf("load corrupt retired file: %v", err)
		}

		series := []manifest.HistorySeries{{
			ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}},
		}}

		if err := service.ConfigurePlugin(ctx, "plug", series, false); err != nil {
			t.Fatalf("configure history plugin after corrupt file: %v", err)
		}

		if err := service.ConfigurePlugin(ctx, "plug", nil, false); err != nil {
			t.Fatalf("retire series after corrupt file: %v", err)
		}

		dataStore, err := store.Open(store.Config{
			Dir: filepath.Join(root, "data"), BootID: [16]byte{1}, BootNowMs: func() int64 { return 600_000 }, Series: service.Declarations(),
		})
		if err != nil {
			t.Fatalf("open store after repairing corrupt retired file: %v", err)
		}

		if err := dataStore.Close(ctx); err != nil {
			t.Fatalf("close store after corrupt-file recovery: %v", err)
		}
	})

	t.Run("invalid declarations are dropped individually", func(t *testing.T) {
		ctx := context.Background()
		root := t.TempDir()
		retiredPath := filepath.Join(root, "history-retired.json")
		retired := map[string][]manifest.HistorySeries{
			"plug": {
				{ID: "lan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}}},
				{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "7m", Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}}},
			},
			"../unsafe": {{ID: "lan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}}}},
		}
		contents, marshalErr := json.Marshal(retired)

		if marshalErr != nil {
			t.Fatal(marshalErr)
		}

		if err := os.WriteFile(retiredPath, contents, 0o600); err != nil {
			t.Fatal(err)
		}

		service := NewService(filepath.Join(root, "runtime"), false, nil)

		t.Cleanup(func() { _ = service.Close() })

		if err := service.SetRetiredSeriesFile(retiredPath); err != nil {
			t.Fatalf("load retired declarations with invalid entries: %v", err)
		}

		declarations := service.Declarations()

		if len(declarations) != 1 || declarations[0].PluginID != "plug" || declarations[0].Series.ID != "lan" {
			t.Fatalf("loaded declarations = %+v, want only valid plug/lan entry", declarations)
		}

		dataStore, err := store.Open(store.Config{
			Dir: filepath.Join(root, "data"), BootID: [16]byte{1}, BootNowMs: func() int64 { return 600_000 }, Series: declarations,
		})
		if err != nil {
			t.Fatalf("open store with filtered retired declarations: %v", err)
		}

		if err := dataStore.Close(ctx); err != nil {
			t.Fatalf("close store with filtered retired declarations: %v", err)
		}
	})
}

func TestKeepHistoryDeleteWithoutHistoryStateDoesNotCreatePlugin(t *testing.T) {
	service := NewService(filepath.Join(t.TempDir(), "runtime"), true, nil)

	t.Cleanup(func() { _ = service.Close() })

	if _, err := service.RemovePlugin(context.Background(), "plain", false); err != nil {
		t.Fatalf("keep-history delete for plugin without history: %v", err)
	}

	browserMux := http.NewServeMux()

	service.RegisterBrowser(browserMux, nil)

	response := httptest.NewRecorder()

	browserMux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/mndw/history/plain/status", nil))

	if response.Code != http.StatusNotFound {
		t.Fatalf("plain plugin history status = %d, want 404", response.Code)
	}
}

func TestPluginDisableDoesNotHoldServiceLockWhileClosingSocket(t *testing.T) {
	root, err := os.MkdirTemp("", "hlock-")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(root) })

	service := NewService(filepath.Join(root, "runtime"), true, nil)

	t.Cleanup(func() { _ = service.Close() })

	started := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	releaseHandler := func() { releaseOnce.Do(func() { close(release) }) }

	defer releaseHandler()

	server := newSocketServer(filepath.Join(root, "blocked.sock"), http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
		writer.WriteHeader(http.StatusNoContent)
	}))

	if err := server.Start(); err != nil {
		t.Fatalf("start blocking test socket: %v", err)
	}

	service.mu.Lock()

	service.plugins["plug"] = pluginState{active: testSeries()[:1], enabled: true}
	service.sockets["plug"] = server

	service.mu.Unlock()

	client := historySocketClient(t, server.path)
	requestDone := make(chan error, 1)

	go func() {
		response, err := client.Get("http://history/block")
		if err == nil {
			closeAPIResponseBody(t, response.Body)
		}

		requestDone <- err
	}()

	select {
	case <-started:
	case <-time.After(250 * time.Millisecond):
		t.Fatal("socket handler did not start")
	}

	disableDone := make(chan error, 1)

	go func() { disableDone <- service.SetPluginEnabled("plug", false) }()

	stateReleased := make(chan struct{})

	go func() {
		deadline := time.Now().Add(250 * time.Millisecond)

		for time.Now().Before(deadline) {
			if !service.CanWrite("plug") {
				close(stateReleased)

				return
			}

			runtime.Gosched()
		}
	}()

	select {
	case <-stateReleased:
	case <-time.After(250 * time.Millisecond):
		t.Fatal("socket shutdown held the service lock while request was active")
	}

	releaseHandler()

	select {
	case err := <-disableDone:
		if err != nil {
			t.Fatalf("disable plugin: %v", err)
		}
	case <-time.After(250 * time.Millisecond):
		t.Fatal("plugin disable did not finish after releasing active request")
	}

	select {
	case err := <-requestDone:
		if err != nil {
			t.Fatalf("GET blocking socket: %v", err)
		}
	case <-time.After(250 * time.Millisecond):
		t.Fatal("active socket request did not finish")
	}
}

type unavailableSetSeriesStore struct {
	DataStore
	failAt         int
	setSeriesCalls int
	applied        []store.SeriesDeclaration
}

func (s *unavailableSetSeriesStore) SetSeries(ctx context.Context, declarations []store.SeriesDeclaration) error {
	s.setSeriesCalls++

	if s.setSeriesCalls == s.failAt {
		return store.ErrUnavailable
	}

	s.applied = append([]store.SeriesDeclaration(nil), declarations...)

	return s.DataStore.SetSeries(ctx, declarations)
}

func (s *unavailableSetSeriesStore) Close(ctx context.Context) error {
	return dataStoreClose(ctx, s.DataStore)
}

func seedHistoryDirectory(t *testing.T, root string, series manifest.HistorySeries) string {
	t.Helper()

	ctx := context.Background()
	dataStore, openErr := store.Open(store.Config{
		Dir: root, BootID: [16]byte{1}, BootNowMs: func() int64 { return 600_000 },
		Series: []store.SeriesDeclaration{{PluginID: "plug", Series: series}},
	})

	if openErr != nil {
		t.Fatalf("open seeded history store: %v", openErr)
	}

	if err := dataStore.SetClockAnchor(ctx, true, 1_800_000_000_000); err != nil {
		t.Fatalf("anchor seeded history store: %v", err)
	}

	if _, err := dataStore.EnqueueSamples(ctx, "plug", series.ID, []store.Sample{{Values: map[string]float64{"up": 1}}}); err != nil {
		t.Fatalf("enqueue seeded history: %v", err)
	}

	if err := dataStore.Close(ctx); err != nil {
		t.Fatalf("flush seeded history store: %v", err)
	}

	directory := filepath.Join(root, "history", "plug", series.ID)

	if _, err := os.Stat(directory); err != nil {
		t.Fatalf("seeded history directory: %v", err)
	}

	return directory
}

func openHistoryStore(t *testing.T, root string, declarations []store.SeriesDeclaration) *store.Store {
	t.Helper()

	dataStore, err := store.Open(store.Config{
		Dir: root, BootID: [16]byte{1}, BootNowMs: func() int64 { return 600_000 }, Series: declarations,
	})

	if err != nil {
		t.Fatalf("open history store: %v", err)
	}

	return dataStore
}

func TestPendingHistoryDeleteSurvivesARestart(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	pendingPath := filepath.Join(root, "rrd", "history-pending-deletes.json")
	series := manifest.HistorySeries{
		ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m",
		Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}},
	}
	directory := seedHistoryDirectory(t, root, series)
	first := NewService(filepath.Join(root, "runtime-one"), true, nil)

	if err := first.SetPendingDeletesFile(pendingPath); err != nil {
		t.Fatalf("set pending deletes file: %v", err)
	}

	if err := first.ConfigurePlugin(ctx, "plug", []manifest.HistorySeries{series}, true); err != nil {
		t.Fatalf("configure plugin history: %v", err)
	}

	if _, err := first.RemovePlugin(ctx, "plug", true); err != nil {
		t.Fatalf("remove plugin before a store is attached: %v", err)
	}

	if err := first.Close(); err != nil {
		t.Fatalf("close first history service: %v", err)
	}

	second := NewService(filepath.Join(root, "runtime-two"), true, nil)

	t.Cleanup(func() { _ = second.Close() })

	if err := second.SetPendingDeletesFile(pendingPath); err != nil {
		t.Fatalf("load pending deletes after restart: %v", err)
	}

	if err := second.SetStore(ctx, openHistoryStore(t, root, nil)); err != nil {
		t.Fatalf("attach store after restart: %v", err)
	}

	if _, err := os.Stat(directory); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("history directory after the delete done at restart = %v, want removed directory", err)
	}

	if _, err := os.Stat(pendingPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("pending deletes file after the delete is done = %v, want removed file", err)
	}
}

func TestPendingHistoryDeleteDoesNotTouchAPluginInstalledAgain(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	pendingPath := filepath.Join(root, "history-pending-deletes.json")
	series := manifest.HistorySeries{
		ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m",
		Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}},
	}
	directory := seedHistoryDirectory(t, root, series)

	if err := os.WriteFile(pendingPath, []byte(`["plug"]`), 0o600); err != nil {
		t.Fatal(err)
	}

	service := NewService(filepath.Join(root, "runtime"), true, nil)

	t.Cleanup(func() { _ = service.Close() })

	if err := service.SetPendingDeletesFile(pendingPath); err != nil {
		t.Fatalf("load pending deletes: %v", err)
	}

	if err := service.ConfigurePlugin(ctx, "plug", []manifest.HistorySeries{series}, true); err != nil {
		t.Fatalf("install the plugin again: %v", err)
	}

	if service.CanWrite("plug") {
		t.Fatal("the plugin may write before the old history is deleted, so the delete would remove the new rows")
	}

	if err := service.SetStore(ctx, openHistoryStore(t, root, service.Declarations())); err != nil {
		t.Fatalf("attach store: %v", err)
	}

	if _, err := os.Stat(directory); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old history directory = %v, want removed before the new series is declared", err)
	}

	if !service.CanWrite("plug") {
		t.Fatal("the plugin may not write after the old history is deleted")
	}

	if err := service.SetClockAnchor(ctx, true, 1_800_000_000_000); err != nil {
		t.Fatalf("anchor store: %v", err)
	}

	if _, err := service.Store().EnqueueSamples(ctx, "plug", "wan", []store.Sample{{Values: map[string]float64{"up": 1}}}); err != nil {
		t.Fatalf("enqueue new history: %v", err)
	}

	if err := service.Close(); err != nil {
		t.Fatalf("close service: %v", err)
	}

	restarted := NewService(filepath.Join(root, "runtime-two"), true, nil)

	t.Cleanup(func() { _ = restarted.Close() })

	if err := restarted.SetPendingDeletesFile(pendingPath); err != nil {
		t.Fatalf("load pending deletes after restart: %v", err)
	}

	if err := restarted.ConfigurePlugin(ctx, "plug", []manifest.HistorySeries{series}, true); err != nil {
		t.Fatalf("configure plugin after restart: %v", err)
	}

	if err := restarted.SetStore(ctx, openHistoryStore(t, root, restarted.Declarations())); err != nil {
		t.Fatalf("attach store after restart: %v", err)
	}

	if err := restarted.SetClockAnchor(ctx, true, 1_800_000_000_000); err != nil {
		t.Fatalf("anchor store after restart: %v", err)
	}

	result, err := restarted.Store().Query(ctx, "plug", "wan", store.QueryOptions{
		FromMs: 1_800_000_600_000, ToMs: 1_800_000_660_000, StepMs: 60_000,
	})

	if err != nil || len(result.Rows) != 1 {
		t.Fatalf("new history after restart = %d rows, %v; want the row written after the install", len(result.Rows), err)
	}
}

func TestFailedHistoryDeleteStaysPendingOnDisk(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	pendingPath := filepath.Join(root, "history-pending-deletes.json")
	series := manifest.HistorySeries{
		ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m",
		Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}},
	}
	service := NewService(filepath.Join(root, "runtime"), true, nil)

	t.Cleanup(func() { _ = service.Close() })

	if err := service.SetPendingDeletesFile(pendingPath); err != nil {
		t.Fatal(err)
	}

	if err := service.ConfigurePlugin(ctx, "plug", []manifest.HistorySeries{series}, true); err != nil {
		t.Fatal(err)
	}

	failing := &failingDeleteStore{DataStore: openHistoryStore(t, root, service.Declarations())}

	if err := service.SetStore(ctx, failing); err != nil {
		t.Fatalf("attach store: %v", err)
	}

	kept, err := service.RemovePlugin(ctx, "plug", true)

	if err != nil || !kept {
		t.Fatalf("RemovePlugin = %v, %v; want kept and no error for a delete that stays queued", kept, err)
	}

	contents, err := os.ReadFile(pendingPath)

	if err != nil || string(contents) != `["plug"]` {
		t.Fatalf("pending deletes file = %q, %v; want the plugin listed", contents, err)
	}
}

type failingDeleteStore struct {
	DataStore
}

func (s *failingDeleteStore) DeletePlugin(context.Context, string) error {
	return errors.New("injected delete failure")
}
