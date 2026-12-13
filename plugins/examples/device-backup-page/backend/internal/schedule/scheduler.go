package schedule

import (
	"context"
	"sync"
	"time"
)

const (
	// MissedLimit is how old the latest slot may be and still run when the
	// plugin or the router was off at its time.
	MissedLimit = 24 * time.Hour

	// StartupGrace is the number of ticks (minutes) in the first 10 minutes after
	// the start during which the first run waits for the disk. After that the run
	// goes on and fails with the disk error, which is recorded and shown.
	StartupGrace = 10

	// The loop wakes a little after the minute starts, so that a clock that is
	// slightly early does not hand the slot over to the next minute.
	tickMargin = 200 * time.Millisecond

	// A run list over MissedLimit never holds more slots than this: the minute
	// rule allows one per hour.
	maxSlotsPerLimit = 100
)

// plausibleAfter is a date before the first release. A clock earlier than this
// has not been set (a router boots with the date of 1970 until NTP answers): the
// scheduler does nothing at such a time and takes no times from it, so the jump
// to the real date is not read as a long wait that left slots to run or report.
var plausibleAfter = time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)

// Clock is the wall clock and the wait for the next tick.
type Clock interface {
	Now() time.Time
	After(d time.Duration) <-chan time.Time
}

// SystemClock is the real clock.
type SystemClock struct{}

// Now returns the current time.
func (SystemClock) Now() time.Time {
	return time.Now()
}

// After waits for d.
func (SystemClock) After(d time.Duration) <-chan time.Time {
	return time.After(d)
}

// Options configures a Scheduler.
type Options struct {
	Clock Clock

	// Schedule is the schedule to run, nil when scheduling is off.
	Schedule *Schedule

	// LastRun is when the last recorded run (manual or scheduled) started; zero
	// if there was none. Slots up to it are done, so a clock that is behind it has
	// no slot to run until it catches up.
	LastRun time.Time

	// Saved is when the schedule was last saved; zero if unknown. Slots up to it
	// are done too: a schedule looks forward from the moment it was saved, also
	// after a restart. With neither LastRun nor Saved the scheduler starts from
	// its first tick at a plausible time, and runs nothing for earlier slots.
	Saved time.Time

	// Ready tells whether the destination disk is there. Nil means always. It is
	// called without the scheduler's lock, but only from the loop's goroutine.
	Ready func() bool

	// Run starts a backup for the slot. It must return at once: the run goes on
	// in the background.
	Run func(slot time.Time)

	// Missed is told about the latest slot that was too old to run. Optional.
	Missed func(slot time.Time)
}

// Scheduler wakes every minute and compares the wall clock with the schedule's
// next slot. It does not follow the monotonic clock, so a jump of the router's
// clock in either direction needs no special code:
//
//   - forward past slots: the latest one runs once, if it is under MissedLimit
//     old; older ones are skipped and reported through Missed;
//   - backward: the slots up to the last handled one are done and do not run
//     again.
type Scheduler struct {
	options Options

	mu       sync.Mutex
	schedule *Schedule
	handled  time.Time // the last slot or recorded run that is done
	armed    bool      // the first run since start went out
	ticks    int
}

// New builds a scheduler. Call Loop to run it.
func New(options Options) *Scheduler {
	if options.Clock == nil {
		options.Clock = SystemClock{}
	}

	handled := options.LastRun

	if options.Saved.After(handled) {
		handled = options.Saved
	}

	return &Scheduler{options: options, schedule: options.Schedule, handled: handled}
}

// SetSchedule replaces the schedule, nil switching scheduling off. A new
// schedule looks forward from now: it does not run for slots that already
// passed under the old one.
func (s *Scheduler) SetSchedule(schedule *Schedule) {
	now := s.options.Clock.Now()

	s.mu.Lock()

	defer s.mu.Unlock()

	s.schedule = schedule

	if plausible(now) && now.After(s.handled) {
		s.handled = now
	}
}

// NoteRun records that a run started at the given time, so that the slots up to
// it are done. A time from a clock that was not set is ignored.
func (s *Scheduler) NoteRun(started time.Time) {
	s.mu.Lock()

	defer s.mu.Unlock()

	if plausible(started) && started.After(s.handled) {
		s.handled = started
	}
}

// Loop ticks at the start of every minute until ctx ends. The first tick is at
// once, so a run missed while the plugin was off is not delayed by a minute.
func (s *Scheduler) Loop(ctx context.Context) {
	for {
		s.Tick(s.options.Clock.Now())

		now := s.options.Clock.Now()
		wait := now.Truncate(time.Minute).Add(time.Minute + tickMargin).Sub(now)

		select {
		case <-ctx.Done():
			return
		case <-s.options.Clock.After(wait):
		}
	}
}

// Tick looks at the schedule once, at the given wall-clock time.
func (s *Scheduler) Tick(now time.Time) {
	if !plausible(now) {
		return
	}

	s.countTick()

	var ready *bool

	for {
		slot, missed, needReady := s.decide(now, ready)

		if needReady {
			// The disk check may be slow, so it runs outside the lock.
			answer := s.options.Ready()
			ready = &answer

			continue
		}

		if !missed.IsZero() && s.options.Missed != nil {
			s.options.Missed(missed)
		}

		if !slot.IsZero() {
			s.options.Run(slot)
		}

		return
	}
}

func plausible(t time.Time) bool {
	return !t.Before(plausibleAfter)
}

func (s *Scheduler) countTick() {
	s.mu.Lock()

	defer s.mu.Unlock()

	s.ticks++
}

// decide works out what a tick does and records it as done. It returns the slot
// to run and the latest slot that was too old, either of them zero. needReady
// asks the caller to find out whether the disk is there and decide again.
func (s *Scheduler) decide(now time.Time, ready *bool) (slot, missed time.Time, needReady bool) {
	s.mu.Lock()

	defer s.mu.Unlock()

	if s.schedule == nil {
		return time.Time{}, time.Time{}, false
	}

	if s.handled.IsZero() {
		// No recorded run and no save time: nothing before this tick is due.
		s.handled = now
	}

	missed, slot = s.slotsAt(now)

	if !slot.IsZero() && !s.armed && s.options.Ready != nil && s.ticks <= StartupGrace {
		if ready == nil {
			return time.Time{}, time.Time{}, true
		}

		if !*ready {
			return time.Time{}, time.Time{}, false
		}
	}

	if !missed.IsZero() {
		s.handled = missed
	}

	if !slot.IsZero() {
		s.handled = slot
		s.armed = true
	}

	return slot, missed, false
}

// slotsAt returns the latest slot at or before now that is newer than the last
// handled one and under MissedLimit old, and the latest older slot that was
// skipped.
func (s *Scheduler) slotsAt(now time.Time) (missed, slot time.Time) {
	edge := now.Add(-MissedLimit)
	from := s.handled

	if from.Before(edge) {
		// The latest slot at or before the edge. Slots fall on whole minutes, so the
		// edge's whole second decides, and Prev is strictly before its argument.
		old := s.schedule.Prev(edge.Truncate(time.Second).Add(time.Second))

		if old.After(from) {
			missed = old
		}

		from = edge
	}

	for next, count := s.schedule.Next(from), 0; !next.IsZero() && !next.After(now) &&
		count < maxSlotsPerLimit; next, count = s.schedule.Next(next), count+1 {
		slot = next
	}

	return missed, slot
}
