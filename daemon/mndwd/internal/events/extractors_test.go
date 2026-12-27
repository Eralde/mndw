package events

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

func extractedPayload[T any](t *testing.T, event *ExtractedEvent) T {
	t.Helper()

	payload, ok := event.Payload.(T)

	if !ok {
		t.Fatalf("payload type = %T", event.Payload)
	}

	return payload
}

var testParsedTime = time.Date(2026, time.September, 5, 10, 0, 0, 0, time.UTC)

func testParsed(ident, message string) ParsedLogRecord {
	return ParsedLogRecord{ID: 1, Timestamp: testParsedTime, Ident: ident, Message: message}
}

func TestExtractDHCPLeaseAdd(t *testing.T) {
	record := testParsed("ndm", `Dhcp::Pool: added host 192.168.1.42 (AA:BB:CC:DD:EE:FF) "iPhone" to pool "Home"`)
	result := extractDHCPLease(record)

	if result == nil {
		t.Fatal("expected match")
	}

	if result.Topic != contractEvents.TopicNetDhcpLease {
		t.Fatalf("topic = %s", result.Topic)
	}

	payload := extractedPayload[contractEvents.NetDhcpLeasePayload](t, result)

	if payload.MAC != "AA:BB:CC:DD:EE:FF" || payload.IP != "192.168.1.42" || payload.Hostname != "iPhone" || payload.Action != "add" {
		t.Fatalf("payload = %#v", payload)
	}
}

func TestExtractDHCPLeaseRejectsUnrelated(t *testing.T) {
	record := testParsed("ndm", "Cifs::ServerTsmb: service started.")

	if extractDHCPLease(record) != nil {
		t.Fatal("should not match CIFS message")
	}
}

func TestExtractDHCPLeaseRejectsEmptyHostname(t *testing.T) {
	record := testParsed("ndm", `Dhcp::Pool: added host 192.168.1.42 (AA:BB:CC:DD:EE:FF) "" to pool "Home"`)

	if extractDHCPLease(record) != nil {
		t.Fatal("empty hostname must not produce a contract payload")
	}
}

func TestExtractDNSChanged(t *testing.T) {
	// unverified: regex based on format extrapolation, not a captured sample; replace with capture when available.
	record := testParsed("ndm", "Dns::Manager: static resolver list changed: 8.8.8.8, 1.1.1.1")
	result := extractDNSChanged(record)

	if result == nil {
		t.Fatal("expected match")
	}

	if result.Topic != contractEvents.TopicNetDnsChanged {
		t.Fatalf("topic = %s", result.Topic)
	}

	payload := extractedPayload[contractEvents.NetDnsChangedPayload](t, result)

	if len(payload.Resolvers) != 2 || payload.Resolvers[0] != "8.8.8.8" || payload.Resolvers[1] != "1.1.1.1" {
		t.Fatalf("resolvers = %#v", payload.Resolvers)
	}
}

func TestExtractAuthLoginSuccess(t *testing.T) {
	record := testParsed("ndm", `Core::Security::Authority: started a user session [admin#20(none) from http://{http/rci}@192.168.1.97:Home/ agent Chrome`)
	result := extractAuthLogin(record)

	if result == nil {
		t.Fatal("expected match")
	}

	if result.Topic != contractEvents.TopicAuthLogin {
		t.Fatalf("topic = %s", result.Topic)
	}

	payload := extractedPayload[contractEvents.AuthLoginPayload](t, result)

	if payload.User != "admin" || payload.Success != true {
		t.Fatalf("payload = %#v", payload)
	}
}

func TestExtractAuthLoginFailure(t *testing.T) {
	record := testParsed("ndm", `Core::Security::Authority: authentication failed for user "admin" from 192.168.1.97`)
	result := extractAuthLogin(record)

	if result == nil {
		t.Fatal("expected match")
	}

	payload := extractedPayload[contractEvents.AuthLoginPayload](t, result)

	if payload.User != "admin" || payload.IP != "192.168.1.97" || payload.Success != false {
		t.Fatalf("payload = %#v", payload)
	}
}

func TestExtractFirmwareAvailable(t *testing.T) {
	// unverified: regex based on format extrapolation, not a captured sample; replace with capture when available.
	record := testParsed("ndm", "Firmware::Manager: new firmware version 4.3.1 is available")
	result := extractFirmwareAvailable(record)

	if result == nil {
		t.Fatal("expected match")
	}

	payload := extractedPayload[contractEvents.FirmwareAvailablePayload](t, result)

	if result.Topic != contractEvents.TopicFirmwareAvailable || payload.Version != "4.3.1" {
		t.Fatalf("result = %#v", result)
	}
}

func wifiMonitorLine(iface, tail string) string {
	return `Network::Interface::Mtk::WifiMonitor: "` + iface + `": STA(aa:bb:cc:dd:ee:ff) ` + tail
}

func TestExtractWiFiClient(t *testing.T) {
	cases := []struct {
		name  string
		line  string
		topic contractEvents.Topic
		iface string
		band  string
		link  string
	}{
		{
			name:  "join with FT caps",
			line:  wifiMonitorLine("WifiMaster1/AccessPoint0", "had associated (has FT caps)."),
			topic: contractEvents.TopicWifiClientJoin,
			iface: "WifiMaster1/AccessPoint0",
			band:  "5GHz",
		},
		{
			name:  "join without a tail",
			line:  wifiMonitorLine("WifiMaster1/AccessPoint0", "had associated"),
			topic: contractEvents.TopicWifiClientJoin,
			iface: "WifiMaster1/AccessPoint0",
			band:  "5GHz",
		},
		{
			name:  "leave by STA",
			line:  wifiMonitorLine("WifiMaster1/AccessPoint0", "had disassociated by STA (reason: STA is leaving or has left BSS)."),
			topic: contractEvents.TopicWifiClientLeave,
			iface: "WifiMaster1/AccessPoint0",
			band:  "5GHz",
		},
		{
			name:  "join on the 2.4 GHz radio",
			line:  wifiMonitorLine("WifiMaster0/AccessPoint0", "had associated (has FT caps)."),
			topic: contractEvents.TopicWifiClientJoin,
			iface: "WifiMaster0/AccessPoint0",
			band:  "2.4GHz",
		},
		{
			name:  "leave on an unknown radio has no band",
			line:  wifiMonitorLine("WifiMaster2/AccessPoint0", "had disassociated by AP (reason: x)."),
			topic: contractEvents.TopicWifiClientLeave,
			iface: "WifiMaster2/AccessPoint0",
		},
		{
			name:  "other driver family and upper-case MAC",
			line:  `Network::Interface::Rtk::WifiMonitor: "WifiMaster0/AccessPoint1": STA(AA:BB:CC:DD:EE:FF) had associated.`,
			topic: contractEvents.TopicWifiClientJoin,
			iface: "WifiMaster0/AccessPoint1",
			band:  "2.4GHz",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			result := extractWiFiClient(testParsed("ndm", tc.line))

			if result == nil {
				t.Fatal("expected match")
			}

			if result.Topic != tc.topic {
				t.Fatalf("topic = %s, want %s", result.Topic, tc.topic)
			}

			var mac, iface, link string
			var band *string

			deref := func(value *string) string {
				if value == nil {
					return ""
				}

				return *value
			}

			switch payload := result.Payload.(type) {
			case contractEvents.WifiClientJoinPayload:
				mac, iface, band = payload.MAC, deref(payload.Iface), payload.Band
			case contractEvents.WifiClientLeavePayload:
				mac, iface, band = payload.MAC, deref(payload.Iface), payload.Band
			case contractEvents.MWSExtenderConnectedPayload:
				mac, iface, band, link = payload.MAC, deref(payload.Iface), payload.Band, deref(payload.Link)
			case contractEvents.MWSExtenderDisconnectedPayload:
				mac, iface, band, link = payload.MAC, deref(payload.Iface), payload.Band, deref(payload.Link)
			default:
				t.Fatalf("payload type = %T", result.Payload)
			}

			if mac != "aa:bb:cc:dd:ee:ff" || iface != tc.iface {
				t.Fatalf("mac = %q, iface = %q", mac, iface)
			}

			if link != tc.link {
				t.Fatalf("link = %q, want %q", link, tc.link)
			}

			if tc.band == "" && band != nil || tc.band != "" && (band == nil || *band != tc.band) {
				t.Fatalf("band = %v, want %q", band, tc.band)
			}
		})
	}
}

func TestParseBackhaulLineCapturedFormats(t *testing.T) {
	cases := []struct {
		name      string
		line      string
		connected bool
		iface     string
		band      string
	}{
		{
			name:      "associated on 5 GHz",
			line:      wifiMonitorLine("WifiMaster1/Backhaul0", "had associated (has FT caps)."),
			connected: true,
			iface:     "WifiMaster1/Backhaul0",
			band:      "5GHz",
		},
		{
			name:  "disassociated on 2.4 GHz",
			line:  wifiMonitorLine("WifiMaster0/Backhaul0", "had disassociated by AP (reason: x)."),
			iface: "WifiMaster0/Backhaul0",
			band:  "2.4GHz",
		},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			record := testParsed("ndm", test.line)
			signal := ParseBackhaulLine(record)

			if signal == nil {
				t.Fatal("expected backhaul signal")
			}

			if signal.MAC != "aa:bb:cc:dd:ee:ff" || signal.Iface != test.iface || signal.Connected != test.connected {
				t.Fatalf("signal = %#v", signal)
			}

			if test.band == "" && signal.Band != nil || test.band != "" && (signal.Band == nil || *signal.Band != test.band) {
				t.Fatalf("band = %v, want %q", signal.Band, test.band)
			}

			extracted := extractBackhaul(record)

			if extracted == nil {
				t.Fatal("expected direct event before tracker wiring")
			}

			wantTopic := contractEvents.TopicMWSExtenderDisconnected

			if test.connected {
				wantTopic = contractEvents.TopicMWSExtenderConnected
			}

			if extracted.Topic != wantTopic {
				t.Fatalf("topic = %q, want %q", extracted.Topic, wantTopic)
			}
		})
	}
}

func TestExtractPortLinkCapturedFormats(t *testing.T) {
	cases := []struct {
		name  string
		line  string
		up    bool
		iface string
		speed int64
	}{
		{
			name:  "switch port up",
			line:  `Network::Interface::Switch: "GigabitEthernet0/0": switch link up at port 1 (100FD/AN).`,
			up:    true,
			iface: "GigabitEthernet0/0",
			speed: 100,
		},
		{
			name:  "switch port down",
			line:  `Network::Interface::Switch: "GigabitEthernet0/0": switch link down at port 1.`,
			iface: "GigabitEthernet0/0",
		},
		{
			name:  "ethernet parent up",
			line:  `Network::Interface::Ethernet: "GigabitEthernet0": link up (1000FD/AN).`,
			up:    true,
			iface: "GigabitEthernet0",
			speed: 1000,
		},
		{
			name:  "ethernet parent down",
			line:  `Network::Interface::Ethernet: "GigabitEthernet0": link down.`,
			iface: "GigabitEthernet0",
		},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			result := extractPortLink(testParsed("ndm", test.line))

			if result == nil {
				t.Fatal("expected match")
			}

			payload, ok := result.Payload.(portLogPayload)

			if !ok || payload.Iface != test.iface || payload.Up != test.up {
				t.Fatalf("payload = %#v", result.Payload)
			}

			if test.speed == 0 && payload.Speed != nil || test.speed != 0 && (payload.Speed == nil || *payload.Speed != test.speed) {
				t.Fatalf("speed = %v, want %d", payload.Speed, test.speed)
			}
		})
	}
}

func TestPortExtractorsIgnoreLayerKernelAndKnownHostsLines(t *testing.T) {
	lines := []string{
		`Network::Interface::Base: "GigabitEthernet0": changed "link" layer state to "running".`,
		`br0: port 5(eth2.1) entered forwarding state`,
		`Core::KnownHosts: host state updated for a masked entry`,
	}

	for _, line := range lines {
		record := testParsed("ndm", line)

		for _, extractor := range DefaultExtractors() {
			if result := extractor(record); result != nil {
				t.Errorf("matched non-event line %q with topic %s", line, result.Topic)
			}
		}
	}

	if extractPortLink(testParsed("kernel", `Network::Interface::Ethernet: "GigabitEthernet0": link up (100FD/AN).`)) != nil {
		t.Fatal("matched port-like text from kernel ident")
	}
}

func TestExtractWiFiClientIgnoresOtherMonitorLines(t *testing.T) {
	for _, tail := range []string{
		"SAE key exchange done, PWE method: H2E.",
		"set key done in WPA3/WPA3PSK.",
	} {
		if extractWiFiClient(testParsed("ndm", wifiMonitorLine("WifiMaster1/AccessPoint0", tail))) != nil {
			t.Fatalf("matched %q", tail)
		}
	}

	if extractWiFiClient(testParsed("kernel", wifiMonitorLine("WifiMaster1/AccessPoint0", "had associated."))) != nil {
		t.Fatal("matched a line from another ident")
	}
}

func TestDefaultExtractorsOrderFirstMatchWins(t *testing.T) {
	extractors := DefaultExtractors()
	record := testParsed("ndm", `Core::Security::Authority: started a user session [admin#20(none) from http://{http/rci}@192.168.1.97:Home/ agent Chrome`)

	var matched *ExtractedEvent

	for _, extractor := range extractors {
		if result := extractor(record); result != nil {
			matched = result

			break
		}
	}

	if matched == nil || matched.Topic != contractEvents.TopicAuthLogin {
		t.Fatalf("first-match-wins = %#v", matched)
	}
}

func TestDefaultExtractorsNormalizePayloads(t *testing.T) {
	cases := []struct {
		name     string
		record   ParsedLogRecord
		topic    contractEvents.Topic
		fixture  string
		required []string
	}{
		{
			name:     "auth",
			record:   testParsed("ndm", `Core::Security::Authority: started a user session [admin#20(none) from http://{http/rci}@192.0.2.2:Home/ agent Chrome`),
			topic:    contractEvents.TopicAuthLogin,
			fixture:  "auth-login.json",
			required: []string{"user", "ip", "success"},
		},
		{
			name:     "firmware", // unverified: regex based on format extrapolation, not a captured sample
			record:   testParsed("ndm", "Firmware::Manager: new firmware version 4.2.0 is available"),
			topic:    contractEvents.TopicFirmwareAvailable,
			fixture:  "firmware-available.json",
			required: []string{"version"},
		},
		{
			name:     "dns", // unverified: regex based on format extrapolation, not a captured sample
			record:   testParsed("ndm", "Dns::Manager: static resolver list changed: 192.0.2.53"),
			topic:    contractEvents.TopicNetDnsChanged,
			fixture:  "net-dns-changed.json",
			required: []string{"resolvers"},
		},
		{
			name:     "dhcp",
			record:   testParsed("ndm", `Dhcp::Pool: added host 192.0.2.42 (AA:BB:CC:DD:EE:FF) "phone" to pool "Home"`),
			topic:    contractEvents.TopicNetDhcpLease,
			required: []string{"mac", "ip", "hostname", "action"},
		},
		{
			name:     "wifi",
			record:   testParsed("ndm", wifiMonitorLine("WifiMaster1/AccessPoint0", "had associated (has FT caps).")),
			topic:    contractEvents.TopicWifiClientJoin,
			fixture:  "wifi-client-join.json",
			required: []string{"mac", "iface", "band"},
		},
		{
			name:     "wifi-leave",
			record:   testParsed("ndm", wifiMonitorLine("WifiMaster1/AccessPoint0", "had disassociated by STA (reason: STA is leaving or has left BSS).")),
			topic:    contractEvents.TopicWifiClientLeave,
			fixture:  "wifi-client-leave.json",
			required: []string{"mac", "iface", "band"},
		},
		{
			name:     "mws-extender-connected",
			record:   testParsed("ndm", wifiMonitorLine("WifiMaster1/Backhaul0", "had associated.")),
			topic:    contractEvents.TopicMWSExtenderConnected,
			fixture:  "mws-extender-connected.json",
			required: []string{"mac", "link", "iface", "band"},
		},
		{
			name:     "mws-extender-disconnected",
			record:   testParsed("ndm", wifiMonitorLine("WifiMaster1/Backhaul0", "had disassociated by AP (reason: x).")),
			topic:    contractEvents.TopicMWSExtenderDisconnected,
			fixture:  "mws-extender-disconnected.json",
			required: []string{"mac", "link", "iface", "band"},
		},
	}

	normalizer := fixedNormalizer()
	extractors := DefaultExtractors()

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var extracted *ExtractedEvent

			for _, extractor := range extractors {
				if candidate := extractor(tc.record); candidate != nil {
					extracted = candidate

					break
				}
			}

			if extracted == nil {
				t.Fatal("expected extractor match")
			}

			if extracted.Topic != tc.topic {
				t.Fatalf("topic = %s, want %s", extracted.Topic, tc.topic)
			}

			event, err := normalizer.NormalizeLog(extracted.Topic, extracted.Payload, testParsedTime)
			if err != nil {
				t.Fatal(err)
			}

			if event.Source != contractEvents.SourceLog || event.Topic != tc.topic {
				t.Fatalf("normalized event = %#v", event)
			}

			var payload map[string]any

			if err := json.Unmarshal(event.Payload, &payload); err != nil {
				t.Fatal(err)
			}

			for _, key := range tc.required {
				value, ok := payload[key]

				if !ok || value == nil || value == "" {
					t.Fatalf("payload[%q] = %#v, want nonempty value", key, value)
				}
			}

			if tc.fixture != "" {
				fixtureBytes, err := os.ReadFile(filepath.Join("fixtures/valid", tc.fixture))
				if err != nil {
					t.Fatal(err)
				}

				var fixture Event

				if err := json.Unmarshal(fixtureBytes, &fixture); err != nil {
					t.Fatal(err)
				}

				if event.Topic != fixture.Topic || event.Source != contractEvents.SourceLog || string(event.Payload) != string(fixture.Payload) {
					t.Fatalf("normalized payload = %s, fixture %s = %s", event.Payload, tc.fixture, fixture.Payload)
				}
			}
		})
	}
}
