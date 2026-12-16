package cloudnet

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"strings"

	"device-backup-page/internal/cloud"
)

// NewPut creates a seekable PUT request and reports bytes read from its body.
func NewPut(ctx context.Context, target *url.URL, body io.ReadSeeker, size int64, sent func(int64)) (*http.Request, error) {
	if _, err := body.Seek(0, io.SeekStart); err != nil {
		return nil, &cloud.Error{Code: cloud.CodeReadFailed, Step: "put"}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPut, target.String(), countedBody(body, sent))
	if err != nil {
		return nil, &cloud.Error{Code: cloud.CodeServer, Step: "put"}
	}

	req.ContentLength = size
	req.GetBody = func() (io.ReadCloser, error) {
		if _, seekErr := body.Seek(0, io.SeekStart); seekErr != nil {
			return nil, seekErr
		}

		return countedBody(body, sent), nil
	}

	req.Header.Set("Expect", "100-continue")

	return req, nil
}

func countedBody(body io.ReadSeeker, sent func(int64)) io.ReadCloser {
	var reader io.Reader = body

	if sent != nil {
		reader = progressReader{reader: body, sent: sent}
	}

	return io.NopCloser(reader)
}

type progressReader struct {
	reader io.Reader
	sent   func(int64)
}

func (reader progressReader) Read(buffer []byte) (int, error) {
	n, err := reader.reader.Read(buffer)

	if n > 0 {
		reader.sent(int64(n))
	}

	return n, err
}

// CodeForStatus maps HTTP statuses shared by WebDAV and S3.
func CodeForStatus(status int) string {
	switch {
	case status == http.StatusUnauthorized:
		return cloud.CodeAuth
	case status == http.StatusForbidden:
		return cloud.CodeForbidden
	case status == http.StatusNotFound || status == http.StatusConflict:
		return cloud.CodeNotFound
	case status == http.StatusRequestEntityTooLarge || status == http.StatusInsufficientStorage:
		return cloud.CodeFull
	default:
		return cloud.CodeServer
	}
}

// SafeHost returns a host suitable for cloud error metadata.
func SafeHost(target *url.URL) string {
	return cloud.SafeHost(target)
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
