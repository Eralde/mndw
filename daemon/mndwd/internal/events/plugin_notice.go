package events

import (
	"slices"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

func (p *InternalPublisher) PublishPluginNotice(payload []byte) error {
	if len(payload) > MaxEventPayloadBytes {
		return ErrPayloadTooLarge
	}

	now := p.normalizer.now()

	p.bus.Publish(Event{
		ID:      p.normalizer.id(now),
		Ts:      now.UnixMilli(),
		Topic:   contractEvents.TopicPluginNotice,
		Source:  contractEvents.SourceInternal,
		Payload: slices.Clone(payload),
	})

	return nil
}
