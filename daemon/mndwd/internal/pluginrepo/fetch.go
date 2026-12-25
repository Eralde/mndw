package pluginrepo

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	maxIndexBytes     int64 = 1 << 20
	maxSignatureBytes int64 = 4 << 10
	maxETagBytes      int   = 256
	maxRedirects            = 5
)

type responseBody struct {
	data   []byte
	status int
	etag   string
}

func makeClient(transport http.RoundTripper, timeout time.Duration) *http.Client {
	client := &http.Client{Transport: transport, Timeout: timeout}
	client.CheckRedirect = func(request *http.Request, via []*http.Request) error {
		if len(via) > maxRedirects {
			return errors.New("repository redirected too many times")
		}
		if len(via) > 0 && via[len(via)-1].URL.Scheme == "https" && request.URL.Scheme != "https" {
			return errors.New("repository redirected from https to http")
		}

		return nil
	}

	return client
}

func getBounded(ctx context.Context, client *http.Client, target, etag string, maxBytes int64) (responseBody, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return responseBody{}, err
	}
	if etag != "" {
		request.Header.Set("If-None-Match", etag)
	}

	response, err := client.Do(request)
	if err != nil {
		return responseBody{}, err
	}
	defer func() {
		_ = response.Body.Close()
	}()

	etagValue := response.Header.Get("ETag")
	if len(etagValue) > maxETagBytes {
		etagValue = ""
	}
	result := responseBody{status: response.StatusCode, etag: etagValue}
	if response.StatusCode == http.StatusNotModified {
		return result, nil
	}
	if response.StatusCode != http.StatusOK {
		return result, errors.New("repository returned a non-success status")
	}

	buffer := make([]byte, maxBytes+1)
	read, err := io.ReadFull(response.Body, buffer)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return responseBody{}, err
	}
	result.data = buffer[:read]
	if int64(read) > maxBytes {
		return result, errResponseTooLarge
	}

	return result, nil
}

var errResponseTooLarge = errors.New("repository response exceeds size limit")

func validRepositoryAddress(address string) bool {
	parsed, err := url.Parse(address)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Opaque != "" {
		return false
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return false
	}

	return strings.HasSuffix(address, "/") && !strings.ContainsAny(address, "?#")
}
