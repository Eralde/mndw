package eventsocket

import (
	"sync"
	"time"
)

const (
	noticeLimitPerMinute = 10
	noticeLimitWindow    = time.Minute
)

// noticeRateLimiter retains its rolling windows beyond a server connection so reconnects cannot reset a plugin's count.
type noticeRateLimiter struct {
	mu      sync.Mutex
	now     func() time.Time
	entries map[string][]time.Time
}

func newNoticeRateLimiter() *noticeRateLimiter {
	return &noticeRateLimiter{now: time.Now, entries: make(map[string][]time.Time)}
}

func (l *noticeRateLimiter) Allow(pluginID string) bool {
	now := l.now()
	cutoff := now.Add(-noticeLimitWindow)

	l.mu.Lock()

	defer l.mu.Unlock()

	valid := retainUnexpired(l.entries[pluginID], cutoff)

	if len(valid) >= noticeLimitPerMinute {
		l.entries[pluginID] = valid

		return false
	}

	l.entries[pluginID] = append(valid, now)

	return true
}

func (l *noticeRateLimiter) ForgetExpired(now time.Time, active map[string]struct{}) {
	cutoff := now.Add(-noticeLimitWindow)

	l.mu.Lock()

	defer l.mu.Unlock()

	for pluginID, entries := range l.entries {
		if _, exists := active[pluginID]; exists {
			continue
		}

		valid := retainUnexpired(entries, cutoff)

		if len(valid) == 0 {
			delete(l.entries, pluginID)

			continue
		}

		l.entries[pluginID] = valid
	}
}

func retainUnexpired(entries []time.Time, cutoff time.Time) []time.Time {
	valid := entries[:0]

	for _, entry := range entries {
		if entry.After(cutoff) {
			valid = append(valid, entry)
		}
	}

	return valid
}
