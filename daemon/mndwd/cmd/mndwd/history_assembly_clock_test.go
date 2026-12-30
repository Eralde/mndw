package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mndwd/internal/httpx"
	"mndwd/internal/registry"
	"mndwd/internal/state"
	"mndwd/internal/telemetry/system"
)

const noClockManifest = `{
  "manifestVersion": 1,
  "name": "hist",
  "version": "1.0.0",
  "type": "page",
  "label": "hist",
  "entry": "index.js",
  "route": "/hist",
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "runtime": "embedded-lua",
    "hostServices": {"process": 1},
    "command": "backend/history.lua",
    "routes": [{"id": "state", "transport": "http", "method": "GET", "path": "state"}]
  },
  "history": {"series": [
    {"id": "wan", "kind": "gauge", "step": "1m", "fields": [{"name": "rtt", "unit": "ms"}]},
    {"id": "outages", "kind": "event", "types": ["down", "up"]}
  ]}
}`

type noClockFixture struct {
	assembly historyAssembly
	mux      *http.ServeMux
	logs     *bytes.Buffer
	client   *http.Client
	socket   string
}

// socketAnswer calls the plugin's history socket and returns the status and the error of the answer.
func (f noClockFixture) socketAnswer(t *testing.T, method, path, body string) (int, errorEnvelope) {
	t.Helper()

	request, err := http.NewRequest(method, "http://history"+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}

	response, err := f.client.Do(request)
	if err != nil {
		t.Fatalf("%s %s over the history socket: %v", method, path, err)
	}

	defer func() { _ = response.Body.Close() }()

	var buffer bytes.Buffer

	_, _ = buffer.ReadFrom(response.Body)

	return response.StatusCode, decodeError(t, buffer.Bytes())
}

// newNoClockFixture assembles history on a computer whose boot clock cannot be read: the clock seam fails the way
// clock_other.go does on macOS.
func newNoClockFixture(t *testing.T) noClockFixture {
	t.Helper()

	return newHistoryFixture(t, func() (system.Clock, error) { return nil, os.ErrInvalid }, false)
}

// newHistoryFixture assembles history with the given boot clock. blockedStore puts the store folder under a file, so
// a store can never open: the state of a computer that has a clock but a folder it cannot write.
func newHistoryFixture(t *testing.T, clock func() (system.Clock, error), blockedStore bool) noClockFixture {
	t.Helper()

	previous := newHistoryClock
	newHistoryClock = clock

	t.Cleanup(func() { newHistoryClock = previous })

	root, err := os.MkdirTemp("", "hc-")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(root) })

	pluginDir := filepath.Join(root, "builtin", "hist")

	if err = os.MkdirAll(pluginDir, 0o755); err != nil {
		t.Fatal(err)
	}

	if err = os.WriteFile(filepath.Join(pluginDir, "manifest.json"), []byte(noClockManifest), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := Config{
		DataDir:           filepath.Join(root, "data"),
		PluginRuntimeRoot: filepath.Join(root, "run"),
		RRDDir:            filepath.Join(root, "rrd"),
		BuiltinPluginsDir: filepath.Join(root, "builtin"),
		UserPluginsDir:    filepath.Join(root, "user"),
	}

	if blockedStore {
		if err = os.WriteFile(filepath.Join(root, "file"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}

		cfg.RRDDir = filepath.Join(root, "file", "rrd")
	}

	store, err := state.Open(filepath.Join(root, "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	// Background telemetry is what lets a backend write; without it the socket answers "disabled" first.
	if err := store.Mutate(func(current *state.State) error {
		current.Settings.BackgroundTelemetry = true

		return nil
	}); err != nil {
		t.Fatalf("enable background telemetry: %v", err)
	}

	logs := &bytes.Buffer{}
	logger := slog.New(slog.NewTextHandler(logs, nil))
	core := daemonCore{
		cfg:      cfg,
		store:    store,
		reg:      registry.NewWithLogger(store, cfg.UserPluginsDir, cfg.BuiltinPluginsDir, logger),
		logger:   logger,
		lifetime: context.Background(),
	}
	mux := http.NewServeMux()
	assembly := assembleHistory(core, mux)

	t.Cleanup(func() {
		if err := assembly.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	})

	return noClockFixture{
		assembly: assembly,
		client: &http.Client{
			Timeout: 2 * time.Second,
			Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", filepath.Join(cfg.PluginRuntimeRoot, "hist", "history.sock"))
			}},
		},
		mux:    mux,
		logs:   logs,
		socket: filepath.Join(cfg.PluginRuntimeRoot, "hist", "history.sock"),
	}
}

type errorEnvelope struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func decodeError(t *testing.T, body []byte) errorEnvelope {
	t.Helper()

	var envelope errorEnvelope

	if err := json.Unmarshal(body, &envelope); err != nil {
		t.Fatalf("decode %q: %v", body, err)
	}

	return envelope
}

// A page of a plugin that declares history must not get NOT_FOUND ("fix the manifest") for a reason the manifest
// does not own: the routes answer 503 with a message that names the reason.
func TestHistoryRoutesAnswerUnavailableWithoutABootClock(t *testing.T) {
	fixture := newNoClockFixture(t)

	for _, path := range []string{
		"/api/mndw/history/hist/status",
		"/api/mndw/history/hist/series/wan?from=0&to=60000&step=1m",
		"/api/mndw/history/hist/series/outages/events?from=0&to=60000",
	} {
		response := httptest.NewRecorder()

		fixture.mux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))

		if response.Code != http.StatusServiceUnavailable {
			t.Fatalf("GET %s = %d %s, want 503", path, response.Code, response.Body.String())
		}

		envelope := decodeError(t, response.Body.Bytes())

		if envelope.Error.Code != httpx.CodeBackendUnavailable {
			t.Errorf("GET %s code = %q, want %s", path, envelope.Error.Code, httpx.CodeBackendUnavailable)
		}

		if !strings.Contains(envelope.Error.Message, "not available on this computer") ||
			!strings.Contains(envelope.Error.Message, "needs Linux") {
			t.Errorf("GET %s message = %q, want the reason", path, envelope.Error.Message)
		}
	}
}

// A hosted backend keeps its socket and gets the answer it already handles while the store is not open: for a read,
// and for a write of samples and of events, which have their own code paths.
func TestHistorySocketAnswersUnavailableWithoutABootClock(t *testing.T) {
	fixture := newNoClockFixture(t)

	for _, call := range []struct{ name, method, path, body string }{
		{"query", http.MethodGet, "/v1/series/wan?from=0&to=60000&step=1m", ""},
		{"samples", http.MethodPost, "/v1/samples", `{"series":"wan","samples":[{"values":{"rtt":1}}]}`},
		{"event", http.MethodPost, "/v1/events", `{"series":"outages","type":"down"}`},
	} {
		status, envelope := fixture.socketAnswer(t, call.method, call.path, call.body)

		if status != http.StatusServiceUnavailable || envelope.Error.Code != httpx.CodeHistoryUnavailable {
			t.Errorf("%s answer = %d %+v, want 503 %s", call.name, status, envelope, httpx.CodeHistoryUnavailable)
		}

		if !strings.Contains(envelope.Error.Message, "needs Linux") {
			t.Errorf("%s message = %q, want the reason", call.name, envelope.Error.Message)
		}
	}
}

// The reason belongs to a computer that has no clock. One that has a clock but no store yet (a folder it cannot write,
// or just started) keeps the plain message, so a author is not told to move to Linux.
func TestHistoryWithABootClockNeverNamesTheNoClockReason(t *testing.T) {
	fixture := newHistoryFixture(t, func() (system.Clock, error) { return assemblyTestClock{}, nil }, true)

	response := httptest.NewRecorder()

	fixture.mux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/mndw/history/hist/status", nil))

	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("GET status = %d %s, want 503", response.Code, response.Body.String())
	}

	if message := decodeError(t, response.Body.Bytes()).Error.Message; message != "history is unavailable" {
		t.Errorf("browser message = %q, want the plain one", message)
	}

	_, envelope := fixture.socketAnswer(t, http.MethodGet, "/v1/status", "")

	if envelope.Error.Message != "history is unavailable" {
		t.Errorf("socket message = %q, want the plain one", envelope.Error.Message)
	}
}

func TestHistoryWithoutABootClockLogsTheReasonOnce(t *testing.T) {
	fixture := newNoClockFixture(t)

	// Every request must not add a line: the reason is told once, when the daemon starts.
	for range 3 {
		fixture.mux.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/mndw/history/hist/status", nil))
	}

	if count := strings.Count(fixture.logs.String(), "history clock unavailable"); count != 1 {
		t.Fatalf("log has the reason %d times, want 1:\n%s", count, fixture.logs.String())
	}

	if strings.Contains(fixture.logs.String(), "retrying") {
		t.Fatalf("log retries a store that will never open:\n%s", fixture.logs.String())
	}

	if fixture.assembly.service == nil {
		t.Fatal("assembly has no service, so the management routes would be missing")
	}
}
