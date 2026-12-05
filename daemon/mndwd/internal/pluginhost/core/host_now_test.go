package core

import (
	"testing"
	"time"

	"mndwd/internal/pluginhost/testhost"
)

func TestHostNowUsesConfiguredClock(t *testing.T) {
	clock := testhost.NewClock()
	host := &Host{config: Config{Clock: clock}}

	if got, want := host.Now(), time.Unix(0, 0).UTC(); !got.Equal(want) {
		t.Fatalf("Host.Now() = %v, want fake time %v", got, want)
	}

	if err := clock.Step(7 * time.Second); err != nil {
		t.Fatalf("Step: %v", err)
	}

	if got, want := host.Now(), time.Unix(7, 0).UTC(); !got.Equal(want) {
		t.Fatalf("Host.Now() after fake step = %v, want %v", got, want)
	}
}
