package events

import (
	"errors"
	"strings"
	"testing"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

func TestPublishPluginNoticePublishesTheValidatedPayload(t *testing.T) {
	bus := NewBus()
	filter, err := ParseTopicFilter([]string{string(contractEvents.TopicPluginNotice)})
	if err != nil {
		t.Fatal(err)
	}

	subscription, err := bus.SubscribeHandle(filter)
	if err != nil {
		t.Fatal(err)
	}

	defer subscription.Cancel()

	now := time.Unix(100, 0)
	normalizer := NewNormalizer(func() time.Time { return now }, func(time.Time) string { return "notice-1" })
	publisher := NewInternalPublisher(bus, normalizer)
	payload := []byte(`{"plugin":"demo","label":"Demo","key":"backup.failed","level":"error","text":"Failed"}`)

	if err := publisher.PublishPluginNotice(payload); err != nil {
		t.Fatal(err)
	}

	got := <-subscription.Events()

	if got.ID != "notice-1" || got.Topic != contractEvents.TopicPluginNotice || got.Source != contractEvents.SourceInternal ||
		got.Ts != now.UnixMilli() || string(got.Payload) != string(payload) {
		t.Fatalf("published event = %#v; want original encoded payload", got)
	}
}

func TestPublishPluginNoticeRejectsOversizedPayload(t *testing.T) {
	publisher := NewInternalPublisher(NewBus(), NewNormalizer(nil, nil))
	payload := []byte(`{"text":"` + strings.Repeat("x", MaxEventPayloadBytes) + `"}`)

	if err := publisher.PublishPluginNotice(payload); !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("PublishPluginNotice() error = %v, want %v", err, ErrPayloadTooLarge)
	}
}
