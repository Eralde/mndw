package backend

import (
	"context"
	"io"
	"net/http"
	"testing"
	"time"
)

func TestNewUnixSocketHTTPClientDialsSocket(t *testing.T) {
	socketPath := shortUnixSocketPath(t, "http.sock")
	listener := listenUnixForTest(t, socketPath)
	server := &http.Server{Handler: http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/probe" {
			http.NotFound(writer, request)

			return
		}

		_, _ = io.WriteString(writer, "socket")
	})}

	go func() { _ = server.Serve(listener) }()
	defer server.Shutdown(context.Background())

	client, transport := newUnixSocketHTTPClient(socketPath, time.Second, nil)
	defer transport.CloseIdleConnections()

	response, err := client.Get("http://mndw/probe")
	if err != nil {
		t.Fatalf("GET over Unix socket: %v", err)
	}
	defer response.Body.Close()

	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}

	if string(body) != "socket" {
		t.Fatalf("response body = %q, want socket", body)
	}
}
