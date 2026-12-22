// Package authz is the daemon's session gate. It has no session store
// of its own: it replays a request's cookies against the device's /auth endpoint and
// trusts the device's verdict, using a bounded per-cookie TTL cache and coalesced,
// concurrency-limited upstream checks. --dev accepts everything (the bypass is
// logged loudly at startup). Backend route access is decided by the unified
// backend gateway because it depends on the matched manifest capability.
package authz

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"mndwd/internal/httpx"
)

// defaultTTL is how long a positive verdict is trusted (design: ~30s).
const defaultTTL = 30 * time.Second

const maxCacheEntries = 1024

const maxConcurrentChecks = 4

const checkTimeout = 5 * time.Second

// negativeTTL caps how long a rejection is cached: short enough that a user who has
// just logged in is not locked out for the full positive TTL, long enough to blunt a
// flood of invalid cookies hammering the device.
const negativeTTL = 5 * time.Second

// Verifier validates that a request carries a live device session.
type Verifier struct {
	deviceURL    string
	client       *http.Client
	ttl          time.Duration
	dev          bool
	logger       *slog.Logger
	now          func() time.Time
	checkTimeout time.Duration

	mu         sync.Mutex
	cache      map[string]entry
	inflight   map[string]*check
	forgotten  uint64
	checks     chan struct{}
	maxEntries int
}

// Verdict is the device's answer about one session cookie.
type Verdict uint8

const (
	// VerdictRefused means the device answered and the cookie is not a live session.
	VerdictRefused Verdict = iota
	// VerdictAccepted means the device answered and the cookie is a live session.
	VerdictAccepted
	// VerdictUnknown means the device could not be asked or did not answer properly (a transport error or a 5xx).
	// Authenticate treats it as a refusal; a caller that holds a session open must not.
	VerdictUnknown
)

type entry struct {
	verdict Verdict
	expires time.Time
}

type check struct {
	done      chan struct{}
	verdict   Verdict
	cacheable bool
}

// Options tune a Verifier; the zero value is fine (sensible defaults applied).
type Options struct {
	// TTL overrides the positive-verdict cache lifetime (default 30s).
	TTL time.Duration
	// Client overrides the HTTP client used to reach the device (default 5s timeout).
	Client *http.Client
	// Now overrides the clock (tests inject a controllable one).
	Now func() time.Time
	// MaxEntries bounds the number of cached verdicts (default 1024).
	MaxEntries int
	// MaxConcurrentChecks bounds concurrent upstream checks (default 4).
	MaxConcurrentChecks int
}

// New constructs a Verifier. In dev mode the device is never contacted.
func New(deviceURL string, dev bool, logger *slog.Logger, opts Options) *Verifier {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	maxEntries := opts.MaxEntries

	if maxEntries <= 0 {
		maxEntries = maxCacheEntries
	}

	maxConcurrent := opts.MaxConcurrentChecks

	if maxConcurrent <= 0 {
		maxConcurrent = maxConcurrentChecks
	}

	v := &Verifier{
		deviceURL:    strings.TrimRight(deviceURL, "/"),
		client:       opts.Client,
		ttl:          opts.TTL,
		dev:          dev,
		logger:       logger,
		now:          opts.Now,
		checkTimeout: checkTimeout,
		cache:        map[string]entry{},
		inflight:     map[string]*check{},
		checks:       make(chan struct{}, maxConcurrent),
		maxEntries:   maxEntries,
	}

	if v.client == nil {
		v.client = &http.Client{Timeout: 5 * time.Second, CheckRedirect: httpx.NoRedirect}
	}

	if v.ttl == 0 {
		v.ttl = defaultTTL
	}

	if v.now == nil {
		v.now = time.Now
	}

	return v
}

// Authenticate reports whether r may proceed. It returns nil when the request
// carries a valid session (or dev mode is on), or a 401 *httpx.APIError otherwise.
func (v *Verifier) Authenticate(r *http.Request) *httpx.APIError {
	if v.Verdict(r) == VerdictAccepted {
		return nil
	}

	return unauthorized()
}

// Verdict is Authenticate's decision with the device-unreachable case kept apart from a refusal. Dev mode
// accepts everything; a request without a cookie is refused.
func (v *Verifier) Verdict(r *http.Request) Verdict {
	if v.dev {
		return VerdictAccepted
	}

	cookie := r.Header.Get("Cookie")

	if cookie == "" {
		return VerdictRefused
	}

	key := hashKey(cookie)

	if verdict, cached := v.lookup(key); cached {
		return verdict
	}

	return v.check(r.Context(), key, cookie)
}

// SessionKey names the device session a request carries, or "" when it carries none. It is the
// key of the verdict cache, so raw cookies are never kept.
func SessionKey(r *http.Request) string {
	cookie := r.Header.Get("Cookie")

	if cookie == "" {
		return ""
	}

	return hashKey(cookie)
}

// Forget drops the cached verdict of a session so its next request asks the device again. A
// logout calls it: without it a logged-out cookie would still pass for up to the positive TTL. A check
// already waiting for the device is not cached and no later request joins it, so its earlier "yes"
// cannot outlive the logout either.
func (v *Verifier) Forget(key string) {
	v.mu.Lock()

	defer v.mu.Unlock()

	delete(v.cache, key)
	delete(v.inflight, key)

	v.forgotten++
}

// Middleware wraps next with the session gate, writing the 401 envelope on failure.
// Used for /api/mgmt/*, while the backend gateway calls Authenticate after
// resolving its route access.
func (v *Verifier) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if apiErr := v.Authenticate(r); apiErr != nil {
			httpx.WriteError(w, v.logger, apiErr)

			return
		}

		if requiresCSRF(r.Method) && !httpx.RequireCSRF(w, v.logger, r) {
			return
		}

		next.ServeHTTP(w, r)
	})
}

func requiresCSRF(method string) bool {
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
		return true
	default:
		return false
	}
}

// replay asks the device whether the cookie names a live session. A transport failure or a 5xx answer is
// VerdictUnknown, which Authenticate treats as "not authenticated" — the daemon fails closed.
func (v *Verifier) replay(ctx context.Context, cookie string) Verdict {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, v.deviceURL+"/auth", nil)
	if err != nil {
		v.logger.Error("authz: build auth request failed", "error", err)

		return VerdictUnknown
	}

	req.Header.Set("Cookie", cookie)

	client := *v.client
	client.CheckRedirect = httpx.NoRedirect
	resp, err := client.Do(req)
	if err != nil {
		v.logger.Warn("authz: device auth request failed", "error", err)

		return VerdictUnknown
	}

	defer func() {
		_ = resp.Body.Close()
	}()

	_, _ = io.Copy(io.Discard, resp.Body)

	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return VerdictAccepted
	case resp.StatusCode >= 500:
		return VerdictUnknown
	default:
		return VerdictRefused
	}
}

func (v *Verifier) lookup(key string) (verdict Verdict, cached bool) {
	v.mu.Lock()

	defer v.mu.Unlock()

	e, ok := v.cache[key]

	if !ok {
		return VerdictRefused, false
	}

	if v.now().After(e.expires) {
		delete(v.cache, key)

		return VerdictRefused, false
	}

	return e.verdict, true
}

func (v *Verifier) storeLocked(key string, verdict Verdict) {
	ttl := v.ttl

	if verdict != VerdictAccepted {
		ttl = negativeTTL
	}

	if _, exists := v.cache[key]; !exists && len(v.cache) >= v.maxEntries {
		now := v.now()

		for cachedKey, e := range v.cache {
			if now.After(e.expires) {
				delete(v.cache, cachedKey)
			}
		}

		if len(v.cache) >= v.maxEntries {
			var earliestKey string
			var earliest time.Time
			found := false

			for cachedKey, e := range v.cache {
				if !found || e.expires.Before(earliest) {
					earliestKey = cachedKey
					earliest = e.expires
					found = true
				}
			}

			if found {
				delete(v.cache, earliestKey)
			}
		}
	}

	v.cache[key] = entry{verdict: verdict, expires: v.now().Add(ttl)}
}

func (v *Verifier) check(ctx context.Context, key, cookie string) (verdict Verdict) {
	v.mu.Lock()

	if c, exists := v.inflight[key]; exists {
		v.mu.Unlock()

		select {
		case <-c.done:
			return c.verdict
		case <-ctx.Done():
			return VerdictUnknown
		}
	}

	c := &check{done: make(chan struct{})}
	v.inflight[key] = c
	forgottenAtStart := v.forgotten

	v.mu.Unlock()

	cacheable := false

	defer func() {
		v.mu.Lock()

		// Forget replaces the entry, so a later check's entry is not ours to remove.
		if v.inflight[key] == c {
			delete(v.inflight, key)
		}

		c.verdict = verdict
		c.cacheable = cacheable

		// A logout while the device was answering makes that answer stale.
		if cacheable && v.forgotten == forgottenAtStart {
			v.storeLocked(key, verdict)
		}

		close(c.done)
		v.mu.Unlock()
	}()

	checkCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), v.checkTimeout)

	defer cancel()

	select {
	case v.checks <- struct{}{}:
		func() {
			defer func() { <-v.checks }()

			verdict = v.replay(checkCtx, cookie)
		}()

		cacheable = true
	case <-checkCtx.Done():
		return VerdictUnknown
	}

	return verdict
}

// hashKey derives the cache key from the cookie header so raw session credentials are
// not held in memory as map keys.
func hashKey(cookie string) string {
	sum := sha256.Sum256([]byte(cookie))

	return hex.EncodeToString(sum[:])
}

func unauthorized() *httpx.APIError {
	return httpx.NewError(http.StatusUnauthorized, httpx.CodeUnauthorized, "a valid device session is required")
}
