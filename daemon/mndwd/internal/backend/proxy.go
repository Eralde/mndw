package backend

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"mndwd/internal/httpx"
)

type serviceProxyCommittedError struct {
	err   error
	cause error
}

func (e *serviceProxyCommittedError) Error() string { return e.err.Error() }

func (e *serviceProxyCommittedError) Unwrap() error { return e.err }

var (
	errServiceProxyHeaderTimeout = errors.New("service proxy header timeout")
	errServiceProxyIdleTimeout   = errors.New("service proxy idle timeout")
	errServiceProxyMaxDuration   = errors.New("service proxy maximum duration exceeded")
)

func filteredServiceHeaders(source http.Header) http.Header {
	filtered := make(http.Header)

	for _, key := range []string{"Accept", "Content-Type", "Content-Length", "If-None-Match", "If-Modified-Since", "Range", "User-Agent"} {
		for _, value := range source.Values(key) {
			filtered.Add(key, value)
		}
	}

	return filtered
}

func proxyServiceHTTP(
	ctx context.Context,
	writer http.ResponseWriter,
	request *http.Request,
	socketPath, pluginID, routeID, routePath string,
	headerTimeout, idleTimeout, maxDuration time.Duration,
) error {
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
	}}
	client := &http.Client{Transport: transport, CheckRedirect: httpx.NoRedirect}

	defer transport.CloseIdleConnections()

	proxyContext, cancel := context.WithCancelCause(ctx)

	defer cancel(context.Canceled)

	totalTimer := time.AfterFunc(maxDuration, func() {
		cancel(errServiceProxyMaxDuration)
	})

	defer totalTimer.Stop()

	headerTimer := time.AfterFunc(headerTimeout, func() {
		cancel(errServiceProxyHeaderTimeout)
	})

	path := "/" + strings.TrimPrefix(routePath, "/")
	uri := &url.URL{Scheme: "http", Host: "mndw", Path: path, RawQuery: request.URL.RawQuery}
	upstreamRequest, err := http.NewRequestWithContext(proxyContext, request.Method, uri.String(), request.Body)
	if err != nil {
		headerTimer.Stop()

		return err
	}

	upstreamRequest.ContentLength = request.ContentLength

	upstreamRequest.Header = filteredServiceHeaders(request.Header)

	upstreamRequest.Header.Set("X-Mndw-Plugin-Id", pluginID)
	upstreamRequest.Header.Set("X-Mndw-Route-Id", routeID)

	response, err := client.Do(upstreamRequest)
	headerStopped := headerTimer.Stop()

	if err != nil {
		if cause := context.Cause(proxyContext); cause != nil {
			return cause
		}

		return err
	}

	if !headerStopped {
		_ = response.Body.Close()

		return errServiceProxyHeaderTimeout
	}

	defer response.Body.Close()

	idleTimer := time.AfterFunc(idleTimeout, func() {
		cancel(errServiceProxyIdleTimeout)
	})

	defer idleTimer.Stop()

	for key, values := range response.Header {
		if forbiddenResponseHeader(key) {
			continue
		}

		for _, value := range values {
			writer.Header().Add(key, value)
		}
	}

	if response.ContentLength >= 0 {
		writer.Header().Set("Content-Length", strconv.FormatInt(response.ContentLength, 10))
	}

	responseController := http.NewResponseController(writer)

	defer func() {
		_ = responseController.SetWriteDeadline(time.Time{})
	}()

	writer.Header().Set("Cache-Control", "no-store")
	writer.WriteHeader(response.StatusCode)

	if err := responseController.Flush(); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return newServiceProxyCommittedError(proxyContext, err)
	}

	buffer := make([]byte, 32<<10)

	for {
		read, readErr := response.Body.Read(buffer)

		if read > 0 {
			idleTimer.Reset(idleTimeout)

			if err := responseController.SetWriteDeadline(time.Now().Add(idleTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
				return newServiceProxyCommittedError(proxyContext, err)
			}

			written, writeErr := writer.Write(buffer[:read])

			if written > 0 {
				idleTimer.Reset(idleTimeout)
			}

			if writeErr != nil {
				return newServiceProxyCommittedError(proxyContext, writeErr)
			}

			if written != read {
				return newServiceProxyCommittedError(proxyContext, io.ErrShortWrite)
			}
		}

		if readErr == io.EOF {
			if err := responseController.SetWriteDeadline(time.Now().Add(idleTimeout)); err != nil && !errors.Is(err, http.ErrNotSupported) {
				return newServiceProxyCommittedError(proxyContext, err)
			}

			if err := responseController.Flush(); err != nil && !errors.Is(err, http.ErrNotSupported) {
				return newServiceProxyCommittedError(proxyContext, err)
			}

			return nil
		}

		if readErr != nil {
			return newServiceProxyCommittedError(proxyContext, readErr)
		}
	}
}

func newServiceProxyCommittedError(ctx context.Context, err error) error {
	return &serviceProxyCommittedError{err: err, cause: context.Cause(ctx)}
}

func serviceProxyResponseAbortCause(err error) error {
	var committedErr *serviceProxyCommittedError

	if errors.As(err, &committedErr) {
		if committedErr.cause != nil {
			return committedErr.cause
		}

		return committedErr.err
	}

	return err
}

func serviceProxyResponseCommitted(err error) bool {
	var committedErr *serviceProxyCommittedError

	return errors.As(err, &committedErr)
}
