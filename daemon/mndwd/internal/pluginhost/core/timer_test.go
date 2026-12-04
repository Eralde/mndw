package core

import (
	"net/http"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndwd/internal/pluginhost/testhost"
)

func TestTimersAndStaleHandles(t *testing.T) {
	type timerIDs struct {
		once      Handle
		repeating Handle
	}

	idsReady := make(chan timerIDs, 1)
	onceEvent := make(chan Event, 2)
	repeatingEvents := make(chan Event, 8)
	cancelResult := make(chan bool, 1)
	staleOperations := make(chan []bool, 1)
	postLoadRoute := make(chan bool, 1)
	var ids timerIDs
	var repeatCount int
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		if err := host.Route(http.MethodGet, "/check", 1, RouteOptions{}); err != nil {
			return err
		}

		ids.once = host.StartTimer(10*time.Millisecond, 0)
		ids.repeating = host.StartTimer(10*time.Millisecond, 10*time.Millisecond)
		staleOperations <- []bool{
			host.Receive(9999),
			host.Send(9999, websocket.MessageText, []byte("x")),
			host.CloseSocket(9999, 1000, "stale"),
			host.ReadLine(9999),
			host.Kill(9999),
			host.Wait(9999),
			host.CancelTimer(9999),
		}
		idsReady <- ids

		return nil
	}
	guest.request = func(_ int, handle Handle) {
		postLoadRoute <- guest.host.Route(http.MethodGet, "/late", 2, RouteOptions{}) == nil

		guest.host.Respond(handle, Response{Status: http.StatusOK})
	}
	guest.event = func(event Event) {
		switch event.Handle {
		case ids.once:
			onceEvent <- event

			if guest.host.CancelTimer(event.Handle) {
				t.Error("one-shot timer remained active after firing")
			}
		case ids.repeating:
			repeatCount++
			repeatingEvents <- event

			if repeatCount == 2 {
				cancelResult <- guest.host.CancelTimer(event.Handle)
			}
		}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	loadedIDs := <-idsReady

	for _, operation := range <-staleOperations {
		if operation {
			t.Fatal("operation on an unknown handle returned true")
		}
	}

	if loadedIDs.once == 0 || loadedIDs.repeating == 0 || loadedIDs.once == loadedIDs.repeating {
		t.Fatalf("timer handles = %#v", loadedIDs)
	}

	if event := receiveEvent(t, onceEvent); event.Kind != EventTimer || event.Handle != loadedIDs.once {
		t.Fatalf("one-shot event = %#v", event)
	}

	if event := receiveEvent(t, repeatingEvents); event.Handle != loadedIDs.repeating {
		t.Fatalf("first repeating event = %#v", event)
	}

	if event := receiveEvent(t, repeatingEvents); event.Handle != loadedIDs.repeating {
		t.Fatalf("second repeating event = %#v", event)
	}

	if !<-cancelResult {
		t.Fatal("CancelTimer on a live repeating timer returned false")
	}

	response, err := client.Get("http://unix/check")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if <-postLoadRoute {
		t.Fatal("Route accepted registration after Load")
	}

	select {
	case event := <-onceEvent:
		t.Fatalf("one-shot timer fired twice: %#v", event)
	case event := <-repeatingEvents:
		t.Fatalf("canceled timer delivered a queued event: %#v", event)
	case <-time.After(35 * time.Millisecond):
	}
}

func TestCancelTimerDropsEventWaitingForLoop(t *testing.T) {
	firstEvent := make(chan Event, 1)
	cancelResult := make(chan bool, 1)
	extraEvent := make(chan Event, 1)
	var timerHandle Handle
	callbacks := 0
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		timerHandle = host.StartTimer(0, 5*time.Millisecond)

		if timerHandle == 0 {
			t.Error("StartTimer returned zero for a live host")
		}

		return nil
	}
	guest.event = func(event Event) {
		if event.Kind != EventTimer || event.Handle != timerHandle {
			return
		}

		callbacks++

		if callbacks == 1 {
			firstEvent <- event
			timer := time.NewTimer(30 * time.Millisecond)

			<-timer.C

			cancelResult <- guest.host.CancelTimer(timerHandle)

			return
		}

		extraEvent <- event
	}
	_, stop := startTestHost(t, Config{}, guest)

	defer stop()

	if event := receiveEvent(t, firstEvent); event.Handle != timerHandle {
		t.Fatalf("first timer event = %#v", event)
	}

	if !<-cancelResult {
		t.Fatal("CancelTimer from a blocked callback returned false")
	}

	select {
	case event := <-extraEvent:
		t.Fatalf("queued tick arrived after cancellation: %#v", event)
	case <-time.After(35 * time.Millisecond):
	}
}

func TestStepRightAfterStartTimerFires(t *testing.T) {
	clock := testhost.NewClock()
	host := newFakeClockTimerHost(t, clock)
	handle := host.StartTimer(time.Second, 0)

	if handle == 0 {
		t.Fatal("StartTimer returned zero for a live host")
	}

	if err := clock.Step(time.Second); err != nil {
		t.Fatalf("Step: %v", err)
	}

	event := receiveInternalTimer(t, host.events)

	if event.kind != internalTimer || event.handle != handle || !event.at.Equal(time.Unix(1, 0).UTC()) {
		t.Fatalf("timer event = %#v, want handle %d at 1 s fake time", event, handle)
	}

	if !host.consumeTimerEvent(handle) {
		t.Fatal("one-shot timer stopped being active before its event was consumed")
	}
}

func TestRepeatingTimerFiresOnEachStep(t *testing.T) {
	clock := testhost.NewClock()
	host := newFakeClockTimerHost(t, clock)
	handle := host.StartTimer(time.Second, time.Second)

	if handle == 0 {
		t.Fatal("StartTimer returned zero for a live host")
	}

	for tick := int64(1); tick <= 3; tick++ {
		if err := clock.Step(time.Second); err != nil {
			t.Fatalf("Step %d: %v", tick, err)
		}

		event := receiveInternalTimer(t, host.events)

		if event.kind != internalTimer || event.handle != handle || !event.at.Equal(time.Unix(tick, 0).UTC()) {
			t.Fatalf("tick %d = %#v, want handle %d at %d s fake time", tick, event, handle, tick)
		}
	}

	if !host.CancelTimer(handle) {
		t.Fatal("CancelTimer refused the live repeating timer")
	}
}

func newFakeClockTimerHost(t *testing.T, clock *testhost.Clock) *Host {
	t.Helper()

	host := newCaptureHost(Config{Clock: clock})
	host.events = make(chan internalEvent, 4)
	host.timers = make(map[Handle]*managedTimer)

	t.Cleanup(host.stopTimers)

	return host
}

func receiveInternalTimer(t *testing.T, events <-chan internalEvent) internalEvent {
	t.Helper()

	select {
	case event := <-events:
		return event
	case <-time.After(30 * time.Millisecond):
		t.Fatal("timer event did not arrive within the fake-clock deadline")

		return internalEvent{}
	}
}

func receiveEvent(t *testing.T, events <-chan Event) Event {
	t.Helper()

	select {
	case event := <-events:
		return event
	case <-time.After(time.Second):
		t.Fatal("timer event did not arrive")

		return Event{}
	}
}
