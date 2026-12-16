package webdav

import (
	"net/http"
	"net/url"

	"device-backup-page/internal/cloud"
	"device-backup-page/internal/cloudnet"
)

func statusError(resp *http.Response, step string) error {
	defer cloudnet.DrainClose(resp.Body)

	status := resp.StatusCode

	return errorForStatus(status, step, resp.Header.Get("Location"))
}

func errorForStatus(status int, step string, location string) error {
	code := cloudnet.CodeForStatus(status)
	host := ""

	if status >= 300 && status < 400 {
		code = cloud.CodeMoved
		parsed, err := url.Parse(location)

		if err == nil {
			host = cloudnet.SafeHost(parsed)
		}
	}

	return &cloud.Error{Code: code, RemoteStatus: status, Step: step, Host: host}
}
