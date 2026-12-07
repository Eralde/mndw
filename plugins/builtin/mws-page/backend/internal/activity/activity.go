// Package activity tracks whether the mws-page UI has requested data recently. The service uses it to poll
// persistent radio telemetry quickly while active and slowly while idle.
package activity

import (
	"sync"
	"time"
)

const (
	IdleAfter      = 30 * time.Second
	ActiveInterval = 5 * time.Second
	IdleInterval   = 60 * time.Second
)

type Tracker struct {
	mu   sync.Mutex
	now  func() time.Time
	last time.Time
	wake chan struct{}
}

func New(now func() time.Time) *Tracker {
	return &Tracker{
		now:  now,
		wake: make(chan struct{}, 1),
	}
}

func (t *Tracker) Touch() {
	t.mu.Lock()

	defer t.mu.Unlock()

	now := t.now()
	wasActive := t.activeAt(now)
	t.last = now

	if !wasActive {
		select {
		case t.wake <- struct{}{}:
		default:
		}
	}
}

func (t *Tracker) Active() bool {
	t.mu.Lock()

	defer t.mu.Unlock()

	return t.activeAt(t.now())
}

func (t *Tracker) Interval() time.Duration {
	if t.Active() {
		return ActiveInterval
	}

	return IdleInterval
}

func (t *Tracker) Wake() <-chan struct{} {
	return t.wake
}

func (t *Tracker) LastRequestAt() *time.Time {
	t.mu.Lock()

	defer t.mu.Unlock()

	if t.last.IsZero() {
		return nil
	}

	last := t.last.UTC()

	return &last
}

func (t *Tracker) activeAt(now time.Time) bool {
	return !t.last.IsZero() && now.Sub(t.last) < IdleAfter
}
