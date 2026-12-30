package events

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

const MaxEventPayloadBytes = 4 * 1024

var (
	ErrUnsupportedHook = errors.New("unsupported event hook or action")
	ErrIgnoredHook     = errors.New("ignored event hook")
	ErrPayloadTooLarge = errors.New("event payload is too large")
)

type HookRequest struct {
	Hook    string         `json:"hook"`
	Action  string         `json:"action"`
	Payload map[string]any `json:"payload"`
}

type Normalizer struct {
	now              func() time.Time
	id               func(time.Time) string
	portLabels       *PortLabelReader
	portLabelContext context.Context
}

func NewNormalizer(now func() time.Time, id func(time.Time) string) *Normalizer {
	if now == nil {
		now = time.Now
	}

	if id == nil {
		id = newULID
	}

	return &Normalizer{now: now, id: id}
}

func (n *Normalizer) SetPortLabelReader(reader *PortLabelReader) {
	n.portLabels = reader
}

func (n *Normalizer) SetPortLabelRefreshContext(ctx context.Context) {
	n.portLabelContext = ctx
}

func (n *Normalizer) RefreshPortLabelsIfDue(observedAt time.Time) {
	if n.portLabels != nil && n.portLabelContext != nil {
		n.portLabels.RefreshIfDueAsync(n.portLabelContext, observedAt)
	}
}

func (n *Normalizer) NormalizeHook(request HookRequest) (Event, error) {
	payload, topic, err := normalizeHookPayload(request)
	if err != nil {
		return Event{}, err
	}

	now := n.now()

	if n.portLabels != nil {
		if changed, ok := payload.(contractEvents.NetIPChangedPayload); ok {
			n.portLabels.RememberSystemName(changed.SystemName, changed.Interface)
		}
	}

	payload = n.withWANLabel(payload)

	encoded, err := encodePayload(topic, payload)
	if err != nil {
		return Event{}, fmt.Errorf("encode hook payload: %w", err)
	}

	if len(encoded) > MaxEventPayloadBytes {
		return Event{}, ErrPayloadTooLarge
	}

	return Event{
		ID:      n.id(now),
		Ts:      now.UnixMilli(),
		Topic:   topic,
		Source:  contractEvents.SourceHook,
		Payload: encoded,
	}, nil
}

func (n *Normalizer) withWANLabel(payload any) any {
	var interfaceName string

	switch payload := payload.(type) {
	case contractEvents.WanConnectedPayload:
		interfaceName = payload.Interface
	case contractEvents.WanDisconnectedPayload:
		if payload.Interface == nil {
			return payload
		}

		interfaceName = *payload.Interface
	default:
		return payload
	}

	if n.portLabels == nil {
		return payload
	}

	label, ok := n.portLabels.WANLabelFor(interfaceName)

	if !ok {
		return payload
	}

	switch payload := payload.(type) {
	case contractEvents.WanConnectedPayload:
		payload.Label = &label

		return payload
	case contractEvents.WanDisconnectedPayload:
		payload.Label = &label

		return payload
	default:
		return payload
	}
}

func (n *Normalizer) NormalizeLog(topic contractEvents.Topic, payload any, timestamp time.Time) (Event, error) {
	encoded, err := encodePayload(topic, payload)
	if err != nil {
		return Event{}, fmt.Errorf("encode log payload: %w", err)
	}

	if len(encoded) > MaxEventPayloadBytes {
		return Event{}, ErrPayloadTooLarge
	}

	return Event{
		ID:      n.id(timestamp),
		Ts:      timestamp.UnixMilli(),
		Topic:   topic,
		Source:  contractEvents.SourceLog,
		Payload: encoded,
	}, nil
}

func (n *Normalizer) NormalizeInternal(topic contractEvents.Topic, payload any) (Event, error) {
	return n.NormalizeInternalAt(topic, payload, n.now())
}

func (n *Normalizer) NormalizeInternalAt(topic contractEvents.Topic, payload any, at time.Time) (Event, error) {
	encoded, err := encodePayload(topic, payload)
	if err != nil {
		return Event{}, fmt.Errorf("encode internal payload: %w", err)
	}

	if len(encoded) > MaxEventPayloadBytes {
		return Event{}, ErrPayloadTooLarge
	}

	return Event{ID: n.id(at), Ts: at.UnixMilli(), Topic: topic, Source: contractEvents.SourceInternal, Payload: encoded}, nil
}

func encodePayload(topic contractEvents.Topic, payload any) ([]byte, error) {
	switch topic {
	case contractEvents.TopicWanConnected:
		return encodeTypedPayload[contractEvents.WanConnectedPayload](topic, payload)
	case contractEvents.TopicWanDisconnected:
		return encodeTypedPayload[contractEvents.WanDisconnectedPayload](topic, payload)
	case contractEvents.TopicNetIPChanged:
		return encodeTypedPayload[contractEvents.NetIPChangedPayload](topic, payload)
	case contractEvents.TopicNetDhcpLease:
		return encodeTypedPayload[contractEvents.NetDhcpLeasePayload](topic, payload)
	case contractEvents.TopicNetClientNew:
		return encodeTypedPayload[contractEvents.NetClientNewPayload](topic, payload)
	case contractEvents.TopicWanInternetLost:
		return encodeTypedPayload[contractEvents.WanInternetLostPayload](topic, payload)
	case contractEvents.TopicWanInternetRestored:
		return encodeTypedPayload[contractEvents.WanInternetRestoredPayload](topic, payload)
	case contractEvents.TopicWifiClientJoin:
		return encodeTypedPayload[contractEvents.WifiClientJoinPayload](topic, payload)
	case contractEvents.TopicWifiClientLeave:
		return encodeTypedPayload[contractEvents.WifiClientLeavePayload](topic, payload)
	case contractEvents.TopicWifiClientMove:
		return encodeTypedPayload[contractEvents.WifiClientMovePayload](topic, payload)
	case contractEvents.TopicMWSExtenderConnected:
		return encodeTypedPayload[contractEvents.MWSExtenderConnectedPayload](topic, payload)
	case contractEvents.TopicMWSExtenderDisconnected:
		return encodeTypedPayload[contractEvents.MWSExtenderDisconnectedPayload](topic, payload)
	case contractEvents.TopicMWSSessionUp:
		return encodeTypedPayload[contractEvents.MWSSessionUpPayload](topic, payload)
	case contractEvents.TopicMWSSessionDown:
		return encodeTypedPayload[contractEvents.MWSSessionDownPayload](topic, payload)
	case contractEvents.TopicMWSExtenderAdded:
		return encodeTypedPayload[contractEvents.MWSExtenderAddedPayload](topic, payload)
	case contractEvents.TopicMWSExtenderRemoved:
		return encodeTypedPayload[contractEvents.MWSExtenderRemovedPayload](topic, payload)
	case contractEvents.TopicPortLinkUp:
		return encodeTypedPayload[contractEvents.PortLinkUpPayload](topic, payload)
	case contractEvents.TopicPortLinkDown:
		return encodeTypedPayload[contractEvents.PortLinkDownPayload](topic, payload)
	case contractEvents.TopicFirewallRebuilt:
		return encodeTypedPayload[contractEvents.FirewallRebuiltPayload](topic, payload)
	case contractEvents.TopicUSBAttached:
		return encodeTypedPayload[contractEvents.USBAttachedPayload](topic, payload)
	case contractEvents.TopicUSBDetached:
		return encodeTypedPayload[contractEvents.USBDetachedPayload](topic, payload)
	case contractEvents.TopicFsMounted:
		return encodeTypedPayload[contractEvents.FsMountedPayload](topic, payload)
	case contractEvents.TopicFsUnmounted:
		return encodeTypedPayload[contractEvents.FsUnmountedPayload](topic, payload)
	case contractEvents.TopicClockSynced:
		return encodeTypedPayload[contractEvents.ClockSyncedPayload](topic, payload)
	case contractEvents.TopicScheduleFired:
		return encodeTypedPayload[contractEvents.ScheduleFiredPayload](topic, payload)
	case contractEvents.TopicButtonPressed:
		return encodeTypedPayload[contractEvents.ButtonPressedPayload](topic, payload)
	case contractEvents.TopicAuthLogin:
		return encodeTypedPayload[contractEvents.AuthLoginPayload](topic, payload)
	case contractEvents.TopicPluginInstalled:
		return encodeTypedPayload[contractEvents.PluginInstalledPayload](topic, payload)
	case contractEvents.TopicPluginApproved:
		return encodeTypedPayload[contractEvents.PluginApprovedPayload](topic, payload)
	case contractEvents.TopicPluginRemoved:
		return encodeTypedPayload[contractEvents.PluginRemovedPayload](topic, payload)
	case contractEvents.TopicPluginNotice:
		return encodeTypedPayload[contractEvents.PluginNoticePayload](topic, payload)
	case contractEvents.TopicPluginStarted:
		return encodeTypedPayload[contractEvents.PluginStartedPayload](topic, payload)
	case contractEvents.TopicPluginStopped:
		return encodeTypedPayload[contractEvents.PluginStoppedPayload](topic, payload)
	case contractEvents.TopicDaemonStarted:
		return encodeTypedPayload[contractEvents.DaemonStartedPayload](topic, payload)
	case contractEvents.TopicDaemonStopping:
		return encodeTypedPayload[contractEvents.DaemonStoppingPayload](topic, payload)
	case contractEvents.TopicDaemonUpdated:
		return encodeTypedPayload[contractEvents.DaemonUpdatedPayload](topic, payload)
	case contractEvents.TopicStorageLow:
		return encodeTypedPayload[contractEvents.StorageLowPayload](topic, payload)
	case contractEvents.TopicStorageOk:
		return encodeTypedPayload[contractEvents.StorageOkPayload](topic, payload)
	case contractEvents.TopicTelemetryGatheringChanged:
		return encodeTypedPayload[contractEvents.TelemetryGatheringChangedPayload](topic, payload)
	default:
		return nil, fmt.Errorf("unknown event topic %q", topic)
	}
}

func encodeTypedPayload[T any](topic contractEvents.Topic, payload any) ([]byte, error) {
	value, ok := payload.(T)

	if !ok {
		return nil, payloadTypeError(topic, payload)
	}

	return json.Marshal(value)
}

func payloadTypeError(topic contractEvents.Topic, payload any) error {
	return fmt.Errorf("payload type %T does not match event topic %q", payload, topic)
}

func normalizeHookPayload(request HookRequest) (any, contractEvents.Topic, error) {
	if !strings.HasSuffix(request.Hook, ".d") {
		request.Hook += ".d"
	}

	get := func(key string) (string, error) {
		value, ok := request.Payload[key]

		if !ok {
			return "", fmt.Errorf("hook %s payload missing %s", request.Hook, key)
		}

		text, ok := value.(string)

		if !ok || text == "" {
			return "", fmt.Errorf("hook %s payload %s must be a non-empty string", request.Hook, key)
		}

		return text, nil
	}
	getAnyString := func(keys ...string) (string, error) {
		for _, key := range keys {
			if value, ok := request.Payload[key]; ok {
				text, ok := value.(string)

				if ok && text != "" {
					return text, nil
				}
			}
		}

		return "", fmt.Errorf("hook %s payload missing %s", request.Hook, strings.Join(keys, " or "))
	}
	getOptionalAnyString := func(keys ...string) *string {
		for _, key := range keys {
			if value, ok := request.Payload[key]; ok {
				if text, ok := value.(string); ok && text != "" {
					return &text
				}
			}
		}

		return nil
	}

	switch request.Hook {
	case "wan.d":
		if request.Action != "start" && request.Action != "stop" {
			return nil, "", ErrUnsupportedHook
		}

		if request.Action == "stop" {
			return contractEvents.WanDisconnectedPayload{Interface: getOptionalAnyString("interface")}, contractEvents.TopicWanDisconnected, nil
		}

		interfaceName, err := get("interface")
		if err != nil {
			return nil, "", err
		}

		address, err := get("address")
		if err != nil {
			return nil, "", err
		}

		return contractEvents.WanConnectedPayload{
			Interface: interfaceName,
			Address:   address,
			Mask:      getOptionalAnyString("mask"),
			Gateway:   getOptionalAnyString("gateway"),
		}, contractEvents.TopicWanConnected, nil
	case "fs.d":
		if request.Action != "start" && request.Action != "stop" {
			return nil, "", ErrUnsupportedHook
		}

		directory, err := get("directory")
		if err != nil {
			return nil, "", err
		}

		if request.Action == "stop" {
			return contractEvents.FsUnmountedPayload{Label: getOptionalAnyString("label"), Directory: directory}, contractEvents.TopicFsUnmounted, nil
		}

		return contractEvents.FsMountedPayload{
			FsType:    getOptionalAnyString("type", "fs_type"),
			Label:     getOptionalAnyString("label"),
			Directory: directory,
		}, contractEvents.TopicFsMounted, nil
	case "usb.d":
		if request.Action != "start" && request.Action != "stop" {
			return nil, "", ErrUnsupportedHook
		}

		subsystem, err := get("usb_subsystem")
		if err != nil {
			return nil, "", err
		}

		if subsystem != "block" {
			return nil, "", ErrIgnoredHook
		}

		device, err := getAnyString("usb_device", "usb_devname", "device")
		if err != nil {
			return nil, "", err
		}

		port, err := get("port")
		if err != nil {
			return nil, "", err
		}

		if request.Action == "stop" {
			return contractEvents.USBDetachedPayload{Device: device, Port: port}, contractEvents.TopicUSBDetached, nil
		}

		return contractEvents.USBAttachedPayload{
			Device: device,
			Model:  getOptionalAnyString("model"),
			Vendor: getOptionalAnyString("vendor"),
			Port:   port,
		}, contractEvents.TopicUSBAttached, nil
	case "netfilter.d":
		if request.Action != "" {
			return nil, "", ErrUnsupportedHook
		}

		tableType, err := getAnyString("type", "table_type")
		if err != nil {
			return nil, "", err
		}

		table, err := get("table")
		if err != nil {
			return nil, "", err
		}

		return contractEvents.FirewallRebuiltPayload{TableType: tableType, Table: table}, contractEvents.TopicFirewallRebuilt, nil
	case "time.d":
		if request.Action != "" {
			return nil, "", ErrUnsupportedHook
		}

		var offsetMS *int64

		if offset, ok := request.Payload["offset_ms"]; ok {
			switch value := offset.(type) {
			case int:
				converted := int64(value)
				offsetMS = &converted
			case int64:
				offsetMS = &value
			case float64:
				if value != float64(int64(value)) {
					return nil, "", fmt.Errorf("time offset must be an integer")
				}

				converted := int64(value)
				offsetMS = &converted
			default:
				return nil, "", fmt.Errorf("time offset must be numeric")
			}
		}

		return contractEvents.ClockSyncedPayload{OffsetMs: offsetMS}, contractEvents.TopicClockSynced, nil
	case "schedule.d":
		if request.Action != "start" && request.Action != "stop" {
			return nil, "", ErrUnsupportedHook
		}

		name, err := getAnyString("schedule", "name")
		if err != nil {
			return nil, "", err
		}

		elapsed := int64(0)

		if value, ok := request.Payload["elapsed"]; ok {
			if number, ok := value.(float64); ok && number >= 0 && number == float64(int64(number)) {
				elapsed = int64(number)
			}
		}

		return contractEvents.ScheduleFiredPayload{Name: name, Action: request.Action, Elapsed: elapsed}, contractEvents.TopicScheduleFired, nil
	case "button.d":
		if request.Action != "" {
			return nil, "", ErrUnsupportedHook
		}

		button, err := get("button")
		if err != nil {
			return nil, "", err
		}

		gesture, err := getAnyString("action", "gesture")
		if err != nil {
			return nil, "", err
		}

		return contractEvents.ButtonPressedPayload{Button: button, Gesture: gesture}, contractEvents.TopicButtonPressed, nil
	case "ifipchanged.d":
		if request.Action != "" {
			return nil, "", ErrUnsupportedHook
		}

		interfaceName, err := get("interface")
		if err != nil {
			return nil, "", err
		}

		systemName, err := get("systemName")
		if err != nil {
			return nil, "", err
		}

		address, err := get("address")
		if err != nil {
			return nil, "", err
		}

		mask, err := get("mask")
		if err != nil {
			return nil, "", err
		}

		link, err := get("link")
		if err != nil {
			return nil, "", err
		}

		connected, ok := request.Payload["connected"].(bool)

		if !ok {
			return nil, "", fmt.Errorf("hook %s payload connected must be boolean", request.Hook)
		}

		return contractEvents.NetIPChangedPayload{
			Interface:  interfaceName,
			SystemName: systemName,
			Address:    address,
			Mask:       mask,
			Link:       link,
			Connected:  connected,
		}, contractEvents.TopicNetIPChanged, nil
	default:
		return nil, "", ErrUnsupportedHook
	}
}

const ulidEncoding = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

func newULID(now time.Time) string {
	var randomPart [10]byte

	if _, err := rand.Read(randomPart[:]); err != nil {
		binary.BigEndian.PutUint64(randomPart[:8], uint64(now.UnixNano()))
		binary.BigEndian.PutUint16(randomPart[8:], uint16(now.UnixNano()))
	}

	timestamp := uint64(now.UnixMilli())
	var result [26]byte

	for index := 9; index >= 0; index-- {
		result[index] = ulidEncoding[timestamp&31]
		timestamp >>= 5
	}

	for index := 0; index < 16; index++ {
		if index < 8 {
			result[10+index] = ulidEncoding[(uint64(randomPart[index])>>3)&31]
		} else {
			result[10+index] = ulidEncoding[uint64(randomPart[index-8])&31]
		}
	}

	return string(result[:])
}
