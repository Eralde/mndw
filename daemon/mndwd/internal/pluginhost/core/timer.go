package core

import "time"

type managedTimer struct {
	handle Handle
	after  time.Duration
	every  time.Duration
	stop   chan struct{}
}

// StartTimer schedules a one-shot timer when every is zero, or a repeating timer otherwise.
func (host *Host) StartTimer(after, every time.Duration) Handle {
	if after < 0 || every < 0 || host.ctx != nil && host.ctx.Err() != nil || host.stopping.Load() && !host.shutdownHooksActive.Load() {
		return 0
	}

	timer := &managedTimer{handle: host.newHandle(), after: after, every: every, stop: make(chan struct{})}

	host.timerMu.Lock()

	if host.ctx != nil && host.ctx.Err() != nil || host.stopping.Load() && !host.shutdownHooksActive.Load() {
		host.timerMu.Unlock()

		return 0
	}

	host.timers[timer.handle] = timer

	host.timerMu.Unlock()

	go timer.run(host)

	return timer.handle
}

func (timer *managedTimer) run(host *Host) {
	first := time.NewTimer(timer.after)

	defer first.Stop()

	select {
	case <-first.C:
		host.send(internalEvent{kind: internalTimer, handle: timer.handle, at: time.Now()})
	case <-timer.stop:
		return
	case <-host.ctx.Done():
		return
	}

	if timer.every == 0 {
		return
	}

	ticker := time.NewTicker(timer.every)

	defer ticker.Stop()

	for {
		select {
		case at := <-ticker.C:
			host.send(internalEvent{kind: internalTimer, handle: timer.handle, at: at})
		case <-timer.stop:
			return
		case <-host.ctx.Done():
			return
		}
	}
}

// CancelTimer prevents future timer events and makes queued events stale.
func (host *Host) CancelTimer(handle Handle) bool {
	host.timerMu.Lock()

	timer, ok := host.timers[handle]

	if ok {
		delete(host.timers, handle)
		close(timer.stop)
	}

	host.timerMu.Unlock()

	return ok
}

func (host *Host) consumeTimerEvent(handle Handle) bool {
	host.timerMu.Lock()

	defer host.timerMu.Unlock()

	timer, ok := host.timers[handle]

	if ok && timer.every == 0 {
		delete(host.timers, handle)
	}

	return ok
}

func (host *Host) stopTimers() {
	host.timerMu.Lock()

	timers := make([]*managedTimer, 0, len(host.timers))

	for handle, timer := range host.timers {
		delete(host.timers, handle)

		timers = append(timers, timer)
	}

	host.timerMu.Unlock()

	for _, timer := range timers {
		close(timer.stop)
	}
}
