package pluginrepo

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type countingBody struct {
	data []byte
	read int
}

func (b *countingBody) Read(buffer []byte) (int, error) {
	if b.read >= len(b.data) {
		return 0, io.EOF
	}
	n := copy(buffer, b.data[b.read:])
	b.read += n
	return n, nil
}

func (b *countingBody) Close() error {
	return nil
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func TestGetBoundedReadsOnlyLimitPlusOne(t *testing.T) {
	body := &countingBody{data: []byte("0123456789")}
	client := makeClient(roundTripFunc(func(request *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: body, Request: request}, nil
	}), time.Second)

	response, err := getBounded(context.Background(), client, "http://example.org/index.json", "", 4)
	if !errors.Is(err, errResponseTooLarge) {
		t.Fatalf("getBounded() error = %v, want oversized response", err)
	}
	if body.read != 5 || len(response.data) != 5 {
		t.Fatalf("read %d bytes and kept %d; want cap+1 = 5", body.read, len(response.data))
	}
}

func TestGetBoundedDoesNotKeepOversizedETag(t *testing.T) {
	client := makeClient(roundTripFunc(func(request *http.Request) (*http.Response, error) {
		header := make(http.Header)
		header.Set("ETag", strings.Repeat("x", maxETagBytes+1))
		return &http.Response{StatusCode: http.StatusOK, Header: header, Body: io.NopCloser(strings.NewReader("ok")), Request: request}, nil
	}), time.Second)
	response, err := getBounded(context.Background(), client, "http://example.org/index.json", "", 8)
	if err != nil {
		t.Fatal(err)
	}
	if response.etag != "" {
		t.Fatalf("oversized ETag was retained: length %d", len(response.etag))
	}
}

func TestIndexAndSignatureCapsStopAtCapPlusOne(t *testing.T) {
	for _, capBytes := range []int64{maxIndexBytes, maxSignatureBytes} {
		t.Run(strconv.FormatInt(capBytes, 10), func(t *testing.T) {
			body := &countingBody{data: make([]byte, capBytes+100)}
			client := makeClient(roundTripFunc(func(request *http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: body, Request: request}, nil
			}), time.Second)

			response, err := getBounded(context.Background(), client, "http://example.org/file", "", capBytes)
			if !errors.Is(err, errResponseTooLarge) {
				t.Fatalf("getBounded() error = %v, want oversized response", err)
			}
			if int64(body.read) != capBytes+1 || int64(len(response.data)) != capBytes+1 {
				t.Fatalf("read %d bytes and kept %d; want cap+1 = %d", body.read, len(response.data), capBytes+1)
			}
		})
	}
}

func TestClientRefusesSixRedirects(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		requests.Add(1)
		step, err := strconv.Atoi(strings.TrimPrefix(request.URL.Path, "/"))
		if err != nil {
			http.NotFound(writer, request)
			return
		}
		http.Redirect(writer, request, "/"+strconv.Itoa(step+1), http.StatusFound)
	}))
	defer server.Close()

	client := makeClient(server.Client().Transport, time.Second)
	if _, err := getBounded(context.Background(), client, server.URL+"/0", "", 32); err == nil {
		t.Fatal("request followed more than five redirects")
	}
	if got := requests.Load(); got != 6 {
		t.Fatalf("server received %d requests before refusal, want 6", got)
	}
}

func TestClientRefusesHTTPSDowngrade(t *testing.T) {
	plain := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.WriteHeader(http.StatusOK)
	}))
	defer plain.Close()

	secure := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		http.Redirect(writer, request, plain.URL+"/index.json", http.StatusFound)
	}))
	defer secure.Close()

	roots := x509.NewCertPool()
	roots.AddCert(secure.Certificate())
	transport := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}}
	client := makeClient(transport, time.Second)
	if _, err := getBounded(context.Background(), client, secure.URL, "", 32); err == nil {
		t.Fatal("request followed an https-to-http redirect")
	}
}
