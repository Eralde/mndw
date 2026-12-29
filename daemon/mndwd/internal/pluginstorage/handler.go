package pluginstorage

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"

	"mndwd/internal/httpx"
)

type Handler struct {
	store  *Store
	logger *slog.Logger
}

func NewHandler(store *Store, logger *slog.Logger) *Handler {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	return &Handler{store: store, logger: logger}
}

func (h *Handler) RegisterProtected(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/mgmt/plugin-storage", h.handleStatus)
	mux.HandleFunc("POST /api/mgmt/plugin-storage/import", h.handleImport)
	mux.HandleFunc("GET /api/mgmt/plugin-storage/{name}", h.handleGet)
	mux.HandleFunc("PATCH /api/mgmt/plugin-storage/{name}", h.handlePatch)
}

type statusResponse struct {
	Filled bool `json:"filled"`
}

type getResponse struct {
	ID      string            `json:"id"`
	Entries map[string]string `json:"entries"`
}

type importRequest struct {
	Plugins *map[string]map[string]string `json:"plugins"`
}

type patchRequest struct {
	ID         *string                  `json:"id"`
	Operations *[]patchOperationRequest `json:"ops"`
}

type patchOperationRequest struct {
	Key    *string `json:"key"`
	Value  *string `json:"value"`
	Delete *bool   `json:"delete"`
}

func (h *Handler) handleStatus(writer http.ResponseWriter, _ *http.Request) {
	writer.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(writer, h.logger, http.StatusOK, statusResponse{Filled: h.store.Filled()})
}

func (h *Handler) handleGet(writer http.ResponseWriter, request *http.Request) {
	writer.Header().Set("Cache-Control", "no-store")

	id, entries, err := h.store.Get(request.PathValue("name"))
	if err != nil {
		h.writeStoreError(writer, err)

		return
	}

	httpx.WriteJSON(writer, h.logger, http.StatusOK, getResponse{ID: id, Entries: entries})
}

func (h *Handler) handleImport(writer http.ResponseWriter, request *http.Request) {
	var incoming importRequest

	if !h.decode(writer, request, &incoming) {
		return
	}

	if incoming.Plugins == nil {
		h.writeBadRequest(writer)

		return
	}

	result, err := h.store.Import(*incoming.Plugins)
	if err != nil {
		h.writeStoreError(writer, err)

		return
	}

	httpx.WriteJSON(writer, h.logger, http.StatusOK, result)
}

func (h *Handler) handlePatch(writer http.ResponseWriter, request *http.Request) {
	var incoming patchRequest

	if !h.decode(writer, request, &incoming) {
		return
	}

	if incoming.ID == nil || incoming.Operations == nil {
		h.writeBadRequest(writer)

		return
	}

	operations := make([]Operation, 0, len(*incoming.Operations))

	for _, operation := range *incoming.Operations {
		if operation.Key == nil {
			h.writeBadRequest(writer)

			return
		}

		if operation.Delete != nil {
			if !*operation.Delete || operation.Value != nil {
				h.writeBadRequest(writer)

				return
			}

			operations = append(operations, Operation{Key: *operation.Key, Delete: true})

			continue
		}

		if operation.Value == nil {
			h.writeBadRequest(writer)

			return
		}

		operations = append(operations, Operation{Key: *operation.Key, Value: *operation.Value})
	}

	result, err := h.store.Patch(request.PathValue("name"), *incoming.ID, operations)
	if err != nil {
		h.writeStoreError(writer, err)

		return
	}

	httpx.WriteJSON(writer, h.logger, http.StatusOK, result)
}

func (h *Handler) decode(writer http.ResponseWriter, request *http.Request, target any) bool {
	defer func() {
		_ = request.Body.Close()
	}()

	decoder := json.NewDecoder(request.Body)

	decoder.DisallowUnknownFields()

	if err := decoder.Decode(target); err != nil {
		h.writeBadRequest(writer)

		return false
	}

	var trailing any

	if err := decoder.Decode(&trailing); err != io.EOF {
		h.writeBadRequest(writer)

		return false
	}

	return true
}

func (h *Handler) writeBadRequest(writer http.ResponseWriter) {
	httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest,
		"Invalid plugin storage request."))
}

func (h *Handler) writeStoreError(writer http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrInvalidPatch):
		h.writeBadRequest(writer)
	case errors.Is(err, ErrUnknownPlugin):
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusNotFound, httpx.CodeNotFound, "No such plugin."))
	case errors.Is(err, ErrStale):
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusConflict, "STALE", "Plugin data changed or was removed."))
	case errors.Is(err, ErrAlreadyFilled):
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "Plugin data was already imported."))
	case errors.Is(err, ErrStorageFull):
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusInsufficientStorage, httpx.CodeStorageFull,
			"There is not enough space for plugin data."))
	default:
		h.logger.Error("plugin shared data operation failed", "error", err)
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal,
			"Could not save plugin data."))
	}
}
