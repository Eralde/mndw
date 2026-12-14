package schedule

import (
	"context"
	"sync"
	"testing"
	"time"
)

type recorder struct {
	runs   []time.Time
	missed []time.Time
}

func (r *recorder) options(schedule *Schedule, lastRun time.Time) Options {
	return Options{
		Clock:    &fakeClock{now: lastRun},
		Schedule: schedule,
		LastRun:  lastRun,
		Run:      func(slot time.Time) { r.runs = append(r.runs, slot) },
		Missed:   func(slot time.Time) { r.missed = append(r.missed, slot) },
	}
}

func sameTimes(got, want []time.Time) bool {
	if len(got) != len(want) {
		return false
	}

	for index := range got {
		if !got[index].Equal(want[index]) {
			return false
		}
	}

	return true
}

func times(t *testing.T, texts ...string) []time.Time {
	t.Helper()

	var parsed []time.Time

	for _, text := range texts {
		parsed = append(parsed, rfc(t, text))
	}

	return parsed
}

func TestTickRunsTheSlotOnceWhenItsMinuteComes(t *testing.T) {
	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-12T12:00:00Z")), rfc(t, "2026-12-12T03:30:10Z")))

	for _, now := range []string{
		"2026-12-13T03:29:59Z", "2026-12-13T03:30:00Z", "2026-12-13T03:31:00Z", "2026-12-13T03:30:30Z",
		"2026-12-13T12:00:00Z",
	} {
		scheduler.Tick(rfc(t, now))
	}

	if want := times(t, "2026-12-13T03:30:00Z"); !sameTimes(recorded.runs, want) || recorded.missed != nil {
		t.Fatalf("runs %v missed %v, want %v", recorded.runs, recorded.missed, want)
	}
}

func TestTickAfterAJumpForwardRunsTheLatestSlotOnce(t *testing.T) {
	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "0 * * * *", time.UTC, rfc(t, "2026-12-13T00:00:00Z")), rfc(t, "2026-12-13T01:00:05Z")))

	scheduler.Tick(rfc(t, "2026-12-13T05:30:00Z"))
	scheduler.Tick(rfc(t, "2026-12-13T05:31:00Z"))
	scheduler.Tick(rfc(t, "2026-12-13T06:00:00Z"))

	if want := times(t, "2026-12-13T05:00:00Z", "2026-12-13T06:00:00Z"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want %v", recorded.runs, want)
	}
}

func TestTickAfterAJumpBackDoesNotRepeatARun(t *testing.T) {
	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-12T12:00:00Z")), rfc(t, "2026-12-12T03:30:10Z")))

	for _, now := range []string{
		"2026-12-13T03:30:05Z", "2026-12-13T02:00:00Z", "2026-12-13T03:30:00Z", "2026-12-13T03:45:00Z",
		"2026-12-14T03:30:00Z",
	} {
		scheduler.Tick(rfc(t, now))
	}

	if want := times(t, "2026-12-13T03:30:00Z", "2026-12-14T03:30:00Z"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want %v", recorded.runs, want)
	}
}

func TestMissedSlotUnderTheLimitRunsOnce(t *testing.T) {
	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-10T00:00:00Z")), rfc(t, "2026-12-10T03:30:10Z")))

	scheduler.Tick(rfc(t, "2026-12-13T02:00:00Z"))
	scheduler.Tick(rfc(t, "2026-12-13T02:01:00Z"))

	// 12-12 03:30 is 22.5 hours old: it runs. 12-11 03:30 is older than a day: missed.
	if want := times(t, "2026-12-12T03:30:00Z"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want %v", recorded.runs, want)
	}

	if want := times(t, "2026-12-11T03:30:00Z"); !sameTimes(recorded.missed, want) {
		t.Fatalf("missed %v, want %v", recorded.missed, want)
	}
}

func TestMissedSlotOverTheLimitIsSkippedAndReportedOnce(t *testing.T) {
	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "30 3 * * 1", time.UTC, rfc(t, "2026-12-07T00:00:00Z")), rfc(t, "2026-12-07T03:30:10Z")))

	scheduler.Tick(rfc(t, "2026-12-17T12:00:00Z"))
	scheduler.Tick(rfc(t, "2026-12-17T12:01:00Z"))

	if recorded.runs != nil || !sameTimes(recorded.missed, times(t, "2026-12-14T03:30:00Z")) {
		t.Fatalf("runs %v missed %v", recorded.runs, recorded.missed)
	}
}

func TestSlotExactlyTheLimitOldIsMissed(t *testing.T) {
	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-10T00:00:00Z")), rfc(t, "2026-12-10T03:30:10Z")))

	// Now is a slot. The slot before it is exactly 24 h old, which is not "less
	// than 24 h": it is skipped and reported, not run.
	scheduler.Tick(rfc(t, "2026-12-13T03:30:00Z"))

	if want := times(t, "2026-12-13T03:30:00Z"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want %v", recorded.runs, want)
	}

	if want := times(t, "2026-12-12T03:30:00Z"); !sameTimes(recorded.missed, want) {
		t.Fatalf("missed %v, want %v", recorded.missed, want)
	}
}

func TestNothingRunsWhileTheClockIsBehindTheLastRun(t *testing.T) {
	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-12T12:00:00Z")), rfc(t, "2026-12-13T03:30:10Z")))

	// The router booted with an old date: 1970, then the day of the last run.
	scheduler.Tick(rfc(t, "1970-01-01T03:30:00Z"))
	scheduler.Tick(rfc(t, "2026-12-13T03:30:10Z"))

	if recorded.runs != nil || recorded.missed != nil {
		t.Fatalf("runs %v missed %v", recorded.runs, recorded.missed)
	}

	scheduler.Tick(rfc(t, "2026-12-14T03:30:00Z"))

	if want := times(t, "2026-12-14T03:30:00Z"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want %v", recorded.runs, want)
	}
}

func TestNoRecordedRunStartsFromTheFirstPlausibleTick(t *testing.T) {
	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-12T12:00:00Z")), time.Time{}))

	// The router boots with the date of 1970, then NTP sets 12:00 of a day whose
	// 03:30 slot is inside the 24 h window. Nothing is backfilled, nothing is
	// reported as missed; the first run is the slot after the first plausible tick.
	scheduler.Tick(rfc(t, "1970-01-01T00:01:00Z"))
	scheduler.Tick(rfc(t, "2026-12-13T12:00:00Z"))

	if recorded.runs != nil || recorded.missed != nil {
		t.Fatalf("runs %v missed %v", recorded.runs, recorded.missed)
	}

	scheduler.Tick(rfc(t, "2026-12-14T03:30:00Z"))

	if want := times(t, "2026-12-14T03:30:00Z"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want %v", recorded.runs, want)
	}
}

func TestTimesFromAnUnsetClockAreIgnored(t *testing.T) {
	for name, note := range map[string]func(*Scheduler, *fakeClock){
		"manual run": func(scheduler *Scheduler, _ *fakeClock) { scheduler.NoteRun(rfc(t, "1970-01-01T00:02:00Z")) },
		"new schedule": func(scheduler *Scheduler, clock *fakeClock) {
			clock.set(rfc(t, "1970-01-01T00:02:00Z"))
			scheduler.SetSchedule(mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-12T12:00:00Z")))
		},
	} {
		t.Run(name, func(t *testing.T) {
			var recorded recorder

			clock := &fakeClock{}
			options := recorded.options(nil, time.Time{})
			options.Clock = clock
			scheduler := New(options)

			note(scheduler, clock)

			scheduler.SetSchedule(mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-12T12:00:00Z")))
			scheduler.Tick(rfc(t, "2026-12-13T12:00:00Z"))

			if recorded.runs != nil || recorded.missed != nil {
				t.Fatalf("runs %v missed %v", recorded.runs, recorded.missed)
			}
		})
	}
}

func TestRestartAfterAScheduleChangeDoesNotRunEarlierSlots(t *testing.T) {
	var recorded recorder

	// The last run was at 03:30 under the old schedule. At 20:00 the owner saved
	// 12:00, and the plugin restarted at 01:00: the 12:00 slot of the day before
	// the save is not due.
	options := recorded.options(
		mustParse(t, "0 12 * * *", time.UTC, rfc(t, "2026-12-12T20:00:00Z")), rfc(t, "2026-12-12T03:30:05Z"))
	options.Saved = rfc(t, "2026-12-12T20:00:00Z")
	scheduler := New(options)

	scheduler.Tick(rfc(t, "2026-12-13T01:00:00Z"))

	if recorded.runs != nil || recorded.missed != nil {
		t.Fatalf("runs %v missed %v", recorded.runs, recorded.missed)
	}

	scheduler.Tick(rfc(t, "2026-12-13T12:00:00Z"))

	if want := times(t, "2026-12-13T12:00:00Z"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want %v", recorded.runs, want)
	}
}

func TestMissedReportAfterALongGapIsTheLatestOldSlot(t *testing.T) {
	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "0 * * * *", time.UTC, rfc(t, "2026-09-01T00:00:00Z")), rfc(t, "2026-09-01T03:00:05Z")))

	scheduler.Tick(rfc(t, "2026-12-10T12:30:00Z"))

	// 100 days off: one run for the slot of 12:00, and the latest slot older than
	// a day (the 12:00 of the day before) is the one reported.
	if want := times(t, "2026-12-10T12:00:00Z"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want %v", recorded.runs, want)
	}

	if want := times(t, "2026-12-09T12:00:00Z"); !sameTimes(recorded.missed, want) {
		t.Fatalf("missed %v, want %v", recorded.missed, want)
	}
}

func TestSlotInTheSecondAfterTheEdgeRunsAndTheOneBeforeIsMissed(t *testing.T) {
	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-10T00:00:00Z")), rfc(t, "2026-12-10T03:30:10Z")))

	// The edge is 12-12 03:29:59.5, half a second before the slot of 03:30: that
	// slot is under 24 h old and runs; the report is the slot of the day before.
	scheduler.Tick(rfc(t, "2026-12-13T03:29:59.5Z"))

	if want := times(t, "2026-12-12T03:30:00Z"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want %v", recorded.runs, want)
	}

	if want := times(t, "2026-12-11T03:30:00Z"); !sameTimes(recorded.missed, want) {
		t.Fatalf("missed %v, want %v", recorded.missed, want)
	}
}

func TestMissedReportAfterAFarJumpComesOnce(t *testing.T) {
	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "30 3 * * 1", time.UTC, rfc(t, "2026-12-07T00:00:00Z")), rfc(t, "2026-12-07T03:30:10Z")))

	scheduler.Tick(rfc(t, "2070-06-01T12:00:00Z"))
	scheduler.Tick(rfc(t, "2070-06-01T12:01:00Z"))

	if want := times(t, "2070-05-26T03:30:00Z"); recorded.runs != nil || !sameTimes(recorded.missed, want) {
		t.Fatalf("runs %v missed %v, want one missed %v", recorded.runs, recorded.missed, want)
	}
}

func TestDiskCheckRunsOutsideTheLock(t *testing.T) {
	var recorded recorder

	options := recorded.options(
		mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-12T12:00:00Z")), rfc(t, "2026-12-12T03:30:10Z"))

	var scheduler *Scheduler

	options.Ready = func() bool {
		// Would wait for the lock forever if the scheduler held it here.
		scheduler.NoteRun(rfc(t, "2026-12-12T04:00:00Z"))

		return true
	}
	scheduler = New(options)

	finished := make(chan struct{})

	go func() {
		scheduler.Tick(rfc(t, "2026-12-13T03:30:00Z"))
		close(finished)
	}()

	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("Tick is stuck: Ready ran under the scheduler's lock")
	}

	if len(recorded.runs) != 1 {
		t.Fatalf("runs %v", recorded.runs)
	}
}

func TestFirstRunWaitsForTheDiskForTheGraceMinutes(t *testing.T) {
	var recorded recorder

	options := recorded.options(
		mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-12T12:00:00Z")), rfc(t, "2026-12-12T03:30:10Z"))
	ready := false
	options.Ready = func() bool { return ready }
	scheduler := New(options)

	for range StartupGrace {
		scheduler.Tick(rfc(t, "2026-12-13T03:30:00Z"))
	}

	if recorded.runs != nil {
		t.Fatalf("ran without the disk: %v", recorded.runs)
	}

	scheduler.Tick(rfc(t, "2026-12-13T03:40:00Z"))

	if want := times(t, "2026-12-13T03:30:00Z"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want one run after the grace", recorded.runs)
	}

	// Once the first run is out the disk is no longer awaited.
	scheduler.Tick(rfc(t, "2026-12-14T03:30:00Z"))

	if len(recorded.runs) != 2 {
		t.Fatalf("runs %v", recorded.runs)
	}
}

func TestFirstRunGoesAtOnceWhenTheDiskIsThere(t *testing.T) {
	var recorded recorder

	options := recorded.options(
		mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-12T12:00:00Z")), rfc(t, "2026-12-12T03:30:10Z"))
	options.Ready = func() bool { return true }

	New(options).Tick(rfc(t, "2026-12-13T03:30:00Z"))

	if len(recorded.runs) != 1 {
		t.Fatalf("runs %v", recorded.runs)
	}
}

func TestNewScheduleLooksForwardOnly(t *testing.T) {
	var recorded recorder

	clock := &fakeClock{now: rfc(t, "2026-12-13T10:00:00Z")}
	options := recorded.options(
		mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-12T12:00:00Z")), rfc(t, "2026-12-13T03:30:10Z"))
	options.Clock = clock
	scheduler := New(options)

	scheduler.SetSchedule(mustParse(t, "0 9 * * *", time.UTC, clock.now))
	scheduler.Tick(clock.now)
	scheduler.Tick(rfc(t, "2026-12-14T09:00:00Z"))

	if want := times(t, "2026-12-14T09:00:00Z"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want %v", recorded.runs, want)
	}

	scheduler.SetSchedule(nil)
	scheduler.Tick(rfc(t, "2026-12-15T09:00:00Z"))

	if len(recorded.runs) != 1 {
		t.Fatalf("a switched-off schedule ran: %v", recorded.runs)
	}
}

func TestManualRunCoversTheSlotsBeforeIt(t *testing.T) {
	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "30 3 * * *", time.UTC, rfc(t, "2026-12-12T12:00:00Z")), rfc(t, "2026-12-12T03:30:10Z")))

	scheduler.NoteRun(rfc(t, "2026-12-13T03:45:00Z"))
	scheduler.Tick(rfc(t, "2026-12-13T04:00:00Z"))

	if recorded.runs != nil {
		t.Fatalf("runs %v", recorded.runs)
	}
}

func TestAutumnRepeatedHourRunsOnce(t *testing.T) {
	berlin := loadZone(t, "Europe/Berlin")

	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "30 2 * * *", berlin, rfc(t, "2027-10-30T12:00:00+02:00")), rfc(t, "2027-10-30T02:30:10+02:00")))

	scheduler.Tick(rfc(t, "2027-10-31T02:30:00+02:00"))
	scheduler.Tick(rfc(t, "2027-10-31T02:30:00+01:00"))
	scheduler.Tick(rfc(t, "2027-10-31T03:00:00+01:00"))

	if want := times(t, "2027-10-31T02:30:00+02:00"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want %v", recorded.runs, want)
	}
}

func TestSpringGapRunsOnceShifted(t *testing.T) {
	berlin := loadZone(t, "Europe/Berlin")

	var recorded recorder

	scheduler := New(recorded.options(
		mustParse(t, "30 2 * * *", berlin, rfc(t, "2027-03-27T12:00:00+01:00")), rfc(t, "2027-03-27T02:30:10+01:00")))

	scheduler.Tick(rfc(t, "2027-03-28T01:59:00+01:00"))
	scheduler.Tick(rfc(t, "2027-03-28T03:30:00+02:00"))
	scheduler.Tick(rfc(t, "2027-03-28T03:31:00+02:00"))

	if want := times(t, "2027-03-28T03:30:00+02:00"); !sameTimes(recorded.runs, want) {
		t.Fatalf("runs %v, want %v", recorded.runs, want)
	}
}

// fakeClock lets the test move the wall clock and see when the loop waits.
type fakeClock struct {
	mu      sync.Mutex
	now     time.Time
	waiting chan time.Duration
	fire    chan time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()

	defer c.mu.Unlock()

	return c.now
}

func (c *fakeClock) After(d time.Duration) <-chan time.Time {
	c.waiting <- d

	return c.fire
}

func (c *fakeClock) set(now time.Time) {
	c.mu.Lock()

	defer c.mu.Unlock()

	c.now = now
}

func TestLoopTicksAtOnceThenAfterEachMinuteBoundary(t *testing.T) {
	clock := &fakeClock{
		now:     rfc(t, "2026-12-13T03:00:20Z"),
		waiting: make(chan time.Duration),
		fire:    make(chan time.Time),
	}
	ran := make(chan time.Time, 4)
	scheduler := New(Options{
		Clock:    clock,
		Schedule: mustParse(t, "0 * * * *", time.UTC, clock.now),
		LastRun:  rfc(t, "2026-12-13T02:00:10Z"),
		Run:      func(slot time.Time) { ran <- slot },
	})

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})

	go func() {
		scheduler.Loop(ctx)
		close(done)
	}()

	// The slot of 03:00 is due when the loop starts: it runs before the loop
	// waits for the first time.
	if slot := <-ran; !slot.Equal(rfc(t, "2026-12-13T03:00:00Z")) {
		t.Fatalf("ran %s", slot)
	}

	if wait := <-clock.waiting; wait != 40*time.Second+tickMargin {
		t.Fatalf("first wait %s", wait)
	}

	clock.set(rfc(t, "2026-12-13T04:00:00.2Z"))

	clock.fire <- clock.now

	if slot := <-ran; !slot.Equal(rfc(t, "2026-12-13T04:00:00Z")) {
		t.Fatalf("ran %s", slot)
	}

	<-clock.waiting
	cancel()
	<-done
}
