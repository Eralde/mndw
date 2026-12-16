package main

import (
	"testing"
	"time"
)

// TestTelemetryCloseDeadlineReservesTheBackendShare table-tests the deadline arithmetic of the telemetry
// close: its own cap, or the shared shutdown deadline minus the backend's reserve, whichever comes first.
func TestTelemetryCloseDeadlineReservesTheBackendShare(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	own := 30 * time.Second
	reserve := 20 * time.Second

	for _, test := range []struct {
		name           string
		sharedDeadline time.Time
		want           time.Time
	}{
		{
			name:           "expired budget ends the close at once",
			sharedDeadline: now.Add(-time.Second),
			want:           now.Add(-21 * time.Second),
		},
		{
			name:           "a deadline inside the reserve leaves no time for the close",
			sharedDeadline: now.Add(10 * time.Second),
			want:           now.Add(-10 * time.Second),
		},
		{
			name:           "far from the deadline the close keeps its own cap",
			sharedDeadline: now.Add(60 * time.Second),
			want:           now.Add(own),
		},
		{
			name:           "a shared deadline nearer than the cap reserves the backend share",
			sharedDeadline: now.Add(25 * time.Second),
			want:           now.Add(5 * time.Second),
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got, want := telemetryCloseDeadline(now, test.sharedDeadline, own, reserve), test.want; got != want {
				t.Fatalf("telemetry close deadline = %s, want %s", got, want)
			}
		})
	}
}
