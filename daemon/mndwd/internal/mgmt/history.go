package mgmt

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"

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
}

func (h *historyAPI) register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/mgmt/history", h.handleGet)
	mux.HandleFunc("PUT /api/mgmt/history", h.handlePut)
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
		"usb":        map[string]string{"state": "not-configured"},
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
