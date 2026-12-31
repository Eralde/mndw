package persistent

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"mndw.local/eventsock"
	"mndw.local/rcisock"
)

const eventTestMAC = "aa:bb:cc:dd:ee:01"

type trackerEventStep struct {
	after time.Duration
	topic string
	cid   string
}

func TestTrackerEventSequencesResumeReturnedExtenders(t *testing.T) {
	for _, test := range []struct {
		name  string
		steps []trackerEventStep
	}{
		{
			name: "restart from page",
			steps: []trackerEventStep{
				{topic: "mws.session_down"},
				{after: 10 * time.Second, topic: "mws.extender_disconnected"},
				{after: 50 * time.Second, topic: "mws.extender_connected"},
				{after: 55 * time.Second, topic: "mws.session_up"},
			},
		},
		{
			name: "reboot elsewhere, Wi-Fi, back after 50 seconds",
			steps: []trackerEventStep{
				{topic: "mws.extender_disconnected", cid: "missing"},
				{after: 50 * time.Second, topic: "mws.extender_connected", cid: "missing"},
			},
		},
		{
			name: "reboot elsewhere, cable, back after 90 seconds",
			steps: []trackerEventStep{
				{topic: "mws.extender_disconnected"},
				{after: 90 * time.Second, topic: "mws.extender_connected"},
			},
		},
		{
			name: "power off for five minutes",
			steps: []trackerEventStep{
				{topic: "mws.extender_disconnected"},
				{after: 5 * time.Minute},
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
			store := newTestStore(func() time.Time { return now })

			if err := store.updateTargets([]Target{{Identity: "cid-1", MAC: eventTestMAC}}); err != nil {
				t.Fatal(err)
			}

			for _, step := range test.steps {
				now = now.Add(step.after)

				if step.topic == "" {
					continue
				}

				applyMwsEvent(store, trackerEvent(step.topic, step.cid))
			}

			if store.paused("cid-1") {
				t.Fatal("returned extender remained paused")
			}
		})
	}
}

func TestRunTargetsEveryRoundWithoutEventsOrWithUnstableStream(t *testing.T) {
	for _, test := range []struct {
		name   string
		runner eventStreamRunner
	}{
		{name: "no stream"},
		{
			name: "refused topic",
			runner: func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
				callbacks.onState(false)
				<-ctx.Done()
			},
		},
		{
			name: "stream up, idle",
			runner: func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
				callbacks.onState(true)
				callbacks.onResync()
				<-ctx.Done()
			},
		},
		{
			name: "stream drops every three seconds",
			runner: func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
				for range 8 {
					callbacks.onState(true)
					callbacks.onResync()

					select {
					case <-ctx.Done():
						return
					case <-time.After(3 * time.Second):
					}

					callbacks.onState(false)
				}

				<-ctx.Done()
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				targets := []rcisock.Target{{Identity: "cid-1", MAC: eventTestMAC}}
				_, _, events, cancel, done := startLoopTestWithEvents(t, 10*time.Second, targets, nil, test.runner, nil)

				defer stopLoopTest(t, cancel, done)

				synctest.Wait()
				time.Sleep(20*time.Second + time.Nanosecond)
				synctest.Wait()

				assertTargetOffsets(t, events, []time.Duration{0, 10 * time.Second, 20 * time.Second})
			})
		})
	}
}

func TestTargetPauseExpiresFromFirstDownAndSessionUpResetsBackoff(t *testing.T) {
	now := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)
	store := newTestStore(func() time.Time { return now })
	target := Target{Identity: "cid-1", MAC: eventTestMAC}

	if err := store.updateTargets([]Target{target}); err != nil {
		t.Fatal(err)
	}

	store.applyResult(target, rcisock.ResponseFrame{}, &rcisock.RemoteError{Code: "no-session-for-target"})
	applyMwsEvent(store, mwsEvent("mws.session_down", `{"cid":"cid-1"}`))

	now = now.Add(4 * time.Minute)

	applyMwsEvent(store, mwsEvent("mws.extender_disconnected", `{"cid":"cid-1"}`))

	now = now.Add(time.Minute)

	if store.paused(target.Identity) {
		t.Fatal("duplicate down event extended the pause beyond five minutes")
	}

	applyMwsEvent(store, mwsEvent("mws.session_down", `{"cid":"cid-1"}`))

	now = now.Add(time.Second)

	if effect := applyMwsEvent(store, mwsEvent("mws.session_up", `{"cid":"cid-1"}`)); len(effect.identities) != 1 {
		t.Fatal("session_up did not request a loop wake")
	}

	if got := store.identities(); len(got) != 1 {
		t.Fatalf("session-up retry targets = %#v, want immediate retry", got)
	}

	store.applyResult(target, rcisock.ResponseFrame{}, &rcisock.RemoteError{Code: "no-session-for-target"})

	now = now.Add(4 * time.Second)

	if err := store.updateTargets([]Target{target}); err != nil {
		t.Fatal(err)
	}

	if got := store.identities(); len(got) != 0 {
		t.Fatalf("retry became available before reset five-second backoff: %#v", got)
	}

	now = now.Add(time.Second)

	if err := store.updateTargets([]Target{target}); err != nil {
		t.Fatal(err)
	}

	if got := store.identities(); len(got) != 1 {
		t.Fatalf("retry was not available at reset five-second backoff: %#v", got)
	}
}

func TestRunResumeAndResyncWakeIdleLoop(t *testing.T) {
	for _, test := range []struct {
		name string
		wake func(eventStreamCallbacks)
	}{
		{
			name: "session up",
			wake: func(callbacks eventStreamCallbacks) {
				callbacks.onEvent(mwsEvent("mws.session_up", `{"cid":"cid-1"}`))
			},
		},
		{name: "resync", wake: func(callbacks eventStreamCallbacks) { callbacks.onResync() }},
	} {
		t.Run(test.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				down := make(chan struct{})
				up := make(chan struct{})
				runner := func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
					callbacks.onState(true)
					callbacks.onResync()
					<-down
					callbacks.onEvent(mwsEvent("mws.session_down", `{"cid":"cid-1"}`))
					<-up
					test.wake(callbacks)
					<-ctx.Done()
				}
				targets := []rcisock.Target{{Identity: "cid-1", MAC: eventTestMAC}}
				client, _, events, cancel, done := startLoopTestWithEvents(t, time.Minute, targets, nil, runner, nil)

				defer stopLoopTest(t, cancel, done)

				synctest.Wait()

				down <- struct{}{}

				synctest.Wait()

				up <- struct{}{}

				synctest.Wait()

				if client.store.paused("cid-1") {
					t.Fatal("resume signal left target paused")
				}

				assertLoopProbes(t, events, []string{"cid-1", "cid-1"}, []time.Duration{0, 0})
				assertTargetOffsets(t, events, []time.Duration{0})
			})
		})
	}
}

func TestRunReturnedLastTargetAtOnce(t *testing.T) {
	for _, test := range []struct {
		name     string
		interval time.Duration
	}{
		{name: "idle page", interval: time.Minute},
		{name: "open page", interval: 30 * time.Second},
	} {
		t.Run(test.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				down := make(chan struct{})
				up := make(chan struct{})
				runner := func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
					callbacks.onState(true)
					callbacks.onResync()
					<-down
					callbacks.onEvent(mwsEvent("mws.session_down", `{"cid":"cid-3"}`))
					<-up
					callbacks.onEvent(mwsEvent("mws.session_up", `{"cid":"cid-3"}`))
					<-ctx.Done()
				}
				_, _, events, cancel, done := startLoopTestWithEvents(t, test.interval, threeEventTargets(), nil, runner, nil)

				defer stopLoopTest(t, cancel, done)

				synctest.Wait()
				time.Sleep(time.Second)

				down <- struct{}{}

				synctest.Wait()
				time.Sleep(test.interval)

				up <- struct{}{}

				synctest.Wait()

				if !hasLoopProbe(events, "cid-3", test.interval+time.Second) {
					t.Fatalf("last target was not probed immediately after return: %#v", loopProbes(events))
				}
			})
		})
	}
}

func TestRunAddedTargetIsAskedAfterTargetsRefresh(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		add := make(chan struct{})
		var targetsMu sync.Mutex
		targets := threeEventTargets()[:2]
		provider := func() []rcisock.Target {
			targetsMu.Lock()

			defer targetsMu.Unlock()

			return append([]rcisock.Target(nil), targets...)
		}
		runner := func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
			callbacks.onState(true)
			callbacks.onResync()
			<-add
			callbacks.onEvent(mwsTestEvent("mws.extender_added"))
			<-ctx.Done()
		}
		_, _, events, cancel, done := startLoopTestWithTargetProvider(t, time.Minute, provider, nil, runner, nil)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()
		time.Sleep(time.Second)
		targetsMu.Lock()

		targets = threeEventTargets()

		targetsMu.Unlock()

		add <- struct{}{}

		synctest.Wait()

		if !hasLoopProbe(events, "cid-3", time.Second) {
			t.Fatalf("new target was not probed after target refresh: %#v", loopProbes(events))
		}

		assertTargetOffsets(t, events, []time.Duration{0, time.Second})
	})
}

func TestRunFlappingNodeLeavesOtherRoundTurnsInPlace(t *testing.T) {
	run := func(withFlapping bool) []loopTestEvent {
		var probes []loopTestEvent

		synctest.Test(t, func(t *testing.T) {
			steps := make(chan string)
			runner := eventStreamRunner(nil)

			if withFlapping {
				runner = func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
					callbacks.onState(true)
					callbacks.onResync()

					for {
						select {
						case topic := <-steps:
							callbacks.onEvent(mwsEvent(topic, `{"cid":"cid-1"}`))
						case <-ctx.Done():
							return
						}
					}
				}
			}

			_, _, events, cancel, done := startLoopTestWithEvents(t, time.Minute, threeEventTargets(), nil, runner, nil)

			defer stopLoopTest(t, cancel, done)

			synctest.Wait()

			if withFlapping {
				time.Sleep(time.Second)

				for range 24 {
					steps <- "mws.session_down"

					synctest.Wait()
					time.Sleep(2500 * time.Millisecond)

					steps <- "mws.session_up"

					synctest.Wait()
					time.Sleep(2500 * time.Millisecond)
				}
			} else {
				time.Sleep(121 * time.Second)
				synctest.Wait()
			}

			probes = loopProbes(events)
		})

		return probes
	}

	baseline := run(false)
	flapping := run(true)
	wantOthers := []loopTestEvent{
		{target: "cid-2", at: 20 * time.Second},
		{target: "cid-3", at: 40 * time.Second},
		{target: "cid-2", at: 80 * time.Second},
		{target: "cid-3", at: 100 * time.Second},
	}

	if got := probesForOthers(baseline); !sameLoopProbes(got, wantOthers) {
		t.Fatalf("baseline probes for other targets = %#v, want %#v", got, wantOthers)
	}

	if got := probesForOthers(flapping); !sameLoopProbes(got, wantOthers) {
		t.Fatalf("flapping changed other target turns: got %#v, want %#v", got, wantOthers)
	}

	wantFlapper := []time.Duration{0}

	for index := range 24 {
		if index == 12 {
			wantFlapper = append(wantFlapper, 60*time.Second)
		}

		wantFlapper = append(wantFlapper, 3500*time.Millisecond+time.Duration(index)*5*time.Second)
	}

	wantFlapper = append(wantFlapper, 120*time.Second)

	if got := probeTimesFor(flapping, "cid-1"); !sameDurations(got, wantFlapper) {
		t.Fatalf("flapping target probes = %#v, want event probes at five-second spacing plus regular turns %#v", got, wantFlapper)
	}

}

func TestRunResyncStartsAllReturnedTargetsTogether(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		down := make(chan string)
		resync := make(chan struct{})
		runner := func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
			callbacks.onState(true)
			callbacks.onResync()

			for range 3 {
				cid := <-down

				callbacks.onEvent(mwsEvent("mws.session_down", `{"cid":"`+cid+`"}`))
			}

			<-resync
			callbacks.onResync()
			<-ctx.Done()
		}
		_, _, events, cancel, done := startLoopTestWithEvents(t, time.Minute, threeEventTargets(), nil, runner, nil)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()
		time.Sleep(time.Second)

		for _, identity := range []string{"cid-1", "cid-2", "cid-3"} {
			down <- identity

			synctest.Wait()
		}

		resync <- struct{}{}

		synctest.Wait()

		for _, identity := range []string{"cid-1", "cid-2", "cid-3"} {
			if !hasLoopProbe(events, identity, time.Second) {
				t.Fatalf("resync did not start %s immediately: %#v", identity, loopProbes(events))
			}
		}
	})
}

func TestRunRapidReturnsAreRateLimitedAndLastReturnIsKept(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		steps := make(chan string)
		runner := func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
			callbacks.onState(true)
			callbacks.onResync()

			for {
				select {
				case topic := <-steps:
					callbacks.onEvent(mwsEvent(topic, `{"cid":"cid-1"}`))
				case <-ctx.Done():
					return
				}
			}
		}
		targets := []rcisock.Target{{Identity: "cid-1", MAC: eventTestMAC}}
		_, _, events, cancel, done := startLoopTestWithEvents(t, time.Minute, targets, nil, runner, nil)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()
		time.Sleep(500 * time.Millisecond)

		steps <- "mws.session_down"

		synctest.Wait()
		time.Sleep(500 * time.Millisecond)

		steps <- "mws.session_up"

		synctest.Wait()

		for range 19 {
			time.Sleep(500 * time.Millisecond)

			steps <- "mws.session_down"

			synctest.Wait()
			time.Sleep(500 * time.Millisecond)

			steps <- "mws.session_up"

			synctest.Wait()
		}

		time.Sleep(time.Second + time.Nanosecond)
		synctest.Wait()
		assertLoopProbes(
			t,
			events,
			[]string{"cid-1", "cid-1", "cid-1", "cid-1", "cid-1", "cid-1"},
			[]time.Duration{0, time.Second, 6 * time.Second, 11 * time.Second, 16 * time.Second, 21 * time.Second},
		)
	})
}

func TestRunStreamStopEndsPausesWithoutStartingExtraRound(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		down := make(chan struct{})
		stop := make(chan struct{})
		runner := func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
			callbacks.onState(true)
			callbacks.onResync()
			<-down
			callbacks.onEvent(mwsEvent("mws.session_down", `{"cid":"cid-1"}`))
			<-stop
			callbacks.onState(false)
			<-ctx.Done()
		}
		targets := []rcisock.Target{{Identity: "cid-1", MAC: eventTestMAC}}
		client, _, events, cancel, done := startLoopTestWithEvents(t, time.Minute, targets, nil, runner, nil)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()

		down <- struct{}{}

		synctest.Wait()
		time.Sleep(20 * time.Second)

		stop <- struct{}{}

		synctest.Wait()

		if client.store.paused("cid-1") {
			t.Fatal("stopped event stream left target paused")
		}

		assertTargetOffsets(t, events, []time.Duration{0})
		time.Sleep(40 * time.Second)
		synctest.Wait()
		assertTargetOffsets(t, events, []time.Duration{0, time.Minute})
	})
}

func TestRunPauseLeavesRequestInFlightAndIgnoresItsAnswer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		down := make(chan struct{})
		requestStarted := make(chan struct{})
		releaseRequest := make(chan struct{})
		var releaseOnce sync.Once
		release := func() {
			releaseOnce.Do(func() { close(releaseRequest) })
		}
		requestCtx := make(chan context.Context, 1)
		telemetryDone := make(chan [2]error, 1)
		runner := func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
			callbacks.onState(true)
			callbacks.onResync()
			<-down
			callbacks.onEvent(mwsEvent("mws.session_down", `{"cid":"cid-1"}`))
			<-ctx.Done()
		}
		telemetry := func(ctx context.Context, _ Target, requester Requester) error {
			requestCtx <- ctx
			_, first := requester.Do(ctx, Request{Method: "GET", Path: "rci/show/slow"})
			_, second := requester.Do(ctx, Request{Method: "GET", Path: "rci/show/after-pause"})
			telemetryDone <- [2]error{first, second}

			return first
		}
		respond := func(frame rcisock.RequestFrame) (rcisock.ResponseFrame, bool) {
			if frame.Path == "rci/show/slow" {
				close(requestStarted)
				<-releaseRequest

				return rcisock.ResponseFrame{Status: 200}, true
			}

			return rcisock.ResponseFrame{}, false
		}
		targets := []rcisock.Target{{Identity: "cid-1", MAC: eventTestMAC}}
		client, _, events, cancel, done := startLoopTestWithEvents(t, 10*time.Second, targets, telemetry, runner, respond)

		defer func() {
			release()
			stopLoopTest(t, cancel, done)
		}()

		synctest.Wait()
		<-requestStarted

		ctx := <-requestCtx
		down <- struct{}{}

		synctest.Wait()

		select {
		case <-ctx.Done():
			t.Fatal("pause canceled a request that was already in flight")
		default:
		}

		release()
		synctest.Wait()

		result := <-telemetryDone

		if !errors.Is(result[0], errPollTargetPaused) || !errors.Is(result[1], errPollTargetPaused) {
			t.Fatalf("telemetry request errors after pause = %#v, want both paused", result)
		}

		if sessions := client.store.snapshot(); len(sessions) != 1 || sessions[0].Live {
			t.Fatalf("snapshot after late telemetry answer = %#v, want disconnected", sessions)
		}

		events.mu.Lock()

		powerReads := append([]time.Duration(nil), events.powers...)

		events.mu.Unlock()

		if len(powerReads) != 0 {
			t.Fatalf("power reads after pause = %#v, want none", powerReads)
		}
	})
}

func TestRunEventBurstCoalescesTargetRefreshes(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		burst := make(chan struct{})
		burstSent := make(chan struct{})
		flap := make(chan struct{})
		targetsStarted := make(chan struct{})
		releaseTargets := make(chan struct{})
		runner := func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
			callbacks.onState(true)
			callbacks.onResync()
			<-burst

			for index := range 200 {
				topic := "mws.extender_added"

				if index%2 == 1 {
					topic = "mws.extender_removed"
				}

				callbacks.onEvent(mwsTestEvent(topic))
			}

			close(burstSent)
			<-flap
			callbacks.onEvent(mwsTestEvent("mws.extender_added"))
			<-ctx.Done()
		}
		targets := []rcisock.Target{{Identity: "cid-1", MAC: eventTestMAC}}
		var firstTarget sync.Once
		targetProvider := func() []rcisock.Target {
			firstTarget.Do(func() {
				close(targetsStarted)
				<-releaseTargets
			})

			return targets
		}
		_, _, events, cancel, done := startLoopTestWithTargetProvider(t, time.Minute, targetProvider, nil, runner, nil)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()
		<-targetsStarted

		burst <- struct{}{}

		<-burstSent
		close(releaseTargets)

		synctest.Wait()
		assertTargetOffsets(t, events, []time.Duration{0, 0})

		time.Sleep(time.Second)

		flap <- struct{}{}

		synctest.Wait()
		assertTargetReadCount(t, events, 3)
	})
}

func TestRunAwayNodeWorkloadOverTenMinutes(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pause := make(chan struct{})
		runner := func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
			callbacks.onState(true)
			callbacks.onResync()
			<-pause
			callbacks.onEvent(mwsEvent("mws.session_down", `{"cid":"cid-1"}`))
			<-ctx.Done()
		}
		targets := []rcisock.Target{{Identity: "cid-1", MAC: eventTestMAC}}
		_, _, events, cancel, done := startLoopTestWithEvents(t, time.Minute, targets, nil, runner, nil)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()

		pause <- struct{}{}

		synctest.Wait()
		time.Sleep(10*time.Minute + time.Nanosecond)
		synctest.Wait()

		events.mu.Lock()

		targetsRead := len(events.targets)
		probesRead := len(events.probes)
		powersRead := len(events.powers)

		events.mu.Unlock()

		if targetsRead != 11 {
			t.Fatalf("target enumerations = %d, want HEAD cadence of 11", targetsRead)
		}

		if probesRead != 7 || powersRead != 7 {
			t.Fatalf("probe/power requests over ten minutes = %d/%d, want 7/7 after four paused rounds", probesRead, powersRead)
		}
	})
}

func threeEventTargets() []rcisock.Target {
	return []rcisock.Target{
		{Identity: "cid-1", MAC: "02:00:00:00:00:01"},
		{Identity: "cid-2", MAC: "02:00:00:00:00:02"},
		{Identity: "cid-3", MAC: "02:00:00:00:00:03"},
	}
}

func loopProbes(events *loopTestEvents) []loopTestEvent {
	events.mu.Lock()

	defer events.mu.Unlock()

	return append([]loopTestEvent(nil), events.probes...)
}

func hasLoopProbe(events *loopTestEvents, identity string, at time.Duration) bool {
	for _, probe := range loopProbes(events) {
		if probe.target == identity && probe.at == at {
			return true
		}
	}

	return false
}

func probesForOthers(probes []loopTestEvent) []loopTestEvent {
	filtered := make([]loopTestEvent, 0)

	for _, probe := range probes {
		if probe.target == "cid-2" || probe.target == "cid-3" {
			filtered = append(filtered, probe)
		}
	}

	return filtered
}

func probeTimesFor(probes []loopTestEvent, identity string) []time.Duration {
	times := make([]time.Duration, 0)

	for _, probe := range probes {
		if probe.target == identity {
			times = append(times, probe.at)
		}
	}

	return times
}

func sameDurations(left, right []time.Duration) bool {
	if len(left) != len(right) {
		return false
	}

	for index := range left {
		if left[index] != right[index] {
			return false
		}
	}

	return true
}

func sameLoopProbes(left, right []loopTestEvent) bool {
	if len(left) != len(right) {
		return false
	}

	for index := range left {
		if left[index] != right[index] {
			return false
		}
	}

	return true
}

func assertTargetReadCount(t *testing.T, events *loopTestEvents, want int) {
	t.Helper()
	events.mu.Lock()

	defer events.mu.Unlock()

	if got := len(events.targets); got != want {
		t.Fatalf("target enumeration count = %d, want %d; offsets = %#v", got, want, events.targets)
	}
}

func mwsEvent(topic, payload string) eventsock.Event {
	return eventsock.Event{Topic: topic, Payload: json.RawMessage(payload)}
}

func trackerEvent(topic, cid string) eventsock.Event {
	if cid == "" {
		cid = "cid-1"
	}

	payload, _ := json.Marshal(mwsEventPayload{CID: cid, MAC: eventTestMAC})

	return eventsock.Event{Topic: topic, Payload: payload}
}

func mwsTestEvent(topic string) eventsock.Event {
	return eventsock.Event{Topic: topic, Payload: json.RawMessage(`{}`)}
}

func TestRunReportsOnlyTheEventsOfTheMeshToTheHook(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var mu sync.Mutex
		var calls int

		mesh := []string{
			"mws.session_down", "mws.extender_disconnected", "mws.session_up", "mws.extender_connected",
			"mws.extender_added", "mws.extender_removed",
		}
		runner := func(ctx context.Context, _ string, callbacks eventStreamCallbacks) {
			callbacks.onState(true)
			callbacks.onResync()

			for _, topic := range append([]string{"mws.unknown", "port.link_up"}, mesh...) {
				callbacks.onEvent(mwsTestEvent(topic))
			}

			<-ctx.Done()
		}
		record := func(config *Config) {
			config.OnMeshEvent = func() {
				mu.Lock()

				defer mu.Unlock()

				calls++
			}
		}
		targets := []rcisock.Target{{Identity: "cid-1", MAC: eventTestMAC}}
		_, _, _, cancel, done := startLoopTestWithTargetProvider(
			t,
			time.Minute,
			func() []rcisock.Target { return targets },
			nil,
			runner,
			nil,
			record,
		)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()
		mu.Lock()

		defer mu.Unlock()

		if calls != len(mesh) {
			t.Fatalf("hook calls = %d, want %d: one for each event of the mesh and none for the others", calls, len(mesh))
		}
	})
}
