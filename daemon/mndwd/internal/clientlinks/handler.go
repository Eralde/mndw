package clientlinks

import (
	"log/slog"
	"net/http"
	"time"

	"mndwd/internal/httpx"
)

// Handler serves the memory to the host under /api/mndw/. The session check and the CSRF check belong to the mux
// it is mounted on.
type Handler struct {
	store  *Store
	active func() bool
	logger *slog.Logger
}

// NewHandler makes the handler; active says whether the extra features are on.
func NewHandler(store *Store, active func() bool, logger *slog.Logger) *Handler {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	return &Handler{store: store, active: active, logger: logger}
}

// Register mounts GET and DELETE on /api/mndw/client-links.
func (h *Handler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/mndw/client-links", h.handleGet)
	mux.HandleFunc("DELETE /api/mndw/client-links", h.handleDelete)
}

type listResponse struct {
	State     string  `json:"state"`
	UpdatedAt *string `json:"updatedAt"`
	Entries   []Entry `json:"entries"`
}

// handleGet answers `off` with no entries while the extra features are off: the file stays, but the host must not
// show memory that is no longer being kept current.
func (h *Handler) handleGet(writer http.ResponseWriter, _ *http.Request) {
	writer.Header().Set("Cache-Control", "no-store")

	response := listResponse{State: "off", Entries: []Entry{}}

	if h.active != nil && h.active() {
		response.State = "on"
		response.Entries = h.store.Entries()

		if readAt := h.store.ReadAt(); !readAt.IsZero() {
			stamp := readAt.UTC().Format(time.RFC3339)
			response.UpdatedAt = &stamp
		}
	}

	httpx.WriteJSON(writer, h.logger, http.StatusOK, response)
}

// handleDelete forgets everything, also while the extra features are off.
func (h *Handler) handleDelete(writer http.ResponseWriter, _ *http.Request) {
	if err := h.store.Clear(); err != nil {
		h.logger.Error("client link memory clear failed", "error", err)
		httpx.WriteError(writer, h.logger, httpx.NewError(
			http.StatusInternalServerError, httpx.CodeInternal, "Could not forget the remembered connections."))

		return
	}

	writer.WriteHeader(http.StatusNoContent)
}
