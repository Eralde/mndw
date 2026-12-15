package cloudnet

import (
	"io"
	"net/url"
	"strings"

	"device-backup-page/internal/cloud"
)

// SafeHost returns a host suitable for cloud error metadata.
func SafeHost(target *url.URL) string {
	host := target.Hostname()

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

// ValidName rejects object names that would escape a configured folder.
func ValidName(name string, step string) error {
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\\") {
		return &cloud.Error{Code: cloud.CodeServer, Step: step}
	}

	for _, char := range name {
		if char < 0x20 || char == 0x7f {
			return &cloud.Error{Code: cloud.CodeServer, Step: step}
		}
	}

	return nil
}

// Success reports whether an HTTP status is in the successful range.
func Success(status int) bool {
	return status >= 200 && status < 300
}

// DrainClose discards a small response prefix before closing the body.
func DrainClose(body io.ReadCloser) {
	if body == nil {
		return
	}

	_, _ = io.CopyN(io.Discard, body, 4<<10)
	_ = body.Close()
}
