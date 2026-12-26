package events

import (
	"regexp"
	"strings"

	contractEvents "mndw.local/contracts/events"
)

func DefaultExtractors() []Extractor {
	return []Extractor{
		extractAuthLogin,
		extractFirmwareAvailable,
		extractDNSChanged,
		extractDHCPLease,
		extractWiFiClient,
	}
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
		link := "wifi"

		if m[3] == "disassociated" {
			return &ExtractedEvent{
				Topic:   contractEvents.TopicMWSExtenderDisconnected,
				Payload: contractEvents.MWSExtenderDisconnectedPayload{MAC: mac, Link: &link, Iface: &iface, Band: band},
			}
		}

		return &ExtractedEvent{
			Topic:   contractEvents.TopicMWSExtenderConnected,
			Payload: contractEvents.MWSExtenderConnectedPayload{MAC: mac, Link: &link, Iface: &iface, Band: band},
		}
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
