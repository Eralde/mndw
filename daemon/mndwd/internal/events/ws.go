package events

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	ReplayDefaultLimit     = 100
	ReplayMaxLimit         = 500
	WebSocketWriteTimeout  = 5 * time.Second
	WebSocketReadLimit     = 64 * 1024
	webSocketErrorCode     = "INVALID_MESSAGE"
	webSocketCursorExpired = "CURSOR_EXPIRED"
)

// Application close codes of the event socket. They sit outside the 4001-4009 range that the plugin backend
// sockets use, and the reason carries the same name as the code.
const (
	CloseSubscriberLimit websocket.StatusCode = 4100
	CloseSessionEnded    websocket.StatusCode = 4101

	CloseReasonSubscriberLimit = "SUBSCRIBER_LIMIT"
	CloseReasonSessionEnded    = "SESSION_ENDED"
)

// Sessions tracks the open event sockets of each device session so a logout can close them: the socket is
// authenticated once at the upgrade and would otherwise outlive the session.
type Sessions struct {
	mu      sync.Mutex
	sockets map[string]map[chan struct{}]struct{}
}

func NewSessions() *Sessions {
	return &Sessions{sockets: map[string]map[chan struct{}]struct{}{}}
}

// join registers one socket under key. The returned channel is closed by End; leave must be called when the
// socket is done.
func (s *Sessions) join(key string) (<-chan struct{}, func()) {
	ended := make(chan struct{})

	s.mu.Lock()

	if s.sockets[key] == nil {
		s.sockets[key] = map[chan struct{}]struct{}{}
	}

	s.sockets[key][ended] = struct{}{}

	s.mu.Unlock()

	return ended, func() {
		s.mu.Lock()

		defer s.mu.Unlock()

		delete(s.sockets[key], ended)

		if len(s.sockets[key]) == 0 {
			delete(s.sockets, key)
		}
	}
}

// End tells every socket registered under key to close.
func (s *Sessions) End(key string) {
	s.mu.Lock()

	defer s.mu.Unlock()

	for ended := range s.sockets[key] {
		close(ended)
	}

	delete(s.sockets, key)
}

// SessionCheckInterval is how often a socket asks whether its session is still live. It matches the time the
// verifier trusts a positive answer, so the check costs at most one device call per session per interval.
const SessionCheckInterval = 30 * time.Second

type webSocketOptions struct {
	sessions       *Sessions
	sessionKey     func(*http.Request) string
	sessionRevoked func(*http.Request) bool
	checkInterval  time.Duration
}

// WebSocketOption tunes NewWebSocketHandler.
type WebSocketOption func(*webSocketOptions)

// WithSessionCheck makes every socket ask sessionRevoked about its upgrade request each interval and close with
// CloseSessionEnded once it answers true. It covers a session that ends without passing through the daemon: it
// expires on the device, or is ended in the device's own web interface or by another client. sessionRevoked must
// answer true only when the device refused the session; failing to reach the device is not a refusal. An interval
// of zero or less means SessionCheckInterval.
func WithSessionCheck(interval time.Duration, sessionRevoked func(*http.Request) bool) WebSocketOption {
	return func(options *webSocketOptions) {
		options.sessionRevoked = sessionRevoked

		if interval <= 0 {
			interval = SessionCheckInterval
		}

		options.checkInterval = interval
	}
}

// WithSessions closes each socket when sessions.End is called with the key sessionKey returns for its upgrade
// request. An empty key leaves the socket untracked.
func WithSessions(sessions *Sessions, sessionKey func(*http.Request) string) WebSocketOption {
	return func(options *webSocketOptions) {
		options.sessions = sessions
		options.sessionKey = sessionKey
	}
}

type clientMessage struct {
	Type   string    `json:"type"`
	Topics *[]string `json:"topics"`
	After  string    `json:"after"`
	Limit  int       `json:"limit"`
}

type eventMessage struct {
	Type  string `json:"type"`
	Event Event  `json:"event"`
}

type replayMessage struct {
	Type    string  `json:"type"`
	Events  []Event `json:"events"`
	HasMore bool    `json:"hasMore"`
}

type errorMessage struct {
	Type    string `json:"type"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type replaySnapshot struct {
	events       []Event
	lastReturned string
}

// NewWebSocketHandler serves the daemon-owned event stream. Authentication is
// applied by the route owner; originCheck runs before the protocol upgrade.
func NewWebSocketHandler(bus *Bus, originCheck func(*http.Request) bool, opts ...WebSocketOption) http.Handler {
	if bus == nil {
		panic("events: nil bus")
	}

	var options webSocketOptions

	for _, option := range opts {
		option(&options)
	}

	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodGet {
			writer.Header().Set("Allow", http.MethodGet)
			http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)

			return
		}

		if originCheck != nil && !originCheck(request) {
			http.Error(writer, "forbidden websocket origin", http.StatusForbidden)

			return
		}

		// Joined before the upgrade so a logout that lands while the handshake runs still reaches this socket.
		var joined <-chan struct{}

		if options.sessions != nil && options.sessionKey != nil {
			if key := options.sessionKey(request); key != "" {
				var leave func()

				joined, leave = options.sessions.join(key)

				defer leave()
			}
		}

		connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{})
		if err != nil {
			return
		}

		defer connection.Close(websocket.StatusNormalClosure, "")

		connection.SetReadLimit(WebSocketReadLimit)

		sessionEnded, stopWatching := watchSession(request, options, joined)

		defer stopWatching()

		serveWebSocket(request.Context(), connection, bus, sessionEnded)
	})
}

// watchSession returns a channel that closes when the socket's session ends: joined fires (a logout through the
// daemon) or the periodic check says the device refused it. stop ends the watcher and waits for it, so no check
// runs after the socket is gone.
func watchSession(request *http.Request, options webSocketOptions, joined <-chan struct{}) (ended <-chan struct{}, stop func()) {
	if joined == nil && options.sessionRevoked == nil {
		return nil, func() {}
	}

	endedChannel := make(chan struct{})
	quit := make(chan struct{})
	finished := make(chan struct{})

	go func() {
		defer close(finished)

		var tick <-chan time.Time

		if options.sessionRevoked != nil {
			ticker := time.NewTicker(options.checkInterval)

			defer ticker.Stop()

			tick = ticker.C
		}

		for {
			select {
			case <-joined:
				close(endedChannel)

				return
			case <-tick:
				if options.sessionRevoked(request) {
					close(endedChannel)

					return
				}
			case <-quit:
				return
			}
		}
	}()

	return endedChannel, func() {
		close(quit)
		<-finished
	}
}

func serveWebSocket(parent context.Context, connection *websocket.Conn, bus *Bus, sessionEnded <-chan struct{}) {
	messages := make(chan []byte, 8)
	readErrors := make(chan error, 1)

	go func() {
		for {
			_, message, err := connection.Read(parent)
			if err != nil {
				readErrors <- err

				return
			}

			select {
			case messages <- message:
			case <-parent.Done():
				return
			}
		}
	}()

	var (
		filter       TopicFilter
		liveEvents   <-chan Event
		subscription *Subscription
		snapshot     *replaySnapshot
		connectionOK = true
	)

	defer func() {
		if subscription != nil {
			subscription.Cancel()
		}
	}()

	for connectionOK {
		select {
		case err := <-readErrors:
			if err != nil && !errors.Is(err, context.Canceled) {
				return
			}

			return
		case <-sessionEnded:
			_ = connection.Close(CloseSessionEnded, CloseReasonSessionEnded)

			return
		case event, ok := <-liveEvents:
			if !ok {
				return
			}

			connectionOK = writeLiveEvent(filter, event, func(event Event) bool {
				return writeWebSocketMessage(connection, eventMessage{Type: "event", Event: event})
			})
		case message := <-messages:
			var incoming clientMessage

			if err := json.Unmarshal(message, &incoming); err != nil {
				connectionOK = writeWebSocketError(connection, webSocketErrorCode, "message must be valid JSON")

				continue
			}

			connectionOK = handleClientMessage(connection, bus, incoming, &filter, &liveEvents, &subscription, &snapshot)
		}
	}
}

func handleClientMessage(connection *websocket.Conn, bus *Bus, incoming clientMessage, filter *TopicFilter, liveEvents *<-chan Event, subscription **Subscription, snapshot **replaySnapshot) bool {
	switch incoming.Type {
	case "subscribe":
		if incoming.Topics == nil {
			return writeWebSocketError(connection, webSocketErrorCode, "missing 'topics' field in subscribe")
		}

		parsed, err := ParseTopicFilter(*incoming.Topics)
		if err != nil {
			return writeWebSocketError(connection, webSocketErrorCode, err.Error())
		}

		if parsed.Empty() {
			if *subscription != nil {
				(*subscription).Cancel()

				*subscription = nil
			}

			*liveEvents = nil
		} else if *subscription != nil {
			(*subscription).SetFilter(parsed)

			*liveEvents = (*subscription).Events()
		} else {
			*subscription, err = bus.SubscribeHandle(parsed)
			if errors.Is(err, ErrSubscriberLimit) {
				_ = connection.Close(CloseSubscriberLimit, CloseReasonSubscriberLimit)

				return false
			}

			if err != nil {
				return writeWebSocketError(connection, webSocketErrorCode, err.Error())
			}

			*liveEvents = (*subscription).Events()
		}

		*filter = parsed
		*snapshot = nil

		return true
	case "unsubscribe":
		if *subscription != nil {
			(*subscription).Cancel()
		}

		*subscription = nil
		*liveEvents = nil
		*filter = TopicFilter{}
		*snapshot = nil

		return true
	case "replay":
		return handleReplay(connection, bus, incoming, *filter, snapshot)
	default:
		return writeWebSocketError(connection, webSocketErrorCode, fmt.Sprintf("unsupported message type %q", incoming.Type))
	}
}

func writeLiveEvent(filter TopicFilter, event Event, write func(Event) bool) bool {
	if !filter.Matches(string(event.Topic)) {
		return true
	}

	return write(event)
}

func handleReplay(connection *websocket.Conn, bus *Bus, incoming clientMessage, filter TopicFilter, snapshot **replaySnapshot) bool {
	if incoming.Limit < 0 {
		return writeWebSocketError(connection, webSocketErrorCode, "replay limit must not be negative")
	}

	limit := incoming.Limit

	if limit == 0 {
		limit = ReplayDefaultLimit
	}

	if limit > ReplayMaxLimit {
		limit = ReplayMaxLimit
	}

	var events []Event

	if *snapshot != nil && incoming.After == (*snapshot).lastReturned {
		events = eventsAfterCursor((*snapshot).events, incoming.After)
	} else {
		var err error
		events, err = bus.Snapshot(incoming.After, filter)
		if err != nil {
			if errors.Is(err, ErrCursorExpired) {
				return writeWebSocketError(connection, webSocketCursorExpired, "replay cursor is no longer retained")
			}

			return writeWebSocketError(connection, webSocketErrorCode, err.Error())
		}

		*snapshot = &replaySnapshot{events: events}
	}

	if len(events) == 0 {
		*snapshot = nil

		return writeWebSocketMessage(connection, replayMessage{Type: "replay", Events: []Event{}, HasMore: false})
	}

	if len(events) > limit {
		batch := append([]Event(nil), events[:limit]...)
		(*snapshot).lastReturned = batch[len(batch)-1].ID

		return writeWebSocketMessage(connection, replayMessage{Type: "replay", Events: batch, HasMore: true})
	}

	batch := append([]Event(nil), events...)
	*snapshot = nil

	return writeWebSocketMessage(connection, replayMessage{Type: "replay", Events: batch, HasMore: false})
}

func eventsAfterCursor(events []Event, after string) []Event {
	for index, event := range events {
		if event.ID == after {
			return events[index+1:]
		}
	}

	return nil
}

func writeWebSocketError(connection *websocket.Conn, code, message string) bool {
	return writeWebSocketMessage(connection, errorMessage{Type: "error", Code: code, Message: message})
}

func writeWebSocketMessage(connection *websocket.Conn, message any) bool {
	payload, err := json.Marshal(message)
	if err != nil {
		return false
	}

	ctx, cancel := context.WithTimeout(context.Background(), WebSocketWriteTimeout)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageText, payload); err != nil {
		_ = connection.Close(websocket.StatusPolicyViolation, "event stream write failed")

		return false
	}

	return true
}
