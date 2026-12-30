//go:build unix

package guest

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"mndwd/internal/pluginhost/services"
)

func TestEventStreamStopsReadingWithoutCreditAndResumesAfterCredit(t *testing.T) {
	releaseFile := filepath.Join(t.TempDir(), "release")
	subscription := &channelEventsSubscription{messages: make(chan []byte), done: make(chan struct{})}
	harness := startStreamHarnessWithConfig(t, map[string]any{
		"eventSubscribe":  true,
		"eventTopics":     []string{"wan"},
		"eventWindow":     64,
		"creditOnRelease": true,
		"releaseFile":     releaseFile,
	}, nil, Config{Events: channelEventsService{subscription: subscription}})

	first := []byte(`{"type":"resync","reason":"started"}`)

	select {
	case subscription.messages <- first:
	case <-time.After(2 * time.Second):
		t.Fatal("host did not begin reading the event stream")
	}

	firstFrame := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame"
	}, 2*time.Second)

	if eventInt(firstFrame, "size") != int64(len(first)) {
		t.Fatalf("first event frame size = %d, want %d", eventInt(firstFrame, "size"), len(first))
	}

	second := []byte(`{"type":"event","event":{"id":"e1","topic":"wan.connected","source":"test","payload":{}}}`)

	select {
	case subscription.messages <- second:
		t.Fatal("host read another event while the stream had no credit")
	default:
	}

	if err := os.WriteFile(releaseFile, []byte("credit"), 0o600); err != nil {
		t.Fatal(err)
	}

	select {
	case subscription.messages <- second:
	case <-time.After(2 * time.Second):
		t.Fatal("host did not resume event reads after credit")
	}

	secondFrame := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "data.frame" && eventInt(event, "sid") == eventInt(firstFrame, "sid") &&
			eventString(event, "data") == string(second)
	}, 2*time.Second)

	if eventInt(secondFrame, "size") != int64(len(second)) {
		t.Fatalf("second event frame size = %d, want %d", eventInt(secondFrame, "size"), len(second))
	}

	harness.stop()
}

func TestEventSourceEndSendsClosedCloseReason(t *testing.T) {
	subscription := &channelEventsSubscription{
		messages: make(chan []byte),
		done:     make(chan struct{}),
		eof:      true,
	}
	harness := startStreamHarnessWithConfig(t, map[string]any{
		"eventSubscribe": true,
		"eventTopics":    []string{"wan"},
	}, nil, Config{Events: channelEventsService{subscription: subscription}})

	defer harness.stop()

	closed := waitGuestEvent(t, harness.events, func(event map[string]any) bool {
		return eventString(event, "type") == "close"
	}, 2*time.Second)

	if got := eventString(closed, "reason"); got != "closed" {
		t.Fatalf("event stream close reason = %q, want closed", got)
	}
}

type channelEventsService struct {
	subscription *channelEventsSubscription
}

func (service channelEventsService) Subscribe(_ context.Context, requested []string, _ string) (services.EventsSubscription, []string, []string, error) {
	return service.subscription, requested, nil, nil
}

func (service channelEventsService) Publish(context.Context, []byte) error {
	return &services.Error{Code: services.CodeUnsupported, Message: "this test service sends no notices"}
}

type channelEventsSubscription struct {
	messages  chan []byte
	done      chan struct{}
	closeOnce sync.Once
	eof       bool
}

func (subscription *channelEventsSubscription) Next(ctx context.Context) ([]byte, error) {
	if subscription.eof {
		return nil, io.EOF
	}

	select {
	case payload := <-subscription.messages:
		return payload, nil
	case <-subscription.done:
		return nil, io.EOF
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (subscription *channelEventsSubscription) Close() error {
	subscription.closeOnce.Do(func() { close(subscription.done) })

	return nil
}

var _ services.EventsService = channelEventsService{}
var _ services.EventsSubscription = (*channelEventsSubscription)(nil)
