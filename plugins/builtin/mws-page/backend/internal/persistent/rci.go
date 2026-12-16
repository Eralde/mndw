package persistent

import (
	"context"
	"net/http"

	"mndw.local/rci"
)

// The 2.4 GHz and 5 GHz radios of a Keenetic node, in the order the page
// reports them.
const (
	Radio2G = "WifiMaster0"
	Radio5G = "WifiMaster1"
)

// RadioInterfaces returns the radio names in report order. Each call returns a
// new slice.
func RadioInterfaces() []string {
	return []string{Radio2G, Radio5G}
}

// IsRadioInterface reports whether name is one of the radios.
func IsRadioInterface(name string) bool {
	return name == Radio2G || name == Radio5G
}

// Exchange is what the last request through an RCITransport returned.
type Exchange struct {
	Status int
	Err    error
}

// RCITransport sends rci batches through a requester as POST rci/. When last
// is not nil it receives the outcome of every request.
func RCITransport(requester Requester, last *Exchange) rci.TransportFunc {
	return func(ctx context.Context, body []byte) (rci.Response, error) {
		reply, err := requester.Do(ctx, Request{Method: http.MethodPost, Path: "rci/", Body: body})

		if last != nil {
			*last = Exchange{Status: reply.Status, Err: err}
		}

		return rci.Response{Status: reply.Status, Body: reply.Body}, err
	}
}
