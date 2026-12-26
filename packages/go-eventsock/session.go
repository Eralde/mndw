package eventsock

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
)

// closeSubscriberLimit is the daemon's close code for a socket refused at the subscriber limit.
const closeSubscriberLimit websocket.StatusCode = 4100

const (
	codeTopicNotGranted = "TOPIC_NOT_GRANTED"
	codeCursorExpired   = "CURSOR_EXPIRED"
)

var errHoldOverflow = errors.New("eventsock: live events outran the replay")

// frame is a daemon message; fields a frame type does not use stay zero.
type frame struct {
	Type    string   `json:"type"`
	Event   *Event   `json:"event"`
	Events  []Event  `json:"events"`
	HasMore bool     `json:"hasMore"`
	Dropped []string `json:"dropped"`
	Code    string   `json:"code"`
	Message string   `json:"message"`
}

// runner is the state that outlives one connection: the cursor, and whether the process was connected before.
type runner struct {
	cfg           Config
	tm            timing
	log           *slog.Logger
	cursor        string
	connectedOnce bool
	connected     bool

	// warnedDropped is the last set of dropped topics reported, so a reconnect with the same grant stays quiet.
	warnedDropped string
}

func (r *runner) setConnected(connected bool) {
	if r.connected == connected {
		return
	}

	r.connected = connected

	if r.cfg.OnState != nil {
		r.cfg.OnState(connected)
	}
}

func (r *runner) dial(ctx context.Context) (*websocket.Conn, func(), error) {
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", r.cfg.Socket)
		},
	}

	dialCtx, cancel := context.WithTimeout(ctx, r.tm.dialTimeout)

	defer cancel()

	conn, _, err := websocket.Dial(dialCtx, "http://events/ws/events", &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: transport},
	})
	if err != nil {
		transport.CloseIdleConnections()

		return nil, nil, fmt.Errorf("dial: %w", err)
	}

	conn.SetReadLimit(readLimit)

	return conn, transport.CloseIdleConnections, nil
}

// connect runs one connection until it fails and reports when the daemon's hello arrived (zero if it never did).
func (r *runner) connect(ctx context.Context) (time.Time, error) {
	conn, release, err := r.dial(ctx)
	if err != nil {
		return time.Time{}, err
	}

	defer release()

	defer func() { _ = conn.CloseNow() }()

	err = send(ctx, conn, map[string]any{"type": "subscribe", "topics": r.cfg.Topics})
	if err != nil {
		return time.Time{}, err
	}

	if err := r.awaitHello(ctx, conn); err != nil {
		return time.Time{}, err
	}

	helloAt := r.tm.now()

	r.setConnected(true)

	return helloAt, r.stream(ctx, conn)
}

// awaitHello reads until the daemon confirms the subscription. Until then an error frame is the answer to the
// subscribe, so a refused topic ends here.
func (r *runner) awaitHello(ctx context.Context, conn *websocket.Conn) error {
	ctx, cancel := context.WithTimeout(ctx, r.tm.helloTimeout)

	defer cancel()

	for {
		incoming, err := r.read(ctx, conn)
		if err != nil {
			return err
		}

		switch incoming.Type {
		case "hello":
			if dropped := strings.Join(incoming.Dropped, ","); dropped != r.warnedDropped {
				r.warnedDropped = dropped

				if dropped != "" {
					r.log.Warn("event socket subscription topics were dropped by grant", "topics", incoming.Dropped)
				}
			}

			return nil
		case "error":
			if incoming.Code == codeTopicNotGranted {
				return refusal(incoming)
			}

			return fmt.Errorf("subscribe failed: %s: %s", incoming.Code, incoming.Message)
		}
	}
}

// refusal is the error that ends Run when the daemon grants none of the requested topics.
func refusal(incoming frame) error {
	return fmt.Errorf("%w: %s", ErrTopicNotGranted, incoming.Message)
}

// stream delivers events until the connection fails. After the hello, a cursor means catch up first: the live
// events that arrive meanwhile are held, so replay reaches the caller before them and nothing repeats.
func (r *runner) stream(ctx context.Context, conn *websocket.Conn) error {
	catching := r.cursor != ""

	var (
		held []Event
		// Ids the replay delivered, kept until the connection ends: the daemon may send the live copy of such an
		// event after the last replay page. A catch-up is bounded by the ring, so the set is too.
		replayed = map[string]struct{}{}
	)

	finish := func() error {
		catching = false

		pending := held
		held = nil

		for _, event := range pending {
			if _, seen := replayed[event.ID]; seen {
				continue
			}

			if err := r.deliver(ctx, event); err != nil {
				return err
			}
		}

		return nil
	}

	if catching {
		if err := r.requestReplay(ctx, conn); err != nil {
			return err
		}
	} else {
		reason := ResyncNoCursor

		if !r.connectedOnce {
			reason = ResyncFirstConnect
		}

		r.resync(ctx, reason)
	}

	r.connectedOnce = true

	for {
		incoming, err := r.read(ctx, conn)
		if err != nil {
			return err
		}

		switch incoming.Type {
		case "event":
			if incoming.Event == nil || incoming.Event.ID == "" {
				r.log.Warn("event socket sent an event without an id")

				continue
			}

			if _, seen := replayed[incoming.Event.ID]; seen && !catching {
				continue
			}

			switch {
			case !catching:
				err = r.deliver(ctx, *incoming.Event)
			case len(held) >= r.tm.holdLimit:
				err = errHoldOverflow
			default:
				held = append(held, *incoming.Event)
			}
		case "replay":
			if !catching {
				continue
			}

			for _, event := range incoming.Events {
				replayed[event.ID] = struct{}{}

				if err = r.deliver(ctx, event); err != nil {
					return err
				}
			}

			if incoming.HasMore && len(incoming.Events) > 0 {
				err = r.requestReplay(ctx, conn)

				break
			}

			err = finish()
		case "error":
			switch {
			case incoming.Code == codeTopicNotGranted:
				return refusal(incoming)
			case incoming.Code == codeCursorExpired && catching:
				// Nothing to catch up from: go live with what was held, then tell the caller to read the state.
				r.cursor = ""

				if err = finish(); err == nil {
					r.resync(ctx, ResyncCursorExpired)
				}
			default:
				r.log.Warn("event socket reported an error", "code", incoming.Code, "message", incoming.Message)
			}
		}

		if err != nil {
			return err
		}
	}
}

func (r *runner) requestReplay(ctx context.Context, conn *websocket.Conn) error {
	return send(ctx, conn, map[string]any{"type": "replay", "after": r.cursor, "limit": replayLimit})
}

func (r *runner) deliver(ctx context.Context, event Event) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	r.cfg.OnEvent(ctx, event)

	r.cursor = event.ID

	return nil
}

func (r *runner) resync(ctx context.Context, reason ResyncReason) {
	if r.cfg.OnResync != nil {
		r.cfg.OnResync(ctx, reason)
	}
}

// read returns the next JSON text frame; frames that are not valid JSON are logged and skipped.
func (r *runner) read(ctx context.Context, conn *websocket.Conn) (frame, error) {
	for {
		kind, data, err := conn.Read(ctx)
		if err != nil {
			return frame{}, err
		}

		if kind != websocket.MessageText {
			continue
		}

		var incoming frame

		if err := json.Unmarshal(data, &incoming); err != nil {
			r.log.Warn("event socket sent invalid JSON", "error", err)

			continue
		}

		return incoming, nil
	}
}

func send(ctx context.Context, conn *websocket.Conn, message any) error {
	payload, err := json.Marshal(message)
	if err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(ctx, writeTimeout)

	defer cancel()

	return conn.Write(ctx, websocket.MessageText, payload)
}
