package events

import (
	"regexp"
	"strconv"
	"strings"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

func DefaultExtractors() []Extractor {
	extractors := []Extractor{
		extractAuthLogin,
		extractFirmwareAvailable,
		extractDNSChanged,
		extractDHCPLease,
	}
	extractors = append(extractors, ExtenderLogExtractors()...)

	return append(extractors, extractWiFiClient)
}

// ExtenderLogExtractors returns only backhaul and port extractors for a node log reader.
func ExtenderLogExtractors() []Extractor {
	return []Extractor{extractBackhaul, extractPortLink}
}

var dhcpAddPattern = regexp.MustCompile(
	`Dhcp::Pool: added host (\S+) \(([0-9A-Fa-f:]{17})\) "([^"]+)" to pool "([^"]*)"`,
)

func extractDHCPLease(record ParsedLogRecord) *ExtractedEvent {
	if !strings.EqualFold(record.Ident, "ndm") {
		return nil
	}

	if m := dhcpAddPattern.FindStringSubmatch(record.Message); m != nil {
		return &ExtractedEvent{
			Topic:   contractEvents.TopicNetDhcpLease,
			Payload: contractEvents.NetDhcpLeasePayload{IP: m[1], MAC: m[2], Hostname: m[3], Action: "add"},
		}
	}

	return nil
}

// unverified: regex based on format extrapolation, not a captured sample; replace with capture when available.
var dnsChangedPattern = regexp.MustCompile(
	`Dns::Manager: (?:static )?resolver list changed: (.+)`,
)

func extractDNSChanged(record ParsedLogRecord) *ExtractedEvent {
	if !strings.EqualFold(record.Ident, "ndm") {
		return nil
	}

	m := dnsChangedPattern.FindStringSubmatch(record.Message)

	if m == nil {
		return nil
	}

	parts := strings.Split(m[1], ",")
	resolvers := make([]string, 0, len(parts))

	for _, part := range parts {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			resolvers = append(resolvers, trimmed)
		}
	}

	return &ExtractedEvent{
		Topic:   contractEvents.TopicNetDnsChanged,
		Payload: contractEvents.NetDnsChangedPayload{Resolvers: resolvers},
	}
}

var authSessionPattern = regexp.MustCompile(
	`Core::Security::Authority: started a user session \[(\w+)#\d+.*?@(\d+\.\d+\.\d+\.\d+)`,
)

var authFailedPattern = regexp.MustCompile(
	`Core::Security::Authority: authentication failed for user "(\w+)" from (\S+)`,
)

func extractAuthLogin(record ParsedLogRecord) *ExtractedEvent {
	if !strings.EqualFold(record.Ident, "ndm") {
		return nil
	}

	if m := authSessionPattern.FindStringSubmatch(record.Message); m != nil {
		return &ExtractedEvent{
			Topic:   contractEvents.TopicAuthLogin,
			Payload: contractEvents.AuthLoginPayload{User: m[1], IP: m[2], Success: true},
		}
	}

	if m := authFailedPattern.FindStringSubmatch(record.Message); m != nil {
		return &ExtractedEvent{
			Topic:   contractEvents.TopicAuthLogin,
			Payload: contractEvents.AuthLoginPayload{User: m[1], IP: m[2], Success: false},
		}
	}

	return nil
}

// unverified: regex based on format extrapolation, not a captured sample; replace with capture when available.
var firmwareAvailablePattern = regexp.MustCompile(
	`[Ff]irmware::Manager: new firmware version (\S+) is available`,
)

func extractFirmwareAvailable(record ParsedLogRecord) *ExtractedEvent {
	if !strings.EqualFold(record.Ident, "ndm") {
		return nil
	}

	m := firmwareAvailablePattern.FindStringSubmatch(record.Message)

	if m == nil {
		return nil
	}

	return &ExtractedEvent{
		Topic:   contractEvents.TopicFirmwareAvailable,
		Payload: contractEvents.FirmwareAvailablePayload{Version: m[1]},
	}
}

// The driver family name sits between "Interface" and "WifiMonitor" (Mtk on the KN-3811), so it is not matched by name.
// Key-exchange and set-key lines of the same monitor do not contain "had (dis)associated" and stay unmatched.
var wifiStationPattern = regexp.MustCompile(
	`Network::Interface::\w+::WifiMonitor: "([^"]+)": STA\(([0-9A-Fa-f:]{17})\) had (associated|disassociated)\b`,
)

var portLinkPattern = regexp.MustCompile(
	`Network::Interface::(?:Switch|Ethernet): "([^"]+)": (?:switch )?link (up|down)(?: at port \d+)?(?: \((\d+)(?:FD|HD)/AN\))?\.?`,
)

// BackhaulLine is one parsed association change from a device log.
type BackhaulLine struct {
	MAC       string
	Iface     string
	Band      *string
	Connected bool
	At        time.Time
}

func ParseBackhaulLine(record ParsedLogRecord) *BackhaulLine {
	if !strings.EqualFold(record.Ident, "ndm") {
		return nil
	}

	m := wifiStationPattern.FindStringSubmatch(record.Message)

	if m == nil || !isBackhaulIface(m[1]) {
		return nil
	}

	return &BackhaulLine{
		MAC:       strings.ToLower(m[2]),
		Iface:     m[1],
		Band:      wifiBand(m[1]),
		Connected: m[3] == "associated",
		At:        record.Timestamp,
	}
}

func extractBackhaul(record ParsedLogRecord) *ExtractedEvent {
	signal := ParseBackhaulLine(record)

	if signal == nil {
		return nil
	}

	link := "wifi"

	if signal.Connected {
		return &ExtractedEvent{
			Topic:   contractEvents.TopicMWSExtenderConnected,
			Payload: contractEvents.MWSExtenderConnectedPayload{MAC: signal.MAC, Link: &link, Iface: &signal.Iface, Band: signal.Band},
		}
	}

	return &ExtractedEvent{
		Topic:   contractEvents.TopicMWSExtenderDisconnected,
		Payload: contractEvents.MWSExtenderDisconnectedPayload{MAC: signal.MAC, Link: &link, Iface: &signal.Iface, Band: signal.Band},
	}
}

type portLogPayload struct {
	Iface string
	Up    bool
	Speed *int64
}

func extractPortLink(record ParsedLogRecord) *ExtractedEvent {
	if !strings.EqualFold(record.Ident, "ndm") {
		return nil
	}

	m := portLinkPattern.FindStringSubmatch(record.Message)

	if m == nil {
		return nil
	}

	payload := portLogPayload{Iface: m[1], Up: m[2] == "up"}

	if m[3] != "" {
		value, err := strconv.ParseInt(m[3], 10, 64)

		if err == nil {
			payload.Speed = &value
		}
	}

	if payload.Up {
		return &ExtractedEvent{Topic: contractEvents.TopicPortLinkUp, Payload: payload}
	}

	return &ExtractedEvent{Topic: contractEvents.TopicPortLinkDown, Payload: payload}
}

func extractWiFiClient(record ParsedLogRecord) *ExtractedEvent {
	if !strings.EqualFold(record.Ident, "ndm") {
		return nil
	}

	m := wifiStationPattern.FindStringSubmatch(record.Message)

	if m == nil {
		return nil
	}

	iface := m[1]
	mac := strings.ToLower(m[2])
	band := wifiBand(iface)

	if isBackhaulIface(iface) {
		return nil
	}

	if m[3] == "disassociated" {
		return &ExtractedEvent{
			Topic:   contractEvents.TopicWifiClientLeave,
			Payload: contractEvents.WifiClientLeavePayload{MAC: mac, Iface: &iface, Band: band},
		}
	}

	return &ExtractedEvent{
		Topic:   contractEvents.TopicWifiClientJoin,
		Payload: contractEvents.WifiClientJoinPayload{MAC: mac, Iface: &iface, Band: band},
	}
}

// isBackhaulIface tells the mesh link of an extender (WifiMaster1/Backhaul0) from an access point serving clients.
func isBackhaulIface(iface string) bool {
	_, port, found := strings.Cut(iface, "/")

	return found && strings.HasPrefix(port, "Backhaul")
}

// wifiBand maps the radio of a WifiMasterN/... interface to a band; an unknown radio yields no band instead of a guess.
func wifiBand(iface string) *string {
	var band string

	switch {
	case strings.HasPrefix(iface, "WifiMaster0/"):
		band = "2.4GHz"
	case strings.HasPrefix(iface, "WifiMaster1/"):
		band = "5GHz"
	default:
		return nil
	}

	return &band
}
