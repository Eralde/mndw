package mgmt

import (
	"errors"
	"io"
	"net/http"

	"mndwd/internal/httpx"
	"mndwd/internal/state"
)

// handleUpload accepts a raw application/zip body (curl: --data-binary @plugin.zip).
// The plugin name comes from the validated manifest, never the upload filename. The
// flow: cap → unzip-to-memory → validate manifest → stage → (no backend) install
// directly | (backend) leave pending for approval.
func (h *pluginsAPI) handleUpload(w http.ResponseWriter, r *http.Request) {
	data, apiErr := h.readUploadBody(w, r)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	h.install(w, data, installOrigin{source: state.SourceUpload})
}

// readUploadBody reads the request body under the configured size cap, translating
// an over-limit body into the UPLOAD_TOO_LARGE envelope.
func (h *pluginsAPI) readUploadBody(w http.ResponseWriter, r *http.Request) ([]byte, *httpx.APIError) {
	r.Body = http.MaxBytesReader(w, r.Body, h.maxUploadBytes)

	data, err := io.ReadAll(r.Body)
	if err != nil {
		var tooLarge *http.MaxBytesError

		if errors.As(err, &tooLarge) {
			return nil, httpx.NewError(http.StatusRequestEntityTooLarge, httpx.CodeUploadTooLarge, "upload exceeds size limit")
		}

		return nil, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "failed to read upload body")
	}

	if len(data) == 0 {
		return nil, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "upload body is empty")
	}

	return data, nil
}
