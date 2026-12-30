package events

import (
	"encoding/json"
	"fmt"
	"strconv"
	"testing"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

const (
	dhcpTestMACA = "02:00:00:00:00:0a"
	dhcpTestMACB = "02:00:00:00:00:0b"
)

func dhcpRequestLine(phase, ip, mac, hostname string) string {
	line := fmt.Sprintf("DHCPREQUEST received (STATE_%s) for %s from %s", phase, ip, mac)

	if hostname != "" {
		line += ` hostname "` + hostname + `"`
	}

	return line + "."
}

func dhcpAckLine(ip, mac string) string {
	return fmt.Sprintf("sending ACK of %s to %s.", ip, mac)
}

func dhcpReleaseLine(ip, mac string) string {
	return fmt.Sprintf("DHCPRELEASE received for %s from %s.", ip, mac)
}

func processDHCPLine(
	t *testing.T,
	state *dhcpLogState,
	ident string,
	message string,
	at time.Time,
) (*ExtractedEvent, bool) {
	t.Helper()

	return state.process(ParsedLogRecord{Ident: ident, Message: message}, at)
}

func leasePayload(t *testing.T, event *ExtractedEvent) contractEvents.NetDhcpLeasePayload {
	t.Helper()

	if event == nil {
		t.Fatal("expected a lease event")
	}

	payload, ok := event.Payload.(contractEvents.NetDhcpLeasePayload)

	if !ok {
		t.Fatalf("lease payload type = %T", event.Payload)
	}

	return payload
}

func TestDHCPRequestPatternIsAnchoredAndKeepsQuotedName(t *testing.T) {
	state := newDHCPLogState()
	at := time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC)
	ip := "192.0.2.10"
	name := `x" sending ACK of 192.0.2.66 to 02:00:00:00:00:66.`
	message := `DHCPREQUEST received (STATE_SELECTING) for ` + ip + ` from ` + dhcpTestMACA + ` hostname "` + name + `".`

	if _, matched := processDHCPLine(t, &state, "ndm", message, at); matched {
		t.Fatal("DHCP request from another ident matched")
	}

	if _, matched := processDHCPLine(t, &state, "ndhcps", message+" trailing", at); matched {
		t.Fatal("DHCP request with trailing text matched")
	}

	if event, matched := processDHCPLine(t, &state, "ndhcps", message, at); !matched || event != nil {
		t.Fatalf("request result = %#v, %v; want a matched request without event", event, matched)
	}

	event, matched := processDHCPLine(t, &state, "ndhcps", dhcpAckLine(ip, dhcpTestMACA), at)

	if !matched {
		t.Fatal("ACK did not match")
	}

	payload := leasePayload(t, event)

	if payload.IP != ip || payload.Hostname == nil || *payload.Hostname != name {
		t.Fatalf("lease payload = %#v; want IP %q and quoted hostname %q", payload, ip, name)
	}
}

func TestDHCPAckPatternRequiresWholeLine(t *testing.T) {
	state := newDHCPLogState()
	at := time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC)
	ip := "192.0.2.10"

	processDHCPLine(t, &state, "ndhcps", dhcpRequestLine("SELECTING", ip, dhcpTestMACA, "phone"), at)

	if event, matched := processDHCPLine(t, &state, "ndhcps", "prefix "+dhcpAckLine(ip, dhcpTestMACA), at); matched || event != nil {
		t.Fatalf("ACK with leading text = %#v, %v; want no match", event, matched)
	}

	if event, matched := processDHCPLine(t, &state, "ndhcps", dhcpAckLine(ip, dhcpTestMACA)+" trailing", at); matched || event != nil {
		t.Fatalf("ACK with trailing text = %#v, %v; want no match", event, matched)
	}

	event, matched := processDHCPLine(t, &state, "ndhcps", dhcpAckLine(ip, dhcpTestMACA), at)

	if !matched || leasePayload(t, event).Action != "add" {
		t.Fatalf("valid ACK result = %#v, %v; want an add", event, matched)
	}
}

func TestDHCPReleasePatternRequiresWholeLine(t *testing.T) {
	state := newDHCPLogState()
	at := time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC)
	ip := "192.0.2.10"

	processDHCPLine(t, &state, "ndhcps", dhcpRequestLine("INIT", ip, dhcpTestMACA, "phone"), at)

	added, _ := processDHCPLine(t, &state, "ndhcps", dhcpAckLine(ip, dhcpTestMACA), at)

	leasePayload(t, added)

	if event, matched := processDHCPLine(t, &state, "ndhcps", dhcpReleaseLine(ip, dhcpTestMACA)+" trailing", at); matched || event != nil {
		t.Fatalf("release with trailing text = %#v, %v; want no match", event, matched)
	}

	if event, matched := processDHCPLine(t, &state, "ndhcps", "prefix "+dhcpReleaseLine(ip, dhcpTestMACA), at); matched || event != nil {
		t.Fatalf("release with leading text = %#v, %v; want no match", event, matched)
	}

	removed, matched := processDHCPLine(t, &state, "ndhcps", dhcpReleaseLine(ip, dhcpTestMACA), at)

	if !matched || leasePayload(t, removed).Action != "remove" {
		t.Fatalf("valid release result = %#v, %v; want a remove", removed, matched)
	}
}

func TestInternetCheckerPatternRequiresWholeDeviceLine(t *testing.T) {
	record := ParsedLogRecord{
		Ident:   "ndm",
		Message: `Some::Manager: host "Network::InternetChecker: Internet access lost." registered.`,
	}

	if matched, _ := parseInternetCheckerLine(record); matched {
		t.Fatal("InternetChecker text inside another message matched")
	}

	record.Ident = "ndhcps"
	record.Message = "Network::InternetChecker: Internet access lost (status: 0x0000)."

	if matched, _ := parseInternetCheckerLine(record); matched {
		t.Fatal("InternetChecker line from another ident matched")
	}

	record.Ident = "ndm"
	record.Message = "prefix Network::InternetChecker: Internet access lost (status: 0x0000)."

	if matched, _ := parseInternetCheckerLine(record); matched {
		t.Fatal("InternetChecker line with leading text matched")
	}

	record.Message = "Network::InternetChecker: Internet access lost (status: 0x0000)."

	if matched, up := parseInternetCheckerLine(record); !matched || up {
		t.Fatalf("valid loss line = matched %v, up %v; want matched loss", matched, up)
	}
}

func TestDHCPLeaseStatePairsMixedClientsByIPAndMAC(t *testing.T) {
	state := newDHCPLogState()
	at := time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC)

	processDHCPLine(t, &state, "ndhcps", dhcpRequestLine("SELECTING", "192.0.2.10", dhcpTestMACA, "phone"), at)
	processDHCPLine(t, &state, "ndhcps", dhcpRequestLine("SELECTING", "192.0.2.11", dhcpTestMACB, "tablet"), at)

	second, _ := processDHCPLine(t, &state, "ndhcps", dhcpAckLine("192.0.2.11", dhcpTestMACB), at)
	first, _ := processDHCPLine(t, &state, "ndhcps", dhcpAckLine("192.0.2.10", dhcpTestMACA), at)
	secondPayload := leasePayload(t, second)
	firstPayload := leasePayload(t, first)

	if secondPayload.Hostname == nil || *secondPayload.Hostname != "tablet" || firstPayload.Hostname == nil || *firstPayload.Hostname != "phone" {
		t.Fatalf("paired lease hostnames = %v and %v; want tablet and phone", secondPayload.Hostname, firstPayload.Hostname)
	}
}

func TestDHCPRenewalAfterRestartIsSilentAndNewSelectingIsNotRememberedForever(t *testing.T) {
	state := newDHCPLogState()
	at := time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC)
	ip := "192.0.2.10"

	processDHCPLine(t, &state, "ndhcps", dhcpRequestLine("REBINDING", ip, dhcpTestMACA, "phone"), at)

	if event, _ := processDHCPLine(t, &state, "ndhcps", dhcpAckLine(ip, dhcpTestMACA), at); event != nil {
		t.Fatalf("REBINDING ACK emitted %#v", event)
	}

	if event, _ := processDHCPLine(t, &state, "ndhcps", dhcpAckLine(ip, dhcpTestMACA), at.Add(time.Second)); event != nil {
		t.Fatalf("doubled renewal ACK emitted %#v", event)
	}

	at = at.Add(7 * 24 * time.Hour)

	processDHCPLine(t, &state, "ndhcps", dhcpRequestLine("SELECTING", ip, dhcpTestMACA, "phone"), at)

	event, _ := processDHCPLine(t, &state, "ndhcps", dhcpAckLine(ip, dhcpTestMACA), at)

	if leasePayload(t, event).Action != "add" {
		t.Fatalf("new selecting ACK = %#v; want an add", event)
	}
}

func TestDHCPLeaseStateMovesOneMACBetweenAddressesAndExpiresReleaseDuplicates(t *testing.T) {
	state := newDHCPLogState()
	at := time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC)
	add := func(ip string) *ExtractedEvent {
		processDHCPLine(t, &state, "ndhcps", dhcpRequestLine("SELECTING", ip, dhcpTestMACA, "phone"), at)

		event, _ := processDHCPLine(t, &state, "ndhcps", dhcpAckLine(ip, dhcpTestMACA), at)

		return event
	}

	leasePayload(t, add("192.0.2.10"))

	at = at.Add(6 * time.Second)

	leasePayload(t, add("192.0.2.20"))

	at = at.Add(6 * time.Second)

	leasePayload(t, add("192.0.2.10"))

	oldAddress, _ := processDHCPLine(t, &state, "ndhcps", dhcpReleaseLine("192.0.2.20", dhcpTestMACA), at)

	if payload := leasePayload(t, oldAddress); payload.Hostname != nil {
		t.Fatalf("old address release carried hostname %#v", payload.Hostname)
	}

	currentAddress, _ := processDHCPLine(t, &state, "ndhcps", dhcpReleaseLine("192.0.2.10", dhcpTestMACA), at)

	if payload := leasePayload(t, currentAddress); payload.Hostname == nil || *payload.Hostname != "phone" {
		t.Fatalf("current address release = %#v; want hostname phone", payload)
	}

	if event, _ := processDHCPLine(t, &state, "ndhcps", dhcpReleaseLine("192.0.2.10", dhcpTestMACA), at.Add(time.Second)); event != nil {
		t.Fatalf("doubled release emitted %#v", event)
	}

	if event, _ := processDHCPLine(t, &state, "ndhcps", dhcpReleaseLine("192.0.2.10", dhcpTestMACA), at.Add(24*time.Hour)); leasePayload(t, event).Action != "remove" {
		t.Fatalf("later release = %#v; want a remove", event)
	}
}

func TestDHCPLeaseNameCleaningKeepsAnEventWhenTheNameBecomesEmpty(t *testing.T) {
	state := newDHCPLogState()
	at := time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC)
	ip := "192.0.2.10"

	processDHCPLine(t, &state, "ndhcps", dhcpRequestLine("INIT", ip, dhcpTestMACA, "\u202e"), at)

	event, _ := processDHCPLine(t, &state, "ndhcps", dhcpAckLine(ip, dhcpTestMACA), at)

	if payload := leasePayload(t, event); payload.Hostname != nil || payload.Action != "add" {
		t.Fatalf("cleaned lease payload = %#v; want add without hostname", payload)
	}
}

func TestDHCPLeaseStateMapsStayBounded(t *testing.T) {
	at := time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC)
	state := newDHCPLogState()

	for index := 1; index <= maxDHCPStateEntries+32; index++ {
		ip := fmt.Sprintf("10.0.0.%d", index)
		mac := fmt.Sprintf("02:00:00:00:%02x:%02x", index>>8, index&255)

		processDHCPLine(t, &state, "ndhcps", dhcpRequestLine("SELECTING", ip, mac, "phone"), at)
	}

	if len(state.requests) > maxDHCPStateEntries {
		t.Fatalf("request state has %d entries; cap is %d", len(state.requests), maxDHCPStateEntries)
	}

	state = newDHCPLogState()

	for index := 1; index <= maxDHCPStateEntries+32; index++ {
		ip := fmt.Sprintf("10.1.%d.%d", index>>8, index&255)
		mac := fmt.Sprintf("02:00:00:01:%02x:%02x", index>>8, index&255)

		processDHCPLine(t, &state, "ndhcps", dhcpRequestLine("SELECTING", ip, mac, "phone"), at)
		processDHCPLine(t, &state, "ndhcps", dhcpAckLine(ip, mac), at)
	}

	if len(state.activeByMAC) > maxDHCPStateEntries || len(state.activeByIP) > maxDHCPStateEntries ||
		len(state.recentACKs) > maxDHCPStateEntries {
		t.Fatalf(
			"lease state sizes: active MAC %d, active IP %d, ACK %d; cap is %d",
			len(state.activeByMAC),
			len(state.activeByIP),
			len(state.recentACKs),
			maxDHCPStateEntries,
		)
	}

	state = newDHCPLogState()

	for index := 1; index <= maxDHCPStateEntries+32; index++ {
		ip := fmt.Sprintf("10.2.%d.%d", index>>8, index&255)
		mac := fmt.Sprintf("02:00:00:02:%02x:%02x", index>>8, index&255)

		processDHCPLine(t, &state, "ndhcps", dhcpReleaseLine(ip, mac), at)
	}

	if len(state.recentRelease) > maxDHCPStateEntries {
		t.Fatalf("release state has %d entries; cap is %d", len(state.recentRelease), maxDHCPStateEntries)
	}
}

type logStateHarness struct {
	parser *LogParser
	at     time.Time
	nextID int
}

func newLogStateHarness(t *testing.T) *logStateHarness {
	t.Helper()

	harness := &logStateHarness{
		parser: NewLogParser(fixedNormalizer(), time.UTC, nil, eventsTestLogger()),
		at:     time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC),
		nextID: 1,
	}

	if events, err := harness.parser.Parse(map[string]RawLogRecord{
		"1": {Ident: "ndm", Message: RawLogMessage{Message: "quiet baseline"}},
	}, harness.at); err != nil || len(events) != 0 {
		t.Fatalf("seed log = %#v, %v; want no events", events, err)
	}

	return harness
}

func (h *logStateHarness) read(t *testing.T, after time.Duration, lines ...[2]string) []Event {
	t.Helper()

	h.at = h.at.Add(after)
	records := make(map[string]RawLogRecord, len(lines))

	for _, line := range lines {
		h.nextID++
		records[strconv.Itoa(h.nextID)] = RawLogRecord{
			Ident:   line[0],
			Message: RawLogMessage{Message: line[1]},
		}
	}

	events, err := h.parser.Parse(records, h.at)
	if err != nil {
		t.Fatalf("parse log read: %v", err)
	}

	return events
}

func TestLogParserCollapsesInternetCheckerTransitionsWithinEachRead(t *testing.T) {
	harness := newLogStateHarness(t)
	initial := harness.read(t, time.Second, [2]string{"ndm", "Network::InternetChecker: Internet access detected."})

	if len(initial) != 1 || initial[0].Topic != contractEvents.TopicWanInternetRestored {
		t.Fatalf("initial detection = %#v; want one restore", initial)
	}

	finalLoss := harness.read(t, time.Second,
		[2]string{"ndm", "Network::InternetChecker: Internet access lost (status: 0x0000)."},
		[2]string{"ndm", "Network::InternetChecker: Internet access detected."},
		[2]string{"ndm", "Network::InternetChecker: Internet access lost (status: 0x0000)."},
	)

	if len(finalLoss) != 1 || finalLoss[0].Topic != contractEvents.TopicWanInternetLost {
		t.Fatalf("up, lost, detected, lost read = %#v; want one loss", finalLoss)
	}
}

func TestLogParserPreservesPublishedLossTimeAcrossCanceledRead(t *testing.T) {
	harness := newLogStateHarness(t)

	if events := harness.read(t, time.Second,
		[2]string{"ndm", "Network::InternetChecker: Internet access lost (status: 0x0000)."},
	); len(events) != 1 || events[0].Topic != contractEvents.TopicWanInternetLost {
		t.Fatalf("initial loss = %#v; want one loss", events)
	}

	if events := harness.read(t, 60*time.Second,
		[2]string{"ndm", "Network::InternetChecker: Internet access detected."},
		[2]string{"ndm", "Network::InternetChecker: Internet access lost (status: 0x0000)."},
	); len(events) != 0 {
		t.Fatalf("canceled read = %#v; want no events", events)
	}

	restored := harness.read(t, 60*time.Second, [2]string{"ndm", "Network::InternetChecker: Internet access detected."})

	if len(restored) != 1 || restored[0].Topic != contractEvents.TopicWanInternetRestored {
		t.Fatalf("restore = %#v; want one restore", restored)
	}

	var payload contractEvents.WanInternetRestoredPayload

	if err := json.Unmarshal(restored[0].Payload, &payload); err != nil || payload.DownMs == nil || *payload.DownMs != 120_000 {
		t.Fatalf("restore payload = %#v, error %v; want 120000 ms", payload, err)
	}
}

func TestLogParserResetsInternetStateWhenTheLogRestarts(t *testing.T) {
	parser := NewLogParser(fixedNormalizer(), time.UTC, nil, eventsTestLogger())
	base := time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC)
	seed := map[string]RawLogRecord{
		"10": {Ident: "ndm", Message: RawLogMessage{Message: "quiet baseline"}},
	}

	if events, err := parser.Parse(seed, base); err != nil || len(events) != 0 {
		t.Fatalf("seed = %#v, %v; want no events", events, err)
	}

	lost, err := parser.Parse(map[string]RawLogRecord{
		"11": {Ident: "ndm", Message: RawLogMessage{Message: "Network::InternetChecker: Internet access lost (status: 0x0000)."}},
	}, base.Add(time.Second))
	if err != nil || len(lost) != 1 || lost[0].Topic != contractEvents.TopicWanInternetLost {
		t.Fatalf("loss before restart = %#v, %v", lost, err)
	}

	restarted, err := parser.Parse(map[string]RawLogRecord{
		"1": {Ident: "ndm", Message: RawLogMessage{Message: "Network::InternetChecker: Internet access detected."}},
	}, base.Add(4*time.Second))
	if err != nil || len(restarted) != 1 || restarted[0].Topic != contractEvents.TopicWanInternetRestored {
		t.Fatalf("first state after restart = %#v, %v; want one restore", restarted, err)
	}

	var payload contractEvents.WanInternetRestoredPayload

	if err := json.Unmarshal(restarted[0].Payload, &payload); err != nil || payload.DownMs != nil {
		t.Fatalf("restart restore payload = %#v, error %v; want no down_ms", payload, err)
	}
}

func TestExtenderLogParserDoesNotEmitRouterDHCPOrInternetEvents(t *testing.T) {
	parser := NewLogParser(fixedNormalizer(), time.UTC, ExtenderLogExtractors(), eventsTestLogger())
	base := time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC)

	if _, err := parser.Parse(map[string]RawLogRecord{
		"1": {Ident: "ndm", Message: RawLogMessage{Message: "quiet baseline"}},
	}, base); err != nil {
		t.Fatal(err)
	}

	events, err := parser.Parse(map[string]RawLogRecord{
		"2": {Ident: "ndhcps", Message: RawLogMessage{Message: dhcpRequestLine("SELECTING", "192.0.2.10", dhcpTestMACA, "phone")}},
		"3": {Ident: "ndhcps", Message: RawLogMessage{Message: dhcpAckLine("192.0.2.10", dhcpTestMACA)}},
		"4": {Ident: "ndm", Message: RawLogMessage{Message: "Network::InternetChecker: Internet access lost (status: 0x0000)."}},
	}, base.Add(time.Second))
	if err != nil || len(events) != 0 {
		t.Fatalf("extender router-event lines = %#v, %v; want no events", events, err)
	}
}
