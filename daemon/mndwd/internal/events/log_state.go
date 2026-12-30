package events

import (
	"regexp"
	"strings"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

type dhcpRequest struct {
	phase    string
	hostname *string
	seenAt   time.Time
}

type dhcpLease struct {
	ip       string
	hostname *string
	seenAt   time.Time
}

type dhcpLeaseKey struct {
	ip  string
	mac string
}

type dhcpLogState struct {
	requests      map[dhcpLeaseKey]dhcpRequest
	activeByMAC   map[string]dhcpLease
	activeByIP    map[string]string
	recentACKs    map[dhcpLeaseKey]time.Time
	recentRelease map[dhcpLeaseKey]time.Time
}

const (
	dhcpDuplicateWindow = 5 * time.Second
	dhcpRequestMaxAge   = 60 * time.Second
	maxDHCPStateEntries = 1024
)

var (
	dhcpRequestPattern = regexp.MustCompile(
		`^DHCPREQUEST received \(STATE_([A-Z_-]+)\) for ([0-9.]+) from ([0-9A-Fa-f:]{17})(?: hostname "(.*)")?\.$`,
	)
	dhcpAckPattern         = regexp.MustCompile(`^sending ACK of ([0-9.]+) to ([0-9A-Fa-f:]{17})\.$`)
	dhcpReleasePattern     = regexp.MustCompile(`^DHCPRELEASE received for ([0-9.]+) from ([0-9A-Fa-f:]{17})\.$`)
	internetCheckerPattern = regexp.MustCompile(
		`^Network::InternetChecker: Internet access (lost|detected)(?: \(status: 0x[0-9A-Fa-f]+\))?\.$`,
	)
)

func newDHCPLogState() dhcpLogState {
	return dhcpLogState{
		requests:      make(map[dhcpLeaseKey]dhcpRequest),
		activeByMAC:   make(map[string]dhcpLease),
		activeByIP:    make(map[string]string),
		recentACKs:    make(map[dhcpLeaseKey]time.Time),
		recentRelease: make(map[dhcpLeaseKey]time.Time),
	}
}

func (s *dhcpLogState) process(record ParsedLogRecord, observedAt time.Time) (*ExtractedEvent, bool) {
	if !strings.EqualFold(record.Ident, "ndhcps") {
		return nil, false
	}

	s.prune(observedAt)

	if match := dhcpRequestPattern.FindStringSubmatch(record.Message); match != nil {
		key := newDHCPLeaseKey(match[2], match[3])

		if match[1] == "SELECTING" || match[1] == "INIT" {
			if s.recentlySeen(s.recentACKs, key, observedAt) {
				return nil, true
			}
		}

		var hostname *string

		if match[4] != "" {
			cleaned := CleanName(match[4], 128)

			if cleaned != "" {
				hostname = &cleaned
			}
		}

		s.requests[key] = dhcpRequest{phase: match[1], hostname: hostname, seenAt: observedAt}

		s.trimRequests()

		return nil, true
	}

	if match := dhcpAckPattern.FindStringSubmatch(record.Message); match != nil {
		key := newDHCPLeaseKey(match[1], match[2])
		request, requested := s.requests[key]

		delete(s.requests, key)

		if !requested {
			return nil, true
		}

		if request.phase != "SELECTING" && request.phase != "INIT" {
			var hostname = request.hostname

			if lease, ok := s.activeByMAC[key.mac]; ok && lease.ip == key.ip && hostname == nil {
				hostname = lease.hostname
			}

			s.rememberLease(key, hostname, observedAt)

			s.recentACKs[key] = observedAt

			s.trimTimes(s.recentACKs)

			return nil, true
		}

		s.rememberLease(key, request.hostname, observedAt)

		s.recentACKs[key] = observedAt

		s.trimTimes(s.recentACKs)

		return &ExtractedEvent{
			Topic: contractEvents.TopicNetDhcpLease,
			Payload: contractEvents.NetDhcpLeasePayload{
				IP:       match[1],
				MAC:      strings.ToLower(match[2]),
				Hostname: request.hostname,
				Action:   "add",
			},
		}, true
	}

	if match := dhcpReleasePattern.FindStringSubmatch(record.Message); match != nil {
		key := newDHCPLeaseKey(match[1], match[2])

		if s.recentlySeen(s.recentRelease, key, observedAt) {
			return nil, true
		}

		lease, active := s.activeByMAC[key.mac]
		var hostname *string

		if active && lease.ip == key.ip {
			hostname = lease.hostname

			s.removeLease(key.mac)
		}

		s.recentRelease[key] = observedAt

		s.trimTimes(s.recentRelease)

		return &ExtractedEvent{
			Topic: contractEvents.TopicNetDhcpLease,
			Payload: contractEvents.NetDhcpLeasePayload{
				IP:       match[1],
				MAC:      strings.ToLower(match[2]),
				Hostname: hostname,
				Action:   "remove",
			},
		}, true
	}

	return nil, false
}

func newDHCPLeaseKey(ip, mac string) dhcpLeaseKey {
	return dhcpLeaseKey{ip: ip, mac: strings.ToLower(mac)}
}

func (s *dhcpLogState) rememberLease(key dhcpLeaseKey, hostname *string, seenAt time.Time) {
	if current, ok := s.activeByMAC[key.mac]; ok {
		if current.ip == key.ip && hostname == nil {
			hostname = current.hostname
		}

		if current.ip != key.ip {
			delete(s.activeByIP, current.ip)
		}
	}

	if previousMAC, ok := s.activeByIP[key.ip]; ok && previousMAC != key.mac {
		s.removeLease(previousMAC)
	}

	if _, exists := s.activeByMAC[key.mac]; !exists && len(s.activeByMAC) >= maxDHCPStateEntries {
		s.evictOldestLease()
	}

	s.activeByMAC[key.mac] = dhcpLease{ip: key.ip, hostname: hostname, seenAt: seenAt}
	s.activeByIP[key.ip] = key.mac

	delete(s.recentRelease, key)
}

func (s *dhcpLogState) removeLease(mac string) {
	if lease, ok := s.activeByMAC[mac]; ok {
		delete(s.activeByMAC, mac)

		if s.activeByIP[lease.ip] == mac {
			delete(s.activeByIP, lease.ip)
		}
	}
}

func (s *dhcpLogState) evictOldestLease() {
	var oldestMAC string
	var oldestAt time.Time
	first := true

	for mac, lease := range s.activeByMAC {
		if first || lease.seenAt.Before(oldestAt) {
			oldestMAC = mac
			oldestAt = lease.seenAt
			first = false
		}
	}

	if !first {
		s.removeLease(oldestMAC)
	}
}

func (s *dhcpLogState) prune(now time.Time) {
	for key, request := range s.requests {
		if now.Sub(request.seenAt) > dhcpRequestMaxAge {
			delete(s.requests, key)
		}
	}

	for key, seenAt := range s.recentACKs {
		if now.Sub(seenAt) > dhcpDuplicateWindow {
			delete(s.recentACKs, key)
		}
	}

	for key, seenAt := range s.recentRelease {
		if now.Sub(seenAt) > dhcpDuplicateWindow {
			delete(s.recentRelease, key)
		}
	}
}

func (s *dhcpLogState) recentlySeen(entries map[dhcpLeaseKey]time.Time, key dhcpLeaseKey, now time.Time) bool {
	seenAt, ok := entries[key]

	return ok && now.Sub(seenAt) <= dhcpDuplicateWindow
}

func (s *dhcpLogState) trimRequests() {
	for len(s.requests) > maxDHCPStateEntries {
		var oldestKey dhcpLeaseKey
		var oldestAt time.Time
		first := true

		for key, request := range s.requests {
			if first || request.seenAt.Before(oldestAt) {
				oldestKey = key
				oldestAt = request.seenAt
				first = false
			}
		}

		delete(s.requests, oldestKey)
	}
}

func (s *dhcpLogState) trimTimes(entries map[dhcpLeaseKey]time.Time) {
	for len(entries) > maxDHCPStateEntries {
		var oldestKey dhcpLeaseKey
		var oldestAt time.Time
		first := true

		for key, seenAt := range entries {
			if first || seenAt.Before(oldestAt) {
				oldestKey = key
				oldestAt = seenAt
				first = false
			}
		}

		delete(entries, oldestKey)
	}
}

type internetState uint8

const (
	internetUnknown internetState = iota
	internetUp
	internetDown
)

type internetLogState struct {
	state          internetState
	downObservedAt time.Time
}

func (s *internetLogState) reset() {
	s.state = internetUnknown
	s.downObservedAt = time.Time{}
}

func parseInternetCheckerLine(record ParsedLogRecord) (bool, bool) {
	if !strings.EqualFold(record.Ident, "ndm") {
		return false, false
	}

	match := internetCheckerPattern.FindStringSubmatch(record.Message)

	if match == nil {
		return false, false
	}

	return true, match[1] == "detected"
}

func (s *internetLogState) transition(up bool, observedAt time.Time) internetState {
	previous := s.state
	next := internetDown

	if up {
		next = internetUp
	}

	if previous == next {
		return next
	}

	s.state = next

	if !up {
		s.downObservedAt = observedAt
	} else if previous != internetDown {
		s.downObservedAt = time.Time{}
	}

	return next
}

func (s *internetLogState) eventForRead(
	initial internetState,
	initialDownAt time.Time,
	sawLost bool,
	sawRestored bool,
	observedAt time.Time,
) *ExtractedEvent {
	if initial != internetUnknown && initial == s.state {
		s.downObservedAt = initialDownAt

		return nil
	}

	if initial == internetUnknown && sawLost && sawRestored && s.state == internetUp {
		s.downObservedAt = time.Time{}

		return nil
	}

	if s.state == internetDown {
		if initial != internetDown {
			s.downObservedAt = observedAt
		}

		return &ExtractedEvent{Topic: contractEvents.TopicWanInternetLost, Payload: contractEvents.WanInternetLostPayload{}}
	}

	if s.state != internetUp {
		return nil
	}

	payload := contractEvents.WanInternetRestoredPayload{}

	if initial == internetDown && !initialDownAt.IsZero() {
		if duration := observedAt.Sub(initialDownAt); duration >= 0 {
			millis := duration.Milliseconds()
			payload.DownMs = &millis
		}
	}

	s.downObservedAt = time.Time{}

	return &ExtractedEvent{Topic: contractEvents.TopicWanInternetRestored, Payload: payload}
}
