package mgmt

import (
	"net/http"
	"strings"

	"mndwd/internal/httpx"
	"mndwd/internal/pluginstorage"
)

// BodyLimitForRequest selects the request-body cap for the management API.
func BodyLimitForRequest(maxUploadBytes int64) func(*http.Request) httpx.BodyLimit {
	return func(request *http.Request) httpx.BodyLimit {
		if request.Method == http.MethodPost && request.URL.Path == "/api/mgmt/upload" {
			return httpx.BodyLimit{
				MaxBytes:     maxUploadBytes,
				Timeout:      uploadBodyTimeout,
				TooLargeCode: httpx.CodeUploadTooLarge,
			}
		}

		if request.Method == http.MethodPatch && strings.HasPrefix(request.URL.Path, "/api/mgmt/plugin-storage/") {
			return pluginStorageBodyLimit(pluginstorage.MaxPatchBodyBytes)
		}

		if request.Method == http.MethodPost && request.URL.Path == "/api/mgmt/plugin-storage/import" {
			return pluginStorageBodyLimit(pluginstorage.MaxImportBodyBytes)
		}

		return httpx.BodyLimit{
			MaxBytes:     httpx.MaxJSONBodyBytes,
			Timeout:      httpx.JSONBodyTimeout,
			TooLargeCode: httpx.CodeBodyTooLarge,
		}
	}
}

func pluginStorageBodyLimit(maxBytes int64) httpx.BodyLimit {
	return httpx.BodyLimit{MaxBytes: maxBytes, Timeout: httpx.JSONBodyTimeout, TooLargeCode: httpx.CodeBodyTooLarge}
}
