package enumeration

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
)

type failingEnumerationRoundTripper struct{ err error }

func (f failingEnumerationRoundTripper) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, f.err
}

func controllerSource(client *http.Client) HTTPSource {
	return HTTPSource{
		Client: client,
		CaptureController: func() ControllerSnapshot {
			return ControllerSnapshot{Active: true, BaseURL: "http://192.0.2.1", Token: "controller", Epoch: 7}
		},
	}
}

// ControllerHTTPError is what makes the coordinator invalidate the controller
// token, so only a 401/403 may produce it.
func TestHTTPSourceReportsControllerErrorOnlyForRejectedToken(t *testing.T) {
	for status, want := range map[int]bool{
		http.StatusUnauthorized:        true,
		http.StatusForbidden:           true,
		http.StatusInternalServerError: false,
		http.StatusBadGateway:          false,
		http.StatusServiceUnavailable:  false,
		http.StatusGatewayTimeout:      false,
	} {
		source := controllerSource(&http.Client{Transport: &enumerationRoundTripper{response: &http.Response{
			StatusCode: status, Body: io.NopCloser(strings.NewReader("{}")), Header: make(http.Header),
		}}})
		_, err := source.Enumerate(context.Background())

		var controllerError ControllerHTTPError

		if got := errors.As(err, &controllerError); got != want {
			t.Errorf("status %d: ControllerHTTPError = %t, want %t (err=%v)", status, got, want, err)
		}
	}
}

func TestHTTPSourceTransportFailureIsNotControllerError(t *testing.T) {
	for name, failure := range map[string]error{
		"connection refused": &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")},
		"deadline exceeded":  context.DeadlineExceeded,
		"connection reset":   errors.New("read: connection reset by peer"),
	} {
		_, err := controllerSource(&http.Client{Transport: failingEnumerationRoundTripper{err: failure}}).Enumerate(context.Background())

		var controllerError ControllerHTTPError

		if err == nil || errors.As(err, &controllerError) {
			t.Errorf("%s: err = %v, must fail without ControllerHTTPError", name, err)
		}
	}
}
