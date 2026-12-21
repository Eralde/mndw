package persistent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"os"
	"testing"
	"time"

	"mndw.local/rcisock"
)

var updateSnapshot = flag.Bool("update", false, "rewrite testdata/diagnostics-snapshot.json")

// TestDiagnosticsWireSnapshot pins the diagnostics JSON a client reports at
// two points of a representative lifecycle, with a fixed clock, so a change
// to how diagnostics are kept cannot change what the daemon and operators see.
func TestDiagnosticsWireSnapshot(t *testing.T) {
	start := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	now := start

	client := New(Config{
		PluginID:         "mws-page",
		Path:             "/run/mws-page/rci-session.sock",
		IOTimeout:        3 * time.Second,
		SessionRetention: 2 * time.Minute,
		TelemetryPoll:    func(context.Context, Target, Requester) error { return nil },
		Now:              func() time.Time { return now },
	})
	stages := map[string]Diagnostics{}

	client.recordConnectionAttempt()
	client.recordConnected()

	if err := client.updateTargets([]Target{
		{Identity: "cid-1", Name: "Extender A", MAC: "aa:bb:cc:dd:ee:ff"},
		{Identity: "cid-2", Name: "Extender B", MAC: "11:22:33:44:55:66"},
		{Identity: "cid-3", Name: "Extender C", MAC: "33:33:33:33:33:33"},
		{Identity: "cid-4", Name: "Extender D", MAC: "44:44:44:44:44:44"},
	}); err != nil {
		t.Fatal(err)
	}

	client.recordTargets()

	now = start.Add(5 * time.Second)

	unreachable := &rcisock.RemoteError{Code: "target-unreachable"}

	client.applyResult(Target{Identity: "cid-1"}, rcisock.ResponseFrame{Status: 200}, nil)
	client.applyResult(Target{Identity: "cid-2"}, rcisock.ResponseFrame{}, &rcisock.RemoteError{Code: "no-session-for-target"})
	client.applyResult(Target{Identity: "cid-3"}, rcisock.ResponseFrame{}, unreachable)
	client.applyResult(Target{Identity: "cid-3"}, rcisock.ResponseFrame{}, unreachable)
	client.applyResult(Target{Identity: "cid-4"}, rcisock.ResponseFrame{}, unreachable)
	client.recordTargetTelemetrySuccess(Target{Identity: "cid-1"})
	client.recordTelemetrySuccess()
	client.RecordTelemetryPhase("cid-1", "system", 200, nil)
	client.RecordTelemetryPhase("cid-1", "cpuRrd", 503, errors.New("parse failed"))
	client.recordTargetTelemetryError(Target{Identity: "cid-3"}, DiagnosticError{Phase: "telemetry", Code: "TELEMETRY_FAILED", Message: "telemetry polling failed"})
	client.recordError(DiagnosticError{Phase: "connection", Code: "SOCKET_CLOSED", Message: "persistent session socket closed"})

	stages["afterProbes"] = client.Diagnostics()

	now = start.Add(15 * time.Second)

	if err := client.updateTargets([]Target{
		{Identity: "cid-1", Name: "Extender A", MAC: "aa:bb:cc:dd:ee:ff"},
		{Identity: "cid-3", Name: "Extender C", MAC: "33:33:33:33:33:33"},
		{Identity: "cid-4", Name: "Extender D", MAC: "44:44:44:44:44:44"},
	}); err != nil {
		t.Fatal(err)
	}

	client.recordTargets()

	now = start.Add(25 * time.Second)

	client.markDisconnected("connection-reset")
	client.recordDisconnected("connection-reset")

	stages["afterDisconnect"] = client.Diagnostics()

	encoded, err := json.MarshalIndent(stages, "", "  ")
	if err != nil {
		t.Fatal(err)
	}

	encoded = append(encoded, '\n')

	const golden = "testdata/diagnostics-snapshot.json"

	if *updateSnapshot {
		if err := os.WriteFile(golden, encoded, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	want, err := os.ReadFile(golden)
	if err != nil {
		t.Fatal(err)
	}

	if !bytes.Equal(encoded, want) {
		t.Fatalf("diagnostics wire changed; run go test -update to accept\n got: %s\nwant: %s", encoded, want)
	}
}
