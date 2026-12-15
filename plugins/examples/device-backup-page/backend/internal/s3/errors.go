package s3

import (
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"strings"

	"device-backup-page/internal/cloud"
)

const maxS3ErrorBody = 64 << 10

func responseError(resp *http.Response, step string, host string) error {
	_, err := readResponseError(resp, step, host)

	return err
}

func readResponseError(resp *http.Response, step string, host string) (string, error) {
	code, readErr := readS3ErrorCode(resp.Body)
	_ = resp.Body.Close()
	var cloudErr *cloud.Error

	if errors.As(readErr, &cloudErr) {
		return code, cloudErr
	}

	return code, &cloud.Error{
		Code:         codeForError(resp.StatusCode, code),
		RemoteStatus: resp.StatusCode,
		Step:         step,
		Host:         host,
	}
}

func readS3ErrorCode(body io.Reader) (string, error) {
	decoder := xml.NewDecoder(io.LimitReader(body, maxS3ErrorBody))

	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			return "", nil
		}

		if err != nil {
			return "", err
		}

		start, ok := token.(xml.StartElement)

		if !ok || start.Name.Local != "Code" {
			continue
		}

		var code string

		if err := decoder.DecodeElement(&code, &start); err != nil {
			return "", err
		}

		return strings.TrimSpace(code), nil
	}
}

func codeForError(status int, s3Code string) string {
	if status >= 300 && status < 400 {
		return cloud.CodeRegion
	}

	switch s3Code {
	case "InvalidAccessKeyId", "SignatureDoesNotMatch":
		return cloud.CodeAuth
	case "AccessDenied":
		return cloud.CodeForbidden
	case "NoSuchBucket":
		return cloud.CodeNotFound
	case "RequestTimeTooSkewed":
		return cloud.CodeClock
	case "AuthorizationHeaderMalformed", "PermanentRedirect":
		return cloud.CodeRegion
	case "EntityTooLarge", "QuotaExceeded":
		return cloud.CodeFull
	}

	switch {
	case status == http.StatusUnauthorized:
		return cloud.CodeAuth
	case status == http.StatusForbidden:
		return cloud.CodeForbidden
	case status == http.StatusNotFound || status == http.StatusConflict:
		return cloud.CodeNotFound
	case status == http.StatusRequestEntityTooLarge || status == http.StatusInsufficientStorage:
		return cloud.CodeFull
	case status == http.StatusLocked:
		return cloud.CodeLocked
	default:
		return cloud.CodeServer
	}
}
