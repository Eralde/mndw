package runner

import (
	"sync"
	"time"
)

// Timer is a stoppable timer from a Clock.
type Timer interface {
	C() <-chan time.Time
	Stop() bool
}

// Ticker is a stoppable sequence whose first event may have a different delay than later events.
type Ticker interface {
	C() <-chan time.Time
	Stop()
}

// Clock supplies virtual or real time to the host and scripted process runner.
type Clock interface {
	Now() time.Time
	NewTimer(time.Duration) Timer
	NewTicker(first, every time.Duration) Ticker
}

type realClock struct{}

// NewRealClock returns the production clock used when no fake clock is configured.
func NewRealClock() Clock { return realClock{} }

func (realClock) Now() time.Time { return time.Now() }

func (realClock) NewTimer(delay time.Duration) Timer {
	return realTimer{timer: time.NewTimer(delay)}
}

func (realClock) NewTicker(first, every time.Duration) Ticker {
	ticker := &realTicker{
		first:   time.NewTimer(first),
		every:   every,
		channel: make(chan time.Time, 1),
		stop:    make(chan struct{}),
	}

	go ticker.run()

	return ticker
}

type realTimer struct {
	timer *time.Timer
}

func (timer realTimer) C() <-chan time.Time { return timer.timer.C }

func (timer realTimer) Stop() bool { return timer.timer.Stop() }

type realTicker struct {
	first    *time.Timer
	every    time.Duration
	channel  chan time.Time
	stop     chan struct{}
	stopOnce sync.Once
}

func (ticker *realTicker) C() <-chan time.Time { return ticker.channel }

func (ticker *realTicker) Stop() {
	ticker.stopOnce.Do(func() {
		close(ticker.stop)
		ticker.first.Stop()
	})
}

func (ticker *realTicker) run() {
	select {
	case at := <-ticker.first.C:
		select {
		case ticker.channel <- at:
		case <-ticker.stop:
			return
		}
	case <-ticker.stop:
		return
	}

	if ticker.every <= 0 {
		return
	}

	repeating := time.NewTicker(ticker.every)

	defer repeating.Stop()

	for {
		select {
		case at := <-repeating.C:
			select {
			case ticker.channel <- at:
			default:
			}
		case <-ticker.stop:
			return
		}
	}
}
