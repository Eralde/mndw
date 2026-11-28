package activity

import (
	"testing"
	"time"
)

func TestTrackerStartsIdle(t *testing.T) {
	now := time.Date(2026, time.November, 28, 12, 0, 0, 0, time.UTC)
	tracker := New(func() time.Time {
		return now
	})

	if tracker.Active() {
		t.Fatal("new tracker is active")
	}

	if got := tracker.Interval(); got != IdleInterval {
		t.Fatalf("Interval() = %s, want %s", got, IdleInterval)
	}

	if got := tracker.LastRequestAt(); got != nil {
		t.Fatalf("LastRequestAt() = %v, want nil", got)
	}
}

func TestTrackerGoesIdleAfterThirtySeconds(t *testing.T) {
	now := time.Date(2026, time.November, 28, 12, 0, 0, 0, time.FixedZone("test", 2*60*60))
	tracker := New(func() time.Time {
		return now
	})

	tracker.Touch()

	if !tracker.Active() {
		t.Fatal("tracker is idle immediately after Touch")
	}

	if got := tracker.Interval(); got != ActiveInterval {
		t.Fatalf("Interval() = %s, want %s", got, ActiveInterval)
	}

	now = now.Add(29*time.Second + 999*time.Millisecond)

	if !tracker.Active() {
		t.Fatal("tracker is idle before IdleAfter")
	}

	now = now.Add(time.Millisecond)

	if tracker.Active() {
		t.Fatal("tracker is active at IdleAfter")
	}

	if got := tracker.Interval(); got != IdleInterval {
		t.Fatalf("Interval() = %s, want %s", got, IdleInterval)
	}

	last := tracker.LastRequestAt()

	if last == nil {
		t.Fatal("LastRequestAt() = nil, want request time")
	}

	if !last.Equal(time.Date(2026, time.November, 28, 10, 0, 0, 0, time.UTC)) || last.Location() != time.UTC {
		t.Fatalf("LastRequestAt() = %v, want UTC request time", last)
	}
}

func TestTrackerWakesOnlyOnIdleToActive(t *testing.T) {
	now := time.Date(2026, time.November, 28, 12, 0, 0, 0, time.UTC)
	tracker := New(func() time.Time {
		return now
	})

	tracker.Touch()

	select {
	case <-tracker.Wake():
	default:
		t.Fatal("first Touch did not wake tracker")
	}

	if !tracker.Active() {
		t.Fatal("tracker is idle after first Touch")
	}

	now = now.Add(3 * time.Second)

	tracker.Touch()

	select {
	case <-tracker.Wake():
		t.Fatal("Touch while active sent wake")
	default:
	}

	now = now.Add(31 * time.Second)

	if tracker.Active() {
		t.Fatal("tracker is active after 31 seconds without a request")
	}

	tracker.Touch()

	if !tracker.Active() {
		t.Fatal("tracker is idle after returning from idle")
	}

	if got := tracker.Interval(); got != ActiveInterval {
		t.Fatalf("Interval() = %s, want %s", got, ActiveInterval)
	}

	select {
	case <-tracker.Wake():
	default:
		t.Fatal("Touch after idle did not wake tracker")
	}
}
