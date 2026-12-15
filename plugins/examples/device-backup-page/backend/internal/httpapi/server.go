// Package httpapi serves the plugin's routes over the backend socket. Routes
// are exact paths from the manifest; a copy to download is named in the query.
package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"device-backup-page/internal/backup"
	"device-backup-page/internal/cloud"
	"device-backup-page/internal/disk"
	"device-backup-page/internal/folder"
	"device-backup-page/internal/router"
	"device-backup-page/internal/service"
)

const maxRequestBytes = 64 << 10

// Error codes of the routes besides those of a run and of the settings.
const (
	codeBadRequest     = "bad-request"
	codeNotFound       = "not-found"
	codeMethod         = "method-not-allowed"
	codeAlreadyRunning = "already-running"
	codeTimeout        = "timeout"
)

// status maps an error code to an HTTP status.
var status = map[string]int{
	codeBadRequest:              http.StatusBadRequest,
	service.ProblemBadSubfolder: http.StatusBadRequest,
	service.ProblemBadKeep:      http.StatusBadRequest,
	service.ProblemBadCron:      http.StatusBadRequest,
	service.ProblemBadDisk:      http.StatusBadRequest,
	codeNotFound:                http.StatusNotFound,
	codeMethod:                  http.StatusMethodNotAllowed,
	codeAlreadyRunning:          http.StatusConflict,
	service.ProblemNoDisk:       http.StatusConflict,
	service.ProblemDiskMissing:  http.StatusConflict,
	service.ProblemDiskUnusable: http.StatusConflict,
	service.ProblemUnsafeFolder: http.StatusConflict,
	service.ProblemNoAccess:     http.StatusServiceUnavailable,
	codeTimeout:                 http.StatusBadGateway,
	service.ProblemRouter:       http.StatusBadGateway,
	service.ProblemIO:           http.StatusInternalServerError,
}

type server struct {
	service         *service.Service
	pluginID        string
	protocolVersion int
}

// New returns the handler of all routes and of the readiness probe.
func New(svc *service.Service, pluginID string, protocolVersion int) http.Handler {
	api := &server{service: svc, pluginID: pluginID, protocolVersion: protocolVersion}

	return http.HandlerFunc(api.serve)
}

func (api *server) serve(writer http.ResponseWriter, request *http.Request) {
	writer.Header().Set("Cache-Control", "no-store")

	routes := map[string]struct {
		method  string
		handler func(http.ResponseWriter, *http.Request)
	}{
		"/_mndw/ready":      {http.MethodGet, api.ready},
		"/status":           {http.MethodGet, api.status},
		"/disks":            {http.MethodGet, api.disks},
		"/copies":           {http.MethodGet, api.copies},
		"/download":         {http.MethodGet, api.download},
		"/settings":         {http.MethodPost, api.settings},
		"/schedule/preview": {http.MethodPost, api.preview},
		"/run":              {http.MethodPost, api.run},
		"/copies/delete":    {http.MethodPost, api.deleteCopy},
		"/cloud/settings":   {http.MethodPost, api.cloudSettings},
		"/cloud/upload":     {http.MethodPost, api.cloudUpload},
		"/cloud/forget":     {http.MethodPost, api.cloudForget},
	}

	route, ok := routes[request.URL.Path]

	switch {
	case !ok:
		writeError(writer, codeNotFound, "")
	case request.Method != route.method:
		writer.Header().Set("Allow", route.method)
		writeError(writer, codeMethod, "")
	default:
		route.handler(writer, request)
	}
}

func (api *server) ready(writer http.ResponseWriter, _ *http.Request) {
	writeJSON(writer, http.StatusOK, map[string]any{"pluginId": api.pluginID, "protocolVersion": api.protocolVersion})
}

func (api *server) status(writer http.ResponseWriter, _ *http.Request) {
	state := api.service.Status()
	location := state.Zone.Location

	body := statusBody{
		OK: true, Settings: settingsOf(state.Settings), Cloud: cloudOf(api.service.CloudStatus()),
		Zone: zoneBody{Name: state.Zone.Name, Known: state.Zone.Known},
		Now:  state.Now.UTC().Format(time.RFC3339),
		Run:  runBody{Running: state.Run.Running, Phase: state.Run.Phase},
		Last: state.Run.Last,
	}

	if state.Run.Running {
		body.Run.StartedAt = state.Run.StartedAt.UTC().Format(time.RFC3339)
		body.Run.ElapsedSec = int64(state.Now.Sub(state.Run.StartedAt).Seconds())
	}

	body.Run.RetryAt = formatIn(state.Run.RetryAt, location)
	body.Next = formatIn(state.Next, location)

	if state.Run.Missed != nil {
		body.Missed = formatIn(*state.Run.Missed, location)
	}

	writeJSON(writer, http.StatusOK, body)
}

func (api *server) disks(writer http.ResponseWriter, request *http.Request) {
	disks, err := api.service.Disks(request.Context())
	if err != nil {
		writeFailure(writer, err)

		return
	}

	body := make([]diskBody, len(disks))

	for index, found := range disks {
		body[index] = diskOf(found)
	}

	writeJSON(writer, http.StatusOK, map[string]any{"ok": true, "disks": body})
}

func (api *server) copies(writer http.ResponseWriter, request *http.Request) {
	listing, err := api.service.Copies(request.Context())
	if err != nil {
		writeFailure(writer, err)

		return
	}

	items := make([]copyBody, len(listing.Copies))
	cloudSent := api.service.CloudSent()
	sent := make(map[string]time.Time, len(cloudSent))

	for _, entry := range cloudSent {
		sent[entry.Name] = entry.At
	}

	for index, entry := range listing.Copies {
		items[index] = copyOf(entry, sent[entry.Name])
	}

	body := map[string]any{"ok": true, "diskPresent": listing.DiskPresent, "copies": items}

	// Only a disk that is there has a free space to report; a zero from an absent one would read as "full".
	if listing.DiskPresent {
		body["freeBytes"], body["neededBytes"] = listing.FreeBytes, listing.NeededBytes
	}

	writeJSON(writer, http.StatusOK, body)
}

// download streams the file of a copy the index lists. The query names the
// copy because routes are exact paths. Range requests work: the file is seekable.
func (api *server) download(writer http.ResponseWriter, request *http.Request) {
	file, entry, err := api.service.Download(request.Context(), request.URL.Query().Get("name"))
	if err != nil {
		writeFailure(writer, err)

		return
	}

	defer file.Close()

	// The name is made of letters, digits, dot and dash, so it needs no quoting rules.
	writer.Header().Set("Content-Type", "application/octet-stream")
	writer.Header().Set("Content-Disposition", `attachment; filename="`+entry.Name+`"`)
	writer.Header().Set("X-Content-Type-Options", "nosniff")

	http.ServeContent(writer, request, entry.Name, entry.Time, file)
}

func (api *server) settings(writer http.ResponseWriter, request *http.Request) {
	var input service.SettingsInput

	if !decode(writer, request, &input) {
		return
	}

	saved, problem := api.service.SaveSettings(request.Context(), input)

	if problem != nil {
		detail := errorBody{Code: problem.Code, Field: problem.Field, Schedule: problem.Schedule}

		writeJSON(writer, statusOf(problem.Code), map[string]any{"ok": false, "error": detail})

		return
	}

	writeJSON(writer, http.StatusOK, map[string]any{"ok": true, "settings": settingsOf(saved)})
}

func (api *server) preview(writer http.ResponseWriter, request *http.Request) {
	var input struct {
		Cron  string `json:"cron"`
		Count int    `json:"count"`
	}

	if !decode(writer, request, &input) {
		return
	}

	writeJSON(writer, http.StatusOK, api.service.Preview(input.Cron, input.Count))
}

func (api *server) run(writer http.ResponseWriter, _ *http.Request) {
	switch err := api.service.StartRun(); {
	case err == nil:
		writeJSON(writer, http.StatusAccepted, map[string]any{"ok": true, "started": true})
	case errors.Is(err, backup.ErrBusy):
		writeError(writer, codeAlreadyRunning, "")
	default:
		writeFailure(writer, err)
	}
}

func (api *server) deleteCopy(writer http.ResponseWriter, request *http.Request) {
	var input struct {
		Name string `json:"name"`
	}

	if !decode(writer, request, &input) {
		return
	}

	if err := api.service.Delete(request.Context(), input.Name); err != nil {
		writeFailure(writer, err)

		return
	}

	writeJSON(writer, http.StatusOK, map[string]any{"ok": true})
}

func (api *server) cloudSettings(writer http.ResponseWriter, request *http.Request) {
	var input cloud.Input

	if !decode(writer, request, &input) {
		return
	}

	if input.Check {
		warning, err := api.service.CheckCloud(request.Context(), input)
		if err != nil {
			writeCloudFailure(writer, err, http.StatusUnprocessableEntity)

			return
		}

		body := map[string]any{"ok": true}

		if warning != "" {
			body["warning"] = warning
		}

		writeJSON(writer, http.StatusOK, body)

		return
	}

	saved, warning, err := api.service.SaveCloud(request.Context(), input)
	if err != nil {
		writeCloudFailure(writer, err, http.StatusUnprocessableEntity)

		return
	}

	body := map[string]any{"ok": true, "settings": cloudSettingsOf(saved)}

	if warning != "" {
		body["warning"] = warning
	}

	writeJSON(writer, http.StatusOK, body)
}

func (api *server) cloudUpload(writer http.ResponseWriter, _ *http.Request) {
	if err := api.service.SendNow(); err != nil {
		writeCloudFailure(writer, err, http.StatusConflict)

		return
	}

	writeJSON(writer, http.StatusAccepted, map[string]any{"ok": true})
}

func (api *server) cloudForget(writer http.ResponseWriter, _ *http.Request) {
	settings, err := api.service.ForgetCloud()
	if err != nil {
		writeCloudFailure(writer, err, http.StatusInternalServerError)

		return
	}

	writeJSON(writer, http.StatusOK, map[string]any{"ok": true, "settings": cloudSettingsOf(settings)})
}

func decode(writer http.ResponseWriter, request *http.Request, into any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(writer, request.Body, maxRequestBytes))

	decoder.DisallowUnknownFields()

	if err := decoder.Decode(into); err != nil {
		writeError(writer, codeBadRequest, "")

		return false
	}

	// Nothing may follow the one value: a second value or stray bytes mean the
	// body is not what the page sends.
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		writeError(writer, codeBadRequest, "")

		return false
	}

	return true
}

// writeFailure answers an error of the service with its code.
func writeFailure(writer http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, service.ErrNoDisk):
		writeError(writer, service.ProblemNoDisk, "disk")
	case errors.Is(err, backup.ErrNoCopy):
		writeError(writer, codeNotFound, "name")
	case errors.Is(err, disk.ErrNotFound), errors.Is(err, disk.ErrNotMounted):
		writeError(writer, service.ProblemDiskMissing, "disk")
	case errors.Is(err, disk.ErrUnsupportedFS):
		writeError(writer, service.ProblemDiskUnusable, "disk")
	case errors.Is(err, folder.ErrUnsafe):
		writeError(writer, service.ProblemUnsafeFolder, "subfolder")
	case errors.Is(err, router.ErrNoAccess):
		writeError(writer, service.ProblemNoAccess, "")
	case errors.Is(err, router.ErrUnreachable), errors.Is(err, router.ErrUnsupported):
		writeError(writer, codeTimeout, "")
	default:
		writeError(writer, service.ProblemIO, "")
	}
}

func statusOf(code string) int {
	if value, ok := status[code]; ok {
		return value
	}

	return http.StatusInternalServerError
}

func writeCloudFailure(writer http.ResponseWriter, err error, routeStatus int) {
	var problem *cloud.Problem

	if errors.As(err, &problem) {
		writeJSON(writer, http.StatusBadRequest, map[string]any{
			"ok": false, "error": errorBody{Code: problem.Code, Field: problem.Field},
		})

		return
	}

	var cloudErr *cloud.Error

	if errors.As(err, &cloudErr) {
		writeJSON(writer, routeStatus, map[string]any{
			"ok": false, "error": errorBody{
				Code: cloudErr.Code, RemoteStatus: cloudErr.RemoteStatus,
				Step: cloudErr.Step, Host: cloudErr.Host,
			},
		})

		return
	}

	writeError(writer, service.ProblemIO, "")
}

func writeError(writer http.ResponseWriter, code, field string) {
	writeJSON(writer, statusOf(code), map[string]any{"ok": false, "error": errorBody{Code: code, Field: field}})
}

func writeJSON(writer http.ResponseWriter, code int, body any) {
	data, err := json.Marshal(body)
	if err != nil {
		code, data = http.StatusInternalServerError, []byte(`{"ok":false,"error":{"code":"io-error"}}`)
	}

	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(code)

	_, _ = writer.Write(data)
}
