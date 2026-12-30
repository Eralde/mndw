package services

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndw.local/eventsock"
	"mndwd/internal/events"
)

// EventsSubscription is one credit-driven subscription to a plugin's event socket.
type EventsSubscription interface {
	Next(context.Context) ([]byte, error)
	Close() error
}

// EventsService starts the one event subscription a hosted backend may hold and sends the plugin's notices.
type EventsService interface {
	Subscribe(context.Context, []string, string) (EventsSubscription, []string, []string, error)
	// Publish sends one notice, the JSON object of its key, level, text and optional texts. It returns nil only when
	// mndwd accepted it. See Events.Publish for what each failure says about whether the notice went out.
	Publish(context.Context, []byte) error
}

// EventsConfig is the daemon-owned event socket and event capabilities of one plugin.
type EventsConfig struct {
	SocketPath   string
	Capabilities []string
	// PublishTimeout bounds one Publish call, the wait for its turn included. Zero uses ten seconds.
	PublishTimeout time.Duration
}

// Events connects a hosted backend to its daemon-owned event socket.
type Events struct {
	socketPath string
	capability []string

	// publishSlot lets one notice at a time use a connection of its own: the daemon allows a plugin eight
	// connections and the subscription keeps one or two of them.
	publishSlot    chan struct{}
	publishTimeout time.Duration

	mu     sync.Mutex
	active bool
}

// NewEvents returns the event socket client for one plugin.
func NewEvents(config EventsConfig) *Events {
	capabilities := make([]string, 0, len(config.Capabilities))

	for _, capability := range config.Capabilities {
		if manifest.IsEventCapability(capability) {
			capabilities = append(capabilities, capability)
		}
	}

	timeout := config.PublishTimeout

	if timeout <= 0 {
		timeout = defaultPublishTimeout
	}

	return &Events{
		socketPath:     config.SocketPath,
		capability:     capabilities,
		publishSlot:    make(chan struct{}, 1),
		publishTimeout: timeout,
	}
}

// NarrowEventTopics intersects requested filters with the plugin's event grants.
func NarrowEventTopics(capabilities, requested []string) ([]string, []string, error) {
	if len(requested) == 0 {
		return nil, nil, newError(CodeBadRequest, "events.subscribe requires topics")
	}

	requestedFilter, err := events.ParseTopicFilter(requested)
	if err != nil {
		return nil, nil, newError(CodeBadRequest, "events.subscribe topics are invalid")
	}

	granted := make([]string, 0)

	for _, capability := range capabilities {
		if !manifest.IsEventCapability(capability) {
			continue
		}

		value := strings.TrimPrefix(capability, "events:")
		granted = append(granted, strings.Split(value, ",")...)
	}

	grantedFilter, err := events.ParseTopicFilter(granted)
	if err != nil {
		return nil, nil, newError(CodeInternal, "plugin event grant is invalid")
	}

	effective, dropped := requestedFilter.IntersectWithDropped(grantedFilter)

	if effective.Empty() {
		return nil, dropped, newError(CodeNotPermitted, "requested event topics are not granted")
	}

	return effective.Topics(), dropped, nil
}

// Subscribe narrows the request to granted roots and starts reconnecting to the event socket.
func (service *Events) Subscribe(ctx context.Context, requested []string, after string) (EventsSubscription, []string, []string, error) {
	topics, dropped, err := NarrowEventTopics(service.capability, requested)
	if err != nil {
		return nil, nil, dropped, err
	}

	if service.socketPath == "" {
		return nil, nil, dropped, newError(CodeClosed, "event socket is unavailable")
	}

	service.mu.Lock()

	if service.active {
		service.mu.Unlock()

		return nil, nil, dropped, newError(CodeLimit, "plugin already has an event subscription")
	}

	service.active = true

	service.mu.Unlock()

	if ctx == nil {
		ctx = context.Background()
	}

	runContext, cancel := context.WithCancel(ctx)
	subscription := &eventSocketSubscription{
		messages: make(chan []byte),
		done:     make(chan struct{}),
		cancel:   cancel,
		release:  func() { service.release() },
	}

	go subscription.run(runContext, service.socketPath, topics, after)

	return subscription, topics, dropped, nil
}

func (service *Events) release() {
	service.mu.Lock()

	service.active = false

	service.mu.Unlock()
}

type eventSocketSubscription struct {
	messages chan []byte
	done     chan struct{}
	cancel   context.CancelFunc
	release  func()

	closeOnce sync.Once
	runErr    error
}

func (subscription *eventSocketSubscription) run(ctx context.Context, socket string, topics []string, after string) {
	defer close(subscription.done)

	defer subscription.release()

	subscription.runErr = eventsock.Run(ctx, eventsock.Config{
		Socket: socket,
		Topics: topics,
		After:  after,
		OnEvent: func(ctx context.Context, event eventsock.Event) {
			raw := event.Raw

			if len(raw) == 0 {
				raw, _ = json.Marshal(event)
			}

			subscription.send(ctx, appendEvent(raw))
		},
		OnResync: func(ctx context.Context, reason eventsock.ResyncReason) {
			name := string(reason)

			if reason != eventsock.ResyncCursorExpired {
				name = "started"
			}

			raw, _ := json.Marshal(map[string]string{"type": "resync", "reason": name})

			subscription.send(ctx, raw)
		},
	})
}

func (subscription *eventSocketSubscription) send(ctx context.Context, payload []byte) {
	select {
	case subscription.messages <- payload:
	case <-ctx.Done():
	}
}

func (subscription *eventSocketSubscription) Next(ctx context.Context) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	select {
	case payload := <-subscription.messages:
		return payload, nil
	case <-subscription.done:
		if subscription.runErr != nil && !errors.Is(subscription.runErr, context.Canceled) {
			return nil, subscription.runErr
		}

		return nil, io.EOF
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (subscription *eventSocketSubscription) Close() error {
	subscription.closeOnce.Do(func() {
		subscription.cancel()
		<-subscription.done
	})

	return nil
}

func appendEvent(event json.RawMessage) []byte {
	if !json.Valid(event) {
		return []byte(`{"type":"resync","reason":"cursor_expired"}`)
	}

	payload := make([]byte, 0, len(event)+25)
	payload = append(payload, `{"type":"event","event":`...)
	payload = append(payload, event...)
	payload = append(payload, '}')

	return payload
}

var _ EventsService = (*Events)(nil)
var _ EventsSubscription = (*eventSocketSubscription)(nil)
