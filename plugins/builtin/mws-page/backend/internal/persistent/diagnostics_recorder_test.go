package persistent

import (
	"testing"
	"time"
)

func TestDiagnosticsRecorderConnectAndReconnect(t *testing.T) {
	fixed := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	client := New(Config{PluginID: "mws-page", Now: func() time.Time { return fixed }})

	client.recordConnectionAttempt()
	client.recordConnected()
	client.recordDisconnected("connection-reset")
	client.recordConnected()

	got := client.Diagnostics()

	if got.ConnectionAttempts != 1 {
		t.Fatalf("ConnectionAttempts = %d, want 1", got.ConnectionAttempts)
	}

	if got.ReconnectCount != 1 {
		t.Fatalf("ReconnectCount = %d, want 1 after second connect", got.ReconnectCount)
	}

	if !got.Connected {
		t.Fatal("Connected = false, want true after reconnect")
	}

	if !got.LastConnectedAt.Equal(fixed) {
		t.Fatalf("LastConnectedAt = %v, want %v", got.LastConnectedAt, fixed)
	}
}

func TestRecordTelemetryPhaseStampsInjectedClock(t *testing.T) {
	fixed := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	client := New(Config{PluginID: "mws-page", Now: func() time.Time { return fixed }})

	if err := client.updateTargets([]Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	client.RecordTelemetryPhase("cid-1", "system", 200, nil)

	got := client.Diagnostics()

	if len(got.Targets) != 1 {
		t.Fatalf("targets = %d, want 1", len(got.Targets))
	}

	if at := got.Targets[0].Telemetry.System.LastSuccessAt; !at.Equal(fixed) {
		t.Fatalf("System.LastSuccessAt = %v, want %v", at, fixed)
	}
}
