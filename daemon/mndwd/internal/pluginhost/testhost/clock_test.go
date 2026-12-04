package testhost

import (
	"reflect"
	"testing"
	"time"
)

func TestSteppingClockFiresTimersInOrder(t *testing.T) {
	clock := NewClock()
	var fired []string

	clock.AfterFunc(30*time.Millisecond, func() { fired = append(fired, "third") })
	clock.AfterFunc(10*time.Millisecond, func() { fired = append(fired, "first") })
	clock.AfterFunc(20*time.Millisecond, func() { fired = append(fired, "second") })

	if err := clock.Step(30 * time.Millisecond); err != nil {
		t.Fatalf("Step: %v", err)
	}

	if !reflect.DeepEqual(fired, []string{"first", "second", "third"}) {
		t.Fatalf("timer order = %v, want [first second third]", fired)
	}
}

func TestSteppingClockFiresEqualDeadlinesInRegistrationOrder(t *testing.T) {
	clock := NewClock()
	var fired []string

	clock.AfterFunc(10*time.Millisecond, func() { fired = append(fired, "a") })
	clock.AfterFunc(10*time.Millisecond, func() { fired = append(fired, "b") })
	clock.AfterFunc(10*time.Millisecond, func() { fired = append(fired, "c") })

	if err := clock.Step(10 * time.Millisecond); err != nil {
		t.Fatalf("Step: %v", err)
	}

	if !reflect.DeepEqual(fired, []string{"a", "b", "c"}) {
		t.Fatalf("equal-deadline timer order = %v, want [a b c]", fired)
	}
}

func TestSteppingClockTickerKeepsItsCadence(t *testing.T) {
	clock := NewClock()
	ticker := clock.NewTicker(time.Second, time.Second)

	defer ticker.Stop()

	if err := clock.Step(2500 * time.Millisecond); err != nil {
		t.Fatalf("Step 2.5 s: %v", err)
	}

	select {
	case at := <-ticker.C():
		if !at.Equal(time.Unix(1, 0).UTC()) {
			t.Fatalf("first tick at %v, want 1 s (later ticks dropped while the slot is full)", at)
		}
	default:
		t.Fatal("no tick after stepping 2.5 s")
	}

	select {
	case at := <-ticker.C():
		t.Fatalf("second buffered tick at %v; a ticker keeps one", at)
	default:
	}

	if err := clock.Step(500 * time.Millisecond); err != nil {
		t.Fatalf("Step 0.5 s: %v", err)
	}

	select {
	case at := <-ticker.C():
		if !at.Equal(time.Unix(3, 0).UTC()) {
			t.Fatalf("tick at %v, want 3 s (cadence from the last due time)", at)
		}
	default:
		t.Fatal("no tick at 3 s: the ticker lost its cadence")
	}
}
