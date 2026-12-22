// Package diagnostics collects bounded, redacted runtime information for support reports.
package diagnostics

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	"mndwd/internal/httpx"
	"mndwd/internal/redact"
)

const (
	defaultMaxLogBytes         int64 = 64 * 1024
	defaultMaxPluginBytes      int64 = 256 * 1024
	defaultMaxTotalPluginBytes int64 = 1024 * 1024
)

// The host's report uses the same marker and runs the same rule again on every string.
const redactedMarker = "[REDACTED]"

// Plugin identifies one service and its daemon-owned status/live callbacks.
type Plugin struct {
	ID         string
	Supervisor func() SupervisorDiagnostics
	Live       func(context.Context) ([]byte, error)
}

// SupervisorDiagnostics is daemon-owned state reconstructed on startup.
type SupervisorDiagnostics struct {
	State               string   `json:"state"`
	RestartCount        int      `json:"restartCount"`
	ConsecutiveFailures int      `json:"consecutiveFailures"`
	LastExit            string   `json:"lastExit,omitempty"`
	LastError           string   `json:"lastError,omitempty"`
	RecentStderr        []string `json:"recentStderr"`
}

// LiveDiagnostics is the optional, service-owned diagnostics snapshot. It is
// unavailable unless supervisor state is ready and a bounded callback succeeds.
type LiveDiagnostics struct {
	Status string         `json:"status"`
	Reason string         `json:"reason,omitempty"`
	Data   map[string]any `json:"data,omitempty"`
}

// Config controls diagnostics collection. LogFile is a read-only input.
type Config struct {
	LogFile             string
	CrashLogFile        string
	Plugins             func() []Plugin
	MaxLogBytes         int64
	MaxPluginBytes      int64
	MaxTotalPluginBytes int64
	Logger              *slog.Logger
}

// Handler serves bounded diagnostics data.
type Handler struct {
	config Config
	logger *slog.Logger
}

// Response is the JSON contract returned by the diagnostics endpoints.
type Response struct {
	GeneratedAt time.Time           `json:"generatedAt"`
	Mndwd       MndwdDiagnostics    `json:"mndwd"`
	Plugins     []PluginDiagnostics `json:"plugins"`
}

// MndwdDiagnostics contains the daemon log tail and its source status.
type MndwdDiagnostics struct {
	LogPath  string `json:"logPath"`
	LogTail  string `json:"logTail"`
	LogError string `json:"logError"`
}

// PluginDiagnostics contains daemon supervisor state and optional live data.
type PluginDiagnostics struct {
	PluginID   string                `json:"pluginId"`
	Supervisor SupervisorDiagnostics `json:"supervisor"`
	Live       LiveDiagnostics       `json:"live"`
	Errors     []string              `json:"errors"`
}

// New constructs a diagnostics handler with safe read limits.
func New(config Config) *Handler {
	if config.MaxLogBytes <= 0 {
		config.MaxLogBytes = defaultMaxLogBytes
	}

	if config.MaxPluginBytes <= 0 {
		config.MaxPluginBytes = defaultMaxPluginBytes
	}

	if config.MaxTotalPluginBytes <= 0 {
		config.MaxTotalPluginBytes = defaultMaxTotalPluginBytes
	}

	logger := config.Logger

	if logger == nil {
		logger = slog.Default()
	}

	return &Handler{config: config, logger: logger}
}

// Register mounts protected diagnostics routes. Session protection is applied
// by the caller's /api/mndw/ middleware; this handler enforces CSRF.
func (h *Handler) Register(mux *http.ServeMux) {
	// Keep GET for manual diagnosis with curl on the device.
	mux.HandleFunc("GET /api/mndw/diagnostics", h.handle)
	mux.HandleFunc("POST /api/mndw/diagnostics/export", h.handle)
}

func (h *Handler) handle(w http.ResponseWriter, r *http.Request) {
	if !httpx.RequireCSRF(w, h.logger, r) {
		return
	}

	response := h.collect(r.Context())

	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	httpx.WriteJSON(w, h.logger, http.StatusOK, response)
}

func (h *Handler) collect(ctx context.Context) Response {
	logTail, logError := readCombinedLogs(h.config.LogFile, h.config.CrashLogFile, h.config.MaxLogBytes)
	configuredPlugins := []Plugin(nil)

	if h.config.Plugins != nil {
		configuredPlugins = h.config.Plugins()
	}

	plugins := make([]PluginDiagnostics, 0, len(configuredPlugins))
	var totalBytes int64

	for _, plugin := range configuredPlugins {
		result := PluginDiagnostics{
			PluginID: plugin.ID,
			Supervisor: SupervisorDiagnostics{
				State:        "stopped",
				RecentStderr: []string{},
			},
			Errors: []string{},
		}

		if plugin.Supervisor != nil {
			result.Supervisor = plugin.Supervisor()

			if result.Supervisor.RecentStderr == nil {
				result.Supervisor.RecentStderr = []string{}
			}
		}

		h.collectLive(ctx, plugin.Live, &result, &totalBytes)

		plugins = append(plugins, result)
	}

	return Response{
		GeneratedAt: time.Now().UTC(),
		Mndwd: MndwdDiagnostics{
			LogPath:  h.config.LogFile,
			LogTail:  redactText(logTail),
			LogError: logError,
		},
		Plugins: plugins,
	}
}

func readCombinedLogs(logFile, crashLogFile string, maxBytes int64) (string, string) {
	current, currentCut, currentErr := readTail(logFile, maxBytes)
	parts := make([]string, 0, 3)
	errors := make([]string, 0, 3)

	if currentErr != "" {
		errors = append(errors, currentErr)
	}

	// A cut current log is shorter than the budget once its first line is dropped, but the rotated log does not
	// follow it: the text between them is missing.
	if !currentCut && int64(len(current)) < maxBytes {
		backup, backupErr := readOptionalTail(logFile+".1", maxBytes-int64(len(current)))

		if backupErr != "" {
			errors = append(errors, backupErr)
		}

		if backup != "" {
			parts = append(parts, "[rotated log]\n"+backup)
		}
	}

	if current != "" {
		parts = append(parts, "[current log]\n"+current)
	}

	crash, crashErr := readOptionalTail(crashLogFile, maxBytes)

	if crashErr != "" {
		errors = append(errors, crashErr)
	}

	if crash != "" {
		parts = append(parts, "[stdout/stderr crash log]\n"+crash)
	}

	return strings.Join(parts, "\n"), strings.Join(errors, "; ")
}

func readOptionalTail(path string, maxBytes int64) (string, string) {
	if path == "" || maxBytes <= 0 {
		return "", ""
	}

	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return "", ""
	}

	tail, _, err := readTail(path, maxBytes)

	return tail, err
}

func (h *Handler) collectLive(ctx context.Context, live func(context.Context) ([]byte, error), result *PluginDiagnostics, totalBytes *int64) {
	state := result.Supervisor.State

	if state == "" {
		state = "stopped"
		result.Supervisor.State = state
	}

	if state != "ready" {
		result.Live = LiveDiagnostics{Status: "unavailable", Reason: state}

		return
	}

	if live == nil {
		result.Live = LiveDiagnostics{Status: "unavailable", Reason: "live diagnostics are not configured"}

		return
	}

	if *totalBytes >= h.config.MaxTotalPluginBytes {
		result.Live = LiveDiagnostics{Status: "unavailable", Reason: "aggregate diagnostics byte limit reached"}

		return
	}

	data, err := live(ctx)
	if err != nil {
		result.Live = LiveDiagnostics{Status: "unavailable", Reason: boundedError("live diagnostics", err)}

		return
	}

	bytesRead := int64(len(data))
	remaining := h.config.MaxTotalPluginBytes - *totalBytes

	if bytesRead > h.config.MaxPluginBytes {
		*totalBytes += h.config.MaxPluginBytes
		result.Live = LiveDiagnostics{Status: "unavailable", Reason: "diagnostics response exceeds per-plugin byte limit"}

		return
	}

	if bytesRead > remaining {
		*totalBytes = h.config.MaxTotalPluginBytes
		result.Live = LiveDiagnostics{Status: "unavailable", Reason: "aggregate diagnostics byte limit exceeded"}

		return
	}

	*totalBytes += bytesRead

	dataMap, err := decodeLive(data)
	if err != nil {
		result.Live = LiveDiagnostics{Status: "unavailable", Reason: boundedError("decode live diagnostics", err)}

		return
	}

	result.Live = LiveDiagnostics{Status: "available", Data: sanitizeMap(dataMap)}
}

func decodeLive(data []byte) (map[string]any, error) {
	trimmed := bytes.TrimSpace(data)

	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, fmt.Errorf("diagnostics response must be an object")
	}

	decoder := json.NewDecoder(bytes.NewReader(data))

	decoder.UseNumber()

	var object map[string]any

	if err := decoder.Decode(&object); err != nil {
		return nil, err
	}

	if err := rejectTrailingJSON(decoder); err != nil {
		return nil, err
	}

	if object == nil {
		return nil, fmt.Errorf("diagnostics response must be an object")
	}

	return object, nil
}

func rejectTrailingJSON(decoder *json.Decoder) error {
	var extra any
	err := decoder.Decode(&extra)
	if err == io.EOF {
		return nil
	}

	if err == nil {
		return fmt.Errorf("trailing JSON data")
	}

	return err
}

func sanitizeMap(value map[string]any) map[string]any {
	result := make(map[string]any, len(value))

	for key, item := range value {
		if redact.IsSecretName(key) {
			switch item.(type) {
			case bool, nil:
				result[key] = item

				continue
			}

			result[key] = redactedMarker

			continue
		}

		result[key] = sanitizeValue(item)
	}

	return result
}

func sanitizeValue(value any) any {
	switch typed := value.(type) {
	case map[string]any:
		return sanitizeMap(typed)
	case []any:
		result := make([]any, len(typed))

		for index, item := range typed {
			result[index] = sanitizeValue(item)
		}

		return result
	case string:
		return redactText(typed)
	default:
		return value
	}
}

// readTail returns the whole lines in the last maxBytes of a file, and whether the file was cut to fit.
func readTail(path string, maxBytes int64) (string, bool, string) {
	file, err := os.Open(path)
	if err != nil {
		return "", false, boundedError("read log", err)
	}

	defer func() {
		_ = file.Close()
	}()

	info, err := file.Stat()
	if err != nil {
		return "", false, boundedError("stat log", err)
	}

	offset := info.Size() - maxBytes
	cut := offset > 0
	limit := maxBytes

	if cut {
		// One byte more shows whether the cut falls at a line start.
		offset--
		limit++
	} else {
		offset = 0
	}

	if _, seekErr := file.Seek(offset, io.SeekStart); seekErr != nil {
		return "", false, boundedError("seek log", seekErr)
	}

	data, err := io.ReadAll(io.LimitReader(file, limit))
	if err != nil {
		return "", false, boundedError("read log", err)
	}

	// A line that lost its start can lose its name too: `Authorization: Bearer <token>` cut after the colon leaves a
	// token that redaction cannot recognize. The extra byte is the end of the line before the cut, so dropping through
	// the first newline keeps a line that starts exactly at the cut.
	if cut {
		if index := bytes.IndexByte(data, '\n'); index >= 0 {
			data = data[index+1:]
		} else {
			data = nil
		}
	}

	return string(data), cut, ""
}

func boundedError(operation string, err error) string {
	message := fmt.Sprintf("%s: %v", operation, err)

	if len(message) > 1024 {
		return message[:1024]
	}

	return message
}

func redactText(value string) string {
	return redact.Text(value, redactedMarker)
}
