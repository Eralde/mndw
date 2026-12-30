package mwsevents

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

func TestTrackerQueueKeepsEverySignalAndCoalescesWaitingTicks(t *testing.T) {
	base := time.Date(2026, time.December, 29, 12, 0, 0, 0, time.UTC)
	var now atomic.Int64

	now.Store(base.UnixNano())

	entered := make(chan struct{})
	release := make(chan struct{})
	complete := make(chan struct{})
	var logs bytes.Buffer
	var processed atomic.Int64
	const total = 1001

	queue := NewTrackerQueue(TrackerQueueConfig{
		Tracker: NewTracker(TrackerConfig{Now: func() time.Time { return time.Unix(0, now.Load()).UTC() }}),
		OnMembers: func([]Member) {
			if processed.Add(1) == 1 {
				close(entered)
				<-release
			}

			if processed.Load() == total {
				close(complete)
			}
		},
		Logger: slog.New(slog.NewTextHandler(&logs, nil)),
	})

	if !queue.Members(MembersSignal{At: base}) {
		t.Fatal("first member signal was refused")
	}

	<-entered

	for range total - 1 {
		if !queue.Members(MembersSignal{At: base}) {
			t.Fatal("member signal was refused while consumer was busy")
		}
	}

	for range 100 {
		if !queue.Tick() {
			t.Fatal("tick was refused while consumer was busy")
		}
	}

	queue.mu.Lock()

	queuedTicks := 0

	for _, signal := range queue.signals {
		if signal.kind == queueTick {
			queuedTicks++
		}
	}

	queue.mu.Unlock()

	if queuedTicks != 1 {
		t.Fatalf("queued ticks = %d, want one", queuedTicks)
	}

	close(release)

	select {
	case <-complete:
	case <-time.After(time.Second):
		t.Fatalf("processed %d member signals, want %d", processed.Load(), total)
	}

	queue.Close()

	if got := strings.Count(logs.String(), "MWS tracker queue backlog"); got != 1 {
		t.Fatalf("backlog warnings = %d, want one", got)
	}
}

func TestTrackerQueueCloseWaitsForCurrentPublishAndRejectsLaterEffects(t *testing.T) {
	base := trackerTestStart
	var now atomic.Int64

	now.Store(base.UnixNano())

	publishing := make(chan TrackerEvent, 1)
	release := make(chan struct{})
	queue := NewTrackerQueue(TrackerQueueConfig{
		Tracker: NewTracker(TrackerConfig{Now: func() time.Time { return time.Unix(0, now.Load()).UTC() }}),
		Publish: func(event TrackerEvent) {
			publishing <- event

			<-release
		},
	})
	mac := "02:00:00:00:00:01"

	if !queue.Members(MembersSignal{At: base, Members: []Member{{CID: "node", MAC: mac}}}) {
		t.Fatal("initial member signal was refused")
	}

	now.Store(base.Add(time.Second).UnixNano())

	if !queue.Backhaul(BackhaulSignal{MAC: mac, Connected: true, At: base.Add(time.Second)}) {
		t.Fatal("backhaul signal was refused")
	}

	var event TrackerEvent

	select {
	case event = <-publishing:
	case <-time.After(time.Second):
		t.Fatal("tracker did not publish connected event")
	}

	if event.Topic != contractEvents.TopicMWSExtenderConnected || !event.At.Equal(base.Add(time.Second)) {
		t.Fatalf("published event = %#v, want connected at evidence time", event)
	}

	if !queue.Backhaul(BackhaulSignal{MAC: mac, Connected: false, At: base.Add(2 * time.Second)}) {
		t.Fatal("second backhaul signal was refused before Close")
	}

	closed := make(chan struct{})

	go func() {
		queue.Close()
		close(closed)
	}()

	select {
	case <-closed:
		t.Fatal("queue closed before the active publish returned")
	case <-time.After(20 * time.Millisecond):
	}

	close(release)

	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("queue did not close after the active publish returned")
	}

	if queue.Backhaul(BackhaulSignal{MAC: mac, At: base.Add(2 * time.Second)}) {
		t.Fatal("queue accepted a signal after Close")
	}

	select {
	case event := <-publishing:
		t.Fatalf("queue published %s after Close", event.Topic)
	default:
	}
}

func TestTrackerQueuePublishesAfterApplyingSignal(t *testing.T) {
	base := trackerTestStart
	tracker := NewTracker(TrackerConfig{Now: func() time.Time { return base.Add(time.Second) }})
	published := make(chan bool, 1)
	queue := NewTrackerQueue(TrackerQueueConfig{
		Tracker: tracker,
		Publish: func(event TrackerEvent) {
			tracker.mu.Lock()

			node := tracker.nodes["node"]
			applied := node != nil && !node.down

			tracker.mu.Unlock()

			published <- event.Topic == contractEvents.TopicMWSExtenderConnected && applied
		},
	})

	if !queue.Members(MembersSignal{At: base, Members: []Member{{CID: "node", MAC: "02:00:00:00:00:01"}}}) {
		t.Fatal("member signal was refused")
	}

	if !queue.Backhaul(BackhaulSignal{MAC: "02:00:00:00:00:01", Connected: true, At: base.Add(time.Second)}) {
		t.Fatal("backhaul signal was refused")
	}

	select {
	case ok := <-published:
		if !ok {
			t.Fatal("publisher ran before tracker state was applied")
		}
	case <-time.After(time.Second):
		t.Fatal("tracker did not publish the connected event")
	}

	queue.Close()
}

func TestTrackerQueuePartialMemberListDoesNotStartRemoval(t *testing.T) {
	base := trackerTestStart
	var now atomic.Int64

	now.Store(base.UnixNano())

	published := make(chan TrackerEvent, 4)
	queue := NewTrackerQueue(TrackerQueueConfig{
		Tracker: NewTracker(TrackerConfig{Now: func() time.Time { return time.Unix(0, now.Load()).UTC() }}),
		Publish: func(event TrackerEvent) {
			published <- event
		},
	})

	defer queue.Close()

	member := Member{CID: "node", MAC: "02:00:00:00:00:01"}

	if !queue.Members(MembersSignal{At: base, Members: []Member{member}}) {
		t.Fatal("initial member list was refused")
	}

	connectedAt := base.Add(time.Second)

	now.Store(connectedAt.UnixNano())

	if !queue.Backhaul(BackhaulSignal{MAC: member.MAC, Connected: true, At: connectedAt}) {
		t.Fatal("initial backhaul signal was refused")
	}

	select {
	case event := <-published:
		if event.Topic != contractEvents.TopicMWSExtenderConnected {
			t.Fatalf("initial event = %#v, want connected", event)
		}
	case <-time.After(time.Second):
		t.Fatal("initial member was not applied before its backhaul signal")
	}

	partialAt := base.Add(2 * time.Second)

	now.Store(partialAt.UnixNano())

	if !queue.Members(MembersSignal{At: partialAt, Skipped: 1}) {
		t.Fatal("partial member list was refused")
	}

	if !queue.Session(SessionSignal{
		CID: member.CID, MAC: member.MAC, From: "live", To: "offline", Reason: "restart", At: partialAt,
	}) {
		t.Fatal("session signal was refused")
	}

waitForDisconnect:
	for {
		select {
		case event := <-published:
			if event.Topic == contractEvents.TopicMWSExtenderRemoved {
				t.Fatalf("partial member list removed extender: %#v", event)
			}

			if event.Topic == contractEvents.TopicMWSExtenderDisconnected {
				break waitForDisconnect
			}
		case <-time.After(time.Second):
			t.Fatal("session signal did not pass the partial member list")
		}
	}

	completeAt := base.Add(trackerListInterval + 2*time.Second)

	now.Store(completeAt.UnixNano())

	if !queue.Members(MembersSignal{At: completeAt}) {
		t.Fatal("complete member list was refused")
	}

	backAt := completeAt.Add(time.Second)

	now.Store(backAt.UnixNano())

	if !queue.Backhaul(BackhaulSignal{MAC: member.MAC, Connected: true, At: backAt}) {
		t.Fatal("return backhaul signal was refused")
	}

	for {
		select {
		case event := <-published:
			if event.Topic == contractEvents.TopicMWSExtenderRemoved {
				t.Fatalf("partial member list removed extender: %#v", event)
			}

			if event.Topic == contractEvents.TopicMWSExtenderConnected {
				return
			}
		case <-time.After(time.Second):
			t.Fatal("tracker did not connect the retained extender")
		}
	}
}

func TestTrackerQueueFailedMemberListDoesNotClearAccessPoints(t *testing.T) {
	updated := make(chan []Member, 4)
	queue := NewTrackerQueue(TrackerQueueConfig{
		Tracker: NewTracker(TrackerConfig{Now: time.Now}),
		OnMembers: func(members []Member) {
			updated <- members
		},
	})

	defer queue.Close()

	if !queue.Members(MembersSignal{Members: []Member{{CID: "node", MAC: "02:00:00:00:00:01"}}}) {
		t.Fatal("initial member list was refused")
	}

	select {
	case members := <-updated:
		if len(members) != 1 || members[0].CID != "node" {
			t.Fatalf("initial AP map members = %#v", members)
		}
	case <-time.After(time.Second):
		t.Fatal("initial member list did not reach the AP map")
	}

	if !queue.Members(MembersSignal{Err: context.DeadlineExceeded}) {
		t.Fatal("failed member list was refused")
	}

	if !queue.Members(MembersSignal{Members: []Member{{CID: "barrier", MAC: "02:00:00:00:00:02"}}}) {
		t.Fatal("barrier member list was refused")
	}

	for {
		select {
		case members := <-updated:
			if len(members) == 0 {
				t.Fatal("failed member list cleared the AP map")
			}

			if members[0].CID == "barrier" {
				return
			}
		case <-time.After(time.Second):
			t.Fatal("barrier member list did not reach the AP map")
		}
	}
}

func TestTrackerQueueDisablePausesExpiredSessionTick(t *testing.T) {
	base := trackerTestStart
	var now atomic.Int64

	now.Store(base.UnixNano())

	member := Member{CID: "node", MAC: "02:00:00:00:00:01", IP: "192.0.2.1", Link: "wifi", HasBackhaul: true}
	tracker := NewTracker(TrackerConfig{Now: func() time.Time { return time.Unix(0, now.Load()).UTC() }})

	tracker.ApplyMembers(MembersSignal{At: base, Members: []Member{member}})
	tracker.ApplySession(SessionSignal{CID: member.CID, MAC: member.MAC, To: "live", At: base})
	tracker.ApplySession(SessionSignal{CID: member.CID, MAC: member.MAC, From: "live", To: "dead", Reason: "unreachable", At: base})

	published := make(chan TrackerEvent, 4)
	queue := NewTrackerQueue(TrackerQueueConfig{Tracker: tracker, Publish: func(event TrackerEvent) { published <- event }})

	defer queue.Close()

	now.Store(base.Add(3 * time.Second).UnixNano())
	queue.BeginDisable()
	queue.Tick()

	if !queue.Disable([]SessionSignal{{CID: member.CID, MAC: member.MAC, From: "live", To: "dead", Reason: "disabled", At: base.Add(3 * time.Second)}}) {
		t.Fatal("disable signal was refused")
	}

	select {
	case event := <-published:
		payload, ok := event.Payload.(contractEvents.MWSSessionDownPayload)

		if event.Topic != contractEvents.TopicMWSSessionDown || !ok || payload.Reason != "disabled" {
			t.Fatalf("session-down event during disable = %#v, want reason disabled", event)
		}
	case <-time.After(time.Second):
		t.Fatal("disable did not publish the session-down event")
	}
}
