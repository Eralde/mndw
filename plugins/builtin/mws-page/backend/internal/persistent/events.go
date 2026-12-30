package persistent

import (
	"context"
	"encoding/json"
	"log/slog"

	"mndw.local/eventsock"
)

type eventSignalKind uint8

const (
	eventSignalStopped eventSignalKind = iota
	eventSignalResync
	eventSignalEvent
)

type eventSignal struct {
	kind  eventSignalKind
	event eventsock.Event
}

type eventStreamCallbacks struct {
	onEvent  func(eventsock.Event)
	onResync func()
	onState  func(bool)
}

type eventStreamRunner func(context.Context, string, eventStreamCallbacks)

type mwsEventAction struct {
	// meshChanged is set for the events after which the controller's member list may have changed.
	meshChanged bool
	refresh     bool
	pause       bool
	resume      bool
	resetRetry  bool
	cid         string
	mac         string
}

type eventEffect struct {
	identities  []string
	refresh     bool
	meshChanged bool
}

type mwsEventPayload struct {
	CID    string `json:"cid"`
	MAC    string `json:"mac"`
	Reason string `json:"reason"`
}

func runEventStream(ctx context.Context, socket string, callbacks eventStreamCallbacks) {
	logger := slog.Default()

	_ = eventsock.Run(ctx, eventsock.Config{
		Socket: socket,
		Topics: []string{"mws"},
		OnEvent: func(_ context.Context, event eventsock.Event) {
			var payload mwsEventPayload
			_ = json.Unmarshal(event.Payload, &payload)

			logger.Info("MWS event received", "topic", event.Topic, "cid", payload.CID, "reason", payload.Reason, "id", event.ID)
			callbacks.onEvent(event)
		},
		OnResync: func(_ context.Context, reason eventsock.ResyncReason) {
			logger.Info("MWS event stream resync", "reason", reason)
			callbacks.onResync()
		},
		OnState: callbacks.onState,
		Logger:  logger,
	})
}

func actionForMwsEvent(event eventsock.Event) mwsEventAction {
	switch event.Topic {
	case "mws.extender_added", "mws.extender_removed":
		return mwsEventAction{refresh: true, meshChanged: true}
	case "mws.extender_connected", "mws.session_up", "mws.session_down", "mws.extender_disconnected":
		var payload mwsEventPayload

		if err := json.Unmarshal(event.Payload, &payload); err != nil {
			return mwsEventAction{meshChanged: true}
		}

		action := mwsEventAction{cid: payload.CID, mac: payload.MAC, meshChanged: true}

		switch event.Topic {
		case "mws.extender_connected":
			action.resume = true
		case "mws.session_up":
			action.resume = true
			action.resetRetry = true
		case "mws.session_down", "mws.extender_disconnected":
			action.pause = true
		}

		return action
	default:
		return mwsEventAction{}
	}
}

func applyMwsEvent(store *targetStore, event eventsock.Event) eventEffect {
	action := actionForMwsEvent(event)
	identity := store.identityByCIDOrMAC(action.cid, action.mac)
	effect := eventEffect{refresh: action.refresh, meshChanged: action.meshChanged}

	if action.pause && identity != "" {
		store.pause(identity, event.Topic)
	}

	if action.resume && identity != "" {
		store.resume(identity, action.resetRetry)

		effect.identities = append(effect.identities, identity)
	}

	return effect
}
