package mwsevents

import (
	"context"
	"testing"
	"time"
	"unsafe"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

var trackerTestStart = time.Date(2026, time.December, 28, 20, 0, 0, 0, time.UTC)

type trackerTestClock struct {
	at time.Time
}

func (c *trackerTestClock) Now() time.Time { return c.at }

func (c *trackerTestClock) Set(at time.Time) { c.at = at }

// trackerMoveWall simulates an NTP step while keeping the monotonic reading unchanged.
func trackerMoveWall(at time.Time, seconds int64) time.Time {
	(*[2]uint64)(unsafe.Pointer(&at))[0] += uint64(seconds) << 30

	return at
}

type trackerHarness struct {
	clock   *trackerTestClock
	tracker *Tracker
	events  []TrackerEvent
	reads   int
}

type expectedTrackerEvent struct {
	topic contractEvents.Topic
	at    time.Time
}

func newTrackerHarness() *trackerHarness {
	clock := &trackerTestClock{at: trackerTestStart}

	return &trackerHarness{
		clock:   clock,
		tracker: NewTracker(TrackerConfig{Now: clock.Now}),
	}
}

func (h *trackerHarness) at(offset time.Duration) time.Time {
	return trackerTestStart.Add(offset)
}

func (h *trackerHarness) add(output TrackerOutput) {
	h.events = append(h.events, output.Events...)

	if output.RequestEnumeration {
		h.reads++
	}
}

func (h *trackerHarness) members(at time.Time, members ...Member) {
	h.clock.Set(at)
	h.add(h.tracker.ApplyMembers(MembersSignal{At: at, Members: members}))
}

func (h *trackerHarness) backhaul(at time.Time, mac string, connected bool) {
	h.clock.Set(at)
	h.add(h.tracker.ApplyBackhaul(BackhaulSignal{MAC: mac, Connected: connected, At: at}))
}

func (h *trackerHarness) backhaulSignal(signal BackhaulSignal) {
	h.clock.Set(signal.At)
	h.add(h.tracker.ApplyBackhaul(signal))
}

func (h *trackerHarness) logRead(at time.Time, err error) {
	h.clock.Set(at)
	h.add(h.tracker.ApplyLogRead(LogReadSignal{CID: "node-1", At: at, Err: err}))
}

func (h *trackerHarness) session(at time.Time, _ string, from, to, reason string) {
	h.clock.Set(at)
	h.add(h.tracker.ApplySession(SessionSignal{
		CID:    "node-1",
		MAC:    trackerMAC("node-1"),
		Name:   "node-1",
		From:   from,
		To:     to,
		Reason: reason,
		At:     at,
	}))
}

func (h *trackerHarness) tick(at time.Time) {
	h.clock.Set(at)
	h.add(h.tracker.Tick())
}

func TestTrackerStateRules(t *testing.T) {
	tests := []struct {
		name string
		run  func(*trackerHarness)
		want []expectedTrackerEvent
	}{
		{
			name: "silent first enumeration and first sessions",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.session(h.at(time.Second), "node-1", "offline", "live", "")
			},
			want: nil,
		},
		{
			name: "node gone at first enumeration stays silent",
			run: func(h *trackerHarness) {
				h.members(h.at(0), goneTrackerMember("node-1"))
				h.tick(h.at(2 * time.Minute))
			},
			want: nil,
		},
		{
			name: "reboot without a pending wait uses last contact time",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.members(h.at(20*time.Second), knownTrackerMember("node-1", 120))
				h.members(h.at(60*time.Second), knownTrackerMember("node-1", 2))
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(20 * time.Second)},
				{contractEvents.TopicMWSExtenderConnected, trackerTestStart.Add(60 * time.Second)},
			},
		},
		{
			name: "old signals and controller reset window are ignored",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.clock.Set(h.at(time.Second))
				h.tracker.Reset()
				h.backhaul(h.at(0), trackerMAC("node-1"), false)
				h.members(h.at(2*time.Second), knownTrackerMember("node-1", 100))
				h.tick(h.at(3 * time.Minute))
			},
			want: nil,
		},
		{
			name: "returned without reboot proof resolves silently after ninety seconds",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.backhaul(h.at(time.Second), trackerMAC("node-1"), false)
				h.backhaul(h.at(4*time.Second), trackerMAC("node-1"), true)
				h.tick(h.at(94 * time.Second))
				h.backhaul(h.at(95*time.Second), trackerMAC("node-1"), false)
				h.backhaul(h.at(96*time.Second), trackerMAC("node-1"), true)
				h.members(h.at(97*time.Second), knownTrackerMember("node-1", 50))
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(95 * time.Second)},
				{contractEvents.TopicMWSExtenderConnected, trackerTestStart.Add(96 * time.Second)},
			},
		},
		{
			name: "evidence can arrive before the first enumeration",
			run: func(h *trackerHarness) {
				h.backhaul(h.at(time.Second), trackerMAC("node-1"), false)
				h.members(h.at(2*time.Second), knownTrackerMember("node-1", 100))
				h.backhaul(h.at(3*time.Second), trackerMAC("node-1"), true)
				h.members(h.at(4*time.Second), knownTrackerMember("node-1", 101))
			},
			want: nil,
		},
		{
			name: "evidence older than ninety seconds is ignored",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.clock.Set(h.at(91 * time.Second))
				h.add(h.tracker.ApplyBackhaul(BackhaulSignal{MAC: trackerMAC("node-1"), At: h.at(0)}))
				h.tick(h.at(181 * time.Second))
			},
			want: nil,
		},
		{
			name: "empty backhaul and uptime are listed but not evidence",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.backhaul(h.at(time.Second), trackerMAC("node-1"), false)
				h.members(h.at(5*time.Second), unknownBackhaulMember("node-1"))
			},
			want: nil,
		},
		{
			name: "present backhaul keeps a node listed while link details are empty",
			run: func(h *trackerHarness) {
				member := unknownBackhaulMember("node-1")
				member.IP = ""

				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.members(h.at(5*time.Second), member)
			},
			want: nil,
		},
		{
			name: "two nodes have independent pending state and shared read requests",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100), knownTrackerMember("node-2", 200))
				h.backhaul(h.at(time.Second), trackerMAC("node-1"), false)
				h.backhaul(h.at(2*time.Second), trackerMAC("node-2"), false)
				h.tick(h.at(11 * time.Second))
				h.tick(h.at(21 * time.Second))
				h.backhaul(h.at(22*time.Second), trackerMAC("node-1"), true)
				h.backhaul(h.at(23*time.Second), trackerMAC("node-2"), true)
				h.members(h.at(24*time.Second), knownTrackerMember("node-1", 124), knownTrackerMember("node-2", 224))
			},
			want: nil,
		},
		{
			name: "controller loss reset cancels pending requests after a tick",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.backhaul(h.at(time.Second), trackerMAC("node-1"), false)
				h.session(h.at(time.Second), "node-1", "live", "dead", "disabled")
				h.tick(h.at(time.Second))
				h.clock.Set(h.at(time.Second))
				h.tracker.Reset()
				h.tick(h.at(2 * time.Minute))
			},
			want: nil,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newTrackerHarness()

			test.run(h)
			assertTrackerEvents(t, h.events, test.want)
		})
	}
}

func TestTrackerSessionAndMembershipRules(t *testing.T) {
	tests := []struct {
		name string
		run  func(*trackerHarness)
		want []expectedTrackerEvent
	}{
		{
			name: "auth down is delayed and canceled by a quick return",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.session(h.at(time.Second), "node-1", "live", "dead", "auth")
				h.session(h.at(10*time.Second), "node-1", "dead", "live", "")
				h.tick(h.at(20 * time.Second))
			},
			want: nil,
		},
		{
			name: "one absent list followed by presence is silent",
			run: func(h *trackerHarness) {
				member := knownTrackerMember("node-1", 100)

				h.members(h.at(0), member)
				h.members(h.at(time.Second))
				h.members(h.at(11*time.Second), member)
			},
			want: nil,
		},
		{
			name: "second absent list must be ten seconds after first",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.members(h.at(time.Second))
				h.members(h.at(5 * time.Second))
				h.members(h.at(11 * time.Second))
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSExtenderRemoved, trackerTestStart.Add(11 * time.Second)},
			},
		},
		{
			name: "removed after disconnect emits removed only",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.members(h.at(time.Second), goneTrackerMember("node-1"))
				h.members(h.at(2 * time.Second))
				h.members(h.at(12 * time.Second))
				h.session(h.at(13*time.Second), "node-1", "live", "dead", "unreachable")
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(time.Second)},
				{contractEvents.TopicMWSExtenderRemoved, trackerTestStart.Add(12 * time.Second)},
			},
		},
		{
			name: "added after two present lists ten seconds apart",
			run: func(h *trackerHarness) {
				first := knownTrackerMember("node-1", 100)

				h.members(h.at(0))
				h.members(h.at(time.Second), first)

				first.SystemUptime = 111

				h.members(h.at(11*time.Second), first)
				h.session(h.at(12*time.Second), "node-1", "offline", "live", "")
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSExtenderAdded, trackerTestStart.Add(11 * time.Second)},
				{contractEvents.TopicMWSSessionUp, trackerTestStart.Add(12 * time.Second)},
			},
		},
		{
			name: "session already live while an added member is being confirmed",
			run: func(h *trackerHarness) {
				member := knownTrackerMember("node-1", 100)

				h.members(h.at(0))
				h.members(h.at(time.Second), member)
				h.session(h.at(2*time.Second), "node-1", "offline", "live", "")
				h.members(h.at(11*time.Second), member)
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSExtenderAdded, trackerTestStart.Add(11 * time.Second)},
				{contractEvents.TopicMWSSessionUp, trackerTestStart.Add(2 * time.Second)},
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newTrackerHarness()

			test.run(h)
			assertTrackerEvents(t, h.events, test.want)
		})
	}
}

func TestTrackerPendingRequestBudget(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 100))
	h.backhaul(h.at(time.Second), trackerMAC("node-1"), false)

	for second := 11; second <= 81; second += 10 {
		h.tick(h.at(time.Duration(second) * time.Second))
	}

	h.tick(h.at(91 * time.Second))
	assertTrackerEvents(t, h.events, []expectedTrackerEvent{
		{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(time.Second)},
	})

	if h.reads != 8 {
		t.Fatalf("member-list requests = %d; want eight before the ninety-second bound", h.reads)
	}

	h.tick(h.at(101 * time.Second))

	if h.reads != 8 {
		t.Fatalf("member-list requests after pending ended = %d; want eight", h.reads)
	}
}

func TestTrackerIncidentDeadlineUsesTrackerClock(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 100))
	h.clock.Set(h.at(20 * time.Second))
	h.add(h.tracker.ApplyBackhaul(BackhaulSignal{
		MAC:       trackerMAC("node-1"),
		Connected: false,
		At:        h.at(time.Second),
	}))
	h.tick(h.at(109 * time.Second))

	if len(h.events) != 0 {
		t.Fatalf("events before ninety seconds on tracker clock = %#v; want none", h.events)
	}

	h.tick(h.at(110 * time.Second))
	assertTrackerEvents(t, h.events, []expectedTrackerEvent{
		{contractEvents.TopicMWSExtenderDisconnected, h.at(time.Second)},
	})
}

func TestTrackerAuthDeadlineUsesTrackerClock(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 100))
	h.clock.Set(h.at(20 * time.Second))
	h.add(h.tracker.ApplySession(SessionSignal{
		CID:    "node-1",
		MAC:    trackerMAC("node-1"),
		Name:   "node-1",
		From:   "live",
		To:     "dead",
		Reason: "auth",
		At:     h.at(time.Second),
	}))
	h.tick(h.at(34 * time.Second))

	if len(h.events) != 0 {
		t.Fatalf("events before fifteen seconds on tracker clock = %#v; want none", h.events)
	}

	h.tick(h.at(35 * time.Second))
	assertTrackerEvents(t, h.events, []expectedTrackerEvent{
		{contractEvents.TopicMWSSessionDown, h.at(time.Second)},
	})

	h.tick(h.at(91 * time.Second))
	h.tick(h.at(2 * time.Minute))

	if h.reads != 0 {
		t.Fatalf("member-list requests during auth wait = %d; want none", h.reads)
	}
}

func TestTrackerEnumerationRequestsOnlyWhenNeeded(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 100))
	h.tick(h.at(time.Minute))
	h.tick(h.at(2 * time.Minute))

	if h.reads != 0 {
		t.Fatalf("member-list requests without pending evidence = %d; want none", h.reads)
	}

	h.members(h.at(121 * time.Second))
	h.tick(h.at(131 * time.Second))

	if h.reads != 1 {
		t.Fatalf("member-list requests after an absent node = %d; want one", h.reads)
	}
}

func TestTrackerLinkEvidence(t *testing.T) {
	tests := []struct {
		name string
		run  func(*trackerHarness)
		want string
	}{
		{
			name: "member list uses wired link",
			run: func(h *trackerHarness) {
				member := knownTrackerMember("node-1", 100)
				member.Link = "wired"

				h.members(h.at(0), member)
				h.members(h.at(time.Second), goneTrackerMember("node-1"))

				member.SystemUptime = 132

				h.members(h.at(32*time.Second), member)
			},
			want: "wired",
		},
		{
			name: "backhaul line uses Wi-Fi link",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.members(h.at(time.Second), goneTrackerMember("node-1"))
				h.backhaul(h.at(2*time.Second), trackerMAC("node-1"), true)
			},
			want: "wifi",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newTrackerHarness()

			test.run(h)

			if len(h.events) != 2 {
				t.Fatalf("events = %#v; want disconnect and connect", h.events)
			}

			payload, ok := h.events[1].Payload.(contractEvents.MWSExtenderConnectedPayload)

			if !ok || payload.Link == nil || *payload.Link != test.want {
				t.Fatalf("connected payload = %#v; want link %q", h.events[1].Payload, test.want)
			}
		})
	}
}

func TestTrackerReviewRegressions(t *testing.T) {
	tests := []struct {
		name string
		run  func(*trackerHarness)
		want []expectedTrackerEvent
	}{
		{
			name: "frozen uptime during restart is not a return",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 433))
				h.session(h.at(4*time.Second), "node-1", "live", "dead", "restart")
				h.members(h.at(34*time.Second), knownTrackerMember("node-1", 433))
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSSessionDown, trackerTestStart.Add(4 * time.Second)},
				{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(4 * time.Second)},
			},
		},
		{
			name: "uptime that advanced from before leave does not end pending",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 380))
				h.backhaul(h.at(50*time.Second), trackerMAC("node-1"), false)
				h.members(h.at(62*time.Second), knownTrackerMember("node-1", 428))
				h.backhaul(h.at(100*time.Second), trackerMAC("node-1"), true)
				h.members(h.at(130*time.Second), knownTrackerMember("node-1", 55))
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(50 * time.Second)},
				{contractEvents.TopicMWSExtenderConnected, trackerTestStart.Add(100 * time.Second)},
			},
		},
		{
			name: "gone list inside return grace does not start another incident",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.members(h.at(time.Second), goneTrackerMember("node-1"))
				h.backhaul(h.at(5*time.Second), trackerMAC("node-1"), true)
				h.members(h.at(20*time.Second), goneTrackerMember("node-1"))
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(time.Second)},
				{contractEvents.TopicMWSExtenderConnected, trackerTestStart.Add(5 * time.Second)},
			},
		},
		{
			name: "removal transition before absent list publishes removed only",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.session(h.at(10*time.Second), "node-1", "live", "dead", "unreachable")
				h.members(h.at(10 * time.Second))
				h.members(h.at(20 * time.Second))
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSExtenderRemoved, trackerTestStart.Add(20 * time.Second)},
			},
		},
		{
			name: "disabled transition waits two seconds when features stay off",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.session(h.at(time.Second), "node-1", "live", "dead", "disabled")
				h.members(h.at(2*time.Second), knownTrackerMember("node-1", 102))
				h.tick(h.at(2 * time.Second))
				h.tick(h.at(3 * time.Second))
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSSessionDown, trackerTestStart.Add(time.Second)},
			},
		},
		{
			name: "first return time survives later session and reboot evidence",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 433))
				h.backhaul(h.at(time.Second), trackerMAC("node-1"), false)
				h.session(h.at(time.Second), "node-1", "live", "dead", "disabled")
				h.tick(h.at(2 * time.Second))
				h.backhaul(h.at(54*time.Second), trackerMAC("node-1"), true)
				h.session(h.at(70*time.Second), "node-1", "dead", "live", "")
				h.members(h.at(75*time.Second), knownTrackerMember("node-1", 51))
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSSessionDown, trackerTestStart.Add(time.Second)},
				{contractEvents.TopicMWSSessionUp, trackerTestStart.Add(70 * time.Second)},
				{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(time.Second)},
				{contractEvents.TopicMWSExtenderConnected, trackerTestStart.Add(54 * time.Second)},
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newTrackerHarness()

			test.run(h)
			assertTrackerEvents(t, h.events, test.want)
		})
	}
}

func TestTrackerUptimeContactFollowsClockAndUptime(t *testing.T) {
	t.Run("wall clock step does not stale contact", func(t *testing.T) {
		start := time.Now()
		var elapsed time.Duration
		var wallStep int64
		now := func() time.Time {
			return trackerMoveWall(start.Add(elapsed), wallStep)
		}
		tracker := NewTracker(TrackerConfig{Now: now})
		var events []TrackerEvent

		for second := 0; second <= 700; second++ {
			elapsed = time.Duration(second) * time.Second

			if second == 121 {
				wallStep = 3600
			}

			if second%10 == 0 && (second <= 120 || second >= 130) {
				member := knownTrackerMember("node-1", float64(1000+second-3))
				output := tracker.ApplyMembers(MembersSignal{At: now(), Members: []Member{member}})
				events = append(events, output.Events...)
			}

			if second == 303 {
				at := now().Round(0).Add(-3 * time.Second)
				output := tracker.ApplyBackhaul(BackhaulSignal{MAC: trackerMAC("node-1"), At: at})
				events = append(events, output.Events...)
			}

			events = append(events, tracker.Tick().Events...)
		}

		if len(events) != 0 {
			t.Fatalf("events after wall clock step = %#v; want none while uptime advances", events)
		}
	})

	t.Run("slow uptime drift does not stale contact", func(t *testing.T) {
		h := newTrackerHarness()
		const minutes = 30 * 24 * 60
		const uptimeRate = 1 - 40e-6

		for minute := 0; minute <= minutes; minute++ {
			elapsed := time.Duration(minute) * time.Minute
			member := knownTrackerMember("node-1", 5000+elapsed.Seconds()*uptimeRate)

			h.members(h.at(elapsed), member)
		}

		end := time.Duration(minutes) * time.Minute

		h.logRead(h.at(end+time.Second), context.DeadlineExceeded)
		h.logRead(h.at(end+11*time.Second), context.DeadlineExceeded)
		h.members(h.at(end+time.Minute), knownTrackerMember("node-1", 5000+(end+time.Minute).Seconds()*uptimeRate))
		h.members(h.at(end+2*time.Minute), knownTrackerMember("node-1", 5000+(end+2*time.Minute).Seconds()*uptimeRate))

		assertTrackerEvents(t, h.events, nil)
	})
}

func TestTrackerQuickLeaveFlapsDoNotReconnectDeadNode(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 4998))

	for second := 1; second <= 420; second++ {
		now := h.at(time.Duration(second) * time.Second)

		h.clock.Set(now)

		if second >= 100 && second <= 300 && second%15 == 0 {
			at := h.at(time.Duration(second-2) * time.Second)

			h.add(h.tracker.ApplyBackhaul(BackhaulSignal{MAC: trackerMAC("node-1"), At: at}))
		}

		if second >= 100 && second < 300 && second%15 == 2 {
			at := h.at(time.Duration(second-1) * time.Second)

			h.add(h.tracker.ApplyBackhaul(BackhaulSignal{MAC: trackerMAC("node-1"), Connected: true, At: at}))
		}

		if second%10 == 0 {
			heard := min(second, 298)
			member := knownTrackerMember("node-1", float64(5000+heard-2))

			h.add(h.tracker.ApplyMembers(MembersSignal{At: now, Members: []Member{member}}))
		}

		h.add(h.tracker.Tick())
	}

	assertTrackerEvents(t, h.events, []expectedTrackerEvent{
		{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(298 * time.Second)},
	})
}

func TestTrackerLateEvidenceAndGoneMemberKeepLastLink(t *testing.T) {
	t.Run("late leave after return is ignored", func(t *testing.T) {
		h := newTrackerHarness()

		h.members(h.at(0), knownTrackerMember("node-1", 100))
		h.members(h.at(time.Second), goneTrackerMember("node-1"))
		h.backhaul(h.at(3*time.Second), trackerMAC("node-1"), true)
		h.backhaul(h.at(2*time.Second), trackerMAC("node-1"), false)
		h.tick(h.at(93 * time.Second))

		assertTrackerEvents(t, h.events, []expectedTrackerEvent{
			{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(time.Second)},
			{contractEvents.TopicMWSExtenderConnected, trackerTestStart.Add(3 * time.Second)},
		})
	})

	t.Run("gone member keeps last known link", func(t *testing.T) {
		h := newTrackerHarness()
		member := knownTrackerMember("node-1", 100)
		member.Link = "wired"

		h.members(h.at(0), member)
		h.members(h.at(time.Second), goneTrackerMember("node-1"))

		if len(h.events) != 1 {
			t.Fatalf("events = %#v; want one disconnect", h.events)
		}

		payload, ok := h.events[0].Payload.(contractEvents.MWSExtenderDisconnectedPayload)

		if !ok || payload.Link == nil || *payload.Link != "wired" {
			t.Fatalf("disconnect payload = %#v; want last known wired link", h.events[0].Payload)
		}
	})
}

func TestTrackerBackhaulMACUsesLastFiveBytesAndRejectsAmbiguous(t *testing.T) {
	t.Run("first byte differs", func(t *testing.T) {
		h := newTrackerHarness()
		member := knownTrackerMember("node-1", 100)
		member.MAC = "02:11:22:33:44:55"
		gone := goneTrackerMember("node-1")
		gone.MAC = member.MAC

		h.members(h.at(0), member)
		h.members(h.at(time.Second), gone)
		h.backhaul(h.at(2*time.Second), "0a:11:22:33:44:55", true)

		if len(h.events) != 2 {
			t.Fatalf("events = %#v; want disconnect and return", h.events)
		}

		connected, ok := h.events[1].Payload.(contractEvents.MWSExtenderConnectedPayload)

		if !ok || connected.MAC != member.MAC || connected.Link == nil || *connected.Link != "wifi" {
			t.Fatalf("connected payload = %#v; want member MAC and Wi-Fi link", h.events[1].Payload)
		}
	})

	t.Run("shared suffix is ambiguous", func(t *testing.T) {
		h := newTrackerHarness()
		first := knownTrackerMember("node-1", 100)
		second := knownTrackerMember("node-2", 200)
		first.MAC, second.MAC = "02:11:22:33:44:55", "0a:11:22:33:44:55"
		firstGone, secondGone := goneTrackerMember("node-1"), goneTrackerMember("node-2")
		firstGone.MAC, secondGone.MAC = first.MAC, second.MAC

		h.members(h.at(0), first, second)
		h.members(h.at(time.Second), firstGone, secondGone)
		h.backhaul(h.at(2*time.Second), "06:11:22:33:44:55", true)

		if len(h.events) != 2 {
			t.Fatalf("events = %#v; ambiguous line must be ignored", h.events)
		}
	})
}

func TestTrackerPayloadFields(t *testing.T) {
	type linkPayloadFields struct {
		mac   string
		cid   *string
		name  *string
		iface *string
		band  *string
	}

	h := newTrackerHarness()
	member := knownTrackerMember("node-1", 100)
	member.Name = "Buddy 6"

	h.members(h.at(0), member)

	band := "5ghz"

	h.backhaulSignal(BackhaulSignal{
		MAC:       trackerMAC("node-1"),
		Iface:     "WifiMaster1/Backhaul0",
		Band:      &band,
		Connected: false,
		At:        h.at(time.Second),
	})
	h.tick(h.at(91 * time.Second))
	h.backhaulSignal(BackhaulSignal{
		MAC:       trackerMAC("node-1"),
		Iface:     "WifiMaster1/Backhaul0",
		Band:      &band,
		Connected: true,
		At:        h.at(92 * time.Second),
	})

	if len(h.events) != 2 {
		t.Fatalf("events = %#v; want disconnect and connect", h.events)
	}

	for _, event := range h.events {
		var payload linkPayloadFields
		var ok bool

		switch value := event.Payload.(type) {
		case contractEvents.MWSExtenderDisconnectedPayload:
			payload = linkPayloadFields{value.MAC, value.Cid, value.Name, value.Iface, value.Band}
			ok = true
		case contractEvents.MWSExtenderConnectedPayload:
			payload = linkPayloadFields{value.MAC, value.Cid, value.Name, value.Iface, value.Band}
			ok = true
		}

		if !ok || payload.mac != member.MAC || payload.cid == nil || *payload.cid != member.CID || payload.name == nil || *payload.name != "Buddy 6" {
			t.Errorf("%s payload identity = %#v", event.Topic, event.Payload)
		}

		if payload.iface == nil || *payload.iface != "WifiMaster1/Backhaul0" || payload.band == nil || *payload.band != band {
			t.Errorf("%s payload signal fields = %#v", event.Topic, event.Payload)
		}
	}
}

func TestTrackerExtenderFactsUseObservedClockAndExplicitRestartSignals(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 100))

	// Device log times are shifted from mndwd's observation times. The outage duration follows the tracker clock.
	h.clock.Set(h.at(3 * time.Second))
	h.add(h.tracker.ApplyBackhaul(BackhaulSignal{
		MAC: trackerMAC("node-1"), Connected: false, At: h.at(time.Second),
	}))
	h.tick(h.at(93 * time.Second))
	h.clock.Set(h.at(100 * time.Second))
	h.add(h.tracker.ApplyBackhaul(BackhaulSignal{
		MAC: trackerMAC("node-1"), Connected: true, At: h.at(98 * time.Second),
	}))

	connected := h.events[len(h.events)-1].Payload.(contractEvents.MWSExtenderConnectedPayload)

	if connected.DownMs == nil || *connected.DownMs != int64(97*time.Second/time.Millisecond) {
		t.Fatalf("down_ms = %v; want 97000 from first tracker observation", connected.DownMs)
	}

	if connected.Rebooted != nil {
		t.Fatalf("rebooted = %v; no reboot was observed", connected.Rebooted)
	}

	h.session(h.at(101*time.Second), "node-1", "live", "dead", "restart")

	disconnected := h.events[len(h.events)-1].Payload.(contractEvents.MWSExtenderDisconnectedPayload)

	if disconnected.Reason == nil || *disconnected.Reason != "restart" {
		t.Fatalf("restart disconnect reason = %v; want restart", disconnected.Reason)
	}

	member := knownTrackerMember("node-1", 1)

	h.members(h.at(103*time.Second), member)

	rebooted := h.events[len(h.events)-1].Payload.(contractEvents.MWSExtenderConnectedPayload)

	if rebooted.Rebooted == nil || !*rebooted.Rebooted {
		t.Fatalf("rebooted = %v; want proven uptime regression", rebooted.Rebooted)
	}
}

func TestTrackerStartsDownDurationAgainAfterShortReturn(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 100))
	h.backhaul(h.at(10*time.Second), trackerMAC("node-1"), false)
	h.backhaul(h.at(20*time.Second), trackerMAC("node-1"), true)
	h.backhaul(h.at(30*time.Second), trackerMAC("node-1"), false)
	h.tick(h.at(120 * time.Second))
	h.backhaul(h.at(130*time.Second), trackerMAC("node-1"), true)

	connected := h.events[len(h.events)-1].Payload.(contractEvents.MWSExtenderConnectedPayload)

	if connected.DownMs == nil || *connected.DownMs != int64(100*time.Second/time.Millisecond) {
		t.Fatalf("down_ms after second loss = %v; want 100000 from second leave", connected.DownMs)
	}
}

func TestTrackerKeepsRestartReasonWhenMemberIsGoneFromList(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 100))
	h.session(h.at(10*time.Second), "node-1", "live", "dead", "restart")
	h.members(h.at(11*time.Second), goneTrackerMember("node-1"))

	var disconnected *contractEvents.MWSExtenderDisconnectedPayload

	for _, event := range h.events {
		if event.Topic == contractEvents.TopicMWSExtenderDisconnected {
			payload := event.Payload.(contractEvents.MWSExtenderDisconnectedPayload)
			disconnected = &payload
		}
	}

	if disconnected == nil || disconnected.Reason == nil || *disconnected.Reason != "restart" {
		t.Fatalf("disconnected payload = %#v; want restart reason after member disappears", disconnected)
	}
}

func TestTrackerDoesNotInventReasonWhenGoneMemberAppearsInList(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 100))
	h.members(h.at(time.Second), goneTrackerMember("node-1"))

	if len(h.events) != 1 || h.events[0].Topic != contractEvents.TopicMWSExtenderDisconnected {
		t.Fatalf("events = %#v; want one extender disconnect", h.events)
	}

	disconnected := h.events[0].Payload.(contractEvents.MWSExtenderDisconnectedPayload)

	if disconnected.Reason != nil {
		t.Fatalf("disconnect reason = %q; absent member list gives no reason", *disconnected.Reason)
	}
}

func TestTrackerOmitsNegativeDownDurationWhenObservationClockMovesBack(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 100))
	h.backhaul(h.at(10*time.Second), trackerMAC("node-1"), false)
	h.tick(h.at(101 * time.Second))
	h.clock.Set(h.at(5 * time.Second))
	h.add(h.tracker.ApplyBackhaul(BackhaulSignal{
		MAC: trackerMAC("node-1"), Connected: true, At: h.at(11 * time.Second),
	}))

	connected := h.events[len(h.events)-1].Payload.(contractEvents.MWSExtenderConnectedPayload)

	if connected.DownMs != nil {
		t.Fatalf("down_ms after backwards local observation = %d; want absent", *connected.DownMs)
	}
}

func TestTrackerOmitsDownDurationForARebootSeenInOneObservation(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 100))
	h.members(h.at(2*time.Second), knownTrackerMember("node-1", 1))

	if len(h.events) != 2 || h.events[0].Topic != contractEvents.TopicMWSExtenderDisconnected ||
		h.events[1].Topic != contractEvents.TopicMWSExtenderConnected {
		t.Fatalf("events = %#v; want inferred down/up", h.events)
	}

	connected := h.events[1].Payload.(contractEvents.MWSExtenderConnectedPayload)

	if connected.Rebooted == nil || !*connected.Rebooted {
		t.Fatalf("rebooted = %v; want proven uptime regression", connected.Rebooted)
	}

	if connected.DownMs != nil {
		t.Fatalf("down_ms = %v; one-observation reboot has no known outage duration", connected.DownMs)
	}
}

func TestTrackerOmitsDownDurationWhenItStartsDuringAnOutage(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), goneTrackerMember("node-1"))
	h.members(h.at(time.Second), knownTrackerMember("node-1", 1))

	if len(h.events) != 1 || h.events[0].Topic != contractEvents.TopicMWSExtenderConnected {
		t.Fatalf("events = %#v; want reconnect only", h.events)
	}

	connected := h.events[0].Payload.(contractEvents.MWSExtenderConnectedPayload)

	if connected.DownMs != nil || connected.Rebooted != nil {
		t.Fatalf("unknown outage facts = down_ms:%v rebooted:%v; want absent", connected.DownMs, connected.Rebooted)
	}
}

func TestTrackerFailureAndReturnRules(t *testing.T) {
	tests := []struct {
		name string
		run  func(*trackerHarness)
		want []expectedTrackerEvent
	}{
		{
			name: "leave after a return starts a new return window",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 433))
				h.backhaul(h.at(time.Second), trackerMAC("node-1"), false)
				h.backhaul(h.at(4*time.Second), trackerMAC("node-1"), true)
				h.backhaul(h.at(5*time.Second), trackerMAC("node-1"), false)
				h.backhaul(h.at(6*time.Second), trackerMAC("node-1"), true)
				h.members(h.at(10*time.Second), knownTrackerMember("node-1", 5))
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(5 * time.Second)},
				{contractEvents.TopicMWSExtenderConnected, trackerTestStart.Add(6 * time.Second)},
			},
		},
		{
			name: "one failed log read does not prove unreachable",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.logRead(h.at(time.Second), context.DeadlineExceeded)
				h.tick(h.at(100 * time.Second))
			},
			want: nil,
		},
		{
			name: "nonnetwork error resets failed read count",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.logRead(h.at(time.Second), context.DeadlineExceeded)
				h.logRead(h.at(2*time.Second), context.Canceled)
				h.logRead(h.at(3*time.Second), context.DeadlineExceeded)
				h.tick(h.at(100 * time.Second))
			},
			want: nil,
		},
		{
			name: "successful log read resets failed read count",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.logRead(h.at(time.Second), context.DeadlineExceeded)
				h.logRead(h.at(2*time.Second), nil)
				h.logRead(h.at(3*time.Second), context.DeadlineExceeded)
				h.tick(h.at(100 * time.Second))
			},
			want: nil,
		},
		{
			name: "uptime contact resets failed read count",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.logRead(h.at(time.Second), context.DeadlineExceeded)
				h.logRead(h.at(2*time.Second), context.DeadlineExceeded)
				h.members(h.at(30*time.Second), knownTrackerMember("node-1", 130))
				h.logRead(h.at(31*time.Second), context.DeadlineExceeded)
				h.tick(h.at(122 * time.Second))
			},
			want: nil,
		},
		{
			name: "advancing uptime prevents unreachable from becoming link loss",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.session(h.at(time.Second), "node-1", "live", "dead", "unreachable")
				h.tick(h.at(3 * time.Second))
				h.logRead(h.at(4*time.Second), context.DeadlineExceeded)
				h.logRead(h.at(5*time.Second), context.DeadlineExceeded)
				h.members(h.at(60*time.Second), knownTrackerMember("node-1", 160))
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSSessionDown, trackerTestStart.Add(time.Second)},
			},
		},
		{
			name: "unreachable session with frozen uptime confirms link loss",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.session(h.at(10*time.Second), "node-1", "live", "dead", "unreachable")
				h.tick(h.at(12 * time.Second))
				h.members(h.at(60*time.Second), knownTrackerMember("node-1", 100))

				if len(h.events) != 1 {
					t.Fatalf("events at sixty seconds of frozen uptime = %#v; want session_down only", h.events)
				}

				h.members(h.at(61*time.Second), knownTrackerMember("node-1", 100))
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSSessionDown, trackerTestStart.Add(10 * time.Second)},
				{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(10 * time.Second)},
			},
		},
		{
			name: "successful log read is return evidence",
			run: func(h *trackerHarness) {
				h.members(h.at(0), knownTrackerMember("node-1", 100))
				h.members(h.at(time.Second), goneTrackerMember("node-1"))
				h.logRead(h.at(2*time.Second), nil)
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSExtenderDisconnected, trackerTestStart.Add(time.Second)},
				{contractEvents.TopicMWSExtenderConnected, trackerTestStart.Add(2 * time.Second)},
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newTrackerHarness()

			test.run(h)
			assertTrackerEvents(t, h.events, test.want)
		})
	}
}

func TestTrackerSessionAndMembershipPayloads(t *testing.T) {
	h := newTrackerHarness()
	member := knownTrackerMember("node-1", 100)
	member.Name = "Buddy 6"

	h.members(h.at(0))
	h.members(h.at(time.Second), member)
	h.session(h.at(2*time.Second), "node-1", "live", "dead", "disabled")
	h.tick(h.at(3 * time.Second))
	h.session(h.at(4*time.Second), "node-1", "dead", "live", "")
	h.members(h.at(11*time.Second), member)
	h.members(h.at(12 * time.Second))
	h.members(h.at(22 * time.Second))

	seen := map[contractEvents.Topic]bool{}

	for _, event := range h.events {
		switch payload := event.Payload.(type) {
		case contractEvents.MWSSessionDownPayload:
			if payload.Cid != member.CID || payload.MAC != member.MAC || payload.Name == nil || *payload.Name != "Buddy 6" || payload.Reason != "disabled" {
				t.Errorf("session down payload = %#v", payload)
			}

			seen[event.Topic] = true
		case contractEvents.MWSSessionUpPayload:
			if payload.Cid != member.CID || payload.MAC != member.MAC || payload.Name == nil || *payload.Name != "Buddy 6" {
				t.Errorf("session up payload = %#v", payload)
			}

			seen[event.Topic] = true
		case contractEvents.MWSExtenderAddedPayload:
			if payload.Cid != member.CID || payload.MAC != member.MAC || payload.Name == nil || *payload.Name != "Buddy 6" {
				t.Errorf("extender added payload = %#v", payload)
			}

			seen[event.Topic] = true
		case contractEvents.MWSExtenderRemovedPayload:
			if payload.Cid != member.CID || payload.MAC != member.MAC || payload.Name == nil || *payload.Name != "Buddy 6" {
				t.Errorf("extender removed payload = %#v", payload)
			}

			seen[event.Topic] = true
		}
	}

	for _, topic := range []contractEvents.Topic{
		contractEvents.TopicMWSSessionDown,
		contractEvents.TopicMWSSessionUp,
		contractEvents.TopicMWSExtenderAdded,
		contractEvents.TopicMWSExtenderRemoved,
	} {
		if !seen[topic] {
			t.Errorf("topic %s payload was not checked", topic)
		}
	}
}

func TestTrackerCarriesEarlySessionIntoFirstMemberList(t *testing.T) {
	h := newTrackerHarness()
	member := knownTrackerMember("node-1", 100)

	h.session(h.at(0), "node-1", "offline", "live", "")
	h.members(h.at(time.Second), member)
	h.clock.Set(h.at(2 * time.Second))
	h.add(h.tracker.DisableAt(h.at(2*time.Second), nil))

	assertTrackerEvents(t, h.events, []expectedTrackerEvent{{
		topic: contractEvents.TopicMWSSessionDown,
		at:    h.at(2 * time.Second),
	}})
}

func TestTrackerFailedEnumerationCountsTowardReadCadence(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 100))
	h.backhaul(h.at(time.Second), trackerMAC("node-1"), false)
	h.tick(h.at(11 * time.Second))

	h.clock.Set(h.at(11 * time.Second))
	h.add(h.tracker.ApplyMembers(MembersSignal{At: h.at(11 * time.Second), Err: context.DeadlineExceeded}))
	h.tick(h.at(12 * time.Second))

	if h.reads != 1 {
		t.Fatalf("member-list requests one second after failed read = %d; want one", h.reads)
	}

	h.tick(h.at(21 * time.Second))

	if h.reads != 2 {
		t.Fatalf("member-list requests ten seconds after failed read = %d; want two", h.reads)
	}
}

func TestTrackerReturnExtendsPendingReadWindow(t *testing.T) {
	h := newTrackerHarness()

	h.members(h.at(0), knownTrackerMember("node-1", 100))
	h.backhaul(h.at(time.Second), trackerMAC("node-1"), false)
	h.backhaul(h.at(85*time.Second), trackerMAC("node-1"), true)
	h.tick(h.at(91 * time.Second))

	if h.reads != 1 {
		t.Fatalf("member-list requests six seconds after return = %d; want one pending request", h.reads)
	}

	h.tick(h.at(175 * time.Second))

	assertTrackerEvents(t, h.events, nil)
}

type trackerSimSpan struct {
	from int
	to   int
}

type trackerSimLine struct {
	at    int
	up    bool
	delay int
}

type trackerSimNode struct {
	cid          string
	bootBefore   int
	down         []trackerSimSpan
	boots        []int
	noNet        []trackerSimSpan
	nolink       []trackerSimSpan
	removedAt    int
	session      bool
	restartAt    int
	wired        bool
	backhaulLog  []trackerSimLine
	skipLogReads bool
}

func (n *trackerSimNode) member(at int) (Member, bool) {
	if n.removedAt > 0 && at >= n.removedAt {
		return Member{}, false
	}

	mac := trackerMAC(n.cid)
	last := -1000

	for sample := at; sample >= -200; sample-- {
		if (sample+900)%9 == 0 && n.contact(sample) && n.contact(sample-18) {
			last = sample

			break
		}
	}

	if at-last > 114 {
		member := Member{CID: n.cid, MAC: mac, Name: n.cid}

		if n.contact(at) {
			member.IP = "192.0.2.10"
			member.HasBackhaul = true
		}

		return member, true
	}

	link := "wifi"

	if n.wired {
		link = "wired"
	}

	return Member{
		CID:          n.cid,
		MAC:          mac,
		Name:         n.cid,
		IP:           "192.0.2.10",
		Link:         link,
		HasBackhaul:  true,
		SystemUptime: float64(n.uptimeAt(last)),
		HasUptime:    true,
	}, true
}

func (n *trackerSimNode) contact(at int) bool {
	return !trackerSimIn(n.down, at) && !trackerSimIn(n.nolink, at)
}

func (n *trackerSimNode) reach(at int) bool {
	return n.contact(at) && !trackerSimIn(n.noNet, at)
}

func (n *trackerSimNode) uptimeAt(at int) int {
	uptime := at + n.bootBefore

	for _, boot := range n.boots {
		if at >= boot {
			uptime = at - boot
		}
	}

	return uptime
}

func trackerSimIn(spans []trackerSimSpan, at int) bool {
	for _, span := range spans {
		if at >= span.from && at < span.to {
			return true
		}
	}

	return false
}

type trackerSimSession struct {
	live     bool
	strikes  int
	boot     int
	lostAt   int
	holdTill int
	backAt   int
	started  int
}

type trackerSimulation struct {
	nodes        []*trackerSimNode
	end          int
	base         time.Time
	events       []TrackerEvent
	publishedAt  []time.Time
	listTimes    []int
	trackerReads int
}

func (s *trackerSimulation) run() {
	if s.base.IsZero() {
		s.base = trackerTestStart
	}

	now := s.base
	tracker := NewTracker(TrackerConfig{Now: func() time.Time { return now }})
	at := func(offset int) time.Time { return s.base.Add(time.Duration(offset) * time.Second) }
	request := false
	sessions := make(map[string]*trackerSimSession, len(s.nodes))

	for _, node := range s.nodes {
		sessions[node.cid] = &trackerSimSession{lostAt: -10000}
	}

	emit := func(output TrackerOutput) {
		for _, event := range output.Events {
			s.events = append(s.events, event)
			s.publishedAt = append(s.publishedAt, now)
		}

		if output.RequestEnumeration {
			request = true
			s.trackerReads++
		}
	}

	bootCount := func(node *trackerSimNode, second int) int {
		count := 0

		for _, boot := range node.boots {
			if second >= boot {
				count++
			}
		}

		return count
	}

	sessionSignal := func(node *trackerSimNode, from, to, reason string, second int) {
		emit(tracker.ApplySession(SessionSignal{
			CID:    node.cid,
			MAC:    trackerMAC(node.cid),
			Name:   node.cid,
			From:   from,
			To:     to,
			Reason: reason,
			At:     at(second),
		}))
	}

	dropSession := func(node *trackerSimNode, reason string, second int) {
		session := sessions[node.cid]
		session.live, session.strikes, session.lostAt = false, 0, second

		sessionSignal(node, "live", "dead", reason, second)
	}

	list := func(second int) {
		s.listTimes = append(s.listTimes, second)
		members := make([]Member, 0, len(s.nodes))
		present := make(map[string]Member, len(s.nodes))

		for _, node := range s.nodes {
			if member, ok := node.member(second); ok {
				members = append(members, member)
				present[node.cid] = member
			}
		}

		for _, node := range s.nodes {
			session := sessions[node.cid]
			member, exists := present[node.cid]

			if session.live && (!exists || member.IP == "") {
				dropSession(node, "unreachable", second)
			}
		}

		emit(tracker.ApplyMembers(MembersSignal{At: at(second), Members: members}))

		for _, node := range s.nodes {
			session := sessions[node.cid]
			member, exists := present[node.cid]

			if node.session && !session.live && exists && member.IP != "" && second >= session.holdTill && node.reach(second) && session.backAt == 0 {
				session.backAt = second + 2
			}
		}
	}

	for second := 0; second <= s.end; second++ {
		now = at(second)

		for _, node := range s.nodes {
			session := sessions[node.cid]

			for _, line := range node.backhaulLog {
				if line.at+line.delay == second {
					mac := trackerMAC(node.cid)
					prefix := map[string]string{"02": "08", "04": "0e"}[mac[:2]]
					lineMAC := prefix + mac[2:]

					emit(tracker.ApplyBackhaul(BackhaulSignal{
						MAC:       lineMAC,
						Iface:     "WifiMaster1/Backhaul0",
						Connected: line.up,
						At:        at(line.at),
					}))
				}
			}

			if node.restartAt > 0 && second == node.restartAt && session.live {
				dropSession(node, "restart", second)

				session.holdTill, session.lostAt = second+30, second+30
			}

			if session.backAt == second && second > 0 {
				session.backAt = 0

				if node.reach(second) {
					session.live, session.boot, session.started, session.lostAt = true, bootCount(node, second), second, -10000

					sessionSignal(node, "establishing", "live", "", second)
				}
			}

			if !node.skipLogReads && session.live && (second-session.started)%10 == 1 {
				switch {
				case node.reach(second) && bootCount(node, second) != session.boot:
					dropSession(node, "auth", second)
				case node.reach(second):
					emit(tracker.ApplyLogRead(LogReadSignal{CID: node.cid, At: now, HighestID: 300 + node.uptimeAt(second)*2}))
				}
			}

			if !node.skipLogReads && session.live && (second-session.started)%10 == 6 && second-5 > session.started && !node.reach(second-5) {
				emit(tracker.ApplyLogRead(LogReadSignal{CID: node.cid, At: now, Err: context.DeadlineExceeded}))
			}
		}

		reconnect := false

		for _, node := range s.nodes {
			session := sessions[node.cid]

			if node.session && !session.live && second >= session.lostAt && second-session.lostAt < 300 {
				reconnect = true
			}
		}

		if second%60 == 0 {
			request = false

			list(second)

			for _, node := range s.nodes {
				session := sessions[node.cid]

				if !session.live {
					continue
				}

				if !node.reach(second) {
					session.strikes++

					if session.strikes >= 2 {
						dropSession(node, "unreachable", second)
					}
				} else {
					session.strikes = 0
				}
			}
		} else if request {
			request = false

			list(second)
		} else if reconnect && second%10 == 3 {
			list(second)
		}

		emit(tracker.Tick())
	}
}

func TestTrackerDaemonTimelines(t *testing.T) {
	// Member lists in these timelines are model-generated from uptime and contact states.
	baseAt := func(minute, second int) time.Time {
		return time.Date(2026, time.December, 28, 20, minute, second, 0, time.UTC)
	}

	newNode := func(cid string, session bool) *trackerSimNode {
		return &trackerSimNode{cid: cid, session: session, bootBefore: 5000}
	}

	tests := []struct {
		name             string
		make             func() *trackerSimulation
		want             []expectedTrackerEvent
		wantLists        int
		wantTrackerReads int
	}{
		{
			name: "Buddy 6 rebooted over Wi-Fi",
			make: func() *trackerSimulation {
				node := newNode("buddy", true)
				node.restartAt = 13
				node.down = []trackerSimSpan{{from: 17, to: 68}}
				node.boots = []int{37}
				node.backhaulLog = []trackerSimLine{{at: 17, up: false, delay: 3}, {at: 68, up: true, delay: 3}}

				return &trackerSimulation{nodes: []*trackerSimNode{node}, end: 140, base: baseAt(37, 59)}
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSSessionDown, baseAt(37, 59).Add(13 * time.Second)},
				{contractEvents.TopicMWSExtenderDisconnected, baseAt(37, 59).Add(13 * time.Second)},
				{contractEvents.TopicMWSExtenderConnected, baseAt(37, 59).Add(68 * time.Second)},
				{contractEvents.TopicMWSSessionUp, baseAt(37, 59).Add(75 * time.Second)},
			},
			wantLists: 7,
		},
		{
			name: "Buddy 6 power pulled and returned",
			make: func() *trackerSimulation {
				node := newNode("buddy", true)
				node.down = []trackerSimSpan{{from: 47, to: 288}}
				node.boots = []int{254}
				node.backhaulLog = []trackerSimLine{{at: 288, up: true, delay: 3}}
				node.skipLogReads = true

				return &trackerSimulation{nodes: []*trackerSimNode{node}, end: 400, base: baseAt(39, 40)}
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSSessionDown, baseAt(39, 40).Add(120 * time.Second)},
				{contractEvents.TopicMWSExtenderDisconnected, baseAt(39, 40).Add(120 * time.Second)},
				{contractEvents.TopicMWSExtenderConnected, baseAt(39, 40).Add(288 * time.Second)},
				{contractEvents.TopicMWSSessionUp, baseAt(39, 40).Add(295 * time.Second)},
			},
			wantLists: 25,
		},
		{
			name: "Hero 4G+ rebooted over cable",
			make: func() *trackerSimulation {
				node := newNode("hero", true)
				node.restartAt = 50
				node.wired = true
				node.down = []trackerSimSpan{{from: 50, to: 125}}
				node.boots = []int{84}
				node.backhaulLog = []trackerSimLine{{at: 128, up: true, delay: 3}, {at: 151, up: false, delay: 3}}

				return &trackerSimulation{nodes: []*trackerSimNode{node}, end: 200, base: baseAt(45, 30)}
			},
			want: []expectedTrackerEvent{
				{contractEvents.TopicMWSSessionDown, baseAt(45, 30).Add(50 * time.Second)},
				{contractEvents.TopicMWSExtenderDisconnected, baseAt(45, 30).Add(50 * time.Second)},
				{contractEvents.TopicMWSExtenderConnected, baseAt(45, 30).Add(128 * time.Second)},
				{contractEvents.TopicMWSSessionUp, baseAt(45, 30).Add(135 * time.Second)},
			},
			wantLists: 13, wantTrackerReads: 3,
		},
		{
			name: "Hero 4G+ cable pulled and put back",
			make: func() *trackerSimulation {
				node := newNode("hero", true)
				node.wired = true
				node.backhaulLog = []trackerSimLine{{at: 46, up: true, delay: 3}, {at: 236, up: false, delay: 3}}

				return &trackerSimulation{nodes: []*trackerSimNode{node}, end: 330, base: baseAt(48, 20)}
			},
			want: nil, wantLists: 8, wantTrackerReads: 3,
		},
		{
			name: "Buddy 6 backhaul blink at 20:56:36",
			make: func() *trackerSimulation {
				node := newNode("buddy", true)
				node.nolink = []trackerSimSpan{{from: 67, to: 78}, {from: 109, to: 120}}
				node.backhaulLog = []trackerSimLine{{at: 67, up: false, delay: 3}, {at: 78, up: true, delay: 3}, {at: 109, up: false, delay: 3}, {at: 120, up: true, delay: 3}}

				return &trackerSimulation{nodes: []*trackerSimNode{node}, end: 240, base: baseAt(55, 30)}
			},
			want: nil, wantLists: 13, wantTrackerReads: 8,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			simulation := test.make()

			simulation.run()
			assertTrackerEvents(t, simulation.events, test.want)

			if len(simulation.listTimes) != test.wantLists || simulation.trackerReads != test.wantTrackerReads {
				t.Errorf("member reads=%d (tracker requests=%d); want %d (%d)", len(simulation.listTimes), simulation.trackerReads, test.wantLists, test.wantTrackerReads)
			}

			if maxTrackerListsPerMinute(simulation.listTimes) > 8 {
				t.Errorf("member reads per minute = %d; want at most eight", maxTrackerListsPerMinute(simulation.listTimes))
			}
		})
	}
}

type trackerSweepCase struct {
	name    string
	make    func(int) []*trackerSimNode
	pairs   map[string]int
	lossAt  int
	backAt  int
	end     int
	removed bool
}

func trackerDisconnectDelay(event TrackerEvent, publishedAt, base time.Time, phase, lossAt int) int {
	if event.At.After(publishedAt) {
		return -1
	}

	return int(publishedAt.Sub(base).Seconds()) - phase - lossAt
}

func TestTrackerDisconnectDelayUsesPublishTime(t *testing.T) {
	base := trackerTestStart
	event := TrackerEvent{At: base.Add(20 * time.Second)}

	if delay := trackerDisconnectDelay(event, base.Add(150*time.Second), base, 0, 10); delay != 140 {
		t.Fatalf("disconnect delay = %d s; want 140 s from publication", delay)
	}
}

func TestTrackerSweep(t *testing.T) {
	newNode := func(cid string, session bool) *trackerSimNode {
		return &trackerSimNode{cid: cid, session: session, bootBefore: 5000}
	}
	line := func(node *trackerSimNode, at int, up bool, delay int) {
		node.backhaulLog = append(node.backhaulLog, trackerSimLine{at: at, up: up, delay: delay})
	}
	reboot := func(session, lines bool, page, back int) func(int) []*trackerSimNode {
		return func(delay int) []*trackerSimNode {
			node := newNode("a", session)

			if page > 0 {
				node.restartAt = delay + 100 - page
			}

			node.down = []trackerSimSpan{{from: delay + 100, to: delay + back}}
			node.boots = []int{delay + back - 32}

			if lines {
				line(node, delay+100, false, 3)
				line(node, delay+back, true, 3)
			}

			return []*trackerSimNode{node}
		}
	}
	power := func(session, backhaul bool, back int) func(int) []*trackerSimNode {
		return func(delay int) []*trackerSimNode {
			node := newNode("a", session)
			node.down = []trackerSimSpan{{from: delay + 100, to: delay + back}}
			node.boots = []int{delay + back - 32}

			if backhaul {
				line(node, delay+back, true, 3)
			}

			return []*trackerSimNode{node}
		}
	}

	cases := []trackerSweepCase{
		{name: "restart from page, back after 55 s", make: reboot(true, true, 4, 155), pairs: map[string]int{"a": 1}, lossAt: 96, backAt: 155, end: 600},
		{name: "restart from page, back after 160 s", make: reboot(true, true, 4, 260), pairs: map[string]int{"a": 1}, lossAt: 96, backAt: 260, end: 700},
		{name: "reboot elsewhere, Wi-Fi, session", make: reboot(true, true, 0, 150), pairs: map[string]int{"a": 1}, lossAt: 100, backAt: 150, end: 600},
		{name: "reboot elsewhere, Wi-Fi, no session", make: reboot(false, true, 0, 150), pairs: map[string]int{"a": 1}, lossAt: 100, backAt: 150, end: 600},
		{name: "reboot elsewhere, cable, session", make: reboot(true, false, 0, 150), pairs: map[string]int{"a": 1}, lossAt: 100, backAt: 150, end: 600},
		{name: "power off five minutes, Wi-Fi session", make: power(true, true, 400), pairs: map[string]int{"a": 1}, lossAt: 100, backAt: 400, end: 900},
		{name: "power off five minutes, cable session", make: power(true, false, 400), pairs: map[string]int{"a": 1}, lossAt: 100, backAt: 400, end: 900},
		{name: "power off five minutes, no session", make: power(false, true, 400), pairs: map[string]int{"a": 1}, lossAt: 100, backAt: 400, end: 900},
		{name: "five minute Internet outage", make: func(delay int) []*trackerSimNode {
			a, b := newNode("a", true), newNode("b", true)
			a.noNet = []trackerSimSpan{{from: delay + 100, to: delay + 400}}
			b.noNet = a.noNet

			return []*trackerSimNode{a, b}
		}, pairs: map[string]int{}, end: 800},
		{name: "move with both backhaul lines", make: func(delay int) []*trackerSimNode {
			node := newNode("a", true)

			line(node, delay+100, false, 3)
			line(node, delay+106, true, 3)

			node.nolink = []trackerSimSpan{{from: delay + 100, to: delay + 106}}

			return []*trackerSimNode{node}
		}, pairs: map[string]int{}, end: 500},
		{name: "move with leave line only", make: func(delay int) []*trackerSimNode {
			node := newNode("a", true)

			line(node, delay+100, false, 3)

			node.nolink = []trackerSimSpan{{from: delay + 100, to: delay + 106}}

			return []*trackerSimNode{node}
		}, pairs: map[string]int{}, end: 500},
		{name: "backhaul flaps for 400 s", make: func(delay int) []*trackerSimNode {
			node := newNode("a", true)

			for index := 0; index < 20; index++ {
				line(node, delay+100+index*20, false, 3)
				line(node, delay+108+index*20, true, 3)

				node.nolink = append(node.nolink, trackerSimSpan{from: delay + 100 + index*20, to: delay + 108 + index*20})
			}

			return []*trackerSimNode{node}
		}, pairs: map[string]int{}, end: 900},
		{name: "parent and child lose contact", make: func(delay int) []*trackerSimNode {
			parent, child := newNode("a", true), newNode("c", true)
			parent.down, parent.boots = []trackerSimSpan{{from: delay + 100, to: delay + 400}}, []int{delay + 368}
			child.nolink = []trackerSimSpan{{from: delay + 100, to: delay + 415}}

			line(parent, delay+400, true, 3)

			return []*trackerSimNode{parent, child}
		}, pairs: map[string]int{"a": 1, "c": 1}, lossAt: 100, backAt: 400, end: 900},
		{name: "removed from the system", make: func(delay int) []*trackerSimNode {
			node := newNode("a", true)
			node.removedAt = delay + 100

			return []*trackerSimNode{node}
		}, pairs: map[string]int{}, end: 500, removed: true},
	}

	positions := make([]int, 60)

	for index := range positions {
		positions[index] = index
	}

	for _, testCase := range cases {
		wrong, maxLists, maxDisconnectDelay := 0, 0, 0

		for _, delay := range positions {
			simulation := &trackerSimulation{nodes: testCase.make(delay), end: testCase.end + delay}

			simulation.run()

			got := make(map[string][]bool)
			bad := false

			for eventIndex, event := range simulation.events {
				switch payload := event.Payload.(type) {
				case contractEvents.MWSExtenderDisconnectedPayload:
					cid := *payload.Cid
					got[cid] = append(got[cid], false)

					if testCase.lossAt > 0 {
						delaySeconds := trackerDisconnectDelay(event, simulation.publishedAt[eventIndex], simulation.base, delay, testCase.lossAt)
						maxDisconnectDelay = max(maxDisconnectDelay, delaySeconds)
						limit := 185

						for _, node := range simulation.nodes {
							if node.cid == cid && node.session {
								limit = 120
							}
						}

						if delaySeconds < 0 || delaySeconds > limit {
							bad = true
						}
					}
				case contractEvents.MWSExtenderConnectedPayload:
					cid := *payload.Cid
					got[cid] = append(got[cid], true)
				}
			}

			for _, node := range simulation.nodes {
				sequence := got[node.cid]

				if len(sequence) != 2*testCase.pairs[node.cid] {
					bad = true
				}

				for index, connected := range sequence {
					if connected != (index%2 == 1) {
						bad = true
					}
				}
			}

			if testCase.removed {
				for _, event := range simulation.events {
					if event.Topic == contractEvents.TopicMWSSessionDown {
						bad = true
					}
				}
			}

			maxLists = max(maxLists, maxTrackerListsPerMinute(simulation.listTimes))

			if bad || maxTrackerListsPerMinute(simulation.listTimes) > 8 {
				wrong++
			}
		}

		t.Logf("%s: %d/%d wrong, max lists/min %d, max disconnected delay %d s", testCase.name, wrong, len(positions), maxLists, maxDisconnectDelay)

		if wrong != 0 {
			t.Errorf("scenario %q: %d/%d positions had wrong events or too many member reads", testCase.name, wrong, len(positions))
		}
	}
}

func maxTrackerListsPerMinute(reads []int) int {
	maximum := 0

	for start := range reads {
		count := 0

		for end := start; end < len(reads) && reads[end] < reads[start]+60; end++ {
			count++
		}

		maximum = max(maximum, count)
	}

	return maximum
}

func knownTrackerMember(cid string, uptime float64) Member {
	return Member{
		CID:          cid,
		MAC:          trackerMAC(cid),
		Name:         cid,
		IP:           "192.0.2.10",
		Link:         "wifi",
		HasBackhaul:  true,
		SystemUptime: uptime,
		HasUptime:    true,
	}
}

func unknownBackhaulMember(cid string) Member {
	return Member{CID: cid, MAC: trackerMAC(cid), Name: cid, IP: "192.0.2.10", HasBackhaul: true}
}

func goneTrackerMember(cid string) Member {
	return Member{CID: cid, MAC: trackerMAC(cid), Name: cid}
}

func trackerMAC(cid string) string {
	switch cid {
	case "node-1", "buddy":
		return "02:00:00:00:00:01"
	case "node-2", "hero":
		return "02:00:00:00:00:02"
	default:
		return "02:00:00:00:00:03"
	}
}

func assertTrackerEvents(t *testing.T, got []TrackerEvent, want []expectedTrackerEvent) {
	t.Helper()

	if len(got) != len(want) {
		t.Fatalf("events = %#v; want %d events: %#v", got, len(want), want)
	}

	for index := range want {
		if got[index].Topic != want[index].topic || !got[index].At.Equal(want[index].at) {
			t.Errorf("event %d = {%s %s}; want {%s %s}", index, got[index].Topic, got[index].At.Format(time.RFC3339), want[index].topic, want[index].at.Format(time.RFC3339))
		}
	}
}
