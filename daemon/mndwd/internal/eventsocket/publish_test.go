package eventsocket

import (
	"strings"
	"testing"
	"time"
)

func TestNoticeRateLimiterDoesNotExtendWindowWhenARequestIsRefused(t *testing.T) {
	currentTime := time.Unix(100, 0)
	limiter := newNoticeRateLimiter()
	limiter.now = func() time.Time { return currentTime }

	for index := 0; index < noticeLimitPerMinute; index++ {
		currentTime = time.Unix(100, 0).Add(time.Duration(index*5) * time.Second)

		if !limiter.Allow("demo") {
			t.Fatalf("notice %d was refused before reaching limit", index+1)
		}
	}

	currentTime = time.Unix(150, 0)

	if limiter.Allow("demo") {
		t.Fatal("notice over the limit was accepted")
	}

	currentTime = time.Unix(160, 0)

	if !limiter.Allow("demo") {
		t.Fatal("refused notice extended the rolling limit window")
	}
}

func TestNoticeRateLimiterDropsExpiredEntriesForRemovedPlugins(t *testing.T) {
	currentTime := time.Unix(100, 0)
	limiter := newNoticeRateLimiter()
	limiter.now = func() time.Time { return currentTime }

	if !limiter.Allow("removed") {
		t.Fatal("first notice was refused")
	}

	currentTime = currentTime.Add(noticeLimitWindow + time.Second)

	limiter.ForgetExpired(currentTime, map[string]struct{}{})

	if _, exists := limiter.entries["removed"]; exists {
		t.Fatal("expired rate entry for removed plugin was retained")
	}
}

func TestNoticeRateLimiterClockKeepsMonotonicComponent(t *testing.T) {
	now := newNoticeRateLimiter().now()

	if !strings.Contains(now.String(), "m=+") {
		t.Fatalf("rate limiter clock %q has no monotonic component", now)
	}
}
