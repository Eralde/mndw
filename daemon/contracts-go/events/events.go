// GENERATED from frontend/sdk/src/event-schema.ts — do not edit by hand.
package events

import "encoding/json"

type Source string

const (
	SourceHook     Source = "hook"
	SourceLog      Source = "log"
	SourceInternal Source = "internal"
)

type Topic string

const (
	TopicWanConnected              Topic = "wan.connected"
	TopicWanDisconnected           Topic = "wan.disconnected"
	TopicWanInternetLost           Topic = "wan.internet_lost"
	TopicWanInternetRestored       Topic = "wan.internet_restored"
	TopicNetIPChanged              Topic = "net.ip_changed"
	TopicNetDhcpLease              Topic = "net.dhcp_lease"
	TopicNetClientNew              Topic = "net.client_new"
	TopicWifiClientJoin            Topic = "wifi.client_join"
	TopicWifiClientLeave           Topic = "wifi.client_leave"
	TopicWifiClientMove            Topic = "wifi.client_move"
	TopicMWSExtenderConnected      Topic = "mws.extender_connected"
	TopicMWSExtenderDisconnected   Topic = "mws.extender_disconnected"
	TopicMWSSessionUp              Topic = "mws.session_up"
	TopicMWSSessionDown            Topic = "mws.session_down"
	TopicMWSExtenderAdded          Topic = "mws.extender_added"
	TopicMWSExtenderRemoved        Topic = "mws.extender_removed"
	TopicPortLinkUp                Topic = "port.link_up"
	TopicPortLinkDown              Topic = "port.link_down"
	TopicFirewallRebuilt           Topic = "firewall.rebuilt"
	TopicUSBAttached               Topic = "usb.attached"
	TopicUSBDetached               Topic = "usb.detached"
	TopicFsMounted                 Topic = "fs.mounted"
	TopicFsUnmounted               Topic = "fs.unmounted"
	TopicClockSynced               Topic = "clock.synced"
	TopicScheduleFired             Topic = "schedule.fired"
	TopicButtonPressed             Topic = "button.pressed"
	TopicAuthLogin                 Topic = "auth.login"
	TopicPluginInstalled           Topic = "plugin.installed"
	TopicPluginRemoved             Topic = "plugin.removed"
	TopicPluginApproved            Topic = "plugin.approved"
	TopicPluginNotice              Topic = "plugin.notice"
	TopicPluginStarted             Topic = "plugin.started"
	TopicPluginStopped             Topic = "plugin.stopped"
	TopicDaemonStarted             Topic = "daemon.started"
	TopicDaemonStopping            Topic = "daemon.stopping"
	TopicDaemonUpdated             Topic = "daemon.updated"
	TopicStorageLow                Topic = "storage.low"
	TopicStorageOk                 Topic = "storage.ok"
	TopicTelemetryGatheringChanged Topic = "telemetry.gathering_changed"
)

type Event struct {
	ID      string          `json:"id"`
	Ts      int64           `json:"ts"`
	Topic   Topic           `json:"topic"`
	Source  Source          `json:"source"`
	Payload json.RawMessage `json:"payload"`
}

type WanConnectedPayload struct {
	Interface string  `json:"interface"`
	Label     *string `json:"label,omitempty"`
	Address   string  `json:"address"`
	Mask      *string `json:"mask,omitempty"`
	Gateway   *string `json:"gateway,omitempty"`
}

type WanDisconnectedPayload struct {
	Interface *string `json:"interface,omitempty"`
	Label     *string `json:"label,omitempty"`
}

type WanInternetLostPayload struct {
}

type WanInternetRestoredPayload struct {
	DownMs *int64 `json:"down_ms,omitempty"`
}

type NetIPChangedPayload struct {
	Interface  string `json:"interface"`
	SystemName string `json:"systemName"`
	Address    string `json:"address"`
	Mask       string `json:"mask"`
	Link       string `json:"link"`
	Connected  bool   `json:"connected"`
}

type NetDhcpLeasePayload struct {
	MAC      string  `json:"mac"`
	IP       string  `json:"ip"`
	Hostname *string `json:"hostname,omitempty"`
	Action   string  `json:"action"`
}

type NetClientNewPayload struct {
	MAC       string  `json:"mac"`
	RandomMAC bool    `json:"random_mac"`
	Name      *string `json:"name,omitempty"`
	IP        *string `json:"ip,omitempty"`
	Link      *string `json:"link,omitempty"`
	Band      *string `json:"band,omitempty"`
	Node      *string `json:"node,omitempty"`
}

type WifiClientJoinPayload struct {
	MAC      string  `json:"mac"`
	Iface    *string `json:"iface,omitempty"`
	Band     *string `json:"band,omitempty"`
	Node     *string `json:"node,omitempty"`
	NodeName *string `json:"node_name,omitempty"`
}

type WifiClientLeavePayload struct {
	MAC      string  `json:"mac"`
	Iface    *string `json:"iface,omitempty"`
	Band     *string `json:"band,omitempty"`
	Node     *string `json:"node,omitempty"`
	NodeName *string `json:"node_name,omitempty"`
}

type WifiClientMovePayload struct {
	MAC          string  `json:"mac"`
	Iface        *string `json:"iface,omitempty"`
	Band         *string `json:"band,omitempty"`
	Node         *string `json:"node,omitempty"`
	NodeName     *string `json:"node_name,omitempty"`
	FromIface    *string `json:"from_iface,omitempty"`
	FromBand     *string `json:"from_band,omitempty"`
	FromNode     *string `json:"from_node,omitempty"`
	FromNodeName *string `json:"from_node_name,omitempty"`
}

type MWSExtenderConnectedPayload struct {
	MAC      string  `json:"mac"`
	Cid      *string `json:"cid,omitempty"`
	Link     *string `json:"link,omitempty"`
	Name     *string `json:"name,omitempty"`
	Iface    *string `json:"iface,omitempty"`
	Band     *string `json:"band,omitempty"`
	DownMs   *int64  `json:"down_ms,omitempty"`
	Rebooted *bool   `json:"rebooted,omitempty"`
}

type MWSExtenderDisconnectedPayload struct {
	MAC    string  `json:"mac"`
	Cid    *string `json:"cid,omitempty"`
	Link   *string `json:"link,omitempty"`
	Name   *string `json:"name,omitempty"`
	Iface  *string `json:"iface,omitempty"`
	Band   *string `json:"band,omitempty"`
	Reason *string `json:"reason,omitempty"`
}

type MWSSessionUpPayload struct {
	Cid  string  `json:"cid"`
	MAC  string  `json:"mac"`
	Name *string `json:"name,omitempty"`
}

type MWSSessionDownPayload struct {
	Cid    string  `json:"cid"`
	MAC    string  `json:"mac"`
	Name   *string `json:"name,omitempty"`
	Reason string  `json:"reason"`
}

type MWSExtenderAddedPayload struct {
	Cid  string  `json:"cid"`
	MAC  string  `json:"mac"`
	Name *string `json:"name,omitempty"`
}

type MWSExtenderRemovedPayload struct {
	Cid  string  `json:"cid"`
	MAC  string  `json:"mac"`
	Name *string `json:"name,omitempty"`
}

type PortLinkUpPayload struct {
	Iface    string  `json:"iface"`
	Port     string  `json:"port"`
	Speed    *int64  `json:"speed,omitempty"`
	Node     *string `json:"node,omitempty"`
	NodeName *string `json:"node_name,omitempty"`
}

type PortLinkDownPayload struct {
	Iface    string  `json:"iface"`
	Port     string  `json:"port"`
	Node     *string `json:"node,omitempty"`
	NodeName *string `json:"node_name,omitempty"`
}

type FirewallRebuiltPayload struct {
	TableType string `json:"table_type"`
	Table     string `json:"table"`
}

type USBAttachedPayload struct {
	Device string  `json:"device"`
	Model  *string `json:"model,omitempty"`
	Vendor *string `json:"vendor,omitempty"`
	Port   string  `json:"port"`
}

type USBDetachedPayload struct {
	Device string `json:"device"`
	Port   string `json:"port"`
}

type FsMountedPayload struct {
	FsType    *string `json:"fs_type,omitempty"`
	Label     *string `json:"label,omitempty"`
	Directory string  `json:"directory"`
}

type FsUnmountedPayload struct {
	Label     *string `json:"label,omitempty"`
	Directory string  `json:"directory"`
}

type ClockSyncedPayload struct {
	OffsetMs *int64 `json:"offset_ms,omitempty"`
}

type ScheduleFiredPayload struct {
	Name    string `json:"name"`
	Action  string `json:"action"`
	Elapsed int64  `json:"elapsed"`
}

type ButtonPressedPayload struct {
	Button  string `json:"button"`
	Gesture string `json:"gesture"`
}

type AuthLoginPayload struct {
	User    string `json:"user"`
	IP      string `json:"ip"`
	Success bool   `json:"success"`
}

type PluginInstalledPayload struct {
	Name            string  `json:"name"`
	Label           *string `json:"label,omitempty"`
	Version         string  `json:"version"`
	PreviousVersion *string `json:"previous_version,omitempty"`
}

type PluginRemovedPayload struct {
	Name  string  `json:"name"`
	Label *string `json:"label,omitempty"`
}

type PluginApprovedPayload struct {
	Name    string  `json:"name"`
	Label   *string `json:"label,omitempty"`
	Version string  `json:"version"`
}

type PluginNoticePayload struct {
	Plugin string            `json:"plugin"`
	Label  string            `json:"label"`
	Key    string            `json:"key"`
	Level  string            `json:"level"`
	Text   string            `json:"text"`
	Texts  map[string]string `json:"texts,omitempty"`
}

type PluginStartedPayload struct {
	Name  string  `json:"name"`
	Label *string `json:"label,omitempty"`
}

type PluginStoppedPayload struct {
	Name   string  `json:"name"`
	Label  *string `json:"label,omitempty"`
	Reason string  `json:"reason"`
	Error  *string `json:"error,omitempty"`
}

type DaemonStartedPayload struct {
	Version        string `json:"version"`
	DeviceUptimeMs *int64 `json:"device_uptime_ms,omitempty"`
	DeviceRebooted *bool  `json:"device_rebooted,omitempty"`
}

type DaemonStoppingPayload struct {
	Reason string `json:"reason"`
}

type DaemonUpdatedPayload struct {
	Version string `json:"version"`
}

type StorageLowPayload struct {
	Path           string `json:"path"`
	AvailableBytes int64  `json:"available_bytes"`
	ThresholdBytes int64  `json:"threshold_bytes"`
	TotalBytes     *int64 `json:"total_bytes,omitempty"`
}

type StorageOkPayload struct {
	Path           string `json:"path"`
	AvailableBytes int64  `json:"available_bytes"`
	TotalBytes     *int64 `json:"total_bytes,omitempty"`
}

type TelemetryGatheringChangedPayload struct {
	Enabled bool `json:"enabled"`
}
