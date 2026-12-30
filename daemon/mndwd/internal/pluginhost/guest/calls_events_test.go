package guest

import (
	"context"
	"encoding/json"
	"net"
	"sync"
	"testing"
	"time"

	"mndwd/internal/pluginhost/frame"
	"mndwd/internal/pluginhost/services"
)

func TestEventsSubscribeRequiresADeclaredService(t *testing.T) {
	for _, test := range []struct {
		name string
		gate func(string) error
	}{
		{
			name: "declaration refused",
			gate: func(service string) error {
				if service != services.ServiceEvents {
					t.Fatalf("gate service = %q, want events", service)
				}

				return &services.Error{Code: services.CodeNotPermitted, Message: "events is not declared"}
			},
		},
		{
			name: "service unavailable",
			gate: func(string) error { return nil },
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			guest := newBudgetedGuest(Config{GateService: test.gate})
			server, client := net.Pipe()
			guest.writer = newLaneWriter(server)

			t.Cleanup(func() {
				_ = client.Close()

				guest.writer.close()
			})

			fields := map[string]json.RawMessage{"topics": json.RawMessage(`["wan"]`)}

			if err := guest.handleServiceCall(1, "events.subscribe", fields, nil, nil); err != nil {
				t.Fatalf("handle events.subscribe: %v", err)
			}

			if err := client.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
				t.Fatal(err)
			}

			response, err := frame.DecodeFrame(client)
			if err != nil {
				t.Fatalf("read subscription answer: %v", err)
			}

			var answer struct {
				Code string `json:"code"`
			}

			if err := decodeHeader(response.Header, &answer); err != nil {
				t.Fatal(err)
			}

			if messageType(response) != "err" || answer.Code != string(services.CodeNotPermitted) {
				t.Fatalf("events.subscribe answer = %s/%s, want err/not_permitted", messageType(response), answer.Code)
			}
		})
	}
}

func TestEventsUnsubscribeWhileEventIsInHandDoesNotFailGuest(t *testing.T) {
	subscription := newHeldEventSubscription(true)
	guest, failed, frames := eventCallGuest(t, subscription)

	if err := guest.handleServiceCall(1, "events.subscribe", map[string]json.RawMessage{"topics": json.RawMessage(`["wan"]`)}, nil, nil); err != nil {
		t.Fatal(err)
	}

	_ = readEventCallFrame(t, frames)

	select {
	case <-subscription.entered:
	case <-time.After(time.Second):
		t.Fatal("event stream did not begin reading")
	}

	if err := guest.handleServiceCall(2, "events.unsubscribe", map[string]json.RawMessage{"sid": json.RawMessage(`1`)}, nil, nil); err != nil {
		t.Fatal(err)
	}

	_ = readEventCallFrame(t, frames)
	_ = readEventCallFrame(t, frames)

	select {
	case <-subscription.returned:
	case <-time.After(time.Second):
		t.Fatal("event held by Next did not return after unsubscribe")
	}

	select {
	case err := <-failed:
		t.Fatalf("unsubscribe killed the guest: %v", err)
	default:
	}
}

func TestEventsUnsubscribeQueuesOkBeforeCloseOneThousandTimes(t *testing.T) {
	guest, _, frames := eventCallGuest(t, nil)

	for index := uint64(0); index < 1000; index++ {
		subscription := newHeldEventSubscription(false)
		guest.config.Events = fixedEventsService{subscription: subscription}
		subscribeID := index*2 + 1
		unsubscribeID := subscribeID + 1

		if err := guest.handleServiceCall(subscribeID, "events.subscribe", map[string]json.RawMessage{"topics": json.RawMessage(`["wan"]`)}, nil, nil); err != nil {
			t.Fatalf("subscribe %d: %v", index, err)
		}

		accepted := readEventCallFrame(t, frames)

		var acceptedFields struct {
			Type string `json:"t"`
			ID   uint64 `json:"id"`
			SID  uint64 `json:"sid"`
		}

		if err := decodeHeader(accepted.Header, &acceptedFields); err != nil || acceptedFields.Type != "ok" || acceptedFields.ID != subscribeID {
			t.Fatalf("subscribe frame %d = %s (%v)", index, accepted.Header, err)
		}

		if err := guest.handleServiceCall(unsubscribeID, "events.unsubscribe", map[string]json.RawMessage{"sid": mustJSON(t, acceptedFields.SID)}, nil, nil); err != nil {
			t.Fatalf("unsubscribe %d: %v", index, err)
		}

		answer := readEventCallFrame(t, frames)
		closeFrame := readEventCallFrame(t, frames)

		var answerFields struct {
			Type string `json:"t"`
			ID   uint64 `json:"id"`
		}
		var closeFields struct {
			Type   string `json:"t"`
			SID    uint64 `json:"sid"`
			Reason string `json:"reason"`
		}

		if decodeHeader(answer.Header, &answerFields) != nil || answerFields.Type != "ok" || answerFields.ID != unsubscribeID {
			t.Fatalf("unsubscribe answer %d = %s, want ok id %d", index, answer.Header, unsubscribeID)
		}

		if decodeHeader(closeFrame.Header, &closeFields) != nil || closeFields.Type != "close" ||
			closeFields.SID != acceptedFields.SID || closeFields.Reason != "unsubscribed" {
			t.Fatalf("unsubscribe close %d = %s, want close sid %d", index, closeFrame.Header, acceptedFields.SID)
		}
	}
}

func TestEventsSubscribeDuringStopClosesUnregisteredSubscription(t *testing.T) {
	subscription := newHeldEventSubscription(false)
	service := blockingEventsService{
		entered:      make(chan struct{}),
		release:      make(chan struct{}),
		subscription: subscription,
	}
	guest, _, frames := eventCallGuest(t, nil)
	guest.config.Events = service
	callDone := make(chan error, 1)

	go func() {
		callDone <- guest.handleServiceCall(1, "events.subscribe", map[string]json.RawMessage{"topics": json.RawMessage(`["wan"]`)}, nil, nil)
	}()

	<-service.entered
	guest.closing.Store(true)
	guest.closeStreams()
	close(service.release)

	if err := <-callDone; err != nil {
		t.Fatalf("events.subscribe during stop: %v", err)
	}

	response := readEventCallFrame(t, frames)
	var responseFields struct {
		Type string `json:"t"`
		Code string `json:"code"`
	}

	if err := decodeHeader(response.Header, &responseFields); err != nil || responseFields.Type != "err" || responseFields.Code != string(services.CodeClosed) {
		t.Fatalf("stopping subscribe response = %s (%v), want err/closed", response.Header, err)
	}

	select {
	case <-subscription.released:
	default:
		t.Fatal("unregistered subscription was not closed")
	}

	guest.streamMu.Lock()

	streamCount := len(guest.streams)

	guest.streamMu.Unlock()

	if streamCount != 0 {
		t.Fatalf("streams after stop = %d, want none", streamCount)
	}
}

type fixedEventsService struct {
	subscription services.EventsSubscription
}

type blockingEventsService struct {
	entered      chan struct{}
	release      chan struct{}
	subscription services.EventsSubscription
}

func (service blockingEventsService) Subscribe(context.Context, []string, string) (services.EventsSubscription, []string, []string, error) {
	close(service.entered)
	<-service.release

	return service.subscription, []string{"wan"}, nil, nil
}

func (service fixedEventsService) Subscribe(context.Context, []string, string) (services.EventsSubscription, []string, []string, error) {
	return service.subscription, []string{"wan"}, nil, nil
}

type heldEventSubscription struct {
	entered  chan struct{}
	released chan struct{}
	returned chan struct{}
	one      sync.Once
	event    bool
}

func newHeldEventSubscription(event bool) *heldEventSubscription {
	return &heldEventSubscription{
		entered:  make(chan struct{}),
		released: make(chan struct{}),
		returned: make(chan struct{}),
		event:    event,
	}
}

func (subscription *heldEventSubscription) Next(context.Context) ([]byte, error) {
	close(subscription.entered)
	<-subscription.released
	close(subscription.returned)

	if subscription.event {
		return []byte(`{"type":"event","event":{"id":"e1"}}`), nil
	}

	return nil, context.Canceled
}

func (subscription *heldEventSubscription) Close() error {
	subscription.one.Do(func() { close(subscription.released) })

	return nil
}

func eventCallGuest(t *testing.T, subscription services.EventsSubscription) (*Guest, <-chan error, <-chan frame.Frame) {
	t.Helper()

	guest := newBudgetedGuest(Config{
		Events:      fixedEventsService{subscription: subscription},
		GateService: func(string) error { return nil },
	})
	server, client := net.Pipe()
	guest.writer = newLaneWriter(server)
	failed := make(chan error, 1)
	frames := make(chan frame.Frame, 8)

	guest.SetFailureHandler(func(err error) { failed <- err })

	go func() {
		for {
			value, err := frame.DecodeFrame(client)
			if err != nil {
				return
			}

			frames <- value
		}
	}()

	t.Cleanup(func() {
		_ = client.Close()

		guest.writer.close()
	})

	return guest, failed, frames
}

func readEventCallFrame(t *testing.T, frames <-chan frame.Frame) frame.Frame {
	t.Helper()

	select {
	case value := <-frames:
		return value
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for event call frame")

		return frame.Frame{}
	}
}

func mustJSON(t *testing.T, value any) json.RawMessage {
	t.Helper()

	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}

	return encoded
}
