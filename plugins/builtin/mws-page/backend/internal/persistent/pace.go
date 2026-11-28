package persistent

import "time"

type Pace interface {
	Interval() time.Duration
	Wake() <-chan struct{}
}

type fixedPace struct {
	interval time.Duration
}

func (p fixedPace) Interval() time.Duration {
	return p.interval
}

func (fixedPace) Wake() <-chan struct{} {
	return nil
}

type roundRobin struct {
	cursor int
}

func (r *roundRobin) atRoundStart() bool {
	return r.cursor == 0
}

func (r *roundRobin) next(count int, interval time.Duration) (index int, delay time.Duration, ok bool) {
	if count <= 0 {
		r.cursor = 0

		return 0, interval, false
	}

	if r.cursor >= count {
		r.cursor = 0
	}

	index = r.cursor
	delay = slotFor(interval, count)
	ok = true
	r.cursor = (r.cursor + 1) % count

	return index, delay, ok
}

func slotFor(interval time.Duration, count int) time.Duration {
	if count <= 0 {
		return interval
	}

	return (interval + time.Duration(count) - 1) / time.Duration(count)
}

func rescheduledWait(remaining, elapsed, slot time.Duration) time.Duration {
	newWait := slot - elapsed

	if newWait < 0 {
		newWait = 0
	}

	if remaining < newWait {
		return remaining
	}

	return newWait
}
