// Package events ingests NDMS hook posts, device log records, and storage alerts into a bounded, deduplicated bus. It
// serves replay and WebSocket delivery to the host.
package events

import (
	"errors"
	"sync"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

const (
	EventRingCapacity              = 1024
	EventSubscriberCapacity        = 64
	MaxEventSubscribers            = 8
	MaxBackendSubscribersPerPlugin = 2
)

var (
	ErrCursorExpired   = errors.New("event replay cursor expired")
	ErrSubscriberLimit = errors.New("event subscriber limit reached")
)

type Event = contractEvents.Event

type ReplayResult struct {
	Events  []Event
	HasMore bool
}

type ringEntry struct {
	sequence uint64
	event    Event
}

type subscription struct {
	channel   chan Event
	filter    TopicFilter
	backendID string
	closed    bool
}

type Subscription struct {
	bus          *Bus
	subscription *subscription
}

type Bus struct {
	mu              sync.Mutex
	ring            []ringEntry
	ringCapacity    int
	nextSequence    uint64
	subscribers     map[*subscription]struct{}
	browserCount    int
	backendCounts   map[string]int
	subscriberReady chan struct{}
}

func NewBus() *Bus {
	return &Bus{
		ringCapacity:    EventRingCapacity,
		subscribers:     make(map[*subscription]struct{}, MaxEventSubscribers),
		backendCounts:   make(map[string]int),
		subscriberReady: make(chan struct{}),
	}
}

func (b *Bus) Publish(event Event) {
	b.mu.Lock()

	defer b.mu.Unlock()

	b.nextSequence++
	b.ring = append(b.ring, ringEntry{sequence: b.nextSequence, event: event})

	if len(b.ring) > b.ringCapacity {
		b.ring = b.ring[len(b.ring)-b.ringCapacity:]
	}

	for subscriber := range b.subscribers {
		if !subscriber.filter.Matches(string(event.Topic)) {
			continue
		}

		select {
		case subscriber.channel <- event:
		default:
			b.removeSubscriberLocked(subscriber)
		}
	}
}

func (b *Bus) SubscribeHandle(filter TopicFilter) (*Subscription, error) {
	return b.subscribeHandle("", filter)
}

func (b *Bus) SubscribeBackendHandle(backendID string, filter TopicFilter) (*Subscription, error) {
	if backendID == "" {
		return nil, errors.New("event backend id is required")
	}

	return b.subscribeHandle(backendID, filter)
}

func (b *Bus) subscribeHandle(backendID string, filter TopicFilter) (*Subscription, error) {
	b.mu.Lock()

	defer b.mu.Unlock()

	if backendID == "" {
		if b.browserCount >= MaxEventSubscribers {
			return nil, ErrSubscriberLimit
		}
	} else if b.backendCounts[backendID] >= MaxBackendSubscribersPerPlugin {
		return nil, ErrSubscriberLimit
	}

	busSubscription := &subscription{
		channel:   make(chan Event, EventSubscriberCapacity),
		filter:    filter,
		backendID: backendID,
	}
	b.subscribers[busSubscription] = struct{}{}

	if backendID == "" {
		b.browserCount++
	} else {
		b.backendCounts[backendID]++
	}

	if b.subscriberReady == nil {
		b.subscriberReady = make(chan struct{})
	}

	close(b.subscriberReady)

	b.subscriberReady = make(chan struct{})

	return &Subscription{bus: b, subscription: busSubscription}, nil
}

func (s *Subscription) Events() <-chan Event {
	return s.subscription.channel
}

func (s *Subscription) SetFilter(filter TopicFilter) {
	if s == nil || s.bus == nil || s.subscription == nil {
		return
	}

	s.bus.mu.Lock()

	defer s.bus.mu.Unlock()

	if s.subscription.closed {
		return
	}

	s.subscription.filter = filter
}

func (s *Subscription) Cancel() {
	if s == nil || s.bus == nil || s.subscription == nil {
		return
	}

	s.bus.cancel(s.subscription)
}

func (b *Bus) cancel(subscriber *subscription) {
	b.mu.Lock()

	defer b.mu.Unlock()

	if subscriber.closed {
		return
	}

	b.removeSubscriberLocked(subscriber)
}

func (b *Bus) removeSubscriberLocked(subscriber *subscription) {
	if subscriber.closed {
		return
	}

	subscriber.closed = true

	delete(b.subscribers, subscriber)
	close(subscriber.channel)

	if subscriber.backendID == "" {
		b.browserCount--

		return
	}

	b.backendCounts[subscriber.backendID]--

	if b.backendCounts[subscriber.backendID] == 0 {
		delete(b.backendCounts, subscriber.backendID)
	}
}

func (b *Bus) Replay(after string, filter TopicFilter, limit int) (ReplayResult, error) {
	events, err := b.Snapshot(after, filter)
	if err != nil {
		return ReplayResult{}, err
	}

	if limit <= 0 {
		limit = 100
	}

	if limit > 500 {
		limit = 500
	}

	result := ReplayResult{Events: make([]Event, 0, limit)}

	for _, event := range events {
		if len(result.Events) == limit {
			result.HasMore = true

			break
		}

		result.Events = append(result.Events, event)
	}

	return result, nil
}

func (b *Bus) Snapshot(after string, filter TopicFilter) ([]Event, error) {
	b.mu.Lock()

	entries := append([]ringEntry(nil), b.ring...)

	b.mu.Unlock()

	start := 0

	if after != "" {
		found := false

		for index, entry := range entries {
			if entry.event.ID == after {
				start = index + 1
				found = true

				break
			}
		}

		if !found {
			return nil, ErrCursorExpired
		}
	}

	events := make([]Event, 0, len(entries)-start)

	for _, entry := range entries[start:] {
		if filter.Matches(string(entry.event.Topic)) {
			events = append(events, entry.event)
		}
	}

	return events, nil
}
