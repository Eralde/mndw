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
	ReplayDefaultLimit    = 100
	ReplayMaxLimit        = 500
	WebSocketWriteTimeout = 5 * time.Second
	WebSocketReadLimit    = 64 * 1024
	// These words are shared by the browser and backend event sockets.
	SocketCodeBadRequest    = "bad_request"
	SocketCodeLimit         = "limit"
	SocketCodeNotPermitted  = "not_permitted"
	SocketCodeClosed        = "closed"
	SocketCodeCursorExpired = "cursor_expired"
)

// Application close codes of the event socket. They sit outside the 4001-4009 range that the plugin backend
// sockets use, and the reason carries the same name as the code.
const (
	CloseSubscriberLimit    websocket.StatusCode = 4100
	CloseSessionEnded       websocket.StatusCode = 4101
	CloseSubscriberOverflow websocket.StatusCode = 4102

	CloseReasonSubscriberLimit    = "SUBSCRIBER_LIMIT"
	CloseReasonSessionEnded       = "SESSION_ENDED"
	CloseReasonSubscriberOverflow = "SUBSCRIBER_OVERFLOW"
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
	sessions            *Sessions
	sessionKey          func(*http.Request) string
	sessionEndCode      websocket.StatusCode
	sessionEndText      string
	sessionRevoked      func(*http.Request) bool
	checkInterval       time.Duration
	backendID           string
	grant               *TopicFilter
	publishHandler      WebSocketPublishHandler
	connectionAdmission WebSocketConnectionAdmission
}

// WebSocketOption tunes NewWebSocketHandler.
type WebSocketOption func(*webSocketOptions)

// WebSocketPublishHandler handles one raw publish frame and returns an error code and message on refusal.
type WebSocketPublishHandler func([]byte) (string, string)

// WebSocketConnectionAdmission admits one connection and returns its release callback.
type WebSocketConnectionAdmission func() (func(), bool)

// WithPublishHandler enables the publish request on a backend event socket. An empty error code accepts the notice.
func WithPublishHandler(handler WebSocketPublishHandler) WebSocketOption {
	return func(options *webSocketOptions) {
		options.publishHandler = handler
	}
}

// WithConnectionAdmission caps open connections independently of topic subscriptions.
func WithConnectionAdmission(admission WebSocketConnectionAdmission) WebSocketOption {
	return func(options *webSocketOptions) {
		options.connectionAdmission = admission
	}
}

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

// WithSessionEndCloseCode sets the close status sent when a tracked session ends. The default is
// CloseSessionEnded; server owners can use the standard Going Away status during shutdown.
func WithSessionEndCloseCode(code websocket.StatusCode, reason string) WebSocketOption {
	return func(options *webSocketOptions) {
		options.sessionEndCode = code
		options.sessionEndText = reason
	}
}

// WithBackendEventGrant limits subscriptions to topic names without the `events:` capability prefix and reserves a
// per-plugin backend subscriber pool. Passing capability strings such as `events:mws` grants no topics. Use one handler
// per backend plugin.
func WithBackendEventGrant(backendID string, topics []string) WebSocketOption {
	grantTopics := append([]string(nil), topics...)

	return func(options *webSocketOptions) {
		if backendID == "" {
			panic("events: backend id is required")
		}

		grant, err := ParseTopicFilter(grantTopics)
		if err != nil {
			panic(fmt.Sprintf("events: invalid backend event grant: %v", err))
		}

		options.backendID = backendID
		options.grant = &grant
	}
}

type clientMessage struct {
	Type   string    `json:"type"`
	Topics *[]string `json:"topics"`
	After  string    `json:"after"`
	Limit  int       `json:"limit"`
	ID     *int64    `json:"id"`
	Last   int64     `json:"last"`
}

// helloMessage is the first frame a client sees on an accepted socket: the daemon sends it once, right after
// the first subscribe it kept. A refused socket gets the close code and no hello, so a client may take the hello
// as proof the daemon holds its subscription. Browser hello frames match fixtures/hello.golden.json; backend frames
// also report the effective grant and dropped request prefixes.
type helloMessage struct {
	Type     string   `json:"type"`
	RingSize int      `json:"ringSize"`
	Topics   []string `json:"topics,omitempty"`
	Dropped  []string `json:"dropped,omitempty"`
}

type subscriptionMessage struct {
	Type    string   `json:"type"`
	Topics  []string `json:"topics"`
	Dropped []string `json:"dropped"`
}

type historyMessage struct {
	Type   string  `json:"type"`
	ID     int64   `json:"id"`
	Events []Event `json:"events"`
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
	ID      *int64 `json:"id,omitempty"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type publishedMessage struct {
	Type string `json:"type"`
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

		if options.connectionAdmission != nil {
			release, admitted := options.connectionAdmission()

			if !admitted {
				_ = connection.Close(CloseSubscriberLimit, CloseReasonSubscriberLimit)

				return
			}

			defer release()
		}

		defer func() {
			_ = connection.Close(websocket.StatusNormalClosure, "")
		}()

		connection.SetReadLimit(WebSocketReadLimit)

		sessionEnded, stopWatching := watchSession(request, options, joined)

		defer stopWatching()

		serveWebSocket(request.Context(), connection, bus, sessionEnded, options)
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

func serveWebSocket(parent context.Context, connection *websocket.Conn, bus *Bus, sessionEnded <-chan struct{}, options webSocketOptions) {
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

	state := &socketState{
		ctx:        parent,
		connection: connection,
		bus:        bus,
		backendID:  options.backendID,
		grant:      options.grant,
		publish:    options.publishHandler,
	}
	connectionOK := true

	defer func() {
		if state.subscription != nil {
			state.subscription.Cancel()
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
			closeCode := options.sessionEndCode
			closeReason := options.sessionEndText

			if closeCode == 0 {
				closeCode = CloseSessionEnded
				closeReason = CloseReasonSessionEnded
			}

			_ = connection.Close(closeCode, closeReason)

			return
		case event, ok := <-state.liveEvents:
			if !ok {
				_ = connection.Close(CloseSubscriberOverflow, CloseReasonSubscriberOverflow)

				return
			}

			connectionOK = state.writeLive(event)
		case message := <-messages:
			var incoming clientMessage

			if err := json.Unmarshal(message, &incoming); err != nil {
				connectionOK = writeWebSocketError(parent, connection, SocketCodeBadRequest, "message must be valid JSON")

				continue
			}

			connectionOK = state.handleRaw(incoming, message) && state.greet()
		}
	}
}

// socketState is what one event socket holds between client messages.
type socketState struct {
	ctx          context.Context
	connection   *websocket.Conn
	bus          *Bus
	backendID    string
	grant        *TopicFilter
	filter       TopicFilter
	liveEvents   <-chan Event
	subscription *Subscription
	snapshot     *replaySnapshot
	helloSent    bool
	dropped      []string
	publish      WebSocketPublishHandler
}

func (s *socketState) handle(incoming clientMessage) bool {
	return s.handleRaw(incoming, nil)
}

func (s *socketState) handleRaw(incoming clientMessage, raw []byte) bool {
	connection := s.connection

	switch incoming.Type {
	case "subscribe":
		if incoming.Topics == nil {
			return writeWebSocketError(s.ctx, connection, SocketCodeBadRequest, "missing 'topics' field in subscribe")
		}

		parsed, err := ParseTopicFilter(*incoming.Topics)
		if err != nil {
			return writeWebSocketError(s.ctx, connection, SocketCodeBadRequest, err.Error())
		}

		dropped := []string{}

		if s.grant != nil && !parsed.Empty() {
			parsed, dropped = parsed.IntersectWithDropped(*s.grant)

			if parsed.Empty() {
				return writeWebSocketError(s.ctx, connection, SocketCodeNotPermitted, "requested topics are not granted")
			}
		}

		if parsed.Empty() {
			if s.subscription != nil {
				s.subscription.Cancel()

				s.subscription = nil
			}

			s.liveEvents = nil
		} else if s.subscription != nil {
			s.subscription.SetFilter(parsed)

			s.liveEvents = s.subscription.Events()
		} else {
			if s.backendID == "" {
				s.subscription, err = s.bus.SubscribeHandle(parsed)
			} else {
				s.subscription, err = s.bus.SubscribeBackendHandle(s.backendID, parsed)
			}

			if errors.Is(err, ErrSubscriberLimit) {
				_ = connection.Close(CloseSubscriberLimit, CloseReasonSubscriberLimit)

				return false
			}

			if err != nil {
				return writeWebSocketError(s.ctx, connection, SocketCodeBadRequest, err.Error())
			}

			s.liveEvents = s.subscription.Events()
		}

		s.filter = parsed
		s.dropped = dropped
		s.snapshot = nil

		if s.grant != nil && s.helloSent {
			return writeWebSocketMessage(
				s.ctx,
				connection,
				subscriptionMessage{Type: "subscribed", Topics: parsed.Topics(), Dropped: dropped},
			)
		}

		return true
	case "unsubscribe":
		if s.subscription != nil {
			s.subscription.Cancel()
		}

		s.subscription = nil
		s.liveEvents = nil
		s.filter = TopicFilter{}
		s.dropped = nil
		s.snapshot = nil

		if s.grant != nil && s.helloSent {
			return writeWebSocketMessage(s.ctx, connection, subscriptionMessage{Type: "subscribed", Topics: []string{}, Dropped: []string{}})
		}

		return true
	case "replay":
		return handleReplay(s.ctx, connection, s.bus, incoming, s.filter, &s.snapshot)
	case "history":
		return s.handleHistory(incoming)
	case "publish":
		if s.publish == nil {
			return writeWebSocketError(s.ctx, connection, SocketCodeBadRequest, `unsupported message type "publish"`)
		}

		code, message := s.publish(raw)

		if code != "" {
			return writeWebSocketError(s.ctx, connection, code, message)
		}

		return writeWebSocketMessage(s.ctx, connection, publishedMessage{Type: "published"})
	default:
		return writeWebSocketError(s.ctx, connection, SocketCodeBadRequest, fmt.Sprintf("unsupported message type %q", incoming.Type))
	}
}

// greet sends the hello frame once the socket holds a subscription, so it is the first frame of an accepted
// socket and never reaches one the daemon refused.
func (s *socketState) greet() bool {
	if s.subscription == nil || s.helloSent {
		return true
	}

	s.helloSent = true

	message := helloMessage{Type: "hello", RingSize: EventRingCapacity}

	if s.grant != nil {
		message.Topics = s.filter.Topics()
		message.Dropped = s.dropped
	}

	return writeWebSocketMessage(s.ctx, s.connection, message)
}

func (s *socketState) writeLive(event Event) bool {
	return writeLiveEvent(s.filter, event, func(event Event) bool {
		return writeWebSocketMessage(s.ctx, s.connection, eventMessage{Type: "event", Event: event})
	})
}

// handleHistory answers one history request with the newest incoming.Last retained events of the requested
// topics, oldest first. It serves only topics the socket itself subscribes to, so a client never reads more
// through history than through live delivery.
func (s *socketState) handleHistory(incoming clientMessage) bool {
	if incoming.ID == nil {
		return writeWebSocketError(s.ctx, s.connection, SocketCodeBadRequest, "missing 'id' field in history")
	}

	fail := func(message string) bool {
		return writeWebSocketErrorFor(s.ctx, s.connection, incoming.ID, SocketCodeBadRequest, message)
	}

	if incoming.Topics == nil {
		return fail("missing 'topics' field in history")
	}

	requested, err := ParseTopicFilter(*incoming.Topics)
	if err != nil {
		return fail(err.Error())
	}

	if incoming.Last < 1 {
		return fail("history 'last' must be positive")
	}

	retained, err := s.bus.Snapshot("", requested)
	if err != nil {
		return fail(err.Error())
	}

	// Live events queued before the snapshot go out first: the client holds them while the request is
	// outstanding and drops the ones the answer repeats, so nothing is delivered twice or lost.
	if !s.drainLive() {
		return false
	}

	events := make([]Event, 0, min(int64(len(retained)), incoming.Last))

	for _, event := range retained {
		if s.filter.Matches(string(event.Topic)) {
			events = append(events, event)
		}
	}

	if int64(len(events)) > incoming.Last {
		events = events[int64(len(events))-incoming.Last:]
	}

	return writeWebSocketMessage(s.ctx, s.connection, historyMessage{Type: "history", ID: *incoming.ID, Events: events})
}

// drainLive writes the live events already queued for this socket. It reports false when the socket is done.
func (s *socketState) drainLive() bool {
	for {
		select {
		case event, ok := <-s.liveEvents:
			if !ok {
				return false
			}

			if !s.writeLive(event) {
				return false
			}
		default:
			return true
		}
	}
}

func writeLiveEvent(filter TopicFilter, event Event, write func(Event) bool) bool {
	if !filter.Matches(string(event.Topic)) {
		return true
	}

	return write(event)
}

func handleReplay(ctx context.Context, connection *websocket.Conn, bus *Bus, incoming clientMessage, filter TopicFilter, snapshot **replaySnapshot) bool {
	if incoming.Limit < 0 {
		return writeWebSocketError(ctx, connection, SocketCodeBadRequest, "replay limit must not be negative")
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
				return writeWebSocketError(ctx, connection, SocketCodeCursorExpired, "replay cursor is no longer retained")
			}

			return writeWebSocketError(ctx, connection, SocketCodeBadRequest, err.Error())
		}

		*snapshot = &replaySnapshot{events: events}
	}

	if len(events) == 0 {
		*snapshot = nil

		return writeWebSocketMessage(ctx, connection, replayMessage{Type: "replay", Events: []Event{}, HasMore: false})
	}

	if len(events) > limit {
		batch := append([]Event(nil), events[:limit]...)
		(*snapshot).lastReturned = batch[len(batch)-1].ID

		return writeWebSocketMessage(ctx, connection, replayMessage{Type: "replay", Events: batch, HasMore: true})
	}

	batch := append([]Event(nil), events...)
	*snapshot = nil

	return writeWebSocketMessage(ctx, connection, replayMessage{Type: "replay", Events: batch, HasMore: false})
}

func eventsAfterCursor(events []Event, after string) []Event {
	for index, event := range events {
		if event.ID == after {
			return events[index+1:]
		}
	}

	return nil
}

func writeWebSocketError(ctx context.Context, connection *websocket.Conn, code, message string) bool {
	return writeWebSocketErrorFor(ctx, connection, nil, code, message)
}

// writeWebSocketErrorFor answers a request that carried an id, so the client can tell which one failed.
func writeWebSocketErrorFor(ctx context.Context, connection *websocket.Conn, id *int64, code, message string) bool {
	return writeWebSocketMessage(ctx, connection, errorMessage{Type: "error", ID: id, Code: code, Message: message})
}

func writeWebSocketMessage(parent context.Context, connection *websocket.Conn, message any) bool {
	payload, err := json.Marshal(message)
	if err != nil {
		return false
	}

	ctx, cancel := context.WithTimeout(parent, WebSocketWriteTimeout)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageText, payload); err != nil {
		_ = connection.Close(websocket.StatusPolicyViolation, "event stream write failed")

		return false
	}

	return true
}
