package testhost

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"sync"
	"time"

	eventbus "mndwd/internal/events"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginnotice"
)

const testEventRingCapacity = 1024

type eventScenarioItem struct {
	AfterMs int64           `json:"afterMs"`
	Event   json.RawMessage `json:"event"`
	Resync  *bool           `json:"resync"`
	Closed  *bool           `json:"closed"`
	// PublishFails makes the next notice the plugin sends fail with this code: "limit" or "closed".
	PublishFails string `json:"publishFails"`
}

type testEventsScenario struct {
	Events []eventScenarioItem `json:"events"`
	Ring   []json.RawMessage   `json:"ring"`
}

type testEvent struct {
	sequence uint64
	id       string
	topic    string
	raw      json.RawMessage
}

type testEventRequest struct {
	Topics []string `json:"topics"`
	After  *string  `json:"after,omitempty"`
}

// Events serves scripted event streams and records subscription requests for test-backend.
type Events struct {
	mu           sync.Mutex
	clock        *Clock
	ring         []testEvent
	nextSequence uint64
	changed      chan struct{}
	subscription *testEventSubscription
	requests     []testEventRequest
	closed       bool
	cancelTimers []func() bool

	capabilities []string
	pluginID     string
	// notices are the notices mndwd would have published, as it would have enriched them.
	notices []json.RawMessage
	// failures are the codes the next sent notices fail with, oldest first.
	failures []string
}

// NewEvents starts the scenario's event ring and schedules its later changes on the test clock.
func NewEvents(pluginID string, capabilities []string, scenarioPath string, clock *Clock) (*Events, error) {
	if clock == nil {
		return nil, errors.New("testhost: event clock is required")
	}

	data, err := os.ReadFile(scenarioPath)
	if err != nil {
		return nil, fmt.Errorf("testhost: read event scenario: %w", err)
	}

	var scenario testEventsScenario

	if err := json.Unmarshal(data, &scenario); err != nil {
		return nil, fmt.Errorf("testhost: decode event scenario: %w", err)
	}

	testEvents := &Events{
		clock:        clock,
		changed:      make(chan struct{}),
		capabilities: append([]string(nil), capabilities...),
		pluginID:     pluginID,
	}

	for index, raw := range scenario.Ring {
		if err := testEvents.append(raw); err != nil {
			return nil, fmt.Errorf("testhost: invalid event ring entry %d: %w", index, err)
		}
	}

	for index, item := range scenario.Events {
		if item.AfterMs < 0 || item.AfterMs > int64((1<<63-1)/int64(time.Millisecond)) {
			return nil, fmt.Errorf("testhost: events[%d].afterMs is out of range", index)
		}

		kindCount := 0

		if len(item.Event) > 0 {
			kindCount++
		}

		if item.Resync != nil && *item.Resync {
			kindCount++
		}

		if item.Closed != nil && *item.Closed {
			kindCount++
		}

		if item.PublishFails != "" {
			kindCount++

			if item.PublishFails != string(services.CodeLimit) && item.PublishFails != string(services.CodeClosed) {
				return nil, fmt.Errorf("testhost: events[%d].publishFails must be \"limit\" or \"closed\"", index)
			}
		}

		if kindCount != 1 || item.Resync != nil && !*item.Resync || item.Closed != nil && !*item.Closed {
			return nil, fmt.Errorf("testhost: events[%d] must have exactly one event, resync, closed, or publishFails value", index)
		}

		if len(item.Event) > 0 {
			if _, _, err := parseTestEvent(item.Event); err != nil {
				return nil, fmt.Errorf("testhost: invalid events[%d].event: %w", index, err)
			}
		}

		item := item
		cancel := clock.AfterFunc(time.Duration(item.AfterMs)*time.Millisecond, func() {
			switch {
			case len(item.Event) > 0:
				_ = testEvents.append(item.Event)
			case item.Resync != nil:
				testEvents.resync()
			case item.Closed != nil:
				testEvents.closeSubscriptions()
			case item.PublishFails != "":
				testEvents.failNextNotice(item.PublishFails)
			}
		})
		testEvents.cancelTimers = append(testEvents.cancelTimers, cancel)
	}

	return testEvents, nil
}

// Subscribe records the exact request, checks event grants, and returns a bounded ring-backed stream.
func (service *Events) Subscribe(ctx context.Context, requested []string, after string) (services.EventsSubscription, []string, []string, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, nil, nil, err
		}
	}

	request := testEventRequest{Topics: append([]string(nil), requested...)}

	if after != "" {
		value := after
		request.After = &value
	}

	service.mu.Lock()

	service.requests = append(service.requests, request)

	if service.closed {
		service.mu.Unlock()

		return nil, nil, nil, &services.Error{Code: services.CodeClosed, Message: "test event service is closed"}
	}

	service.mu.Unlock()

	topics, dropped, err := services.NarrowEventTopics(service.capabilities, requested)
	if err != nil {
		return nil, nil, dropped, err
	}

	filter, err := eventbus.ParseTopicFilter(topics)
	if err != nil {
		return nil, nil, dropped, &services.Error{Code: services.CodeInternal, Message: "test event filter is invalid"}
	}

	service.mu.Lock()

	defer service.mu.Unlock()

	if service.closed {
		return nil, nil, dropped, &services.Error{Code: services.CodeClosed, Message: "test event service is closed"}
	}

	if service.subscription != nil {
		return nil, nil, dropped, &services.Error{Code: services.CodeLimit, Message: "plugin already has an event subscription"}
	}

	subscription := &testEventSubscription{owner: service, filter: filter, changed: service.changed}

	if after == "" {
		subscription.pendingResync = "started"

		if len(service.ring) > 0 {
			last := service.ring[len(service.ring)-1]
			subscription.cursor = last.id
			subscription.cursorSequence = last.sequence
		} else {
			subscription.cursorSequence = service.nextSequence
		}
	} else if !subscription.setCursorLocked(after) {
		subscription.pendingResync = "cursor_expired"
		subscription.replayFromStart = true
	}

	service.subscription = subscription

	return subscription, topics, dropped, nil
}

// Publish checks the notice with the daemon's own rules and records it as the daemon would have enriched it. A
// scenario's publishFails makes the next call fail instead. The daemon's rate limit is not repeated here: a scenario
// asks for it where the plugin should see it.
func (service *Events) Publish(ctx context.Context, notice []byte) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}

	frame, err := services.NoticeFrame(notice)
	if err != nil {
		return err
	}

	service.mu.Lock()

	defer service.mu.Unlock()

	if service.closed {
		return &services.Error{Code: services.CodeClosed, Message: "test event service is closed"}
	}

	if len(service.failures) > 0 {
		code := service.failures[0]
		service.failures = service.failures[1:]

		if code == string(services.CodeLimit) {
			return &services.Error{Code: services.CodeLimit, Message: "plugin notice rate limit exceeded"}
		}

		return &services.Error{Code: services.CodeClosed, Message: "event socket is unavailable; the notice was not sent"}
	}

	// The test host has no manifest to take a label from, so the plugin ID stands for it, as it does for the daemon
	// when a plugin has no label.
	encoded, err := pluginnotice.ParsePublish(frame, service.pluginID, service.pluginID)
	if err != nil {
		return &services.Error{Code: services.CodeBadRequest, Message: "invalid publish message"}
	}

	service.notices = append(service.notices, json.RawMessage(encoded))

	return nil
}

func (service *Events) failNextNotice(code string) {
	service.mu.Lock()

	service.failures = append(service.failures, code)

	service.mu.Unlock()
}

// ControlHandler returns the subscription requests and the notices recorded by this test host.
func (service *Events) ControlHandler() http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodGet {
			writer.Header().Set("Allow", http.MethodGet)
			http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)

			return
		}

		service.mu.Lock()

		requests := make([]testEventRequest, len(service.requests))

		copy(requests, service.requests)

		for index := range requests {
			requests[index].Topics = append([]string(nil), requests[index].Topics...)
		}

		notices := append([]json.RawMessage{}, service.notices...)

		service.mu.Unlock()

		writer.Header().Set("Cache-Control", "no-store")
		writer.Header().Set("Content-Type", "application/json")

		_ = json.NewEncoder(writer).Encode(map[string]any{"subscriptions": requests, "notices": notices})
	})
}

// Close cancels scheduled scenario changes and ends the active test subscription.
func (service *Events) Close() error {
	service.mu.Lock()

	service.closed = true
	cancellations := service.cancelTimers
	service.cancelTimers = nil

	service.signalLocked()
	service.mu.Unlock()

	for _, cancel := range cancellations {
		cancel()
	}

	return nil
}

func (service *Events) append(raw json.RawMessage) error {
	id, topic, err := parseTestEvent(raw)
	if err != nil {
		return err
	}

	service.mu.Lock()

	defer service.mu.Unlock()

	if service.closed {
		return nil
	}

	service.nextSequence++
	service.ring = append(service.ring, testEvent{
		sequence: service.nextSequence,
		id:       id,
		topic:    topic,
		raw:      append(json.RawMessage(nil), raw...),
	})

	if len(service.ring) > testEventRingCapacity {
		service.ring = service.ring[len(service.ring)-testEventRingCapacity:]
	}

	service.signalLocked()

	return nil
}

func (service *Events) resync() {
	service.mu.Lock()

	service.ring = nil
	service.nextSequence = 0

	if service.subscription != nil {
		service.subscription.pendingResync = "cursor_expired"
		service.subscription.replayFromStart = true
		service.subscription.cursor = ""
		service.subscription.cursorSequence = 0
	}

	service.signalLocked()
	service.mu.Unlock()
}

func (service *Events) closeSubscriptions() {
	service.mu.Lock()

	if service.subscription != nil {
		service.subscription.closed = true
		service.subscription = nil
	}

	service.signalLocked()
	service.mu.Unlock()
}

func (service *Events) signalLocked() {
	close(service.changed)

	service.changed = make(chan struct{})
}

func parseTestEvent(raw json.RawMessage) (string, string, error) {
	var fields map[string]json.RawMessage

	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return "", "", errors.New("event must be a JSON object")
	}

	for _, name := range []string{"id", "ts", "topic", "source", "payload"} {
		if _, ok := fields[name]; !ok {
			return "", "", fmt.Errorf("event is missing required field %q", name)
		}
	}

	var event struct {
		ID      string          `json:"id"`
		TS      json.RawMessage `json:"ts"`
		Topic   string          `json:"topic"`
		Source  string          `json:"source"`
		Payload json.RawMessage `json:"payload"`
	}

	if err := json.Unmarshal(raw, &event); err != nil {
		return "", "", fmt.Errorf("event field has invalid type: %w", err)
	}

	if event.ID == "" {
		return "", "", errors.New("event field \"id\" must be a non-empty string")
	}

	var timestamp int64

	if bytes.Equal(bytes.TrimSpace(event.TS), []byte("null")) || json.Unmarshal(event.TS, &timestamp) != nil {
		return "", "", errors.New("event field \"ts\" must be an integer")
	}

	if event.Topic == "" {
		return "", "", errors.New("event field \"topic\" must be a non-empty string")
	}

	if event.Source == "" {
		return "", "", errors.New("event field \"source\" must be a non-empty string")
	}

	if !json.Valid(event.Payload) {
		return "", "", errors.New("event field \"payload\" must be valid JSON")
	}

	return event.ID, event.Topic, nil
}

type testEventSubscription struct {
	owner           *Events
	filter          eventbus.TopicFilter
	changed         <-chan struct{}
	cursor          string
	cursorSequence  uint64
	pendingResync   string
	replayFromStart bool
	closed          bool
}

func (subscription *testEventSubscription) Next(ctx context.Context) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}

		subscription.owner.mu.Lock()

		if subscription.pendingResync != "" {
			reason := subscription.pendingResync
			subscription.pendingResync = ""
			subscription.changed = subscription.owner.changed

			subscription.owner.mu.Unlock()

			payload, _ := json.Marshal(map[string]string{"type": "resync", "reason": reason})

			return payload, nil
		}

		if event, ok := subscription.nextEventLocked(); ok {
			subscription.changed = subscription.owner.changed

			subscription.owner.mu.Unlock()

			return eventEnvelope(event.raw), nil
		}

		if subscription.pendingResync != "" {
			subscription.owner.mu.Unlock()

			continue
		}

		if subscription.closed || subscription.owner.closed {
			subscription.owner.mu.Unlock()

			return nil, io.EOF
		}

		subscription.changed = subscription.owner.changed
		changed := subscription.changed

		subscription.owner.mu.Unlock()

		select {
		case <-changed:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (subscription *testEventSubscription) nextEventLocked() (testEvent, bool) {
	service := subscription.owner
	start := 0

	if subscription.replayFromStart {
		start = 0
	} else if subscription.cursor != "" {
		found := false

		for index, event := range service.ring {
			if event.id == subscription.cursor {
				start = index + 1
				found = true

				break
			}
		}

		if !found {
			subscription.pendingResync = "cursor_expired"
			subscription.replayFromStart = true

			return testEvent{}, false
		}
	} else {
		for index, event := range service.ring {
			if event.sequence > subscription.cursorSequence {
				start = index

				break
			}

			start = index + 1
		}

		if len(service.ring) > 0 && service.ring[0].sequence > subscription.cursorSequence+1 {
			subscription.pendingResync = "cursor_expired"
			subscription.replayFromStart = true

			return testEvent{}, false
		}
	}

	for _, event := range service.ring[start:] {
		if !subscription.filter.Matches(event.topic) {
			continue
		}

		subscription.cursor = event.id
		subscription.cursorSequence = event.sequence
		subscription.replayFromStart = false

		return event, true
	}

	if subscription.replayFromStart {
		subscription.replayFromStart = false

		if len(service.ring) > 0 {
			last := service.ring[len(service.ring)-1]
			subscription.cursor = last.id
			subscription.cursorSequence = last.sequence
		} else {
			subscription.cursor = ""
			subscription.cursorSequence = service.nextSequence
		}
	}

	return testEvent{}, false
}

func (subscription *testEventSubscription) setCursorLocked(cursor string) bool {
	for _, event := range subscription.owner.ring {
		if event.id == cursor {
			subscription.cursor = cursor
			subscription.cursorSequence = event.sequence

			return true
		}
	}

	return false
}

func (subscription *testEventSubscription) Close() error {
	service := subscription.owner

	service.mu.Lock()

	if !subscription.closed {
		subscription.closed = true

		if service.subscription == subscription {
			service.subscription = nil
		}

		service.signalLocked()
	}

	service.mu.Unlock()

	return nil
}

func eventEnvelope(event json.RawMessage) []byte {
	payload := make([]byte, 0, len(event)+25)
	payload = append(payload, `{"type":"event","event":`...)
	payload = append(payload, event...)
	payload = append(payload, '}')

	return payload
}

var _ services.EventsService = (*Events)(nil)
var _ services.EventsSubscription = (*testEventSubscription)(nil)
