package mwsevents

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/events"
	"mndwd/internal/rcisession/proxy"
)

type runtimeEventPublisher struct {
	events chan events.Event
}

func (p runtimeEventPublisher) Publish(event events.Event) { p.events <- event }

func TestRuntimePublishesRestartPairOnceWithEvidenceTimes(t *testing.T) {
	base := trackerTestStart
	var now atomic.Int64

	now.Store(base.UnixNano())

	published := make(chan events.Event, 8)
	normalizer := events.NewNormalizer(nil, func(at time.Time) string { return at.Format(time.RFC3339Nano) })
	runtime := NewRuntime(RuntimeConfig{
		Publisher:  runtimeEventPublisher{events: published},
		Normalizer: normalizer,
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		Now:        func() time.Time { return time.Unix(0, now.Load()).UTC() },
	})

	runtime.Start(context.Background())
	runtime.ControllerUp(3, time.UTC, nil)
	runtime.Members(MembersSignal{Epoch: 3, At: base, Members: []Member{{
		CID: "node-1", MAC: "02:00:00:00:00:01", Name: "Node", IP: "192.0.2.1", Link: "wifi", HasBackhaul: true,
	}}})

	now.Store(base.Add(time.Second).UnixNano())
	runtime.Session(SessionSignal{
		Epoch: 3,
		CID:   "node-1", MAC: "02:00:00:00:00:01", Name: "Node", From: "live", To: "dead", Reason: "restart", At: base.Add(time.Second),
	})
	now.Store(base.Add(2 * time.Second).UnixNano())
	runtime.Session(SessionSignal{
		Epoch: 3,
		CID:   "node-1", MAC: "02:00:00:00:00:01", Name: "Node", From: "dead", To: "live", At: base.Add(2 * time.Second),
	})

	wantTopics := []contractEvents.Topic{
		contractEvents.TopicMWSSessionDown,
		contractEvents.TopicMWSExtenderDisconnected,
		contractEvents.TopicMWSExtenderConnected,
		contractEvents.TopicMWSSessionUp,
	}
	wantTimes := []time.Time{base.Add(time.Second), base.Add(time.Second), base.Add(2 * time.Second), base.Add(2 * time.Second)}

	for index := range wantTopics {
		select {
		case event := <-published:
			if event.Topic != wantTopics[index] || event.Ts != wantTimes[index].UnixMilli() || event.Source != contractEvents.SourceInternal {
				t.Fatalf("event %d = %#v, want %s internal at %s", index, event, wantTopics[index], wantTimes[index])
			}
		case <-time.After(time.Second):
			t.Fatalf("did not receive event %d (%s)", index, wantTopics[index])
		}
	}

	runtime.Close()
}

func TestRuntimeResetsTrackerAcrossControllerEpochAndDown(t *testing.T) {
	for _, test := range []struct {
		name       string
		epoch      uint64
		transition func(*Runtime)
	}{
		{
			name:  "new controller epoch",
			epoch: 2,
			transition: func(runtime *Runtime) {
				runtime.UpdateController(ControllerState{Active: true, FeaturesOn: true, MWSAllowed: true, Epoch: 2, Mutation: true})
			},
		},
		{
			name:  "controller down and return",
			epoch: 1,
			transition: func(runtime *Runtime) {
				runtime.ControllerDown()
				runtime.UpdateController(ControllerState{Active: true, FeaturesOn: true, MWSAllowed: true, Epoch: 1, Mutation: true})
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			base := trackerTestStart
			var now atomic.Int64

			now.Store(base.UnixNano())

			published := make(chan events.Event, 16)
			runtime := NewRuntime(RuntimeConfig{
				Publisher:  runtimeEventPublisher{events: published},
				Normalizer: events.NewNormalizer(nil, nil),
				Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
				Now:        func() time.Time { return time.Unix(0, now.Load()).UTC() },
			})

			runtime.Start(context.Background())
			runtime.UpdateController(ControllerState{Active: true, FeaturesOn: true, MWSAllowed: true, Epoch: 1, Mutation: true})
			runtime.ControllerLogReady(time.UTC, nil)

			member := Member{CID: "node", MAC: "02:00:00:00:00:01", IP: "192.0.2.1", Link: "wifi", HasBackhaul: true}

			if !runtime.queue.Members(MembersSignal{Epoch: 1, At: base, Members: []Member{member}}) {
				t.Fatal("initial member list was refused")
			}

			firstRestartAt := base.Add(time.Second)

			now.Store(firstRestartAt.UnixNano())

			if !runtime.queue.Session(SessionSignal{
				Epoch: 1, CID: member.CID, MAC: member.MAC, From: "live", To: "dead", Reason: "restart", At: firstRestartAt,
			}) {
				t.Fatal("initial session transition was refused")
			}

			waitForRuntimeTopic(t, published, contractEvents.TopicMWSExtenderDisconnected)

			test.transition(runtime)

			memberAt := base.Add(2 * time.Second)

			now.Store(memberAt.UnixNano())

			if !runtime.queue.Members(MembersSignal{Epoch: test.epoch, At: memberAt, Members: []Member{member}}) {
				t.Fatal("member list after controller transition was refused")
			}

			restartAt := base.Add(3 * time.Second)

			now.Store(restartAt.UnixNano())

			if !runtime.queue.Session(SessionSignal{
				Epoch: test.epoch, CID: member.CID, MAC: member.MAC, From: "live", To: "dead", Reason: "restart", At: restartAt,
			}) {
				t.Fatal("session transition after controller change was refused")
			}

			connected := false

			for {
				select {
				case event := <-published:
					if event.Topic == contractEvents.TopicMWSExtenderConnected {
						connected = true
					}

					if event.Topic == contractEvents.TopicMWSSessionDown {
						if connected {
							t.Fatal("old tracker state connected the extender after controller reset")
						}

						return
					}
				case <-time.After(time.Second):
					t.Fatal("new session-down event did not arrive")
				}
			}
		})
	}
}

func TestRuntimeRejectsOldEpochSessionAndUsesNewControllerZone(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{Publisher: events.NewBus(), Normalizer: events.NewNormalizer(nil, nil)})

	runtime.Start(context.Background())

	defer runtime.Close()

	oldLocation := time.FixedZone("old-controller", 3*60*60)
	newLocation := time.FixedZone("new-controller", -7*60*60)

	runtime.UpdateController(ControllerState{Active: true, FeaturesOn: true, MWSAllowed: true, Epoch: 1, Mutation: true})
	runtime.ControllerLogReady(oldLocation, nil)

	if runtime.readers == nil || runtime.readers.cfg.Location != oldLocation {
		t.Fatal("initial readers did not use the first controller zone")
	}

	runtime.UpdateController(ControllerState{Active: true, FeaturesOn: true, MWSAllowed: true, Epoch: 2, Mutation: true})

	if runtime.readers != nil {
		t.Fatal("readers kept running across controller epoch change")
	}

	runtime.ControllerLogReady(newLocation, nil)

	if runtime.readers == nil || runtime.readers.cfg.Location != newLocation {
		t.Fatal("new readers did not use the new controller zone")
	}

	if runtime.Session(SessionSignal{Epoch: 1, CID: "node", From: "live", To: "dead", At: time.Now()}) {
		t.Fatal("runtime accepted a session signal from the old controller epoch")
	}
}

func TestRuntimeRejectsMWSInputWhenControllerCapabilityIsLost(t *testing.T) {
	runtime := NewRuntime(RuntimeConfig{Publisher: events.NewBus(), Normalizer: events.NewNormalizer(nil, nil)})

	defer runtime.Close()

	runtime.Start(context.Background())
	runtime.UpdateController(ControllerState{Active: true, FeaturesOn: true, MWSAllowed: true, Epoch: 1, Mutation: true})
	runtime.ControllerLogReady(time.UTC, nil)
	runtime.UpdateController(ControllerState{Active: true, FeaturesOn: true, MWSAllowed: false, Epoch: 1, Mutation: true})

	if runtime.LogRead(LogReadSignal{Epoch: 1, CID: "node", At: time.Now()}) {
		t.Fatal("runtime accepted an MWS log signal after controller capability was lost")
	}
}

func waitForRuntimeTopic(t *testing.T, published <-chan events.Event, topic contractEvents.Topic) {
	t.Helper()

	timer := time.NewTimer(time.Second)

	defer timer.Stop()

	for {
		select {
		case event := <-published:
			if event.Topic == topic {
				return
			}
		case <-timer.C:
			t.Fatalf("did not receive %s", topic)
		}
	}
}

func TestRuntimeUsesOneSecondTickWithoutRealTimeWaits(t *testing.T) {
	ticks := make(chan time.Time, 1)
	intervals := make(chan time.Duration, 1)
	runtime := NewRuntime(RuntimeConfig{
		TickerFactory: func(interval time.Duration) (<-chan time.Time, func()) {
			intervals <- interval

			return ticks, func() {}
		},
	})

	runtime.Start(context.Background())

	select {
	case interval := <-intervals:
		if interval != time.Second {
			t.Fatalf("tracker ticker interval = %s, want 1s", interval)
		}
	case <-time.After(time.Second):
		t.Fatal("runtime did not start its tracker ticker")
	}

	ticks <- trackerTestStart

	runtime.Close()
}

func TestRuntimeStopsBothLogProcessesBeforeReturning(t *testing.T) {
	var mu sync.Mutex
	var requests []proxy.Request
	requestReady := make(chan proxy.Request, 16)
	health := make(chan string, 4)
	deleteStarted := make(chan struct{})
	releaseDelete := make(chan struct{})
	do := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		mu.Lock()

		requests = append(requests, request)

		mu.Unlock()

		requestReady <- request

		if request.Target == "node-1" && request.Method == http.MethodDelete && request.Path == "rci/show/log" {
			close(deleteStarted)
			<-releaseDelete
		}

		if request.Path == "rci/show/interface" {
			return proxy.Response{Status: http.StatusOK, Body: []byte(`{"interface":[{"id":"eth0/0","type":"Port","label":"0"}]}`)}, nil
		}

		if request.Path == "rci/show/mws/log" {
			return proxy.Response{Status: http.StatusOK, Body: []byte(`{"log":{"1":{"timestamp":"Dec 29 12:00:00","mac":"02:00:00:00:00:01","ap":"02:00:00:00:00:02","left":"","band":0}}}`)}, nil
		}

		return proxy.Response{Status: http.StatusOK, Body: []byte(`{"log":{"1":{"ident":"ndm","message":{"message":"seed"}}}}`)}, nil
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	runtime := NewRuntime(RuntimeConfig{
		Do:         do,
		Publisher:  events.NewBus(),
		Normalizer: events.NewNormalizer(nil, nil),
		Logger:     logger,
		OnClientHealth: func(status string, _ time.Time) {
			health <- status
		},
	})

	runtime.Start(context.Background())
	runtime.ControllerUp(7, time.UTC, events.NewPortLabelReader(do, "controller"))
	runtime.Session(SessionSignal{Epoch: 7, CID: "node-1", MAC: "02:00:00:00:00:01", Name: "Node", To: "live", At: time.Now()})

	want := map[string]bool{
		"controller POST rci/show/mws/log": false,
		"node-1 GET rci/show/interface":    false,
		"node-1 POST rci/show/log":         false,
	}

	for range len(want) {
		select {
		case request := <-requestReady:
			key := request.Target + " " + request.Method + " " + request.Path

			if _, ok := want[key]; ok {
				want[key] = true
			}
		case <-time.After(time.Second):
			t.Fatalf("did not observe initial log requests: %#v", want)
		}
	}

	for key, seen := range want {
		if !seen {
			t.Fatalf("missing initial request %q", key)
		}
	}

	select {
	case status := <-health:
		if status != ClientLogHealthy {
			t.Fatalf("initial MWS log health = %q, want healthy", status)
		}
	case <-time.After(time.Second):
		t.Fatal("MWS log did not report healthy after first successful read")
	}

	closeDone := make(chan struct{})

	go func() {
		runtime.Close()
		close(closeDone)
	}()

	select {
	case <-deleteStarted:
	case <-time.After(time.Second):
		t.Fatal("runtime shutdown did not start extender log DELETE")
	}

	select {
	case <-closeDone:
		t.Fatal("runtime Close returned before extender DELETE completed")
	case <-time.After(20 * time.Millisecond):
	}

	close(releaseDelete)

	select {
	case <-closeDone:
	case <-time.After(time.Second):
		t.Fatal("runtime Close did not finish after extender DELETE completed")
	}

	select {
	case status := <-health:
		if status != ClientLogFailed {
			t.Fatalf("stopped MWS log health = %q, want controller log fallback", status)
		}
	case <-time.After(time.Second):
		t.Fatal("stopping MWS log did not restore controller log fallback")
	}

	mu.Lock()

	defer mu.Unlock()

	deletes := map[string]int{}

	for _, request := range requests {
		if request.Method == http.MethodDelete {
			deletes[request.Target+" "+request.Path]++
		}
	}

	if deletes["controller rci/show/mws/log"] != 1 || deletes["node-1 rci/show/log"] != 1 {
		t.Fatalf("log process DELETE requests = %#v, want controller MWS and extender log once", deletes)
	}
}

func TestRuntimeDisableStopsInputsAndCanReenableSameControllerEpoch(t *testing.T) {
	requests := make(chan proxy.Request, 16)
	var starts atomic.Int32
	var stops atomic.Int32
	do := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
		requests <- request

		if request.Target == "controller" && request.Path == "rci/show/mws/log" {
			switch request.Method {
			case http.MethodPost:
				starts.Add(1)
			case http.MethodDelete:
				stops.Add(1)
			}
		}

		return proxy.Response{Status: http.StatusOK, Body: []byte(`{"log":{"1":{"timestamp":"Dec 29 12:00:00","mac":"02:00:00:00:00:01","ap":"02:00:00:00:00:02","left":"","band":0}}}`)}, nil
	}
	runtime := NewRuntime(RuntimeConfig{
		Do:         do,
		Publisher:  events.NewBus(),
		Normalizer: events.NewNormalizer(nil, nil),
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
	})

	runtime.Start(context.Background())
	runtime.ControllerUp(9, time.UTC, nil)
	waitForRuntimePost(t, requests)
	runtime.PrepareSessionDiscard("disabled")

	if starts.Load() != 1 || stops.Load() != 1 {
		t.Fatalf("disabled controller MWS log processes = %d starts, %d stops, want 1 each", starts.Load(), stops.Load())
	}

	if runtime.Backhaul(BackhaulSignal{MAC: "02:00:00:00:00:01", At: time.Now()}) {
		t.Fatal("backhaul accepted while extra features were disabled")
	}

	if runtime.LogRead(LogReadSignal{CID: "node-1", At: time.Now()}) {
		t.Fatal("extender log read accepted while extra features were disabled")
	}

	if runtime.Members(MembersSignal{At: time.Now()}) {
		t.Fatal("member list accepted while extra features were disabled")
	}

	runtime.ControllerUp(9, time.UTC, nil)
	waitForRuntimePost(t, requests)
	runtime.Close()

	if starts.Load() != 2 || stops.Load() != 2 {
		t.Fatalf("controller MWS log processes = %d starts, %d stops, want 2 each", starts.Load(), stops.Load())
	}
}

func TestRuntimeKeepsPreparedDiscardUntilMutationCompletes(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		requests := make(chan proxy.Request, 16)
		var starts atomic.Int32
		var stops atomic.Int32
		do := func(_ context.Context, request proxy.Request) (proxy.Response, error) {
			requests <- request

			if request.Target == "controller" && request.Path == "rci/show/mws/log" {
				if request.Method == http.MethodPost {
					starts.Add(1)
				}

				if request.Method == http.MethodDelete {
					stops.Add(1)
				}
			}

			return proxy.Response{Status: http.StatusOK, Body: []byte(`{"log":{"1":{"timestamp":"Dec 29 12:00:00","mac":"02:00:00:00:00:01","ap":"02:00:00:00:00:02","left":"","band":0}}}`)}, nil
		}
		runtime := NewRuntime(RuntimeConfig{
			Do:         do,
			Publisher:  events.NewBus(),
			Normalizer: events.NewNormalizer(nil, nil),
			Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		})

		runtime.Start(context.Background())
		runtime.ControllerUp(9, time.UTC, nil)
		waitForRuntimePost(t, requests)
		time.Sleep(time.Second)

		runtime.PrepareSessionDiscard("controller-replaced")

		if runtime.UpdateController(ControllerState{Active: true, FeaturesOn: true, MWSAllowed: true, Epoch: 9}) {
			t.Fatal("stale pre-mutation snapshot was applied")
		}

		if starts.Load() != 1 || stops.Load() != 1 {
			t.Fatalf("stale snapshot restarted readers: starts=%d stops=%d", starts.Load(), stops.Load())
		}

		runtime.UpdateController(ControllerState{Active: true, FeaturesOn: true, MWSAllowed: true, Epoch: 9, Mutation: true})
		waitForRuntimePost(t, requests)
		runtime.Close()

		if starts.Load() != 2 || stops.Load() != 2 {
			t.Fatalf("reader recovery starts=%d stops=%d, want 2 each", starts.Load(), stops.Load())
		}
	})
}

func waitForRuntimePost(t *testing.T, requests <-chan proxy.Request) {
	t.Helper()

	timer := time.NewTimer(5 * time.Second)

	defer timer.Stop()

	for {
		select {
		case request := <-requests:
			if request.Method == http.MethodPost && request.Path == "rci/show/mws/log" {
				return
			}
		case <-timer.C:
			t.Fatal("did not receive POST rci/show/mws/log")
		}
	}
}
