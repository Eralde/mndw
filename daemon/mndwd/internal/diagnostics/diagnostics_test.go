package diagnostics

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
	"strings"
	"testing"
)

func TestDiagnosticsCollectsSupervisorAndReadyLiveData(t *testing.T) {
	logFile := filepath.Join(t.TempDir(), "mndwd.log")

	if err := os.WriteFile(logFile, []byte("authorization: LOG_SECRET\nLATEST_MARKER"), 0o600); err != nil {
		t.Fatal(err)
	}

	states := []string{"stopped", "capacity_blocked", "starting", "backoff", "failed", "ready"}
	called := false
	plugins := make([]Plugin, 0, len(states))

	for _, state := range states {
		state := state
		plugin := Plugin{
			ID: "plugin-" + state,
			Supervisor: func() SupervisorDiagnostics {
				return SupervisorDiagnostics{State: state, RestartCount: 2, RecentStderr: []string{"stderr"}}
			},
		}

		if state == "ready" {
			plugin.Live = func(context.Context) ([]byte, error) {
				called = true

				return []byte(`{"status":"ready","nested":{"token":"LIVE_SECRET"},"items":[{"authorization":"AUTH_SECRET"}]}`), nil
			}
		}

		plugins = append(plugins, plugin)
	}

	response := responseFor(t, New(Config{LogFile: logFile, Plugins: func() []Plugin { return plugins }}))

	if !called {
		t.Fatal("ready service live callback was not called")
	}

	for index, state := range states {
		plugin := response.Plugins[index]

		if plugin.Supervisor.State != state {
			t.Fatalf("state[%d] = %q, want %q", index, plugin.Supervisor.State, state)
		}

		if state == "ready" {
			if plugin.Live.Status != "available" || plugin.Live.Data["status"] != "ready" {
				t.Fatalf("ready live result = %#v", plugin.Live)
			}
		} else if plugin.Live.Status != "unavailable" || plugin.Live.Reason != state {
			t.Fatalf("%s live result = %#v", state, plugin.Live)
		}
	}

	body := mustJSON(t, response)

	if strings.Contains(body, "LIVE_SECRET") || strings.Contains(body, "AUTH_SECRET") || strings.Contains(body, "LOG_SECRET") {
		t.Fatalf("diagnostics leaked secret: %s", body)
	}

	if !strings.Contains(response.Mndwd.LogTail, "LATEST_MARKER") {
		t.Fatalf("log tail = %q", response.Mndwd.LogTail)
	}
}

func TestDiagnosticsIncludesRotatedTailWhenCurrentIsShortAndCrashLog(t *testing.T) {
	root := t.TempDir()
	logFile := filepath.Join(root, "mndwd.log")
	crashFile := filepath.Join(root, "mndwd.crash.log")

	if err := os.WriteFile(logFile, []byte("current marker\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(logFile+".1", []byte("rotated marker\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(crashFile, []byte("panic token=CRASH_SECRET\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	response := responseFor(t, New(Config{LogFile: logFile, CrashLogFile: crashFile}))
	logTail := response.Mndwd.LogTail

	if !strings.Contains(logTail, "rotated marker") || !strings.Contains(logTail, "current marker") || !strings.Contains(logTail, "panic") {
		t.Fatalf("combined log tail omitted a source: %q", logTail)
	}

	if strings.Index(logTail, "rotated marker") > strings.Index(logTail, "current marker") {
		t.Fatalf("rotated log should precede current log: %q", logTail)
	}

	if strings.Contains(logTail, "CRASH_SECRET") || !strings.Contains(logTail, "token=[REDACTED]") {
		t.Fatalf("crash log was not redacted: %q", logTail)
	}
}

func TestReadTailKeepsOnlyWholeLines(t *testing.T) {
	tests := []struct {
		name     string
		content  string
		maxBytes int64
		want     string
		wantCut  bool
	}{
		// Without the rule the tail would start at `n: Bearer abc123`, which has no name to redact.
		{"credential split by the cut", "Authorization: Bearer abc123\nok\n", 20, "ok\n", true},
		{"cut at a line start", "first\nok\n", 3, "ok\n", true},
		{"no newline after the cut", "Authorization: Bearer abc123", 10, "", true},
		{"file fits", "ok\n", 20, "ok\n", false},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "mndwd.log")

			if err := os.WriteFile(path, []byte(test.content), 0o600); err != nil {
				t.Fatal(err)
			}

			got, cut, err := readTail(path, test.maxBytes)

			if err != "" || got != test.want || cut != test.wantCut {
				t.Fatalf("readTail = %q, %v, %q; want %q, %v", got, cut, err, test.want, test.wantCut)
			}
		})
	}
}

func TestDiagnosticsSkipsRotatedLogAfterACutCurrentLog(t *testing.T) {
	logFile := filepath.Join(t.TempDir(), "mndwd.log")

	if err := os.WriteFile(logFile, []byte("Authorization: Bearer abc123\nok\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(logFile+".1", []byte("rotated marker\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	logTail := responseFor(t, New(Config{LogFile: logFile, MaxLogBytes: 20})).Mndwd.LogTail

	if want := "[current log]\nok\n"; logTail != want {
		t.Fatalf("log tail = %q, want %q", logTail, want)
	}
}

// The rule itself has its table in internal/redact; these are the daemon log shapes it must cover here.
func TestRedactTextHidesCredentials(t *testing.T) {
	tests := []struct {
		name string
		text string
		want string
	}{
		{"bearer", "Authorization: Bearer abc123", "Authorization: [REDACTED]"},
		{"basic", "authorization=Basic dXNlcjpwYXNz", "authorization=[REDACTED]"},
		{"cookie", "Cookie: a=b; c=d", "Cookie: [REDACTED]"},
		{"router session token", "X-Ndma-Tkn: 0123abcd", "X-Ndma-Tkn: [REDACTED]"},
		{
			"slog text attribute",
			`level=WARN msg="rci failed" authorization="Bearer abc123" path=/rci`,
			`level=WARN msg="rci failed" authorization=[REDACTED]`,
		},
		{"slog JSON attribute", `{"level":"WARN","cookie":"a=b; c=d"}`, `{"level":"WARN","cookie":[REDACTED]`},
		{"value", "panic token=abc123 at boot", "panic token=[REDACTED] at boot"},
		{"each line on its own", "Cookie: a=b; c=d\nLATEST_MARKER", "Cookie: [REDACTED]\nLATEST_MARKER"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := redactText(test.text); got != test.want {
				t.Fatalf("redactText(%q) = %q, want %q", test.text, got, test.want)
			}
		})
	}
}

func TestSanitizeMapHidesSecretFieldsAndText(t *testing.T) {
	got := mustJSON(t, sanitizeMap(map[string]any{
		"Proxy-Authorization": "Bearer abc123",
		"access_token":        "abc123",
		"has_token":           true,
		"session_cookie":      nil,
		"har": []any{map[string]any{
			"name":  "Authorization",
			"value": "Bearer abc123",
		}},
		"headers":     map[string]any{"Cookie": "a=b; c=d"},
		"note":        "Authorization: Bearer abc123",
		"token_count": 5,
	}))
	want := `{"Proxy-Authorization":"[REDACTED]","access_token":"[REDACTED]","har":[{"name":"Authorization",` +
		`"value":"Bearer [REDACTED]"}],"has_token":true,"headers":{"Cookie":"[REDACTED]"},` +
		`"note":"Authorization: [REDACTED]","session_cookie":null,"token_count":5}`

	if got != want {
		t.Fatalf("sanitizeMap = %s, want %s", got, want)
	}
}

func TestCollectReadsPluginListPerRequest(t *testing.T) {
	plugins := []Plugin{{ID: "first"}}
	handler := New(Config{Plugins: func() []Plugin { return plugins }})

	if got := responseFor(t, handler).Plugins; len(got) != 1 || got[0].PluginID != "first" {
		t.Fatalf("first response plugins = %+v", got)
	}

	plugins = []Plugin{{ID: "second"}}

	if got := responseFor(t, handler).Plugins; len(got) != 1 || got[0].PluginID != "second" {
		t.Fatalf("second response plugins = %+v", got)
	}
}

func TestDiagnosticsLiveFailuresAreIndependentAndBounded(t *testing.T) {
	plugins := []Plugin{
		{
			ID: "bad",
			Supervisor: func() SupervisorDiagnostics {
				return SupervisorDiagnostics{State: "ready"}
			},
			Live: func(context.Context) ([]byte, error) {
				return []byte(`{"not":"closed"`), errors.New("service unavailable")
			},
		},
		{
			ID: "valid",
			Supervisor: func() SupervisorDiagnostics {
				return SupervisorDiagnostics{State: "ready"}
			},
			Live: func(context.Context) ([]byte, error) { return []byte(`{"status":"ok"}`), nil },
		},
		{
			ID: "oversize",
			Supervisor: func() SupervisorDiagnostics {
				return SupervisorDiagnostics{State: "ready"}
			},
			Live: func(context.Context) ([]byte, error) { return []byte(`{"data":"123456789"}`), nil },
		},
	}
	response := responseFor(t, New(Config{Plugins: func() []Plugin { return plugins }, MaxPluginBytes: 16, MaxTotalPluginBytes: 1024}))

	if response.Plugins[0].Live.Status != "unavailable" || !strings.Contains(response.Plugins[0].Live.Reason, "service unavailable") {
		t.Fatalf("failed live result = %#v", response.Plugins[0].Live)
	}

	if response.Plugins[1].Live.Status != "available" {
		t.Fatalf("valid live result = %#v", response.Plugins[1].Live)
	}

	if response.Plugins[2].Live.Status != "unavailable" || !strings.Contains(response.Plugins[2].Live.Reason, "per-plugin") {
		t.Fatalf("oversize live result = %#v", response.Plugins[2].Live)
	}

	aggregate := New(Config{
		Plugins: func() []Plugin {
			return []Plugin{
				{ID: "first", Supervisor: func() SupervisorDiagnostics { return SupervisorDiagnostics{State: "ready"} }, Live: func(context.Context) ([]byte, error) { return []byte(`{"one":1}`), nil }},
				{ID: "second", Supervisor: func() SupervisorDiagnostics { return SupervisorDiagnostics{State: "ready"} }, Live: func(context.Context) ([]byte, error) { return []byte(`{"two":2}`), nil }},
			}
		},
		MaxPluginBytes:      1024,
		MaxTotalPluginBytes: 10,
	})
	aggregateResponse := responseFor(t, aggregate)

	if aggregateResponse.Plugins[0].Live.Status != "available" || aggregateResponse.Plugins[1].Live.Status != "unavailable" {
		t.Fatalf("aggregate results = %#v", aggregateResponse.Plugins)
	}
}

func TestDiagnosticsRequiresObjectJSONAndAlwaysIncludesSupervisor(t *testing.T) {
	plugins := []Plugin{
		{ID: "array", Supervisor: func() SupervisorDiagnostics { return SupervisorDiagnostics{State: "ready"} }, Live: func(context.Context) ([]byte, error) { return []byte(`[]`), nil }},
		{ID: "missing", Supervisor: nil},
	}
	response := responseFor(t, New(Config{Plugins: func() []Plugin { return plugins }}))

	if response.Plugins[0].Live.Status != "unavailable" || !strings.Contains(response.Plugins[0].Live.Reason, "object") {
		t.Fatalf("array result = %#v", response.Plugins[0].Live)
	}

	if response.Plugins[1].Supervisor.State != "stopped" || response.Plugins[1].Live.Reason != "stopped" {
		t.Fatalf("missing supervisor result = %#v", response.Plugins[1])
	}
}

func TestDiagnosticsExportUsesPOSTAndCSRF(t *testing.T) {
	h := New(Config{})

	if recorder := serveDiagnostics(t, h, http.MethodPost, "/api/mndw/diagnostics/export", true); recorder.Code != http.StatusOK {
		t.Fatalf("POST status = %d, want 200", recorder.Code)
	}

	if recorder := serveDiagnostics(t, h, http.MethodPost, "/api/mndw/diagnostics/export", false); recorder.Code != http.StatusForbidden {
		t.Fatalf("POST without CSRF status = %d, want 403", recorder.Code)
	}

	if recorder := serveDiagnostics(t, h, http.MethodGet, "/api/mndw/diagnostics/export", true); recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET export status = %d, want 405", recorder.Code)
	}
}

func TestDiagnosticsConfigDefaults(t *testing.T) {
	h := New(Config{})

	if h.config.MaxLogBytes != 64*1024 || h.config.MaxPluginBytes != 256*1024 || h.config.MaxTotalPluginBytes != 1024*1024 {
		t.Fatalf("limits = (%d, %d, %d), want (65536, 262144, 1048576)", h.config.MaxLogBytes, h.config.MaxPluginBytes, h.config.MaxTotalPluginBytes)
	}
}

func TestDiagnosticsLogsResponseEncodingFailure(t *testing.T) {
	var output bytes.Buffer

	h := New(Config{Logger: slog.New(slog.NewJSONHandler(&output, nil))})
	mux := http.NewServeMux()

	h.Register(mux)

	request := httptest.NewRequest(http.MethodGet, "/api/mndw/diagnostics", nil)

	request.Header.Set("X-Mndw-Csrf", "1")

	mux.ServeHTTP(errorResponseWriter{header: http.Header{}}, request)

	var record map[string]any

	if err := json.Unmarshal(bytes.TrimSpace(output.Bytes()), &record); err != nil {
		t.Fatalf("log record %q: %v", output.String(), err)
	}

	if record["level"] != slog.LevelError.String() || record["msg"] != "failed to encode response body" {
		t.Fatalf("log record = %#v, want level %s message %q", record, slog.LevelError, "failed to encode response body")
	}
}

type errorResponseWriter struct {
	header http.Header
}

func (w errorResponseWriter) Header() http.Header       { return w.header }
func (w errorResponseWriter) WriteHeader(int)           {}
func (w errorResponseWriter) Write([]byte) (int, error) { return 0, errors.New("write failed") }

func responseFor(t *testing.T, h *Handler) Response {
	t.Helper()

	recorder := serveDiagnostics(t, h, http.MethodGet, "/api/mndw/diagnostics", true)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d; body=%s", recorder.Code, recorder.Body.String())
	}

	var response Response

	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}

	return response
}

func serveDiagnostics(t *testing.T, h *Handler, method, path string, csrf bool) *httptest.ResponseRecorder {
	t.Helper()

	mux := http.NewServeMux()

	h.Register(mux)

	request := httptest.NewRequest(method, path, nil)

	if csrf {
		request.Header.Set("X-Mndw-Csrf", "1")
	}

	recorder := httptest.NewRecorder()

	mux.ServeHTTP(recorder, request)

	return recorder
}

func mustJSON(t *testing.T, value any) string {
	t.Helper()

	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}

	return string(data)
}
