package proxy

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"

	"mndwd/internal/rcisession/model"
)

type failingRoundTripper struct{ err error }

func (f failingRoundTripper) RoundTrip(*http.Request) (*http.Response, error) { return nil, f.err }

// controllerInvalidationEpoch is a sentinel: fakeResolver.epoch stays zero
// unless InvalidateController ran, and a non-zero epoch proves it ran.
const controllerInvalidationEpoch = 9

func controllerDestination() Destination {
	return Destination{
		Controller: true, BaseURL: "http://192.168.1.2", Token: "secret-token", Support: model.SupportSupported,
		AllowInsecure: true, ControllerEpoch: controllerInvalidationEpoch,
	}
}

// Only a 401/403 from the controller invalidates the stored token. Every other
// outcome (server errors, a restarting controller, refused or timed-out
// connections) leaves the token alone.
func TestProxyInvalidatesControllerOnlyOnUnauthorized(t *testing.T) {
	for status, want := range map[int]bool{
		http.StatusUnauthorized:        true,
		http.StatusForbidden:           true,
		http.StatusNotFound:            false,
		http.StatusTooManyRequests:     false,
		http.StatusInternalServerError: false,
		http.StatusBadGateway:          false,
		http.StatusServiceUnavailable:  false,
		http.StatusGatewayTimeout:      false,
	} {
		transport := &fakeRoundTripper{response: &http.Response{
			StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("x")),
		}}
		resolver := &fakeResolver{destination: controllerDestination()}
		proxy := New(resolver, &http.Client{Transport: transport}, 1024, 0)

		_, _ = proxy.Do(context.Background(), Request{Target: "controller", Method: "GET", Path: "rci/show/version"})

		if invalidated := resolver.epoch == controllerInvalidationEpoch; invalidated != want {
			t.Errorf("status %d: controller invalidated = %t, want %t", status, invalidated, want)
		}
	}
}

func TestProxyDoesNotInvalidateControllerOnTransportFailure(t *testing.T) {
	for name, failure := range map[string]error{
		"connection refused": &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")},
		"deadline exceeded":  context.DeadlineExceeded,
		"connection reset":   errors.New("read: connection reset by peer"),
		"eof":                io.ErrUnexpectedEOF,
	} {
		resolver := &fakeResolver{destination: controllerDestination()}
		proxy := New(resolver, &http.Client{Transport: failingRoundTripper{err: failure}}, 1024, 0)

		_, err := proxy.Do(context.Background(), Request{Target: "controller", Method: "GET", Path: "rci/show/version"})

		if !errors.Is(err, ErrTargetUnreachable) {
			t.Errorf("%s: error = %v, want ErrTargetUnreachable", name, err)
		}

		if resolver.epoch == controllerInvalidationEpoch {
			t.Errorf("%s: transport failure invalidated the controller token", name)
		}
	}
}
