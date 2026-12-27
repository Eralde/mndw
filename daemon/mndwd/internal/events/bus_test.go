package events

import (
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

func testEvent(id, topic string) contractEvents.Event {
	return contractEvents.Event{
		ID:      id,
		Ts:      time.Now().UnixMilli(),
		Topic:   contractEvents.Topic(topic),
		Source:  contractEvents.SourceInternal,
		Payload: []byte(`{}`),
	}
}

func TestTopicFilterUsesDotBoundaries(t *testing.T) {
	filter, err := ParseTopicFilter([]string{"wan", "wifi.client_join"})
	if err != nil {
		t.Fatal(err)
	}

	if !filter.Matches("wan.connected") || !filter.Matches("wifi.client_join") {
		t.Fatal("expected matching topics")
	}

	if filter.Matches("wander.connected") || filter.Matches("wifi.client_leave") {
		t.Fatal("matched topic outside filter")
	}
}

func TestTopicFilterIntersectionUsesDotBoundaries(t *testing.T) {
	cases := []struct {
		name      string
		requested []string
		granted   []string
		want      []string
		wantDrop  []string
	}{
		{"keeps a requested child", []string{"mws.session_up"}, []string{"mws"}, []string{"mws.session_up"}, nil},
		{"narrows a requested parent", []string{"mws"}, []string{"mws.session_up"}, []string{"mws.session_up"}, nil},
		{"drops a similar but unrelated prefix", []string{"mws", "wander"}, []string{"mws", "wan"}, []string{"mws"}, []string{"wander"}},
		{"uses the grant for a wildcard request", []string{"*"}, []string{"mws", "wan"}, []string{"mws", "wan"}, nil},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			requested, err := ParseTopicFilter(testCase.requested)
			if err != nil {
				t.Fatal(err)
			}

			granted, err := ParseTopicFilter(testCase.granted)
			if err != nil {
				t.Fatal(err)
			}

			got, dropped := requested.IntersectWithDropped(granted)

			if !slices.Equal(got.Topics(), testCase.want) || !slices.Equal(dropped, testCase.wantDrop) {
				t.Fatalf("intersection = %v, dropped = %v; want %v and dropped %v", got.Topics(), dropped, testCase.want, testCase.wantDrop)
			}
		})
	}
}

func TestBusReplayUsesPublicationOrderAndExpiresOldCursor(t *testing.T) {
	bus := NewBus()
	filter, err := ParseTopicFilter([]string{"net"})
	if err != nil {
		t.Fatal(err)
	}

	for _, event := range []contractEvents.Event{
		testEvent("01J5KZ00000000000000000001", "net.dns_changed"),
		testEvent("01J5KZ00000000000000000000", "net.dhcp_lease"),
		testEvent("01J5KZ00000000000000000002", "wan.connected"),
	} {
		bus.Publish(event)
	}

	result, err := bus.Replay("01J5KZ00000000000000000001", filter, 100)
	if err != nil {
		t.Fatal(err)
	}

	if len(result.Events) != 1 || result.Events[0].ID != "01J5KZ00000000000000000000" {
		t.Fatalf("replay = %#v", result.Events)
	}

	bus.setRingCapacityForTest(1)
	bus.Publish(testEvent("01J5KZ00000000000000000003", "net.dns_changed"))

	if _, err := bus.Replay("01J5KZ00000000000000000001", filter, 100); !errors.Is(err, ErrCursorExpired) {
		t.Fatalf("replay error = %v, want cursor expired", err)
	}
}

func TestBusOverflowClosesSubscriberAndReplayRecoversEveryEvent(t *testing.T) {
	bus := NewBus()
	filter, err := ParseTopicFilter([]string{"*"})
	if err != nil {
		t.Fatal(err)
	}

	const cursor = "already-seen"

	bus.Publish(testEvent(cursor, "net.before"))

	subscription, err := bus.SubscribeHandle(filter)
	if err != nil {
		t.Fatal(err)
	}

	defer subscription.Cancel()

	want := make([]string, 0, EventSubscriberCapacity+1)

	for index := range EventSubscriberCapacity + 1 {
		id := fmt.Sprintf("queued-%d", index)
		want = append(want, id)

		bus.Publish(testEvent(id, "net.dns_changed"))
	}

	queued := 0

	for range subscription.Events() {
		queued++
	}

	if queued != EventSubscriberCapacity {
		t.Fatalf("queued live events = %d, want queue capacity %d", queued, EventSubscriberCapacity)
	}

	replay, err := bus.Replay(cursor, filter, 100)
	if err != nil {
		t.Fatal(err)
	}

	if got := eventIDs(replay.Events); !slices.Equal(got, want) {
		t.Fatalf("replay event IDs = %v, want all events after overflow %v", got, want)
	}
}

func TestBusKeepsBrowserAndBackendSubscriberPoolsSeparate(t *testing.T) {
	bus := NewBus()
	filter, err := ParseTopicFilter([]string{"*"})
	if err != nil {
		t.Fatal(err)
	}

	subscriptions := make([]*Subscription, 0, MaxEventSubscribers+8*MaxBackendSubscribersPerPlugin)
	add := func(subscription *Subscription, subscribeErr error) {
		t.Helper()

		if subscribeErr != nil {
			t.Fatal(subscribeErr)
		}

		subscriptions = append(subscriptions, subscription)
	}

	for range MaxEventSubscribers {
		add(bus.SubscribeHandle(filter))
	}

	for plugin := range 8 {
		for range MaxBackendSubscribersPerPlugin {
			add(bus.SubscribeBackendHandle(fmt.Sprintf("plugin-%d", plugin), filter))
		}
	}

	defer func() {
		for _, subscription := range subscriptions {
			subscription.Cancel()
		}
	}()

	if got := len(subscriptions); got != MaxEventSubscribers+8*MaxBackendSubscribersPerPlugin {
		t.Fatalf("subscriber count = %d, want 8 browser and 16 backend subscribers", got)
	}

	if _, err := bus.SubscribeHandle(filter); !errors.Is(err, ErrSubscriberLimit) {
		t.Fatalf("ninth browser subscribe error = %v, want subscriber limit", err)
	}

	if _, err := bus.SubscribeBackendHandle("plugin-0", filter); !errors.Is(err, ErrSubscriberLimit) {
		t.Fatalf("third backend subscribe error = %v, want per-plugin limit", err)
	}
}

func TestBusReleasesOnlyTheMatchingSubscriberPoolSlot(t *testing.T) {
	bus := NewBus()
	filters := map[string]TopicFilter{}

	for _, topic := range []string{"browser-overflow", "browser-stay", "backend-a-overflow", "backend-a-stay", "backend-a-new", "backend-b", "probe"} {
		filter, err := ParseTopicFilter([]string{topic})
		if err != nil {
			t.Fatal(err)
		}

		filters[topic] = filter
	}

	subscriptions := make([]*Subscription, 0, MaxEventSubscribers+2*MaxBackendSubscribersPerPlugin+3)
	add := func(testingT testing.TB, subscription *Subscription, err error) *Subscription {
		testingT.Helper()

		if err != nil {
			testingT.Fatal(err)
		}

		subscriptions = append(subscriptions, subscription)

		return subscription
	}

	defer func() {
		for _, subscription := range subscriptions {
			subscription.Cancel()
		}
	}()

	subscribeBrowser := func(testingT testing.TB, topic string) *Subscription {
		subscription, err := bus.SubscribeHandle(filters[topic])

		return add(testingT, subscription, err)
	}
	subscribeBackend := func(testingT testing.TB, pluginID, topic string) *Subscription {
		subscription, err := bus.SubscribeBackendHandle(pluginID, filters[topic])

		return add(testingT, subscription, err)
	}
	overflow := func(testingT testing.TB, subscription *Subscription, topic string) {
		testingT.Helper()

		for index := range EventSubscriberCapacity + 1 {
			bus.Publish(testEvent(fmt.Sprintf("%s-%d", topic, index), topic+".event"))
		}

		queued := 0

		for range subscription.Events() {
			queued++
		}

		if queued != EventSubscriberCapacity {
			testingT.Fatalf("%s overflow left %d queued events, want %d", topic, queued, EventSubscriberCapacity)
		}
	}

	browsers := make([]*Subscription, MaxEventSubscribers)
	browsers[0] = subscribeBrowser(t, "browser-overflow")

	for index := 1; index < len(browsers); index++ {
		browsers[index] = subscribeBrowser(t, "browser-stay")
	}

	backendAOverflow := subscribeBackend(t, "plugin-a", "backend-a-overflow")

	subscribeBackend(t, "plugin-a", "backend-a-stay")
	subscribeBackend(t, "plugin-b", "backend-b")
	subscribeBackend(t, "plugin-b", "backend-b")

	t.Run("backend overflow frees one slot only for its plugin", func(t *testing.T) {
		overflow(t, backendAOverflow, "backend-a-overflow")
		subscribeBackend(t, "plugin-a", "backend-a-new")

		if _, err := bus.SubscribeBackendHandle("plugin-a", filters["probe"]); !errors.Is(err, ErrSubscriberLimit) {
			t.Fatalf("second replacement for plugin A error = %v, want its pool full", err)
		}

		if _, err := bus.SubscribeHandle(filters["probe"]); !errors.Is(err, ErrSubscriberLimit) {
			t.Fatalf("browser probe error = %v, want browser pool still full", err)
		}

		if _, err := bus.SubscribeBackendHandle("plugin-b", filters["probe"]); !errors.Is(err, ErrSubscriberLimit) {
			t.Fatalf("plugin B probe error = %v, want plugin B pool still full", err)
		}
	})

	t.Run("browser overflow frees one browser slot", func(t *testing.T) {
		overflow(t, browsers[0], "browser-overflow")
		subscribeBrowser(t, "probe")

		if _, err := bus.SubscribeHandle(filters["probe"]); !errors.Is(err, ErrSubscriberLimit) {
			t.Fatalf("second browser replacement error = %v, want browser pool full", err)
		}

		if _, err := bus.SubscribeBackendHandle("plugin-a", filters["probe"]); !errors.Is(err, ErrSubscriberLimit) {
			t.Fatalf("plugin A probe error = %v, want plugin A still full", err)
		}

		if _, err := bus.SubscribeBackendHandle("plugin-b", filters["probe"]); !errors.Is(err, ErrSubscriberLimit) {
			t.Fatalf("plugin B probe error = %v, want plugin B still full", err)
		}
	})

	t.Run("browser cancel frees one browser slot", func(t *testing.T) {
		browsers[1].Cancel()
		subscribeBrowser(t, "probe")

		if _, err := bus.SubscribeHandle(filters["probe"]); !errors.Is(err, ErrSubscriberLimit) {
			t.Fatalf("second browser replacement error = %v, want browser pool full", err)
		}

		if _, err := bus.SubscribeBackendHandle("plugin-a", filters["probe"]); !errors.Is(err, ErrSubscriberLimit) {
			t.Fatalf("plugin A probe error = %v, want plugin A still full", err)
		}

		if _, err := bus.SubscribeBackendHandle("plugin-b", filters["probe"]); !errors.Is(err, ErrSubscriberLimit) {
			t.Fatalf("plugin B probe error = %v, want plugin B still full", err)
		}
	})
}

func TestBusLimitsSubscribers(t *testing.T) {
	bus := NewBus()
	filter, err := ParseTopicFilter([]string{"*"})
	if err != nil {
		t.Fatal(err)
	}

	subscriptions := make([]*Subscription, 0, MaxEventSubscribers)

	for index := 0; index < MaxEventSubscribers; index++ {
		subscription, subscribeErr := bus.SubscribeHandle(filter)

		if subscribeErr != nil {
			t.Fatal(subscribeErr)
		}

		subscriptions = append(subscriptions, subscription)
	}

	defer func() {
		for _, subscription := range subscriptions {
			subscription.Cancel()
		}
	}()

	if _, err := bus.SubscribeHandle(filter); !errors.Is(err, ErrSubscriberLimit) {
		t.Fatalf("subscribe error = %v, want subscriber limit", err)
	}
}

func TestSubscriptionSetFilterKeepsBufferedEvents(t *testing.T) {
	bus := NewBus()
	filter, err := ParseTopicFilter([]string{"*"})
	if err != nil {
		t.Fatal(err)
	}

	subscription, err := bus.SubscribeHandle(filter)
	if err != nil {
		t.Fatal(err)
	}

	defer subscription.Cancel()

	event := testEvent("01J5KZ00000000000000000011", "wan.connected")

	bus.Publish(event)

	wanFilter, err := ParseTopicFilter([]string{"wan"})
	if err != nil {
		t.Fatal(err)
	}

	subscription.SetFilter(wanFilter)

	got := <-subscription.Events()

	if got.ID != event.ID {
		t.Fatalf("event ID = %q, want %q", got.ID, event.ID)
	}
}

func TestSubscriptionSetFilterAppliesToLaterPublishes(t *testing.T) {
	bus := NewBus()
	wanFilter, err := ParseTopicFilter([]string{"wan"})
	if err != nil {
		t.Fatal(err)
	}

	subscription, err := bus.SubscribeHandle(wanFilter)
	if err != nil {
		t.Fatal(err)
	}

	defer subscription.Cancel()

	systemFilter, err := ParseTopicFilter([]string{"system"})
	if err != nil {
		t.Fatal(err)
	}

	subscription.SetFilter(systemFilter)
	bus.Publish(testEvent("01J5KZ00000000000000000012", "wan.connected"))

	want := testEvent("01J5KZ00000000000000000013", "system.x")

	bus.Publish(want)

	got := <-subscription.Events()

	if got.ID != want.ID {
		t.Fatalf("event ID = %q, want %q", got.ID, want.ID)
	}

	select {
	case got := <-subscription.Events():
		t.Fatalf("unexpected extra event: %#v", got)
	default:
	}
}

func TestSubscriptionSetFilterDoesNotAddSubscriber(t *testing.T) {
	bus := NewBus()
	filter, err := ParseTopicFilter([]string{"wan"})
	if err != nil {
		t.Fatal(err)
	}

	subscription, err := bus.SubscribeHandle(filter)
	if err != nil {
		t.Fatal(err)
	}

	defer subscription.Cancel()

	before := len(bus.subscribers)
	filter, err = ParseTopicFilter([]string{"system"})
	if err != nil {
		t.Fatal(err)
	}

	subscription.SetFilter(filter)

	if got := len(bus.subscribers); got != before {
		t.Fatalf("subscriber count = %d, want unchanged at %d", got, before)
	}
}

func TestSubscriptionSetFilterAfterCancelIsNoop(t *testing.T) {
	bus := NewBus()
	filter, err := ParseTopicFilter([]string{"wan"})
	if err != nil {
		t.Fatal(err)
	}

	subscription, err := bus.SubscribeHandle(filter)
	if err != nil {
		t.Fatal(err)
	}

	subscription.Cancel()

	filter, err = ParseTopicFilter([]string{"system"})
	if err != nil {
		t.Fatal(err)
	}

	subscription.SetFilter(filter)

	if _, ok := <-subscription.Events(); ok {
		t.Fatal("subscription channel remained open after cancel")
	}
}

func TestSubscriptionSetFilterRacesWithPublish(t *testing.T) {
	bus := NewBus()
	allFilter, err := ParseTopicFilter([]string{"*"})
	if err != nil {
		t.Fatal(err)
	}

	subscription, err := bus.SubscribeHandle(allFilter)
	if err != nil {
		t.Fatal(err)
	}

	defer subscription.Cancel()

	filters := []TopicFilter{}

	for _, topics := range [][]string{{"wan"}, {"system"}} {
		filter, parseErr := ParseTopicFilter(topics)

		if parseErr != nil {
			t.Fatal(parseErr)
		}

		filters = append(filters, filter)
	}

	var wait sync.WaitGroup

	wait.Add(2)

	go func() {
		defer wait.Done()

		for index := 0; index < 1000; index++ {
			subscription.SetFilter(filters[index%len(filters)])
		}
	}()

	go func() {
		defer wait.Done()

		for index := 0; index < 1000; index++ {
			topic := "wan.connected"

			if index%2 == 0 {
				topic = "system.x"
			}

			bus.Publish(testEvent("01J5KZ00000000000000000014", topic))
		}
	}()

	wait.Wait()
}
