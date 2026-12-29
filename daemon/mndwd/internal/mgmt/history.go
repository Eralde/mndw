package mgmt

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"slices"

	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/state"
	historyapi "mndwd/internal/telemetry/history/api"
	"mndwd/internal/telemetry/history/store"
)

type historyAPI struct {
	store   StateStore
	history *historyapi.Service
	logger  *slog.Logger
	// nameLocks is the plugin lifecycle's own: an install of the same name cannot run while its history is deleted.
	nameLocks *pluginNameLocks
}

func (h *historyAPI) register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/mgmt/history", h.handleGet)
	mux.HandleFunc("PUT /api/mgmt/history", h.handlePut)
	mux.HandleFunc("DELETE /api/mgmt/history/{name}", h.handleDeletePlugin)
}

// handleDeletePlugin deletes the history a removed plugin left behind. An installed plugin is refused, also one that is
// off or waits for approval: its history goes with the plugin's own delete.
func (h *historyAPI) handleDeletePlugin(writer http.ResponseWriter, request *http.Request) {
	if !httpx.RequireCSRF(writer, h.logger, request) {
		return
	}

	name := request.PathValue("name")

	if !h.nameLocks.tryLock(name) {
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeBackendMaintenance,
			"plugin lifecycle operation already in progress"))

		return
	}

	defer h.nameLocks.unlock(name)

	if _, installed := h.store.Get(name); installed {
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "the plugin is installed"))

		return
	}

	status, err := h.history.ManagementStatus(request.Context())
	if err != nil {
		writeHistoryManagementError(writer, h.logger, err)

		return
	}

	if !slices.ContainsFunc(status.Plugins, func(usage historyapi.PluginUsage) bool { return usage.PluginID == name }) {
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusNotFound, httpx.CodeNotFound, "no history for plugin: "+name))

		return
	}

	kept, err := h.history.RemovePlugin(request.Context(), name, true)
	if err != nil {
		h.logger.Warn("failed to remove plugin history", "plugin", name, "error", err)
		writeHistoryManagementError(writer, h.logger, err)

		return
	}

	// kept: the delete is queued, on disk too, and mndwd finishes it when the store allows.
	httpx.WriteJSON(writer, h.logger, http.StatusOK, map[string]any{"ok": true, "historyKept": kept})
}

func (h *historyAPI) handleGet(writer http.ResponseWriter, request *http.Request) {
	status, err := h.history.ManagementStatus(request.Context())
	if err != nil {
		writeHistoryManagementError(writer, h.logger, err)

		return
	}

	limitBytes := h.store.Snapshot().Settings.HistoryLimitBytes

	if limitBytes == 0 {
		limitBytes = status.Status.LimitBytes
	}

	httpx.WriteJSON(writer, h.logger, http.StatusOK, map[string]any{
		"limitBytes": limitBytes,
		"usedBytes":  status.Status.UsedBytes,
		"anchored":   status.Status.Anchored,
		"down":       status.Status.Down,
		"full":       status.Status.Full,
		"dropped":    status.Status.Dropped,
		"plugins":    status.Plugins,
	})
}

func (h *historyAPI) handlePut(writer http.ResponseWriter, request *http.Request) {
	if !httpx.RequireCSRF(writer, h.logger, request) {
		return
	}

	var body struct {
		LimitBytes int64 `json:"limitBytes"`
	}
	decoder := json.NewDecoder(request.Body)

	decoder.DisallowUnknownFields()

	if err := decoder.Decode(&body); err != nil {
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "history limit must be JSON"))

		return
	}

	var extra any

	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "request body must contain one JSON value"))

		return
	}

	if body.LimitBytes < store.MinLimitBytes || body.LimitBytes > store.MaxLimitBytes {
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "history limit is outside the supported range"))

		return
	}

	previous, err := h.history.ManagementStatus(request.Context())
	if err != nil {
		writeHistoryManagementError(writer, h.logger, err)

		return
	}

	if err := h.history.SetLimit(request.Context(), body.LimitBytes); err != nil {
		writeHistoryManagementError(writer, h.logger, err)

		return
	}

	if err := h.store.Mutate(func(st *state.State) error {
		st.Settings.HistoryLimitBytes = body.LimitBytes

		return nil
	}); err != nil {
		if rollbackErr := h.history.SetLimit(context.Background(), previous.Status.LimitBytes); rollbackErr != nil {
			h.logger.Error("history limit rollback failed", "error", rollbackErr)
		}

		writeHistoryManagementError(writer, h.logger, err)

		return
	}

	httpx.WriteJSON(writer, h.logger, http.StatusOK, map[string]any{"limitBytes": body.LimitBytes})
}

func writeHistoryManagementError(writer http.ResponseWriter, logger *slog.Logger, err error) {
	switch {
	case errors.Is(err, store.ErrUnavailable), errors.Is(err, store.ErrClosed):
		httpx.WriteError(writer, logger, httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendUnavailable, "history is unavailable"))
	case errors.Is(err, store.ErrFull):
		httpx.WriteError(writer, logger, httpx.NewError(http.StatusInsufficientStorage, httpx.CodeStorageFull, "history storage is full"))
	default:
		httpx.WriteError(writer, logger, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "history settings could not be updated"))
	}
}

func (h *pluginsAPI) configureHistory(ctx context.Context, pluginID string, m *manifest.Manifest, enabled bool) error {
	if h.history == nil {
		return nil
	}

	if m == nil || len(m.History.Series) == 0 {
		return h.history.ConfigurePlugin(ctx, pluginID, nil, enabled)
	}

	return h.history.ConfigurePlugin(ctx, pluginID, m.History.Series, enabled)
}

// closeHistorySocket stops a plugin from writing history, keeping what is stored. The service has no socket for a
// plugin without history, so this is safe for every plugin.
func (h *pluginsAPI) closeHistorySocket(pluginID string) {
	if h.history == nil {
		return
	}

	if err := h.history.SetPluginEnabled(pluginID, false); err != nil {
		h.logger.Warn("history socket could not be closed", "plugin", pluginID, "error", err)
	}
}

// restoreHistory declares again the series of the manifest the daemon has stored for the plugin. An update that
// stopped halfway may have declared the series of its new manifest.
func (h *pluginsAPI) restoreHistory(pluginID string) {
	record, exists := h.store.Get(pluginID)

	if !exists || h.history == nil {
		return
	}

	restored, err := manifest.Validate(record.Manifest)

	if err != nil {
		h.logger.Warn("history of a recovered update could not be restored: stored manifest is invalid", "plugin", pluginID, "error", err)

		return
	}

	enabled := record.Approval == state.ApprovalApproved && record.Enabled && !record.RemovalPending

	if err := h.configureHistory(context.Background(), pluginID, restored, enabled); err != nil {
		h.logger.Warn("history of a recovered update could not be restored", "plugin", pluginID, "error", err)
	}
}
