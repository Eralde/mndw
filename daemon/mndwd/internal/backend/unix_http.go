package backend

import (
	"context"
	"net"
	"net/http"
	"time"
)

func newUnixSocketHTTPClient(
	socketPath string,
	timeout time.Duration,
	checkRedirect func(*http.Request, []*http.Request) error,
) (*http.Client, *http.Transport) {
	dialer := &net.Dialer{}
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return dialer.DialContext(ctx, "unix", socketPath)
	}}
	client := &http.Client{Transport: transport, Timeout: timeout, CheckRedirect: checkRedirect}

	return client, transport
}
