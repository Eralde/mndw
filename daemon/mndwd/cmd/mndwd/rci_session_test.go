package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	rci "mndw.local/rci"
	"mndwd/internal/rcisession/proxy"
	"mndwd/internal/telemetry"
)

// A nil *rcisession.Service must not become a non-nil interface: the list would call it and panic.
func TestSessionDeviceFactsStaysNilWithoutASessionService(t *testing.T) {
	if learner := sessionDeviceFacts(nil); learner != nil {
		t.Fatalf("sessionDeviceFacts(nil) = %#v, want a nil learner", learner)
	}
}

func TestNewControllerRCIClientCreatesFreshClients(t *testing.T) {
	do := func(_ context.Context, _ proxy.Request) (proxy.Response, error) {
		return proxy.Response{Status: 200, Body: []byte(`[{}]`)}, nil
	}

	telemetryClient, err := newControllerRCIClient(telemetry.DoFunc(do))
	if err != nil {
		t.Fatal(err)
	}

	eventClient, err := newControllerRCIClient(telemetry.DoFunc(do))
	if err != nil {
		t.Fatal(err)
	}

	if telemetryClient == nil || eventClient == nil {
		t.Fatal("expected clients")
	}

	if telemetryClient == eventClient {
		t.Fatal("separate client constructions must return distinct clients")
	}

	var _ *rci.Client = telemetryClient
}

func TestNewRCIHTTPClientsSeparateRequestTimeouts(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		select {
		case <-time.After(50 * time.Millisecond):
		case <-request.Context().Done():
			return
		}

		_, _ = io.WriteString(writer, "router response")
	}))

	defer server.Close()

	sharedClient, proxyClient, proxyTransport := newRCIHTTPClients(20 * time.Millisecond)

	defer proxyTransport.CloseIdleConnections()

	sharedResponse, err := sharedClient.Get(server.URL)

	if sharedResponse != nil {
		_ = sharedResponse.Body.Close()
	}

	if err == nil {
		t.Fatal("shared client request succeeded past its 20ms timeout")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)

	defer cancel()

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}

	proxyResponse, err := proxyClient.Do(request)
	if err != nil {
		t.Fatalf("proxy client request: %v", err)
	}

	defer proxyResponse.Body.Close()

	body, err := io.ReadAll(proxyResponse.Body)
	if err != nil || string(body) != "router response" {
		t.Fatalf("proxy response body = %q, err=%v", body, err)
	}
}
