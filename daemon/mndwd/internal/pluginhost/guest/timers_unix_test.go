//go:build unix

package guest

import (
	"sync"
	"testing"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
	"mndwd/internal/pluginhost/testhost"
)

// A guest timer far enough out that it never fires while a test runs.
const farTimerMs = 10 * 60 * 1000

func timerSetResults(t *testing.T, harness *streamHarness, count int) []map[string]any {
	t.Helper()

	waitForGuestEventCount(t, harness.events, "timer.set", count, 2*time.Second)

	var results []map[string]any

	for _, event := range readGuestEvents(t, harness.events) {
		if eventString(event, "type") == "timer.set" {
			results = append(results, event)
		}
	}

	return results
}

func TestTimerSetAboveSixtyFourActiveTimersAnswersLimit(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startHostTimer": true, "hostTimerCount": maxTimers + 1, "hostTimerAfterMs": farTimerMs,
	}, nil)

	results := timerSetResults(t, harness, maxTimers+1)
	ok, limited := 0, 0

	for _, result := range results {
		switch {
		case eventString(result, "frameType") == "ok":
			ok++
		case eventString(result, "code") == "limit" && eventInt(result, "timerId") == maxTimers+1:
			limited++
		default:
			t.Fatalf("timer.set result = %#v, want ok for the first %d timers and limit for the next", result, maxTimers)
		}
	}

	if ok != maxTimers || limited != 1 {
		t.Fatalf("timer.set answers: %d ok and %d limit, want %d and 1", ok, limited, maxTimers)
	}
}

// A fired one-shot frees its slot: 65 one-shots, each set when the last has fired, all answer ok.
func TestFiredOneShotFreesItsSlotUnderTheCap(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startHostTimer": true, "hostTimerChain": maxTimers + 1, "cancelHostTimerAfter": 1000,
	}, nil)

	for _, result := range timerSetResults(t, harness, maxTimers+1) {
		if eventString(result, "frameType") != "ok" {
			t.Fatalf("timer.set = %#v, want ok: a fired one-shot must free its slot", result)
		}
	}

	waitForGuestEventCount(t, harness.events, "timer.fired", maxTimers+1, 2*time.Second)
}

// A canceled timer frees its slot: with 64 active timers, cancel one, and the next timer.set answers ok.
func TestCanceledTimerFreesItsSlotUnderTheCap(t *testing.T) {
	harness := startStreamHarness(t, map[string]any{
		"startHostTimer": true, "hostTimerCount": maxTimers, "hostTimerAfterMs": farTimerMs, "replaceFirstHostTimer": true,
	}, nil)

	results := timerSetResults(t, harness, maxTimers+1)

	for _, result := range results {
		if eventString(result, "frameType") != "ok" {
			t.Fatalf("timer.set = %#v, want ok: a canceled timer must free its slot", result)
		}
	}

	waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "timer.cancelled" && eventInt(event, "timerId") == 1
	}, time.Second)

	if last := results[len(results)-1]; eventInt(last, "timerId") != maxTimers+1 {
		t.Fatalf("last timer.set = %#v, want the timer set after the cancel", last)
	}
}

func TestTimerSetRefusesARepeatPeriodBelowOneHundredMilliseconds(t *testing.T) {
	tests := []struct {
		everyMs   int64
		frameType string
		code      string
	}{
		{everyMs: 99, frameType: "err", code: "bad_request"},
		{everyMs: 100, frameType: "ok"},
		{everyMs: 0, frameType: "ok"},
	}

	for _, test := range tests {
		harness := startStreamHarness(t, map[string]any{
			"startHostTimer": true, "hostTimerAfterMs": farTimerMs, "hostTimerEveryMs": test.everyMs,
		}, nil)
		result := timerSetResults(t, harness, 1)[0]

		if eventString(result, "frameType") != test.frameType || eventString(result, "code") != test.code {
			t.Errorf("timer.set everyMs %d = %#v, want %s %s", test.everyMs, result, test.frameType, test.code)
		}

		harness.stop()
	}
}

// timerHandledGuest reports each timer event once the adapter has handled it.
type timerHandledGuest struct {
	*Guest
	handled chan core.Event
}

func (guest *timerHandledGuest) Event(event core.Event) {
	guest.Guest.Event(event)

	if event.Kind == core.EventTimer {
		guest.handled <- event
	}
}

// A repeating timer keeps at most one firing queued: while a firing waits in the control lane, not yet taken for
// writing, the next ones are dropped. With the first firing held in its write, the second waits in the lane and the
// third to fifth are dropped; once the writer takes the second, the next firing queues again.
func TestRepeatingTimerKeepsOneFiringQueuedBehindAFiringBeingWritten(t *testing.T) {
	clock := testhost.NewClock()
	handled := make(chan core.Event, 16)
	harness := startStreamHarnessWrapped(t, map[string]any{
		"startHostTimer": true, "hostTimerAfterMs": 100, "hostTimerEveryMs": 100, "cancelHostTimerAfter": 1000,
	}, nil, Config{}, clock, func(guest *Guest) core.Guest {
		return &timerHandledGuest{Guest: guest, handled: handled}
	})

	if result := timerSetResults(t, harness, 1)[0]; eventString(result, "frameType") != "ok" {
		t.Fatalf("timer.set = %#v, want ok", result)
	}

	enteredWrite := make(chan struct{})
	releaseWrite := make(chan struct{})
	var enteredOnce, releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseWrite) }) }

	t.Cleanup(release)

	harness.guest.writer.options.beforeWrite = func(value frame.Frame) {
		if messageType(value) != "timer" {
			return
		}

		enteredOnce.Do(func() {
			close(enteredWrite)
			<-releaseWrite
		})
	}

	step := func() {
		t.Helper()

		if err := clock.Step(100 * time.Millisecond); err != nil {
			t.Fatal(err)
		}

		select {
		case <-handled:
		case <-time.After(2 * time.Second):
			t.Fatal("the adapter did not handle the timer event of a clock step")
		}
	}

	step()

	select {
	case <-enteredWrite:
	case <-time.After(2 * time.Second):
		t.Fatal("the first firing did not reach the writer")
	}

	for range 4 {
		step()
	}

	release()
	waitForGuestEventCount(t, harness.events, "timer.fired", 2, 2*time.Second)

	if got := countGuestEventsFor(t, harness.events, "timer.fired", 100*time.Millisecond); got != 2 {
		t.Fatalf("firings written for five steps while the first was being written = %d, want 2", got)
	}

	step()
	waitForGuestEventCount(t, harness.events, "timer.fired", 3, 2*time.Second)

	var at []int64

	for _, event := range readGuestEvents(t, harness.events) {
		if eventString(event, "type") == "timer.fired" {
			at = append(at, eventInt(event, "atMs"))
		}
	}

	if len(at) != 3 || at[0] != 100 || at[1] != 200 || at[2] != 600 {
		t.Fatalf("firings at %v ms, want [100 200 600]: the dropped ones are neither queued nor counted", at)
	}
}

// A guest that waits for each firing before the clock moves on gets every firing: a firing the guest has received
// never holds back the next one. 50 rounds of step, wait for firing k.
func TestRepeatingTimerDeliversEveryFiringTheGuestWaitsFor(t *testing.T) {
	const rounds = 50

	clock := testhost.NewClock()
	harness := startStreamHarnessWrapped(t, map[string]any{
		"startHostTimer": true, "hostTimerAfterMs": 100, "hostTimerEveryMs": 100, "cancelHostTimerAfter": rounds + 1,
	}, nil, Config{}, clock, nil)

	if result := timerSetResults(t, harness, 1)[0]; eventString(result, "frameType") != "ok" {
		t.Fatalf("timer.set = %#v, want ok", result)
	}

	for round := 1; round <= rounds; round++ {
		if err := clock.Step(100 * time.Millisecond); err != nil {
			t.Fatal(err)
		}

		waitForGuestEventCount(t, harness.events, "timer.fired", round, 2*time.Second)
	}
}

// A firing the event loop has taken before a timer.cancel arrives reaches the guest before that call's ok: once the
// guest has the ok, no firing of that timer follows. The hooks hold the cancel on arrival and the second firing
// between being taken and being queued, then let the cancel go first.
func TestFiringTakenBeforeCancelArrivesBeforeTheCancelOk(t *testing.T) {
	clock := testhost.NewClock()
	handled := make(chan core.Event, 16)
	cancelArrived := make(chan struct{})
	releaseCancel := make(chan struct{})
	inGap := make(chan struct{})
	releaseGap := make(chan struct{})
	gapCalls := 0

	testTimerCancelEntry = func() {
		close(cancelArrived)
		<-releaseCancel
	}
	testTimerEventGap = func() {
		gapCalls++

		if gapCalls != 2 {
			return
		}

		close(inGap)

		select {
		case <-releaseGap:
		case <-time.After(time.Second):
		}
	}

	t.Cleanup(func() {
		testTimerCancelEntry = nil
		testTimerEventGap = nil
	})

	harness := startStreamHarnessWrapped(t, map[string]any{
		"startHostTimer": true, "hostTimerAfterMs": 100, "hostTimerEveryMs": 100, "cancelHostTimerAfter": 1,
	}, nil, Config{}, clock, func(guest *Guest) core.Guest {
		return &timerHandledGuest{Guest: guest, handled: handled}
	})

	if result := timerSetResults(t, harness, 1)[0]; eventString(result, "frameType") != "ok" {
		t.Fatalf("timer.set = %#v, want ok", result)
	}

	if err := clock.Step(100 * time.Millisecond); err != nil {
		t.Fatal(err)
	}

	<-handled
	waitForGuestEventCount(t, harness.events, "timer.fired", 1, 2*time.Second)

	select {
	case <-cancelArrived:
	case <-time.After(2 * time.Second):
		t.Fatal("the guest's timer.cancel did not arrive")
	}

	waitForNoQueuedFiring(t, harness.guest)

	go func() { _ = clock.Step(100 * time.Millisecond) }()

	select {
	case <-inGap:
	case <-time.After(2 * time.Second):
		t.Fatal("the second firing did not reach the hook")
	}

	close(releaseCancel)
	time.Sleep(300 * time.Millisecond)
	close(releaseGap)
	time.Sleep(300 * time.Millisecond)

	var order []string

	for _, event := range readGuestEvents(t, harness.events) {
		switch kind := eventString(event, "type"); kind {
		case "timer.fired", "timer.cancelled":
			order = append(order, kind)
		}
	}

	if len(order) == 0 || order[len(order)-1] != "timer.cancelled" {
		t.Fatalf("guest saw %v: a firing arrived after timer.cancel's ok", order)
	}
}

// waitForNoQueuedFiring waits until every repeating timer's last firing has been written.
func waitForNoQueuedFiring(t *testing.T, guest *Guest) {
	t.Helper()

	deadline := time.Now().Add(2 * time.Second)

	for {
		guest.timerMu.Lock()

		queued := false

		for _, timer := range guest.timers {
			queued = queued || timer.queued.Load()
		}

		guest.timerMu.Unlock()

		if !queued {
			return
		}

		if time.Now().After(deadline) {
			t.Fatal("a firing stayed queued")
		}

		time.Sleep(time.Millisecond)
	}
}
