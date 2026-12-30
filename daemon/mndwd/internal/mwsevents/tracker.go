package mwsevents

import (
	"strings"
	"sync"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

const (
	trackerLossLimit    = 90 * time.Second
	trackerListInterval = 10 * time.Second
	trackerAuthDelay    = 15 * time.Second
	trackerSessionDelay = 2 * time.Second
	// The controller learns an uptime every 8 to 10 s and may pause for up to 50 s after a change of the backhaul.
	trackerContactMargin  = 20 * time.Second
	trackerContactTimeout = 60 * time.Second
	// After a return the member list still shows the node as gone for a while.
	trackerReturnGrace = 30 * time.Second
)

type TrackerConfig struct {
	Now func() time.Time
}

type TrackerEvent struct {
	Topic   contractEvents.Topic
	Payload any
	At      time.Time
}

type TrackerOutput struct {
	Events             []TrackerEvent
	RequestEnumeration bool
}

type Tracker struct {
	mu              sync.Mutex
	now             func() time.Time
	nodes           map[string]*trackedNode
	pendingSessions map[string]SessionSignal
	initialized     bool
	resetAt         time.Time
	lastRead        time.Time
}

type trackedNode struct {
	member    Member
	confirmed bool
	added     bool
	listedAt  time.Time
	absentAt  time.Time
	// heard is the moment the controller last heard from the node; it follows uptime without depending on wall time.
	heard  time.Time
	readAt time.Time
	uptime float64
	// down and changedAt describe the last link event; a boot before changedAt is already told.
	down         bool
	changedAt    time.Time
	downSince    time.Time
	lastLeave    time.Time
	loss         *trackerLoss
	failures     int
	firstFailure time.Time
	failureSeen  time.Time
	sessionLoss  *trackerSessionLoss
	sessionDown  bool
	hadSession   bool
	sessionUpAt  time.Time
}

// trackerLoss is a suspicion that is neither confirmed nor explained yet.
type trackerLoss struct {
	since       time.Time
	observedAt  time.Time
	lastLeave   time.Time
	deadline    time.Time
	leave       *BackhaulSignal
	backAt      time.Time
	back        *BackhaulSignal
	unreachable bool
}

type trackerSessionLoss struct {
	at       time.Time
	deadline time.Time
	reason   string
}

func NewTracker(config TrackerConfig) *Tracker {
	now := config.Now

	if now == nil {
		now = time.Now
	}

	return &Tracker{now: now, nodes: make(map[string]*trackedNode), pendingSessions: make(map[string]SessionSignal)}
}

func (t *Tracker) Reset() {
	t.ResetAt(t.now())
}

func (t *Tracker) ResetAt(at time.Time) {
	t.mu.Lock()

	defer t.mu.Unlock()

	t.nodes = make(map[string]*trackedNode)
	t.pendingSessions = make(map[string]SessionSignal)
	t.initialized = false

	if at.IsZero() {
		at = t.now()
	}

	t.resetAt = at
	t.lastRead = time.Time{}
}

// DisableAt publishes every active session-down as disabled, ready for a caller to reset the tracker next.
func (t *Tracker) DisableAt(at time.Time, sessions []SessionSignal) TrackerOutput {
	t.mu.Lock()

	defer t.mu.Unlock()

	now := t.now()

	if at.IsZero() {
		at = now
	}

	var output TrackerOutput

	for _, session := range sessions {
		if session.To != "live" {
			continue
		}

		node := t.nodes[session.CID]

		if node == nil {
			node = &trackedNode{member: Member{CID: session.CID, MAC: session.MAC, Name: session.Name}, confirmed: true}
			t.nodes[session.CID] = node
		}

		node.hadSession = true
	}

	for _, node := range t.nodes {
		if node.hadSession && !node.sessionDown {
			node.sessionLoss = &trackerSessionLoss{at: at, deadline: now, reason: "disabled"}

			node.expire(now, &output)
		}
	}

	return output
}

func (t *Tracker) ApplyBackhaul(signal BackhaulSignal) TrackerOutput {
	return t.apply(signal.At, func(at, now time.Time, output *TrackerOutput) {
		var matched *trackedNode

		for _, node := range t.nodes {
			if !sameTrackerMAC(node.member.MAC, signal.MAC) {
				continue
			}

			if matched != nil {
				return
			}

			matched = node
		}

		if matched == nil {
			return
		}

		if signal.Connected {
			matched.returned(at, now, &signal, output)
		} else {
			matched.suspect(at, now, &signal)
		}
	})
}

func (t *Tracker) ApplyLogRead(signal LogReadSignal) TrackerOutput {
	return t.apply(signal.At, func(at, now time.Time, output *TrackerOutput) {
		node := t.nodes[signal.CID]

		if node == nil {
			return
		}

		if !isNetworkFailure(signal.Err) {
			node.failures, node.firstFailure, node.failureSeen = 0, time.Time{}, time.Time{}

			if signal.Err == nil {
				node.returned(at, now, nil, output)
			}

			return
		}

		if node.failures == 0 {
			node.firstFailure = at
			node.failureSeen = now
		}

		node.failures++

		if node.failures >= 2 {
			node.unreachable(node.firstFailure, node.failureSeen, now)
		}
	})
}

func (t *Tracker) ApplySession(signal SessionSignal) TrackerOutput {
	return t.apply(signal.At, func(at, now time.Time, output *TrackerOutput) {
		node := t.nodes[signal.CID]

		if node == nil {
			if signal.To == "live" || signal.From == "live" {
				t.pendingSessions[signal.CID] = signal
			}

			return
		}

		t.applySession(node, signal, at, now, output)
	})
}

func (t *Tracker) applySession(node *trackedNode, signal SessionSignal, at, now time.Time, output *TrackerOutput) {
	if signal.To == "live" {
		node.returned(at, now, nil, output)

		switch {
		case node.sessionDown, node.added && !node.hadSession:
			node.identity(contractEvents.TopicMWSSessionUp, at, "", output)
		case !node.confirmed:
			node.sessionUpAt = at
		}

		node.sessionLoss, node.sessionDown, node.hadSession = nil, false, true

		return
	}

	if signal.From != "live" {
		return
	}

	node.hadSession = true
	node.sessionLoss = &trackerSessionLoss{at: at, deadline: now, reason: signal.Reason}

	switch signal.Reason {
	case "disabled":
		// Controller loss is followed by Reset; retain disabled briefly so an already queued Tick cannot publish it.
		// A feature toggle leaves the session down for the same short delay.
		node.sessionLoss.deadline = now.Add(trackerSessionDelay)
	case "auth":
		node.sessionLoss.deadline = now.Add(trackerAuthDelay)
	case "unreachable":
		// The member list that ended this session may also be the first one without the node.
		node.sessionLoss.deadline = now.Add(trackerSessionDelay)

		node.unreachable(at, now, now)
	case "restart":
		node.expire(now, output)
		node.suspect(at, now, nil)
		node.disconnect(at, now, "restart", output)
	}
}

func (t *Tracker) ApplyMembers(signal MembersSignal) TrackerOutput {
	if signal.Err != nil {
		return t.apply(signal.At, func(_, now time.Time, _ *TrackerOutput) {
			t.lastRead = now
		})
	}

	return t.apply(signal.At, func(at, now time.Time, output *TrackerOutput) {
		seen := make(map[string]bool, len(signal.Members))
		initial := !t.initialized
		t.initialized = true
		t.lastRead = now

		for _, member := range signal.Members {
			if member.CID == "" {
				continue
			}

			seen[member.CID] = true
			node := t.nodes[member.CID]

			if node == nil {
				node = &trackedNode{confirmed: initial, listedAt: now, down: memberGone(member)}
				t.nodes[member.CID] = node
			}

			node.update(member)

			if initial && !node.confirmed {
				node.confirmed = true
			}

			if !node.confirmed && now.Sub(node.listedAt) >= trackerListInterval {
				node.confirmed, node.added = true, true

				node.identity(contractEvents.TopicMWSExtenderAdded, at, "", output)

				if !node.sessionUpAt.IsZero() {
					node.identity(contractEvents.TopicMWSSessionUp, node.sessionUpAt, "", output)
				}
			}

			node.absentAt = time.Time{}

			if pending, ok := t.pendingSessions[member.CID]; ok {
				t.applySession(node, pending, pending.At, now, output)
				delete(t.pendingSessions, member.CID)
			}

			switch {
			case !node.confirmed:
			case memberGone(member):
				if !node.justReturned(at) {
					node.disconnect(at, now, "", output)
				}
			case member.HasUptime:
				node.observeUptime(member.SystemUptime, at, now, output)
			case node.down && member.Link != "":
				node.connect(at, nil, now, false, output)
			}
		}

		if signal.Skipped == 0 {
			for cid := range t.pendingSessions {
				if !seen[cid] {
					delete(t.pendingSessions, cid)
				}
			}
		}

		for cid, node := range t.nodes {
			switch {
			case seen[cid]:
			case !node.confirmed:
				delete(t.nodes, cid)
			case node.absentAt.IsZero():
				node.absentAt = now
			case now.Sub(node.absentAt) >= trackerListInterval:
				node.identity(contractEvents.TopicMWSExtenderRemoved, at, "", output)
				delete(t.nodes, cid)
			}
		}
	})
}

// Tick ends the waits that are over and asks for a member list while a node is in doubt, at most one every 10 s.
func (t *Tracker) Tick() TrackerOutput {
	return t.apply(time.Time{}, func(_, now time.Time, output *TrackerOutput) {
		for _, node := range t.nodes {
			if (node.loss != nil || !node.absentAt.IsZero()) && now.Sub(t.lastRead) >= trackerListInterval {
				output.RequestEnumeration = true
				t.lastRead = now
			}
		}
	})
}

func (t *Tracker) apply(at time.Time, handle func(at, now time.Time, output *TrackerOutput)) TrackerOutput {
	t.mu.Lock()

	defer t.mu.Unlock()

	var output TrackerOutput
	now := t.now()

	if at.IsZero() {
		at = now
	}

	for _, node := range t.nodes {
		node.expire(now, &output)
	}

	if now.Sub(at) <= trackerLossLimit && !at.Before(t.resetAt) {
		handle(at, now, &output)
	}

	return output
}

func (n *trackedNode) expire(now time.Time, output *TrackerOutput) {
	if loss := n.sessionLoss; loss != nil && !now.Before(loss.deadline) && n.absentAt.IsZero() {
		n.identity(contractEvents.TopicMWSSessionDown, loss.at, loss.reason, output)

		n.sessionLoss, n.sessionDown = nil, true
	}

	if n.loss == nil || now.Before(n.loss.deadline) {
		return
	}

	if n.loss.backAt.IsZero() {
		n.disconnect(now, now, "", output)
	} else {
		n.loss = nil
	}
}

func (n *trackedNode) suspect(at, now time.Time, leave *BackhaulSignal) {
	if n.down || !n.confirmed || !at.After(n.changedAt) {
		return
	}

	if n.loss == nil {
		n.loss = &trackerLoss{since: at, observedAt: now, leave: leave, deadline: now.Add(trackerLossLimit)}
	} else if !n.loss.backAt.IsZero() && at.After(n.loss.backAt) {
		n.loss.backAt, n.loss.back = time.Time{}, nil
		n.loss.since, n.loss.observedAt, n.loss.leave = at, now, leave
		n.loss.deadline = now.Add(trackerLossLimit)
	}

	n.loss.lastLeave = at
}

func (n *trackedNode) unreachable(since, firstSeen, now time.Time) {
	if n.loss == nil {
		n.suspect(since, firstSeen, nil)
	}

	if n.loss != nil {
		n.loss.unreachable = true
	}
}

func (n *trackedNode) returned(at, now time.Time, signal *BackhaulSignal, output *TrackerOutput) {
	switch {
	case n.down && at.After(n.changedAt):
		n.connect(at, signal, now, false, output)
	case n.loss != nil && n.loss.backAt.IsZero() && at.After(n.loss.lastLeave):
		n.loss.backAt, n.loss.back = at, signal
		n.loss.deadline = now.Add(trackerLossLimit)
	}
}

func (n *trackedNode) observeUptime(uptime float64, at, now time.Time, output *TrackerOutput) {
	boot := now.Add(-time.Duration(uptime * float64(time.Second)))
	contact := n.heard
	rebooted := !n.heard.IsZero() && uptime < n.uptime

	if n.heard.IsZero() || rebooted {
		n.heard = now
	} else {
		// Keep contact age relative to the monotonic clock. The allowance absorbs small clock-rate differences.
		age := now.Sub(n.heard) - seconds(uptime-n.uptime) - now.Sub(n.readAt)/1000
		n.heard = now.Add(-max(age, 0))
	}

	n.uptime, n.readAt = uptime, now

	switch {
	case rebooted && !n.down && boot.After(n.changedAt):
		since, backAt := contact, at
		var back *BackhaulSignal

		if n.loss != nil && !n.loss.backAt.IsZero() {
			backAt, back = n.loss.backAt, n.loss.back
		}

		n.disconnect(since, now, "", output)

		// This transition is inferred from uptime regression at one observation, so the actual outage duration is
		// unknown even though disconnect and connect are both emitted together.
		n.downSince = time.Time{}

		n.connect(backAt, back, now, true, output)
	case n.down && (rebooted || n.heard.After(n.lastLeave.Add(trackerContactMargin))):
		n.connect(at, nil, now, rebooted, output)
	case n.loss == nil:
	case n.heard.After(n.loss.lastLeave.Add(trackerContactMargin)):
		n.loss, n.failures = nil, 0
	case n.loss.unreachable && n.loss.backAt.IsZero() && now.Sub(n.heard) >= trackerContactTimeout:
		n.disconnect(at, now, "", output)
	}
}

func (n *trackedNode) justReturned(at time.Time) bool {
	back := n.changedAt

	if n.loss != nil {
		back = n.loss.backAt
	}

	return !n.down && at.Sub(back) < trackerReturnGrace
}

func seconds(value float64) time.Duration {
	return time.Duration(value * float64(time.Second))
}

func (n *trackedNode) connect(at time.Time, signal *BackhaulSignal, observedAt time.Time, rebooted bool, output *TrackerOutput) {
	n.down, n.changedAt, n.loss, n.failures = false, at, nil, 0
	link, iface, band := trackerLink(n.member.Link, signal)
	var downMs *int64
	var rebootedValue *bool

	if !n.downSince.IsZero() && !observedAt.Before(n.downSince) {
		value := observedAt.Sub(n.downSince).Milliseconds()
		downMs = &value
	}

	if rebooted {
		value := true
		rebootedValue = &value
	}

	n.downSince = time.Time{}

	output.Events = append(output.Events, TrackerEvent{
		Topic: contractEvents.TopicMWSExtenderConnected,
		Payload: contractEvents.MWSExtenderConnectedPayload{
			MAC: n.member.MAC, Cid: optionalTrackerString(n.member.CID), Name: optionalTrackerString(n.member.Name),
			Link: link, Iface: iface, Band: band, DownMs: downMs, Rebooted: rebootedValue,
		},
		At: at,
	})
}

// disconnect reports the loss with the time of its first sign; at serves a loss without one.
func (n *trackedNode) disconnect(at, observedAt time.Time, reason string, output *TrackerOutput) {
	if n.down {
		return
	}

	var leave *BackhaulSignal
	n.lastLeave = at

	if n.loss != nil {
		at, leave, n.lastLeave, observedAt = n.loss.since, n.loss.leave, n.loss.lastLeave, n.loss.observedAt
	}

	n.down, n.changedAt, n.loss, n.downSince = true, at, nil, observedAt
	link, iface, band := trackerLink(n.member.Link, leave)
	var reasonValue *string

	if reason != "" {
		reasonValue = &reason
	}

	output.Events = append(output.Events, TrackerEvent{
		Topic: contractEvents.TopicMWSExtenderDisconnected,
		Payload: contractEvents.MWSExtenderDisconnectedPayload{
			MAC: n.member.MAC, Cid: optionalTrackerString(n.member.CID), Name: optionalTrackerString(n.member.Name),
			Link: link, Iface: iface, Band: band, Reason: reasonValue,
		},
		At: at,
	})
}

func (n *trackedNode) identity(topic contractEvents.Topic, at time.Time, reason string, output *TrackerOutput) {
	name := optionalTrackerString(n.member.Name)
	var payload any

	switch topic {
	case contractEvents.TopicMWSSessionUp:
		payload = contractEvents.MWSSessionUpPayload{Cid: n.member.CID, MAC: n.member.MAC, Name: name}
	case contractEvents.TopicMWSSessionDown:
		payload = contractEvents.MWSSessionDownPayload{Cid: n.member.CID, MAC: n.member.MAC, Name: name, Reason: reason}
	case contractEvents.TopicMWSExtenderAdded:
		payload = contractEvents.MWSExtenderAddedPayload{Cid: n.member.CID, MAC: n.member.MAC, Name: name}
	case contractEvents.TopicMWSExtenderRemoved:
		payload = contractEvents.MWSExtenderRemovedPayload{Cid: n.member.CID, MAC: n.member.MAC, Name: name}
	}

	output.Events = append(output.Events, TrackerEvent{Topic: topic, Payload: payload, At: at})
}

func (n *trackedNode) update(member Member) {
	if member.Name == "" {
		member.Name = n.member.Name
	}

	if member.Link == "" {
		member.Link = n.member.Link
	}

	n.member = member
}

func memberGone(member Member) bool {
	return member.IP == "" && !member.HasBackhaul
}

func trackerLink(link string, signal *BackhaulSignal) (*string, *string, *string) {
	if signal == nil {
		return optionalTrackerString(link), nil, nil
	}

	return optionalTrackerString("wifi"), optionalTrackerString(signal.Iface), signal.Band
}

// sameTrackerMAC compares without the first byte: a backhaul line carries the node's address in its locally
// administered form.
func sameTrackerMAC(member, line string) bool {
	return len(member) == len(line) && len(member) > 2 && strings.EqualFold(member[2:], line[2:])
}

func optionalTrackerString(value string) *string {
	if value == "" {
		return nil
	}

	return &value
}
