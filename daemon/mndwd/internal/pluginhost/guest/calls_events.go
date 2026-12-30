package guest

import (
	"context"
	"encoding/json"
	"fmt"

	"mndwd/internal/pluginhost/services"
)

func (guest *Guest) handleEventsCall(id uint64, operation string, fields map[string]json.RawMessage, payload []byte, release func()) error {
	if release != nil {
		defer release()
	}

	if err := guest.gateService(services.ServiceEvents); err != nil {
		return guest.writeError(id, string(services.CodeOf(err)), err.Error())
	}

	if guest.config.Events == nil {
		return guest.writeError(id, string(services.CodeNotPermitted), "events service is not configured")
	}

	if len(payload) != 0 {
		return guest.writeError(id, string(services.CodeBadRequest), "events calls do not accept a payload")
	}

	switch operation {
	case "events.subscribe":
		return guest.subscribeEvents(id, fields)
	case "events.unsubscribe":
		return guest.unsubscribeEvents(id, fields)
	default:
		return guest.writeError(id, string(services.CodeUnsupported), "unsupported events operation")
	}
}

func (guest *Guest) subscribeEvents(id uint64, fields map[string]json.RawMessage) error {
	var request struct {
		Topics []string `json:"topics"`
		After  *string  `json:"after"`
		Window *uint64  `json:"window"`
	}

	if err := decodeHeader(fields, &request); err != nil {
		return guest.writeError(id, string(services.CodeBadRequest), "invalid events.subscribe call")
	}

	credits, err := newCreditWindow(request.Window)
	if err != nil {
		return guest.writeError(id, string(services.CodeBadRequest), err.Error())
	}

	after := ""

	if request.After != nil {
		after = *request.After
	}

	streamContext, cancel := context.WithCancel(context.Background())
	subscription, topics, dropped, err := guest.config.Events.Subscribe(streamContext, request.Topics, after)
	if err != nil {
		cancel()

		return guest.writeError(id, string(services.CodeOf(err)), err.Error())
	}

	sid := guest.nextStreamID.Add(1)
	stream := newGuestStreamWithCredits(sid, streamEvents, 0, nil, "", credits)
	stream.events = subscription
	stream.closeSource = func() {
		cancel()

		_ = subscription.Close()
	}

	if !guest.addEventsStream(stream) {
		stream.finish()

		return guest.writeError(id, string(services.CodeClosed), "guest is stopping")
	}

	answer := map[string]any{"sid": sid, "topics": topics}

	if len(dropped) > 0 {
		answer["dropped"] = dropped
	}

	guest.queueServiceAnswer(id, answer, nil, nil, nil)
	stream.start(guest)

	return nil
}

func (guest *Guest) unsubscribeEvents(id uint64, fields map[string]json.RawMessage) error {
	var request struct {
		SID uint64 `json:"sid"`
	}

	if err := decodeHeader(fields, &request); err != nil || request.SID == 0 {
		return guest.writeError(id, string(services.CodeBadRequest), "invalid events.unsubscribe call")
	}

	stream, ok := guest.stream(request.SID)

	if !ok || stream.kind != streamEvents || stream.isEnded() {
		return guest.writeError(id, string(services.CodeNotFound), "event subscription was not found")
	}

	if !stream.finish() {
		return guest.writeError(id, string(services.CodeNotFound), "event subscription was not found")
	}

	guest.queueServiceAnswer(id, nil, nil, nil, nil)

	guest.sendFinishedStreamClose(stream, makeFrame("close", map[string]any{"sid": request.SID, "reason": "unsubscribed"}, nil), false)

	return nil
}

// handleEventsPublish passes the four fields of a notice to the events service and answers when it has. Only those
// fields go on, so a guest cannot name a plugin or a label: mndwd sets them and judges every value itself.
func (guest *Guest) handleEventsPublish(id uint64, fields map[string]json.RawMessage, payload []byte, release func()) error {
	if release != nil {
		defer release()
	}

	if err := guest.gateService(services.ServiceEvents); err != nil {
		return guest.writeError(id, string(services.CodeOf(err)), err.Error())
	}

	if guest.config.Events == nil {
		return guest.writeError(id, string(services.CodeNotPermitted), "events service is not configured")
	}

	if len(payload) != 0 {
		return guest.writeError(id, string(services.CodeBadRequest), "events.publish does not accept a payload")
	}

	notice := make(map[string]json.RawMessage, 4)

	for _, name := range []string{"key", "level", "text", "texts"} {
		if value, exists := fields[name]; exists {
			notice[name] = value
		}
	}

	encoded, err := json.Marshal(notice)
	if err != nil {
		return guest.writeError(id, string(services.CodeBadRequest), "invalid events.publish call")
	}

	callContext, cancel := context.WithCancel(context.Background())

	switch registration := guest.registerHostCall(id, cancel); registration {
	case hostCallBusy:
		cancel()

		return guest.writeError(id, "busy", "maximum number of guest calls in flight reached")
	case hostCallDuplicate:
		cancel()

		return fmt.Errorf("guest protocol: duplicate host call id %d", id)
	}

	go func() {
		publishErr := guest.config.Events.Publish(callContext, encoded)

		guest.finishHostCall(id)
		guest.queueServiceAnswer(id, nil, nil, publishErr, nil)
	}()

	return nil
}
