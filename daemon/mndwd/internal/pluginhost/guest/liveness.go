package guest

import (
	"errors"
	"fmt"
	"sync"
	"time"

	"mndwd/internal/pluginhost/frame"
)

type liveness struct {
	guest           *Guest
	pingAfter       time.Duration
	responseTimeout time.Duration

	mu          sync.Mutex
	calls       map[uint64]struct{}
	streamOwed  bool
	lastFrame   time.Time
	owedSince   time.Time
	pingPending bool
	pingAt      time.Time
	pingID      uint64
	stopped     bool
	wake        chan struct{}
	stop        chan struct{}
}

func newLiveness(guest *Guest, pingAfter, responseTimeout time.Duration) *liveness {
	return &liveness{
		guest:           guest,
		pingAfter:       pingAfter,
		responseTimeout: responseTimeout,
		calls:           make(map[uint64]struct{}),
		lastFrame:       time.Now(),
		wake:            make(chan struct{}, 1),
		stop:            make(chan struct{}),
	}
}

func (liveness *liveness) start() {
	go liveness.run()
}

func (liveness *liveness) callStarted(id uint64) {
	liveness.mu.Lock()

	if !liveness.stopped {
		if len(liveness.calls) == 0 && !liveness.streamOwed {
			liveness.owedSince = time.Now()
		}

		liveness.calls[id] = struct{}{}
	}

	liveness.mu.Unlock()
	liveness.signal()
}

func (liveness *liveness) callFinished(id uint64) {
	liveness.mu.Lock()
	delete(liveness.calls, id)
	liveness.mu.Unlock()
	liveness.signal()
}

func (liveness *liveness) guestFrameReceived() {
	liveness.mu.Lock()

	liveness.lastFrame = time.Now()
	liveness.streamOwed = false
	liveness.pingPending = false
	liveness.pingAt = time.Time{}
	liveness.pingID = 0

	liveness.mu.Unlock()
	liveness.signal()
}

func (liveness *liveness) hostFrameWriting(value frame.Frame) {
	typeName := messageType(value)

	if typeName != "data" && typeName != "cancel" {
		return
	}

	liveness.mu.Lock()

	if !liveness.stopped {
		if len(liveness.calls) == 0 && !liveness.streamOwed {
			liveness.owedSince = time.Now()
		}

		liveness.streamOwed = true
	}

	liveness.mu.Unlock()
	liveness.signal()
}

func (liveness *liveness) stopMonitoring() {
	liveness.mu.Lock()

	if liveness.stopped {
		liveness.mu.Unlock()

		return
	}

	liveness.stopped = true

	liveness.mu.Unlock()
	close(liveness.stop)
}

func (liveness *liveness) signal() {
	select {
	case liveness.wake <- struct{}{}:
	default:
	}
}

func (liveness *liveness) next(now time.Time) (time.Duration, uint64, bool) {
	liveness.mu.Lock()

	defer liveness.mu.Unlock()

	if liveness.stopped {
		return -1, 0, false
	}

	if len(liveness.calls) == 0 && !liveness.streamOwed {
		liveness.owedSince = time.Time{}

		return -1, 0, false
	}

	if liveness.pingPending {
		remaining := liveness.responseTimeout - now.Sub(liveness.pingAt)

		if remaining <= 0 {
			return 0, 0, true
		}

		return remaining, 0, false
	}

	start := liveness.lastFrame

	if liveness.owedSince.After(start) {
		start = liveness.owedSince
	}

	remaining := liveness.pingAfter - now.Sub(start)

	if remaining > 0 {
		return remaining, 0, false
	}

	liveness.pingPending = true
	liveness.pingAt = now
	liveness.pingID = liveness.guest.nextCallID.Add(1)

	return 0, liveness.pingID, false
}

func (liveness *liveness) run() {
	for {
		delay, pingID, timedOut := liveness.next(time.Now())

		if timedOut {
			liveness.guest.fail(errors.New("guest liveness: no frame after ping"))

			return
		}

		if pingID != 0 {
			liveness.sendPing(pingID)

			continue
		}

		if delay < 0 {
			select {
			case <-liveness.wake:
			case <-liveness.stop:
				return
			}

			continue
		}

		timer := time.NewTimer(delay)

		select {
		case <-timer.C:
		case <-liveness.wake:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
		case <-liveness.stop:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}

			return
		}
	}
}

func (liveness *liveness) sendPing(id uint64) {
	guest := liveness.guest

	guest.mu.Lock()

	guest.rememberIgnoredLocked(id)

	guest.mu.Unlock()

	if guest.writer == nil {
		guest.fail(fmt.Errorf("guest liveness: send ping: %w", errWriterClosed))

		return
	}

	if _, err := guest.writer.queueControl(makeFrame("call", map[string]any{"id": id, "op": "ping"}, nil)); err != nil {
		guest.fail(fmt.Errorf("guest liveness: send ping: %w", err))
	}
}
