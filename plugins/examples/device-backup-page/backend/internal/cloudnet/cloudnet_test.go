package cloudnet

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"device-backup-page/internal/cloud"
)

func TestTransportDisablesProxyAndHTTP2(t *testing.T) {
	transport, err := Transport(Options{RootCAs: x509.NewCertPool()})
	if err != nil {
		t.Fatal(err)
	}

	if transport.Proxy != nil || transport.ForceAttemptHTTP2 {
		t.Fatal("transport must not use a proxy or attempt HTTP/2")
	}

	if transport.TLSClientConfig.MinVersion != tls.VersionTLS12 {
		t.Fatalf("minimum TLS version %d, want TLS 1.2", transport.TLSClientConfig.MinVersion)
	}
}

func TestRootsRejectsMissingAndEmptyBundles(t *testing.T) {
	if _, err := Roots(t.TempDir() + "/missing.pem"); errorCode(err) != cloud.CodeNoRoots {
		t.Fatalf("missing roots error %v", err)
	}

	empty := t.TempDir() + "/empty.pem"

	if err := os.WriteFile(empty, nil, 0600); err != nil {
		t.Fatal(err)
	}

	if _, err := Roots(empty); errorCode(err) != cloud.CodeNoRoots {
		t.Fatalf("empty roots error %v", err)
	}
}

func TestUntrustedCertificateMapsToTLS(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))

	defer server.Close()

	client := newTestClient(t, Options{RootCAs: x509.NewCertPool()})
	req, err := http.NewRequest(http.MethodGet, server.URL+"/private-path", nil)
	if err != nil {
		t.Fatal(err)
	}

	_, err = client.Do(req, "stat", "127.0.0.1")
	if errorCode(err) != cloud.CodeTLS || strings.Contains(err.Error(), "/private-path") {
		t.Fatalf("error %v, want safe %s", err, cloud.CodeTLS)
	}
}

func TestTLSCertificateTimeErrorsMapToClock(t *testing.T) {
	err := x509.CertificateInvalidError{Reason: x509.Expired}

	if got := tlsErrorCode(err); got != cloud.CodeClock {
		t.Fatalf("code %q, want %s", got, cloud.CodeClock)
	}
}

func TestRedirectIsNotFollowed(t *testing.T) {
	var targetCalls atomic.Int32
	target := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		targetCalls.Add(1)
	}))

	defer target.Close()

	source := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Location", target.URL+"/other")
		w.WriteHeader(http.StatusTemporaryRedirect)
	}))

	defer source.Close()

	roots := x509.NewCertPool()

	roots.AddCert(source.Certificate())

	client := newTestClient(t, Options{RootCAs: roots})
	req, err := http.NewRequest(http.MethodGet, source.URL+"/copy", nil)
	if err != nil {
		t.Fatal(err)
	}

	req.SetBasicAuth("router-user", "router-password")

	resp, err := client.Do(req, "stat", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}

	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusTemporaryRedirect || targetCalls.Load() != 0 {
		t.Fatalf("status %d, redirected calls %d", resp.StatusCode, targetCalls.Load())
	}
}

func TestDNSErrorMapsWithoutExposingDialText(t *testing.T) {
	client := newTestClient(t, Options{
		RootCAs: x509.NewCertPool(),
		Dial: func(context.Context, string, string) (net.Conn, error) {
			return nil, &net.DNSError{Err: "private resolver detail", Name: "dav.example.invalid"}
		},
	})
	req, err := http.NewRequest(http.MethodGet, "https://dav.example.invalid/private-path", nil)
	if err != nil {
		t.Fatal(err)
	}

	_, err = client.Do(req, "stat", "dav.example.invalid")
	if errorCode(err) != cloud.CodeDNS || strings.Contains(err.Error(), "private") || strings.Contains(err.Error(), "dav.example") {
		t.Fatalf("error %v, want only %s", err, cloud.CodeDNS)
	}
}

func TestIdleWatchdogMapsStalledRequest(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))

	defer server.Close()

	client := newTestClient(t, Options{RootCAs: certPool(server), IdleTimeout: 40 * time.Millisecond})
	req, err := http.NewRequest(http.MethodGet, server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}

	_, err = client.Do(req, "list", "127.0.0.1")
	if errorCode(err) != cloud.CodeStalled {
		t.Fatalf("error %v, want %s", err, cloud.CodeStalled)
	}
}

func TestUploadBodyWatchdogAllowsSteadyProgress(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := io.Copy(io.Discard, r.Body); err != nil {
			return
		}

		w.WriteHeader(http.StatusNoContent)
	}))

	defer server.Close()

	const bodySize = 4 * 1024
	client := newTestClient(t, Options{RootCAs: certPool(server), IdleTimeout: 80 * time.Millisecond})
	body := io.NopCloser(&pacedReader{remaining: bodySize, chunkSize: 1024, delay: 35 * time.Millisecond})
	req, err := http.NewRequest(http.MethodPut, server.URL+"/copy", body)
	if err != nil {
		t.Fatal(err)
	}

	req.ContentLength = bodySize

	resp, err := client.Do(req, "put", "127.0.0.1")
	if err != nil {
		t.Fatalf("steady body progress failed: %v", err)
	}

	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("status %d, want 204", resp.StatusCode)
	}
}

func TestUploadBodyWatchdogMapsStalledBody(t *testing.T) {
	releaseHandler := make(chan struct{})
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		<-releaseHandler
	}))

	defer server.Close()

	defer close(releaseHandler)

	client := newTestClient(t, Options{
		RootCAs: certPool(server), IdleTimeout: 60 * time.Millisecond, ExpectContinueTimeout: 10 * time.Millisecond,
	})
	data := bytes.Repeat([]byte("x"), 16<<20)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPut, server.URL+"/copy", bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}

	req.ContentLength = int64(len(data))

	req.Header.Set("Expect", "100-continue")

	_, err = client.Do(req, "put", "127.0.0.1")
	if errorCode(err) != cloud.CodeStalled {
		t.Fatalf("error %v, want %s", err, cloud.CodeStalled)
	}
}

func TestUploadDeadlineMapsTimeout(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))

	defer server.Close()

	client := newTestClient(t, Options{
		RootCAs: certPool(server), IdleTimeout: time.Second, UploadTimeout: 40 * time.Millisecond,
	})
	ctx, cancel := client.UploadContext(context.Background())

	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}

	_, err = client.Do(req, "put", "127.0.0.1")
	if errorCode(err) != cloud.CodeTimeout {
		t.Fatalf("error %v, want %s", err, cloud.CodeTimeout)
	}
}

func TestExpectContinueAvoidsBodyWhenServerRefusesEarly(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInsufficientStorage)
	}))

	defer server.Close()

	client := newTestClient(t, Options{RootCAs: certPool(server), ExpectContinueTimeout: time.Second})
	data := bytes.Repeat([]byte("x"), 1<<20)
	reader := bytes.NewReader(data)
	ctx := WithProgress(context.Background(), func(int64) { t.Error("server refusal must not read the body") })
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, server.URL+"/copy", io.NopCloser(reader))
	if err != nil {
		t.Fatal(err)
	}

	req.ContentLength = int64(len(data))
	req.GetBody = func() (io.ReadCloser, error) {
		_, seekErr := reader.Seek(0, io.SeekStart)

		return io.NopCloser(reader), seekErr
	}

	req.Header.Set("Expect", "100-continue")

	resp, err := client.Do(req, "put", "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}

	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusInsufficientStorage {
		t.Fatalf("status %d, want 507", resp.StatusCode)
	}
}

func newTestClient(t *testing.T, options Options) *Client {
	t.Helper()

	client, err := New(options)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(client.CloseIdleConnections)

	return client
}

func certPool(server *httptest.Server) *x509.CertPool {
	pool := x509.NewCertPool()

	pool.AddCert(server.Certificate())

	return pool
}

func errorCode(err error) string {
	var cloudErr *cloud.Error

	if errors.As(err, &cloudErr) {
		return cloudErr.Code
	}

	return ""
}

type pacedReader struct {
	remaining int
	chunkSize int
	delay     time.Duration
	started   bool
}

func (r *pacedReader) Read(buffer []byte) (int, error) {
	if r.remaining == 0 {
		return 0, io.EOF
	}

	if r.started {
		time.Sleep(r.delay)
	}

	r.started = true

	count := r.chunkSize

	if count > len(buffer) {
		count = len(buffer)
	}

	if count > r.remaining {
		count = r.remaining
	}

	for i := 0; i < count; i++ {
		buffer[i] = 'x'
	}

	r.remaining -= count

	return count, nil
}
