package persistent

import (
	"strconv"
	"testing"
	"time"
)

func TestRoundRobinStaggersEvenly(t *testing.T) {
	intervals := []time.Duration{5 * time.Second, 60 * time.Second}

	for _, count := range []int{1, 2, 3, 4} {
		for _, interval := range intervals {
			t.Run(testName(count, interval), func(t *testing.T) {
				var rr roundRobin
				slot := slotFor(interval, count)
				offset := time.Duration(0)

				for call := range 2 * count {
					index, delay, ok := rr.next(count, interval)

					if !ok {
						t.Fatal("next() returned ok = false")
					}

					if index != call%count {
						t.Fatalf("call %d index = %d, want %d", call, index, call%count)
					}

					if offset != time.Duration(call)*slot {
						t.Fatalf("call %d offset = %s, want %s", call, offset, time.Duration(call)*slot)
					}

					if delay != slot {
						t.Fatalf("call %d delay = %s, want %s", call, delay, slot)
					}

					offset += delay
				}

				round := time.Duration(count) * slot

				if round < interval || round >= interval+time.Duration(count)*time.Nanosecond {
					t.Fatalf("round = %s, want [%s, %s)", round, interval, interval+time.Duration(count)*time.Nanosecond)
				}
			})
		}
	}
}

func TestRoundRobinUsesExpectedRoundedSlots(t *testing.T) {
	tests := []struct {
		name      string
		count     int
		interval  time.Duration
		slot      time.Duration
		offsets   []time.Duration
		indices   []int
		roundTime time.Duration
	}{
		{
			name:      "four-nodes-60s",
			count:     4,
			interval:  60 * time.Second,
			slot:      15 * time.Second,
			offsets:   []time.Duration{0, 15 * time.Second, 30 * time.Second, 45 * time.Second, 60 * time.Second},
			indices:   []int{0, 1, 2, 3, 0},
			roundTime: 60 * time.Second,
		},
		{
			name:      "four-nodes-5s",
			count:     4,
			interval:  5 * time.Second,
			slot:      1250 * time.Millisecond,
			offsets:   []time.Duration{0, 1250 * time.Millisecond, 2500 * time.Millisecond, 3750 * time.Millisecond, 5 * time.Second},
			indices:   []int{0, 1, 2, 3, 0},
			roundTime: 5 * time.Second,
		},
		{
			name:      "three-nodes-5s",
			count:     3,
			interval:  5 * time.Second,
			slot:      1_666_666_667 * time.Nanosecond,
			offsets:   []time.Duration{0, 1_666_666_667 * time.Nanosecond, 3_333_333_334 * time.Nanosecond, 5_000_000_001 * time.Nanosecond},
			indices:   []int{0, 1, 2, 0},
			roundTime: 5_000_000_001 * time.Nanosecond,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var rr roundRobin
			offset := time.Duration(0)

			for call, wantOffset := range test.offsets {
				index, delay, ok := rr.next(test.count, test.interval)

				if !ok {
					t.Fatal("next() returned ok = false")
				}

				if index != test.indices[call] {
					t.Fatalf("call %d index = %d, want %d", call, index, test.indices[call])
				}

				if offset != wantOffset {
					t.Fatalf("call %d offset = %s, want %s", call, offset, wantOffset)
				}

				if delay != test.slot {
					t.Fatalf("call %d delay = %s, want %s", call, delay, test.slot)
				}

				if call+1 < len(test.offsets) {
					offset += delay
				}
			}

			if offset != test.roundTime {
				t.Fatalf("round = %s, want %s", offset, test.roundTime)
			}
		})
	}
}

func TestRoundRobinKeepsOrderWhenIntervalChanges(t *testing.T) {
	var rr roundRobin
	wantDelays := []time.Duration{15 * time.Second, 15 * time.Second, 1250 * time.Millisecond, 1250 * time.Millisecond}

	for call, interval := range []time.Duration{60 * time.Second, 60 * time.Second, 5 * time.Second, 5 * time.Second} {
		index, delay, ok := rr.next(4, interval)

		if !ok {
			t.Fatal("next() returned ok = false")
		}

		if index != call {
			t.Fatalf("call %d index = %d, want %d", call, index, call)
		}

		if delay != wantDelays[call] {
			t.Fatalf("delay = %s, want %s", delay, wantDelays[call])
		}
	}
}

func TestRoundRobinWrapsWhenCountShrinks(t *testing.T) {
	var rr roundRobin

	for range 3 {
		if _, _, ok := rr.next(4, 60*time.Second); !ok {
			t.Fatal("next() returned ok = false")
		}
	}

	if rr.atRoundStart() {
		t.Fatal("round started before cursor wrapped")
	}

	index, delay, ok := rr.next(2, 60*time.Second)

	if !ok || index != 0 || delay != 30*time.Second {
		t.Fatalf("next(2) = (%d, %s, %t), want (0, 30s, true)", index, delay, ok)
	}

	index, delay, ok = rr.next(0, 60*time.Second)

	if ok || index != 0 || delay != 60*time.Second {
		t.Fatalf("next(0) = (%d, %s, %t), want (0, 60s, false)", index, delay, ok)
	}

	if !rr.atRoundStart() {
		t.Fatal("zero targets did not reset round cursor")
	}
}

func TestRescheduledWait(t *testing.T) {
	tests := []struct {
		name      string
		remaining time.Duration
		elapsed   time.Duration
		slot      time.Duration
		want      time.Duration
	}{
		{name: "new slot passed", remaining: 50 * time.Second, elapsed: 10 * time.Second, slot: 5 * time.Second},
		{name: "new slot has time left", remaining: 3 * time.Second, elapsed: 500 * time.Millisecond, slot: 1250 * time.Millisecond, want: 750 * time.Millisecond},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := rescheduledWait(test.remaining, test.elapsed, test.slot); got != test.want {
				t.Fatalf("rescheduledWait() = %s, want %s", got, test.want)
			}
		})
	}
}

func TestSlotWaitSecondWakeCannotExtendTheDeadline(t *testing.T) {
	start := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	wait := newSlotWait(start, 10*time.Second)

	if got := wait.reschedule(start.Add(time.Second), 4*time.Second); got != 3*time.Second {
		t.Fatalf("first wake wait = %s, want 3s", got)
	}

	// The pace slowed down again before the cut timer fired.
	if got := wait.reschedule(start.Add(2*time.Second), 10*time.Second); got != 2*time.Second {
		t.Fatalf("second wake wait = %s, want 2s, the time left on the first wake's deadline", got)
	}
}

func testName(count int, interval time.Duration) string {
	return strconv.Itoa(count) + "-nodes-" + interval.String()
}
