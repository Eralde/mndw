package eventsock

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"math/rand/v2"
	"time"

	"github.com/coder/websocket"
)

var (
	// ErrNoSocket means Config.Socket is empty: no event socket path was configured, so there is nothing to connect to
	// and retrying cannot help.
	ErrNoSocket = errors.New("eventsock: no event socket path")

	// ErrTopicNotGranted means the daemon refused the subscription because the plugin's manifest grants none of
	// the requested topics. Retrying cannot fix a manifest, so Run returns instead of reconnecting.
	ErrTopicNotGranted = errors.New("eventsock: topic not granted")

	errNoTopics  = errors.New("eventsock: no topics to subscribe to")
	errNoHandler = errors.New("eventsock: OnEvent is required")
)

const (
	minBackoff    = 500 * time.Millisecond
	maxBackoff    = 30 * time.Second
	backoffJitter = 0.2
	// A connection that stayed up this long was healthy, so its loss starts the backoff over.
	stableAfter  = 60 * time.Second
	dialTimeout  = 10 * time.Second
	helloTimeout = 10 * time.Second
	writeTimeout = 5 * time.Second
	// The ring size: past it a reconnect and a new replay are cleaner than holding more.
	holdLimit      = 1024
	holdBytesLimit = 64 << 10
	replayLimit    = 500
	readLimit      = 4 << 20
)

// Event is one daemon event, exactly as the browser receives it.
type Event struct {
	// Raw is the original event JSON. It preserves fields newer than this client knows.
	Raw json.RawMessage `json:"-"`
	ID  string          `json:"id"`
	// TS is the time of the event in milliseconds since the Unix epoch.
	TS      int64           `json:"ts"`
	Topic   string          `json:"topic"`
	Source  string          `json:"source"`
	Payload json.RawMessage `json:"payload"`
}

func (event *Event) UnmarshalJSON(data []byte) error {
	type eventFields Event

	var decoded eventFields

	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}

	*event = Event(decoded)
	event.Raw = append(event.Raw[:0], data...)

	return nil
}

// ResyncReason says why events may be missing.
type ResyncReason string

const (
	// ResyncFirstConnect is the first connection of this process: nothing was received before it.
	ResyncFirstConnect ResyncReason = "first_connect"
	// ResyncNoCursor is a reconnect before any event arrived, so there is no cursor to catch up from.
	ResyncNoCursor ResyncReason = "no_cursor"
	// ResyncCursorExpired is a cursor the daemon no longer holds: it fell out of the ring, or the daemon
	// restarted.
	ResyncCursorExpired ResyncReason = "cursor_expired"
)

// Config describes one event subscription.
type Config struct {
	// Socket is the value of MNDW_EVENTS_SOCKET.
	Socket string
	// Topics are the topic filters to subscribe to. Required: Run returns an error without any. The daemon
	// narrows them by the plugin's grant.
	Topics []string
	// After resumes after this event ID. An expired ID resyncs and replays the retained ring.
	After string
	// OnEvent receives every event once, in order. Required: Run returns an error without it.
	OnEvent func(context.Context, Event)
	// OnResync is called when events may be missing. The caller reads the state again. Events that arrive
	// after the call follow it; after an expired cursor, the retained ring is replayed after the call, then
	// live events held while that replay was pending. May be nil.
	OnResync func(context.Context, ResyncReason)
	// OnState is called with true once the daemon holds the subscription, and with false when the connection
	// ends. May be nil.
	OnState func(connected bool)
	// Logger receives connection diagnostics. Nil discards them.
	Logger *slog.Logger
}

// timing holds the values tests replace, so no test waits for a production delay.
type timing struct {
	minBackoff     time.Duration
	maxBackoff     time.Duration
	stableAfter    time.Duration
	dialTimeout    time.Duration
	helloTimeout   time.Duration
	holdLimit      int
	holdBytesLimit int
	now            func() time.Time
	random         func() float64
	wait           func(context.Context, time.Duration) error
}

func defaultTiming() timing {
	return timing{
		minBackoff:     minBackoff,
		maxBackoff:     maxBackoff,
		stableAfter:    stableAfter,
		dialTimeout:    dialTimeout,
		helloTimeout:   helloTimeout,
		holdLimit:      holdLimit,
		holdBytesLimit: holdBytesLimit,
		now:            time.Now,
		random:         rand.Float64,
		wait:           sleep,
	}
}

func sleep(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)

	defer timer.Stop()

	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Run connects to the event socket and delivers events until it cannot continue. Callbacks run on the calling
// goroutine, one at a time and in order. A callback that is slow lets the daemon's queue fill, which ends the
// connection and is repaired by replay, never by silent loss.
//
// Run returns ctx.Err() when ctx ends, ErrNoSocket for an empty socket path, an error for empty Topics or a nil
// OnEvent, and an error wrapping ErrTopicNotGranted when the daemon refuses the subscription. Every other failure
// reconnects with a delay that
// starts at 0.5 s, doubles up to 30 s, carries jitter, and starts over after a connection that lasted 60 s.
func Run(ctx context.Context, cfg Config) error {
	return run(ctx, cfg, defaultTiming())
}

func run(ctx context.Context, cfg Config, tm timing) error {
	switch {
	case cfg.Socket == "":
		return ErrNoSocket
	case len(cfg.Topics) == 0:
		return errNoTopics
	case cfg.OnEvent == nil:
		return errNoHandler
	}

	logger := cfg.Logger

	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	runner := &runner{cfg: cfg, tm: tm, log: logger, cursor: cfg.After}
	attempt := 0

	for {
		helloAt, err := runner.connect(ctx)

		runner.setConnected(false)

		if ctx.Err() != nil {
			return ctx.Err()
		}

		if errors.Is(err, ErrTopicNotGranted) {
			return err
		}

		if !helloAt.IsZero() && tm.now().Sub(helloAt) >= tm.stableAfter {
			attempt = 0
		}

		delay := tm.backoff(attempt)
		attempt++

		runner.logDrop(err, delay)

		if err := tm.wait(ctx, delay); err != nil {
			return err
		}
	}
}

// backoff is the delay before reconnect number attempt (from 0): doubling from the minimum, jittered, never
// above the maximum.
func (tm timing) backoff(attempt int) time.Duration {
	base := float64(tm.minBackoff) * math.Pow(2, float64(attempt))
	base = min(base, float64(tm.maxBackoff))
	jitter := 1 - backoffJitter + tm.random()*2*backoffJitter

	return min(time.Duration(base*jitter), tm.maxBackoff)
}

func (r *runner) logDrop(err error, delay time.Duration) {
	reason := "event socket closed"

	if err != nil {
		reason = err.Error()
	}

	if websocket.CloseStatus(err) == closeSubscriberLimit {
		reason = "daemon has no free event subscriber slot"
	}

	r.log.Warn("event socket lost, reconnecting", "reason", reason, "delay", delay)
}
