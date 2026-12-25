package menu

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"unicode/utf8"

	"mndwd/internal/httpx"
)

const maxIconRequestBytes = 24 << 10

const invalidReplacementMessage = "The icon name and SVG cannot contain U+FFFD."

type iconListResponse struct {
	Icons []UploadedIcon `json:"icons"`
}

type iconCreatedResponse struct {
	Icon UploadedIcon `json:"icon"`
}

type iconUploadRequest struct {
	Name string `json:"name"`
	SVG  string `json:"svg"`
}

func (h *Handler) registerIconRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/mgmt/menu/icons", h.handleGetIcons)
	mux.HandleFunc("POST /api/mgmt/menu/icons", h.handlePostIcon)
	mux.HandleFunc("DELETE /api/mgmt/menu/icons/{id}", h.handleDeleteIcon)
}

func (h *Handler) handleGetIcons(writer http.ResponseWriter, _ *http.Request) {
	writer.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(writer, h.logger, http.StatusOK, iconListResponse{Icons: h.store.GetIcons()})
}

func (h *Handler) handlePostIcon(writer http.ResponseWriter, request *http.Request) {
	writer.Header().Set("Cache-Control", "no-store")

	request.Body = http.MaxBytesReader(writer, request.Body, maxIconRequestBytes)

	defer func() {
		_ = request.Body.Close()
	}()

	body, err := io.ReadAll(request.Body)
	if err != nil {
		writeIconDecodeError(writer, h.logger, err)

		return
	}

	if !utf8.Valid(body) {
		writeIconDecodeError(writer, h.logger, errors.New("request is not valid UTF-8"))

		return
	}

	var incoming iconUploadRequest
	decoder := json.NewDecoder(bytes.NewReader(body))

	decoder.DisallowUnknownFields()

	if decodeErr := decoder.Decode(&incoming); decodeErr != nil {
		writeIconDecodeError(writer, h.logger, decodeErr)

		return
	}

	var trailing any

	if trailingErr := decoder.Decode(&trailing); !errors.Is(trailingErr, io.EOF) {
		if trailingErr == nil {
			trailingErr = errors.New("trailing JSON data")
		}

		writeIconDecodeError(writer, h.logger, trailingErr)

		return
	}

	if strings.ContainsRune(incoming.Name, utf8.RuneError) || strings.ContainsRune(incoming.SVG, utf8.RuneError) {
		httpx.WriteError(writer, h.logger, httpx.NewError(
			http.StatusBadRequest, httpx.CodeBadRequest, invalidReplacementMessage))

		return
	}

	if nameErr := validateIconName(incoming.Name); nameErr != nil {
		httpx.WriteError(writer, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, nameErr.Error()))

		return
	}

	icon, created, err := h.store.AddIcon(incoming.Name, incoming.SVG)
	if err != nil {
		var validationErr *svgValidationError

		if errors.As(err, &validationErr) {
			httpx.WriteError(writer, h.logger, httpx.NewError(
				http.StatusBadRequest, httpx.CodeBadRequest, validationErr.Error()))

			return
		}

		if errors.Is(err, errIconLibraryFull) {
			httpx.WriteError(writer, h.logger, httpx.NewError(
				http.StatusConflict, httpx.CodeConflict, "The icon library is full."))

			return
		}

		if errors.Is(err, errIconHashCollision) {
			httpx.WriteError(writer, h.logger, httpx.NewError(
				http.StatusConflict, httpx.CodeConflict, "An icon id already exists with different contents."))

			return
		}

		if errors.Is(err, errIconReplacementCharacter) {
			httpx.WriteError(writer, h.logger, httpx.NewError(
				http.StatusBadRequest, httpx.CodeBadRequest, invalidReplacementMessage))

			return
		}

		httpx.WriteError(writer, h.logger, httpx.NewError(
			http.StatusInternalServerError, httpx.CodeInternal, "Could not save the icon."))

		return
	}

	status := http.StatusCreated

	if !created {
		status = http.StatusOK
	}

	httpx.WriteJSON(writer, h.logger, status, iconCreatedResponse{Icon: icon})
}

func writeIconDecodeError(writer http.ResponseWriter, logger *slog.Logger, err error) {
	var maxBytes *http.MaxBytesError

	if errors.As(err, &maxBytes) {
		httpx.WriteError(writer, logger, httpx.NewError(
			http.StatusBadRequest, httpx.CodeBadRequest, "The icon request is too large."))

		return
	}

	httpx.WriteError(writer, logger, httpx.NewError(
		http.StatusBadRequest, httpx.CodeBadRequest, "Invalid icon request."))
}

func (h *Handler) handleDeleteIcon(writer http.ResponseWriter, request *http.Request) {
	found, err := h.store.DeleteIcon(request.PathValue("id"))
	if err != nil {
		httpx.WriteError(writer, h.logger, httpx.NewError(
			http.StatusInternalServerError, httpx.CodeInternal, "Could not delete the icon."))

		return
	}

	if !found {
		httpx.WriteError(writer, h.logger, httpx.NewError(
			http.StatusNotFound, httpx.CodeNotFound, "Icon not found."))

		return
	}

	writer.WriteHeader(http.StatusNoContent)
}
