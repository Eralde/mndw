package establisher

import (
	"context"
	"errors"
	"net"
	"net/http"
	"testing"

	rci "mndw.local/rci"
	"mndwd/internal/rcisession/enumeration"
)

type errorAuthURLer struct{ err error }

func (e errorAuthURLer) AuthURL(context.Context, string) (string, uint64, error) {
	return "", 4, e.err
}

// "unauthorized" is what makes the coordinator invalidate the controller token,
// so only a 401/403 from the controller may produce it.
func TestEstablishReportsUnauthorizedOnlyForRejectedController(t *testing.T) {
	member := enumeration.Member{Identity: "node", FQDN: "node.keenetic.io"}

	for name, test := range map[string]struct {
		err  error
		kind string
	}{
		"401":                {&rci.HTTPError{StatusCode: http.StatusUnauthorized}, "unauthorized"},
		"403":                {&rci.HTTPError{StatusCode: http.StatusForbidden}, "unauthorized"},
		"500":                {&rci.HTTPError{StatusCode: http.StatusInternalServerError}, "controller-unavailable"},
		"502":                {&rci.HTTPError{StatusCode: http.StatusBadGateway}, "controller-unavailable"},
		"503":                {&rci.HTTPError{StatusCode: http.StatusServiceUnavailable}, "controller-unavailable"},
		"deadline":           {context.DeadlineExceeded, "controller-unavailable"},
		"connection refused": {&net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}, "controller-unavailable"},
	} {
		_, err := (&Establisher{AuthURLer: errorAuthURLer{err: test.err}}).Establish(context.Background(), member)

		var establishError EstablishError

		if !errors.As(err, &establishError) || establishError.Kind != test.kind {
			t.Errorf("%s: error = %#v, want kind %q", name, err, test.kind)
		}
	}
}
