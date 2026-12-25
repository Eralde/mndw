package menu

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

// RegisterProtected mounts all menu routes on the authenticated management mux.
func (h *Handler) RegisterProtected(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/mgmt/menu", h.handleGet)
	mux.HandleFunc("PUT /api/mgmt/menu", h.handlePut)
	mux.HandleFunc("DELETE /api/mgmt/menu", h.handleDelete)
	h.registerIconRoutes(mux)
}

type getResponse struct {
	Menu *MenuLayoutV1 `json:"menu"`
}

func (h *Handler) handleGet(writer http.ResponseWriter, request *http.Request) {
	writer.Header().Set("Cache-Control", "no-store")

	stored, _ := h.store.Get()

	httpx.WriteJSON(writer, h.logger, http.StatusOK, getResponse{Menu: stored})
}

func (h *Handler) handlePut(writer http.ResponseWriter, request *http.Request) {
	request.Body = http.MaxBytesReader(writer, request.Body, MaxBodyBytes)

	defer func() {
		_ = request.Body.Close()
	}()

	var incoming MenuLayoutV1
	decoder := json.NewDecoder(request.Body)

	decoder.DisallowUnknownFields()

	if err := decoder.Decode(&incoming); err != nil {
		writeDecodeError(writer, h.logger, err)

		return
	}

	var trailing any

	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		if err == nil {
			err = errors.New("trailing JSON data")
		}

		writeDecodeError(writer, h.logger, err)

		return
	}

	if err := incoming.Validate(); err != nil {
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, err.Error()))

		return
	}

	if err := h.store.Set(incoming); err != nil {
		httpx.WriteError(writer, h.logger, httpx.NewError(
			http.StatusInternalServerError, httpx.CodeInternal, "Could not save the menu."))

		return
	}

	writer.WriteHeader(http.StatusNoContent)
}

func writeDecodeError(writer http.ResponseWriter, logger *slog.Logger, err error) {
	var maxBytes *http.MaxBytesError

	if errors.As(err, &maxBytes) {
		httpx.WriteError(writer, logger, httpx.NewError(
			http.StatusBadRequest, httpx.CodeBadRequest, "The menu file is too large."))

		return
	}

	httpx.WriteError(writer, logger, httpx.NewError(
		http.StatusBadRequest, httpx.CodeBadRequest, "Invalid menu document: "+err.Error()))
}

func (h *Handler) handleDelete(writer http.ResponseWriter, _ *http.Request) {
	if err := h.store.Clear(); err != nil {
		httpx.WriteError(writer, h.logger, httpx.NewError(
			http.StatusInternalServerError, httpx.CodeInternal, "Could not reset the menu."))

		return
	}

	writer.WriteHeader(http.StatusNoContent)
}
