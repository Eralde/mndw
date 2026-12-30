package mwsevents

import (
	"log/slog"
	"sync"
	"time"
)

const trackerQueueBacklogWarning = 1000

type queueKind uint8

const (
	queueBackhaul queueKind = iota
	queueLogRead
	queueSession
	queueMembers
	queueTick
	queueReset
	queueDisableReset
)

type queueSignal struct {
	kind     queueKind
	at       time.Time
	backhaul BackhaulSignal
	logRead  LogReadSignal
	session  SessionSignal
	members  MembersSignal
	sessions []SessionSignal
}

type TrackerQueueConfig struct {
	Tracker            *Tracker
	Publish            func(TrackerEvent)
	RequestEnumeration func()
	OnSession          func(SessionSignal)
	OnMembers          func([]Member)
	Now                func() time.Time
	Logger             *slog.Logger
}

// TrackerQueue serializes tracker mutations and their publications. Its
// unbounded mailbox keeps session observers quick without dropping signals.
type TrackerQueue struct {
	mu            sync.Mutex
	condition     *sync.Cond
	signals       []queueSignal
	accepting     bool
	tickQueued    bool
	ticksPaused   bool
	done          chan struct{}
	tracker       *Tracker
	publish       func(TrackerEvent)
	request       func()
	onSession     func(SessionSignal)
	onMembers     func([]Member)
	now           func() time.Time
	logger        *slog.Logger
	backlogWarned bool
	warnPending   bool
}

func NewTrackerQueue(config TrackerQueueConfig) *TrackerQueue {
	now := config.Now

	if now == nil {
		now = time.Now
	}

	queue := &TrackerQueue{
		accepting: true,
		done:      make(chan struct{}),
		tracker:   config.Tracker,
		publish:   config.Publish,
		request:   config.RequestEnumeration,
		onSession: config.OnSession,
		onMembers: config.OnMembers,
		now:       now,
		logger:    config.Logger,
	}
	queue.condition = sync.NewCond(&queue.mu)

	go queue.run()

	return queue
}

func (q *TrackerQueue) Backhaul(signal BackhaulSignal) bool {
	return q.enqueue(queueSignal{kind: queueBackhaul, backhaul: signal})
}

func (q *TrackerQueue) LogRead(signal LogReadSignal) bool {
	return q.enqueue(queueSignal{kind: queueLogRead, logRead: signal})
}

func (q *TrackerQueue) Session(signal SessionSignal) bool {
	return q.enqueue(queueSignal{kind: queueSession, session: signal})
}

func (q *TrackerQueue) Members(signal MembersSignal) bool {
	signal.Members = append([]Member(nil), signal.Members...)

	return q.enqueue(queueSignal{kind: queueMembers, members: signal})
}

func (q *TrackerQueue) Tick() bool {
	return q.enqueue(queueSignal{kind: queueTick})
}

func (q *TrackerQueue) Reset() bool {
	return q.enqueue(queueSignal{kind: queueReset, at: q.now()})
}

func (q *TrackerQueue) Pending() int {
	q.mu.Lock()

	defer q.mu.Unlock()

	return len(q.signals)
}

// BeginDisable pauses ticks until the caller has queued session transitions and finishes the disable.
func (q *TrackerQueue) BeginDisable() {
	q.mu.Lock()

	if !q.accepting {
		q.mu.Unlock()

		return
	}

	q.ticksPaused = true
	kept := q.signals[:0]

	for _, signal := range q.signals {
		if signal.kind != queueTick {
			kept = append(kept, signal)
		}
	}

	q.signals = kept
	q.tickQueued = false

	q.mu.Unlock()
}

// CancelDisable resumes ticks after a pre-discard mutation that did not change service state.
func (q *TrackerQueue) CancelDisable() {
	q.mu.Lock()

	if q.accepting {
		q.ticksPaused = false
	}

	q.mu.Unlock()
}

// Disable publishes session-down disabled events and resets tracker in one queue operation.
func (q *TrackerQueue) Disable(sessions []SessionSignal) bool {
	q.mu.Lock()

	defer q.mu.Unlock()

	if !q.accepting {
		return false
	}

	q.ticksPaused = false
	q.signals = append(q.signals, queueSignal{kind: queueDisableReset, at: q.now(), sessions: append([]SessionSignal(nil), sessions...)})

	q.condition.Signal()

	return true
}

func (q *TrackerQueue) enqueue(signal queueSignal) bool {
	q.mu.Lock()

	defer q.mu.Unlock()

	if !q.accepting {
		return false
	}

	if signal.kind == queueTick && q.ticksPaused {
		return true
	}

	if signal.kind == queueTick && q.tickQueued {
		return true
	}

	q.signals = append(q.signals, signal)

	if signal.kind == queueTick {
		q.tickQueued = true
	}

	if len(q.signals) >= trackerQueueBacklogWarning && !q.backlogWarned {
		q.backlogWarned = true
		q.warnPending = true
	}

	q.condition.Signal()

	return true
}

// Close rejects future work, cancels queued work, and waits for the consumer.
// An effect already in progress finishes before Close returns; no later effect runs.
func (q *TrackerQueue) Close() {
	q.mu.Lock()

	if q.accepting {
		q.accepting = false
		q.signals = nil
		q.tickQueued = false

		q.condition.Broadcast()
	}

	q.mu.Unlock()

	<-q.done
}

func (q *TrackerQueue) run() {
	defer close(q.done)

	for {
		q.mu.Lock()

		for q.accepting && len(q.signals) == 0 {
			q.condition.Wait()
		}

		if !q.accepting {
			q.mu.Unlock()

			return
		}

		signal := q.signals[0]
		q.signals[0] = queueSignal{}
		q.signals = q.signals[1:]
		warn := q.warnPending
		pending := len(q.signals)
		q.warnPending = false

		if pending == 0 {
			q.backlogWarned = false
		}

		if signal.kind == queueTick {
			q.tickQueued = false
		}

		q.mu.Unlock()

		if warn && q.logger != nil {
			q.logger.Warn("MWS tracker queue backlog", "pending", pending)
		}

		q.apply(signal)
	}
}

func (q *TrackerQueue) apply(signal queueSignal) {
	if q.tracker == nil {
		return
	}

	var output TrackerOutput

	switch signal.kind {
	case queueBackhaul:
		output = q.tracker.ApplyBackhaul(signal.backhaul)
	case queueLogRead:
		output = q.tracker.ApplyLogRead(signal.logRead)
	case queueSession:
		if q.onSession != nil {
			q.onSession(signal.session)
		}

		output = q.tracker.ApplySession(signal.session)
	case queueMembers:
		if signal.members.Err == nil && q.onMembers != nil {
			members := append([]Member(nil), signal.members.Members...)

			q.onMembers(members)
		}

		if signal.members.Skipped == 0 {
			output = q.tracker.ApplyMembers(signal.members)
		}
	case queueTick:
		output = q.tracker.Tick()
	case queueReset:
		q.tracker.ResetAt(signal.at)
	case queueDisableReset:
		output = q.tracker.DisableAt(signal.at, signal.sessions)
	}

	for _, event := range output.Events {
		if q.publish != nil {
			q.publish(event)
		}
	}

	if output.RequestEnumeration {
		if q.request != nil {
			q.request()
		}
	}

	if signal.kind == queueDisableReset {
		q.tracker.ResetAt(signal.at)
	}
}
