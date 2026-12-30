package service

import "time"

// historyTimings are the waits of the history reads. The minute poll is all there is when the event stream is not
// available; the others only act after an event of the mesh.
type historyTimings struct {
	// settle is how long a read waits after the first event of a burst. The events of one change (a session down, the
	// disconnect, the session up) come within a second or two of each other and give one read. It is also long enough
	// for the controller to update its member list after the event.
	settle time.Duration
	// minGap is the least time between two reads that an event asks for. It is the same 5 seconds as the probe that
	// follows an event in the persistent client: the reads share the single request slot of the session socket with
	// the page's own requests.
	minGap time.Duration
	// followUps are the waits before the extra reads after an event read. A node that has just come back is listed
	// without a parent for a while, so the first read after the return does not see the parent. The extra reads are
	// made whatever the reads before them brought: three, 35 seconds in all.
	followUps []time.Duration
}

var defaultHistoryTimings = historyTimings{
	settle:    2 * time.Second,
	minGap:    5 * time.Second,
	followUps: []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second},
}

type historyReadKind uint8

const (
	// historyReadPoll is the regular read, a minute after the last one.
	historyReadPoll historyReadKind = iota
	historyReadEvent
	historyReadFollowUp
)

// historyPlanner decides when the next read is due. It holds no clock: the loop passes the times in, so the rules are
// the same in a test and on the device. The loop reads and takes events in one goroutine, so an event never arrives
// while a read runs; it waits and is noted after the read.
type historyPlanner struct {
	timings   historyTimings
	lastRead  time.Time
	pollDelay time.Duration
	// eventAt is the first event that no read has covered yet.
	eventAt time.Time
	// step counts the follow-ups done after the last event read; len(followUps) means none is due.
	step int
}

func newHistoryPlanner(timings historyTimings) *historyPlanner {
	return &historyPlanner{timings: timings, pollDelay: parentHistoryPollInterval, step: len(timings.followUps)}
}

// event notes an event of the mesh. Events that come before the read they asked for join it.
func (p *historyPlanner) event(now time.Time) {
	if p.eventAt.IsZero() {
		p.eventAt = now
	}
}

// next is when the next read is due and why. Before the first read it is due at once. A follow-up is only due once
// the event was read.
func (p *historyPlanner) next() (time.Time, historyReadKind) {
	if p.lastRead.IsZero() {
		return time.Time{}, historyReadPoll
	}

	due, kind := p.lastRead.Add(p.pollDelay), historyReadPoll
	earliest := p.lastRead.Add(p.timings.minGap)

	if !p.eventAt.IsZero() {
		if at := laterOf(p.eventAt.Add(p.timings.settle), earliest); at.Before(due) {
			due, kind = at, historyReadEvent
		}
	} else if p.step < len(p.timings.followUps) {
		if at := laterOf(p.lastRead.Add(p.timings.followUps[p.step]), earliest); at.Before(due) {
			due, kind = at, historyReadFollowUp
		}
	}

	return due, kind
}

// finished records a read that ended at now. pollDelay is the wait the regular poll takes after it.
func (p *historyPlanner) finished(now time.Time, kind historyReadKind, pollDelay time.Duration) {
	p.lastRead = now
	p.pollDelay = pollDelay

	switch kind {
	case historyReadEvent:
		p.eventAt = time.Time{}
		p.step = 0
	case historyReadFollowUp:
		p.step++
	}
}

func laterOf(left, right time.Time) time.Time {
	if left.After(right) {
		return left
	}

	return right
}
