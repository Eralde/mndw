package rcisession

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"mndwd/internal/devicemode"
	"mndwd/internal/httpx"
	"mndwd/internal/rcisession/enumeration"
	"mndwd/internal/rcisession/model"
	"mndwd/internal/rcisession/sessionmanager"
)

type Handler struct {
	service *Service
	tester  ControllerTester
	logger  *slog.Logger
}

func NewHandler(service *Service, tester ControllerTester) *Handler {
	return &Handler{service: service, tester: tester, logger: service.logger}
}

func (h *Handler) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/mndw/rci-session/capability", h.handleCapability)
	mux.HandleFunc("POST /api/mndw/rci-session/controller/test", h.handleControllerTest)
	mux.HandleFunc("POST /api/mndw/rci-session/controller/recheck", h.handleControllerRecheck)
	mux.HandleFunc("POST /api/mndw/rci-session/controller", h.handleControllerSave)
	mux.HandleFunc("DELETE /api/mndw/rci-session/controller", h.handleControllerDelete)
	mux.HandleFunc("PUT /api/mndw/rci-session/enabled", h.handleEnabled)
}

func BodyLimit(limit int64) func(http.Handler) http.Handler {
	if limit <= 0 {
		limit = 4096
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Body == nil {
				next.ServeHTTP(w, r)

				return
			}

			if r.ContentLength > limit {
				writeSessionError(w, nil, http.StatusRequestEntityTooLarge, httpx.CodeBadRequest, "request body is too large")

				return
			}

			r.Body = http.MaxBytesReader(w, r.Body, limit)

			body, err := io.ReadAll(r.Body)
			if err != nil {
				var tooLarge *http.MaxBytesError

				if errors.As(err, &tooLarge) {
					writeSessionError(w, nil, http.StatusRequestEntityTooLarge, httpx.CodeBadRequest, "request body is too large")

					return
				}

				writeSessionError(w, nil, http.StatusBadRequest, httpx.CodeBadRequest, "request body could not be read")

				return
			}

			if int64(len(body)) > limit {
				writeSessionError(w, nil, http.StatusRequestEntityTooLarge, httpx.CodeBadRequest, "request body is too large")

				return
			}

			r.Body = io.NopCloser(bytes.NewReader(body))
			r.ContentLength = int64(len(body))

			next.ServeHTTP(w, r)
		})
	}
}

func (h *Handler) handleCapability(w http.ResponseWriter, r *http.Request) {
	if !h.csrf(w, r) {
		return
	}

	h.service.DetectAuthMode(r.Context())
	h.service.LearnDeviceFactsWithCookie(r.Context(), r.Header.Get("Cookie"))

	state, document := h.service.Capability()
	extenders := make([]ExtenderCapability, 0)

	if manager := h.service.SessionManager(); manager != nil {
		snapshot := manager.Snapshot()
		extenders = make([]ExtenderCapability, 0, len(snapshot.Members))

		for _, member := range snapshot.Members {
			entry := ExtenderCapability{
				Identity: member.Identity,
				Name:     member.Name,
				Eligible: member.Eligible,
			}

			if !member.Eligible {
				entry.Reason = member.Reason
			} else {
				entry.State = member.State

				if member.HasSession {
					entry.LastError = string(member.LastError)
					entry.LastHeartbeatAt = member.LastHeartbeatAt
				}
			}

			extenders = append(extenders, entry)
		}
	}

	mode := h.service.AuthMode()
	controller := ControllerCapability{Support: h.service.ControllerSupport(), Auth: mode, Enabled: h.service.Enabled()}

	if mode == AuthModeToken && document.Controller != nil {
		controller.LastCheckedAt = document.Controller.LastCheckedAt
	}

	report := map[string]any{
		"store":      map[string]any{"state": state},
		"controller": controller,
		"extenders":  extenders,
		"stale":      false,
	}

	if facts, ok := h.service.DeviceFacts(); ok {
		report["device"] = DeviceCapability{
			Mode:         facts.Mode.State,
			Active:       facts.Mode.Active,
			Selected:     facts.Mode.Selected,
			MWSComponent: facts.MWSComponent,
		}
	}

	if enumerator, ok := h.service.enumerator.(interface {
		Status() enumeration.CacheStatus
	}); ok {
		cacheStatus := enumerator.Status()
		report["stale"] = cacheStatus.Stale

		if cacheStatus.LastError != "" {
			report["lastEnumerationError"] = cacheStatus.LastError
		}

		if cacheStatus.LastErrorAt != nil {
			report["lastEnumerationErrorAt"] = cacheStatus.LastErrorAt
		}
	}

	writeJSON(w, h.logger, http.StatusOK, report)
}

type ControllerCapability struct {
	Auth          AuthMode      `json:"auth"`
	Enabled       bool          `json:"enabled"`
	Support       model.Support `json:"support"`
	LastCheckedAt *time.Time    `json:"lastCheckedAt,omitempty"`
}

// DeviceCapability tells the host whether the device can be an MWS controller: mode router (show system mode, active)
// and the mws firmware component (show version, ndw.components).
type DeviceCapability struct {
	Mode         devicemode.ModeState      `json:"mode"`
	Active       string                    `json:"active,omitempty"`
	Selected     string                    `json:"selected,omitempty"`
	MWSComponent devicemode.ComponentState `json:"mwsComponent"`
}

type ExtenderCapability struct {
	Identity        string               `json:"identity"`
	Name            string               `json:"name"`
	Eligible        bool                 `json:"eligible"`
	Reason          string               `json:"reason,omitempty"`
	State           sessionmanager.State `json:"state,omitempty"`
	LastError       string               `json:"lastError,omitempty"`
	LastHeartbeatAt *time.Time           `json:"lastHeartbeatAt,omitempty"`
}

func (h *Handler) handleControllerTest(w http.ResponseWriter, r *http.Request) {
	if !h.csrf(w, r) {
		return
	}

	var request struct {
		Token string `json:"token"`
	}

	if err := decodeJSON(w, h.logger, r, &request); err != nil {
		return
	}

	verdict, _ := h.service.TestController(r.Context(), h.tester, request.Token)

	writeJSON(w, h.logger, http.StatusOK, map[string]string{"result": string(verdict)})
}

// handleControllerRecheck tests the stored token without receiving or returning
// it. A rejected token answers 200 with the verdict, like the test route.
func (h *Handler) handleControllerRecheck(w http.ResponseWriter, r *http.Request) {
	if !h.csrf(w, r) {
		return
	}

	if r.ContentLength > 0 {
		writeSessionError(w, h.logger, http.StatusBadRequest, httpx.CodeBadRequest, "request body is not allowed")

		return
	}

	verdict, err := h.service.RecheckController(r.Context(), h.tester)

	if errors.Is(err, ErrNoStoredController) || errors.Is(err, ErrAuthModeMismatch) {
		writeSessionError(w, h.logger, http.StatusConflict, httpx.CodeConflict, "no stored controller token to check")

		return
	}

	if err != nil {
		writeSessionError(w, h.logger, http.StatusBadGateway, httpx.CodeRCIDeviceUnreachable, "controller is unreachable")

		return
	}

	writeJSON(w, h.logger, http.StatusOK, map[string]string{"result": string(verdict)})
}

func (h *Handler) handleControllerSave(w http.ResponseWriter, r *http.Request) {
	if !h.csrf(w, r) {
		return
	}

	var request struct {
		Token string `json:"token"`
	}

	if err := decodeJSON(w, h.logger, r, &request); err != nil {
		return
	}

	verdict, err := h.service.SaveController(r.Context(), h.tester, request.Token)
	if err != nil && verdict == ControllerUnreachable {
		writeSessionError(w, h.logger, http.StatusBadGateway, httpx.CodeRCIDeviceUnreachable, "controller is unreachable")

		return
	}

	if verdict == ControllerInvalidToken {
		writeSessionError(w, h.logger, http.StatusUnprocessableEntity, httpx.CodeRCITokenInvalid, "controller token rejected")

		return
	}

	if verdict == ControllerUnsupported {
		writeSessionError(w, h.logger, http.StatusUnprocessableEntity, httpx.CodeRCIFirmwareUnsupported, "controller firmware does not support token sessions")

		return
	}

	if verdict != ControllerValid {
		writeSessionError(w, h.logger, http.StatusBadGateway, httpx.CodeRCIDeviceUnreachable, "controller is unreachable")

		return
	}

	writeJSON(w, h.logger, http.StatusOK, map[string]string{"result": string(verdict)})
}

func (h *Handler) handleControllerDelete(w http.ResponseWriter, r *http.Request) {
	if !h.csrf(w, r) {
		return
	}

	if r.ContentLength > 0 {
		writeSessionError(w, h.logger, http.StatusBadRequest, httpx.CodeBadRequest, "request body is not allowed")

		return
	}

	if err := h.service.DeleteController(); err != nil {
		writeSessionError(w, h.logger, http.StatusInternalServerError, httpx.CodeInternal, "failed to clear controller session")

		return
	}

	writeJSON(w, h.logger, http.StatusOK, map[string]string{"result": "cleared"})
}

func (h *Handler) handleEnabled(w http.ResponseWriter, r *http.Request) {
	if !h.csrf(w, r) {
		return
	}

	var request struct {
		Enabled *bool `json:"enabled"`
	}

	if err := decodeJSON(w, h.logger, r, &request); err != nil {
		return
	}

	if request.Enabled == nil {
		writeSessionError(w, h.logger, http.StatusBadRequest, httpx.CodeBadRequest, "enabled must be a boolean")

		return
	}

	verdict, err := h.service.SetTokenlessEnabled(r.Context(), h.tester, *request.Enabled)
	if errors.Is(err, ErrAuthModeMismatch) {
		writeSessionError(w, h.logger, http.StatusConflict, httpx.CodeRCIAuthModeMismatch, "controller auth mode does not support tokenless sessions")

		return
	}

	if err != nil || verdict == ControllerUnreachable {
		writeSessionError(w, h.logger, http.StatusBadGateway, httpx.CodeRCIDeviceUnreachable, "controller is unreachable")

		return
	}

	if verdict == ControllerInvalidToken || verdict == ControllerUnsupported {
		writeSessionError(w, h.logger, http.StatusUnprocessableEntity, httpx.CodeRCIFirmwareUnsupported, "controller firmware does not support tokenless sessions")

		return
	}

	if verdict != ControllerValid {
		writeSessionError(w, h.logger, http.StatusBadGateway, httpx.CodeRCIDeviceUnreachable, "controller is unreachable")

		return
	}

	result := "disabled"

	if *request.Enabled {
		result = "enabled"
	}

	writeJSON(w, h.logger, http.StatusOK, map[string]string{"result": result})
}

func (h *Handler) csrf(w http.ResponseWriter, r *http.Request) bool {
	if !httpx.CSRFPresent(r) {
		writeSessionError(w, h.logger, http.StatusForbidden, httpx.CodeCsrfRequired, "CSRF header required")

		return false
	}

	return true
}

func decodeJSON(w http.ResponseWriter, logger *slog.Logger, r *http.Request, destination any) error {
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		writeSessionError(w, logger, http.StatusBadRequest, httpx.CodeBadRequest, "JSON content type required")

		return io.EOF
	}

	defer r.Body.Close()

	decoder := json.NewDecoder(r.Body)

	decoder.DisallowUnknownFields()

	if err := decoder.Decode(destination); err != nil {
		writeSessionError(w, logger, http.StatusBadRequest, httpx.CodeBadRequest, "invalid JSON body")

		return err
	}

	var extra any

	if err := decoder.Decode(&extra); err != io.EOF {
		writeSessionError(w, logger, http.StatusBadRequest, httpx.CodeBadRequest, "request must contain one JSON value")

		return err
	}

	return nil
}

func writeJSON(w http.ResponseWriter, logger *slog.Logger, status int, body any) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	httpx.WriteJSON(w, logger, status, body)
}

func writeSessionError(w http.ResponseWriter, logger *slog.Logger, status int, code, message string) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	httpx.WriteError(w, logger, httpx.NewError(status, code, message))
}
