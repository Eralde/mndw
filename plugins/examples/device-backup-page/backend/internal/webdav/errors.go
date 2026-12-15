package webdav

import (
	"io"
	"net/http"
	"net/url"
	"strings"

	"device-backup-page/internal/cloud"
)

func statusError(resp *http.Response, step string, host string) error {
	defer drainClose(resp.Body)

	status := resp.StatusCode

	return errorForStatus(status, step, host, resp.Header.Get("Location"))
}

func errorForStatus(status int, step string, host string, location string) error {
	code := cloud.CodeServer

	switch {
	case status >= 300 && status < 400:
		code = cloud.CodeMoved
	case status == http.StatusUnauthorized:
		code = cloud.CodeAuth
	case status == http.StatusForbidden:
		code = cloud.CodeForbidden
	case status == http.StatusNotFound || status == http.StatusConflict:
		code = cloud.CodeNotFound
	case status == http.StatusRequestEntityTooLarge || status == http.StatusInsufficientStorage:
		code = cloud.CodeFull
	case status == http.StatusLocked:
		code = cloud.CodeLocked
	case status >= 500:
		code = cloud.CodeServer
	}

	remoteHost := ""

	if code == cloud.CodeMoved {
		remoteHost = safeLocationHost(location)
	} else {
		remoteHost = host
	}

	return &cloud.Error{Code: code, RemoteStatus: status, Step: step, Host: remoteHost}
}

func safeLocationHost(location string) string {
	parsed, err := url.Parse(location)
	if err != nil || parsed.Host == "" {
		return ""
	}

	host := parsed.Host

	if len(host) > 253 {
		return ""
	}

	for _, char := range host {
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || strings.ContainsRune(".-:[]", char) {
			continue
		}

		return ""
	}

	return host
}

func drainClose(body io.ReadCloser) {
	if body == nil {
		return
	}

	_, _ = io.CopyN(io.Discard, body, 4<<10)
	_ = body.Close()
}
