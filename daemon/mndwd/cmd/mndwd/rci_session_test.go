package main

import (
	"context"
	"testing"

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
