package testhost

import (
	"errors"
	"sync"
	"time"

	"mndwd/internal/pluginhost/runner"
)

// Clock is a manually stepped clock for host and scripted process tests.
type Clock struct {
	mu     sync.Mutex
	now    time.Time
	nextID uint64
	timers map[uint64]*scheduledTimer
}

type scheduledTimer struct {
	id       uint64
	due      time.Time
	callback func(time.Time)
	active   bool
}

// NewClock returns a fake clock starting at the Unix epoch.
func NewClock() *Clock {
	return &Clock{now: time.Unix(0, 0).UTC(), timers: make(map[uint64]*scheduledTimer)}
}

// Now returns the clock's current virtual time.
func (clock *Clock) Now() time.Time {
	clock.mu.Lock()

	defer clock.mu.Unlock()

	return clock.now
}

// NewTimer schedules a one-shot timer.
func (clock *Clock) NewTimer(delay time.Duration) runner.Timer {
	channel := make(chan time.Time, 1)
	timer := &clockTimer{channel: channel}
	timer.cancel = clock.schedule(delay, func(at time.Time) { channel <- at })

	return timer
}

// NewTicker schedules a first event and, when every is positive, repeats from each prior deadline.
func (clock *Clock) NewTicker(first, every time.Duration) runner.Ticker {
	ticker := &clockTicker{clock: clock, channel: make(chan time.Time, 1), every: every}

	clock.mu.Lock()

	firstAt := clock.now.Add(max(first, 0))
	immediate := first <= 0

	if !immediate {
		ticker.scheduleLocked(firstAt)
	}

	clock.mu.Unlock()

	if immediate {
		ticker.fire(firstAt)
	}

	return ticker
}

// AfterFunc schedules callback at a virtual time and returns a function that cancels it.
func (clock *Clock) AfterFunc(delay time.Duration, callback func()) func() bool {
	return clock.schedule(delay, func(time.Time) { callback() })
}

// Step advances virtual time and fires due callbacks in deadline order, preserving registration order for ties.
func (clock *Clock) Step(delta time.Duration) error {
	if delta < 0 {
		return errors.New("testhost: clock cannot step backward")
	}

	clock.mu.Lock()

	clock.now = clock.now.Add(delta)
	target := clock.now

	clock.mu.Unlock()

	for {
		clock.mu.Lock()

		var next *scheduledTimer

		for id, timer := range clock.timers {
			if !timer.active || timer.due.After(target) {
				continue
			}

			if next == nil || timer.due.Before(next.due) || timer.due.Equal(next.due) && id < next.id {
				next = timer
			}
		}

		if next != nil {
			next.active = false

			delete(clock.timers, next.id)
		}

		clock.mu.Unlock()

		if next == nil {
			return nil
		}

		next.callback(next.due)
	}
}

func (clock *Clock) schedule(delay time.Duration, callback func(time.Time)) func() bool {
	if delay < 0 {
		delay = 0
	}

	clock.mu.Lock()

	clock.nextID++
	immediate := delay == 0
	timer := &scheduledTimer{id: clock.nextID, due: clock.now.Add(delay), callback: callback, active: !immediate}

	if timer.active {
		clock.timers[timer.id] = timer
	}

	clock.mu.Unlock()

	if immediate {
		callback(timer.due)
	}

	return func() bool {
		clock.mu.Lock()

		defer clock.mu.Unlock()

		if !timer.active {
			return false
		}

		timer.active = false

		delete(clock.timers, timer.id)

		return true
	}
}

type clockTimer struct {
	channel chan time.Time
	cancel  func() bool
}

func (timer *clockTimer) C() <-chan time.Time { return timer.channel }

func (timer *clockTimer) Stop() bool { return timer.cancel() }

type clockTicker struct {
	clock   *Clock
	channel chan time.Time
	every   time.Duration
	timerID uint64
	stopped bool
}

func (ticker *clockTicker) C() <-chan time.Time { return ticker.channel }

func (ticker *clockTicker) Stop() {
	ticker.clock.mu.Lock()

	if !ticker.stopped {
		ticker.stopped = true

		delete(ticker.clock.timers, ticker.timerID)
	}

	ticker.clock.mu.Unlock()
}

func (ticker *clockTicker) fire(at time.Time) {
	select {
	case ticker.channel <- at:
	default:
	}

	if ticker.every <= 0 {
		return
	}

	ticker.clock.mu.Lock()

	if !ticker.stopped {
		ticker.scheduleLocked(at.Add(ticker.every))
	}

	ticker.clock.mu.Unlock()
}

func (ticker *clockTicker) scheduleLocked(due time.Time) {
	ticker.clock.nextID++
	timer := &scheduledTimer{
		id: ticker.clock.nextID, due: due, callback: ticker.fire, active: true,
	}
	ticker.clock.timers[timer.id] = timer
	ticker.timerID = timer.id
}

var _ runner.Clock = (*Clock)(nil)
