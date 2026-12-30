package events

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

func TestStorageMonitorThresholdTransitions(t *testing.T) {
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

	available := StorageLowThreshold - 1
	total := uint64(64 * 1024 * 1024)
	normalizer := NewNormalizer(func() time.Time { return time.UnixMilli(1) }, func(time.Time) string { return "01J5KZ00000000000000000000" })
	monitor := NewStorageMonitor("/opt", func(string) (uint64, uint64, error) { return available, total, nil }, NewInternalPublisher(bus, normalizer), eventsTestLogger())

	monitor.Check()
	monitor.Check()

	low := receiveStorageEvent(t, subscription.Events())

	if low.Topic != contractEvents.TopicStorageLow {
		t.Fatalf("topic = %q", low.Topic)
	}

	var lowPayload contractEvents.StorageLowPayload

	if err := json.Unmarshal(low.Payload, &lowPayload); err != nil {
		t.Fatal(err)
	}

	if lowPayload.TotalBytes == nil || *lowPayload.TotalBytes != int64(total) {
		t.Fatalf("storage.low total_bytes = %v; want %d", lowPayload.TotalBytes, total)
	}

	select {
	case event := <-subscription.Events():
		t.Fatalf("duplicate low event = %#v", event)
	default:
	}

	available = StorageLowThreshold

	monitor.Check()

	available = StorageOKThreshold

	monitor.Check()

	available = StorageLowThreshold - 1

	monitor.Check()

	select {
	case event := <-subscription.Events():
		t.Fatalf("equality rearmed storage monitor = %#v", event)
	default:
	}

	available = StorageOKThreshold + 1

	monitor.Check()

	ok := receiveStorageEvent(t, subscription.Events())

	if ok.Topic != contractEvents.TopicStorageOk {
		t.Fatalf("recovery topic = %q, want %q", ok.Topic, contractEvents.TopicStorageOk)
	}

	var okPayload contractEvents.StorageOkPayload

	if err := json.Unmarshal(ok.Payload, &okPayload); err != nil {
		t.Fatal(err)
	}

	if okPayload.TotalBytes == nil || *okPayload.TotalBytes != int64(total) {
		t.Fatalf("storage.ok total_bytes = %v; want %d", okPayload.TotalBytes, total)
	}

	available = StorageLowThreshold - 1

	monitor.Check()

	if receiveStorageEvent(t, subscription.Events()).Topic != contractEvents.TopicStorageLow {
		t.Fatal("strictly-above value did not rearm monitor")
	}
}

func TestStorageMonitorIgnoresFailedChecks(t *testing.T) {
	bus := NewBus()
	filter, _ := ParseTopicFilter([]string{"*"})
	subscription, err := bus.SubscribeHandle(filter)
	if err != nil {
		t.Fatal(err)
	}

	defer subscription.Cancel()

	monitor := NewStorageMonitor("/opt", func(string) (uint64, uint64, error) { return 0, 0, errors.New("stat failed") }, nil, eventsTestLogger())

	monitor.Check()

	select {
	case event := <-subscription.Events():
		t.Fatalf("failed check published event = %#v", event)
	default:
	}
}

func TestStorageMonitorRestartUsesCurrentSpaceWithoutRememberingPriorLowState(t *testing.T) {
	bus := NewBus()
	filter, err := ParseTopicFilter([]string{"storage"})
	if err != nil {
		t.Fatal(err)
	}

	subscription, err := bus.SubscribeHandle(filter)
	if err != nil {
		t.Fatal(err)
	}

	defer subscription.Cancel()

	available := StorageLowThreshold - 1
	normalizer := NewNormalizer(func() time.Time { return time.UnixMilli(1) }, func(time.Time) string {
		return "01J5KZ00000000000000000000"
	})
	publisher := NewInternalPublisher(bus, normalizer)
	firstProcess := NewStorageMonitor("/opt", func(string) (uint64, uint64, error) {
		return available, 64 * 1024 * 1024, nil
	}, publisher, eventsTestLogger())

	firstProcess.Check()

	if event := receiveStorageEvent(t, subscription.Events()); event.Topic != contractEvents.TopicStorageLow {
		t.Fatalf("low startup topic = %q", event.Topic)
	}

	// A new monitor has no persisted low latch. Fine space and the hysteresis band emit no recovery event.
	for _, value := range []uint64{StorageLowThreshold + 1, StorageOKThreshold + 1} {
		available = value
		afterRestart := NewStorageMonitor("/opt", func(string) (uint64, uint64, error) {
			return available, 64 * 1024 * 1024, nil
		}, publisher, eventsTestLogger())

		afterRestart.Check()

		select {
		case event := <-subscription.Events():
			t.Fatalf("startup with %d available bytes published %#v", value, event)
		default:
		}
	}
}

func receiveStorageEvent(t *testing.T, channel <-chan Event) Event {
	t.Helper()

	select {
	case event := <-channel:
		var payload map[string]any

		if err := json.Unmarshal(event.Payload, &payload); err != nil {
			t.Fatal(err)
		}

		if payload["path"] != "/opt" {
			t.Fatalf("payload = %#v", payload)
		}

		return event
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for storage event")

		return Event{}
	}
}
