// Package parenthistory records controller-reported extender parent changes and
// keeps bounded summaries for the MWS page history route.
package parenthistory

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	Retention         = 30 * 24 * time.Hour
	MaxEventsPerNode  = 100
	MaxEventsTotal    = 1000
	MaxParentsPerNode = 8
	MaxSamples        = 60
	pollInterval      = time.Minute
	// sampleSpacing is the least time between two link samples of one parent. The controller may be read more often
	// than once a minute (after a change of the mesh); the medians still describe the last 60 and 10 minutes.
	sampleSpacing   = pollInterval
	ValidClockAfter = 1767225600 // 2026-01-01T00:00:00Z
)

type Event struct {
	T    int64  `json:"t"`
	MAC  string `json:"mac"`
	Kind string `json:"kind"`
	From string `json:"from,omitempty"`
	To   string `json:"to,omitempty"`
	Link Link   `json:"link,omitempty"`
	Late bool   `json:"late,omitempty"`
}

type Link struct {
	Type   string   `json:"type,omitempty"`
	RSSI   *float64 `json:"rssi,omitempty"`
	TXRate *float64 `json:"txrate,omitempty"`
	Cost   *float64 `json:"cost,omitempty"`
	Speed  *float64 `json:"speed,omitempty"`
}

// Reboot is a reboot that mndw itself sent to an extender. It is a list of its own and not an Event kind: an older
// page rejects the whole history when it meets an event kind it does not know, and an older backend passes unknown
// kinds on to it.
type Reboot struct {
	T    int64  `json:"t"`
	MAC  string `json:"mac"`
	Late bool   `json:"late,omitempty"`
}

type Parent struct {
	MAC          string   `json:"mac"`
	Minutes      float64  `json:"minutes"`
	RSSIMedian   *float64 `json:"rssiMedian,omitempty"`
	TXRateMedian *float64 `json:"txrateMedian,omitempty"`
	LastUsedAt   int64    `json:"lastUsedAt"`
}

type Recent struct {
	RSSIMedian   *float64 `json:"rssiMedian,omitempty"`
	TXRateMedian *float64 `json:"txrateMedian,omitempty"`
	Samples      int      `json:"samples"`
}

type Node struct {
	Parent   string   `json:"parent"`
	LinkType string   `json:"linkType,omitempty"`
	Since    int64    `json:"since"`
	Recent   Recent   `json:"recent"`
	Parents  []Parent `json:"parents"`
}

type Response struct {
	State   string          `json:"state"`
	Since   *int64          `json:"since"`
	Events  []Event         `json:"events"`
	Reboots []Reboot        `json:"reboots"`
	Nodes   map[string]Node `json:"nodes"`
}

// Document is the complete on-disk contract. It contains only MACs and
// measurements; names and credentials are intentionally not represented.
type Document struct {
	Version int                 `json:"version"`
	Since   int64               `json:"since"`
	Events  []Event             `json:"events"`
	Reboots []Reboot            `json:"reboots,omitempty"`
	Links   map[string][]Parent `json:"links"`
}

type member struct {
	MAC       string
	Online    bool
	Parent    string
	Uptime    float64
	HasUptime bool
	Link      Link
}

type nodeState struct {
	member   member
	seenAt   time.Time
	parentAt int64
	present  bool
	windows  map[string][]sample
}

type sample struct {
	at     time.Time
	rssi   *float64
	txrate *float64
}

// History combines in-memory recording with the optional persistent file.
// New returns an empty in-memory recorder. Open loads the plugin data file.
type History struct {
	mu                sync.RWMutex
	doc               Document
	states            map[string]nodeState
	state             string
	lastPollAt        time.Time
	lastFlushAt       time.Time
	dirtySince        time.Time
	dirty             bool
	hasPendingMetrics bool
	hasSuccessfulPoll bool
	store             *Store
}

func New() *History {
	return &History{
		doc:    emptyDocument(),
		states: make(map[string]nodeState),
		state:  "starting",
	}
}

func Open(dataDir string) (*History, error) {
	history := New()

	if dataDir == "" {
		return history, nil
	}

	store := NewStore(dataDir)

	if err := store.CleanTemporaryFiles(); err != nil {
		return history, err
	}

	doc, err := store.Load()
	if err != nil && !errors.Is(err, ErrCorrupt) {
		return history, err
	}

	if err == nil && doc.Version != 0 {
		history.doc = doc

		if info, statErr := os.Stat(store.Path()); statErr == nil {
			history.lastFlushAt = info.ModTime()
		}
	}

	history.store = store
	now := time.Now().UTC()

	if clockValid(now) && history.prune(now) {
		history.markDirty(now)
	}

	return history, err
}

func emptyDocument() Document {
	return Document{Version: 1, Events: []Event{}, Links: map[string][]Parent{}}
}

// Observe parses and records one controller show mws member response.
func (h *History) Observe(raw []byte, now time.Time) error {
	members, err := parseMembers(raw)
	if err != nil {
		return err
	}

	h.mu.Lock()

	defer h.mu.Unlock()

	validNow := clockValid(now)

	if validNow {
		h.stampLateEvents(now.Unix())

		if h.doc.Since == 0 {
			h.doc.Since = now.Unix()
		}
	}

	current := make(map[string]member, len(members))

	for _, currentMember := range members {
		if currentMember.MAC == "" {
			continue
		}

		current[currentMember.MAC] = currentMember
	}

	var elapsed time.Duration

	if validNow && !h.lastPollAt.IsZero() {
		gap := now.Sub(h.lastPollAt)

		if gap > 0 && gap <= 2*pollInterval {
			elapsed = gap
		}
	}

	previousMACs := make([]string, 0, len(h.states))

	for mac := range h.states {
		previousMACs = append(previousMACs, mac)
	}

	sort.Strings(previousMACs)

	for _, mac := range previousMACs {
		previous := h.states[mac]

		if !previous.present {
			continue
		}

		if _, ok := current[mac]; ok {
			continue
		}

		if previous.member.Online && previous.member.Parent != "" {
			h.addEvent(now, Event{MAC: mac, Kind: "offline", From: previous.member.Parent, Link: previous.member.Link})
		}

		previous.member.Online = false
		previous.member.Parent = ""
		previous.present = false
		h.states[mac] = previous
	}

	currentMACs := make([]string, 0, len(current))

	for mac := range current {
		currentMACs = append(currentMACs, mac)
	}

	sort.Strings(currentMACs)

	for _, mac := range currentMACs {
		currentMember := current[mac]
		previous, known := h.states[mac]

		// A node that has just come back is listed online for a while without a parent. That says nothing yet: its
		// last state stays, so the "offline" and the "online" events (or the change of parent) are not lost.
		if known && currentMember.Online && currentMember.Parent == "" {
			continue
		}

		parentAt := int64(0)

		if validNow && currentMember.Online && currentMember.Parent != "" {
			unchanged := known && previous.member.Online && previous.member.Parent == currentMember.Parent
			parentAt = connectedAt(currentMember, known && !unchanged, now)
		}

		reconnected := known && previous.present && isReconnect(previous.member, currentMember)

		// A reconnect to the same parent is a new connection: the uptime of the link says when it began. Any other
		// read on the same parent keeps the time it has, so that it does not move by the rounding of the uptime.
		if validNow && !reconnected && known && previous.member.Parent == currentMember.Parent && previous.member.Online && currentMember.Online && previous.parentAt != 0 {
			parentAt = previous.parentAt
		}

		if known && previous.present {
			switch {
			case previous.member.Online && !currentMember.Online:
				if previous.member.Parent != "" {
					h.addEvent(now, Event{MAC: mac, Kind: "offline", From: previous.member.Parent, Link: previous.member.Link})
				}
			case !previous.member.Online && currentMember.Online:
				if currentMember.Parent != "" {
					h.addEvent(now, Event{MAC: mac, Kind: "online", To: currentMember.Parent, Link: currentMember.Link})
				}
			case previous.member.Online && currentMember.Online && previous.member.Parent != currentMember.Parent && previous.member.Parent != "" && currentMember.Parent != "":
				h.addEvent(now, Event{MAC: mac, Kind: "parent", From: previous.member.Parent, To: currentMember.Parent, Link: currentMember.Link})
			case reconnected:
				h.addEvent(now, Event{MAC: mac, Kind: "reconnect", From: previous.member.Parent, To: currentMember.Parent, Link: currentMember.Link})
			}
		} else if known && !previous.present && currentMember.Online && currentMember.Parent != "" {
			h.addEvent(now, Event{MAC: mac, Kind: "online", To: currentMember.Parent, Link: currentMember.Link})
		}

		if currentMember.Online && currentMember.Parent != "" && known && previous.present && previous.member.Online && previous.member.Parent == currentMember.Parent {
			h.addUsedMinutes(mac, currentMember.Parent, elapsed)
		}

		windows := previous.windows

		if windows == nil {
			windows = make(map[string][]sample)
		}

		if currentMember.Online && currentMember.Parent != "" {
			value := sample{at: now, rssi: currentMember.Link.RSSI, txrate: currentMember.Link.TXRate}
			windows[currentMember.Parent] = appendSample(windows[currentMember.Parent], value)
			lastUsedAt := int64(0)

			if validNow {
				lastUsedAt = now.Unix()
			}

			h.touchParent(mac, currentMember.Parent, lastUsedAt)

			if value.rssi != nil || value.txrate != nil {
				h.setParentMedian(mac, currentMember.Parent, windows[currentMember.Parent])
			}
		}

		seenAt := time.Time{}

		if validNow {
			seenAt = now
		}

		h.states[mac] = nodeState{member: currentMember, seenAt: seenAt, parentAt: parentAt, present: true, windows: windows}

		h.trimWindows(mac)
	}

	if validNow {
		h.lastPollAt = now
	} else {
		h.lastPollAt = time.Time{}
	}

	h.hasSuccessfulPoll = true
	h.state = "ok"

	if validNow && h.prune(now) {
		h.markDirty(now)
	}

	return nil
}

// isReconnect tells that the member dropped and came back to the same parent between two reads, with no offline read
// between them: the uptime of the link is shorter than it was, by more than the ten seconds the reads may differ.
func isReconnect(previous member, current member) bool {
	return previous.Online && current.Online &&
		current.Parent != "" && previous.Parent == current.Parent &&
		previous.HasUptime && current.HasUptime &&
		current.Uptime+10 < previous.Uptime
}

// connectedAt is when the member's present connection began, in Unix seconds, or 0 when that is not known. The device
// tells it by the uptime of the link. Without one, only a change that this history saw itself has a time: a member
// seen for the first time, or still on the same parent, may have been connected for days.
func connectedAt(member member, changeSeen bool, now time.Time) int64 {
	if member.HasUptime && member.Uptime >= 0 {
		return now.Unix() - int64(member.Uptime)
	}

	if changeSeen {
		return now.Unix()
	}

	return 0
}

func (h *History) PollFailed(unavailable bool) {
	h.mu.Lock()

	defer h.mu.Unlock()

	if h.state == "unavailable" {
		return
	}

	if unavailable && h.hasSuccessfulPoll {
		h.state = "unavailable"
	} else if !h.hasSuccessfulPoll {
		h.state = "starting"
	}
}

// SetUnavailable marks history unavailable when polling cannot be started.
func (h *History) SetUnavailable() {
	h.mu.Lock()

	defer h.mu.Unlock()

	h.state = "unavailable"
}

func (h *History) Snapshot() Response {
	h.mu.RLock()

	defer h.mu.RUnlock()

	events := make([]Event, 0, len(h.doc.Events))

	for _, event := range h.doc.Events {
		if event.T != 0 {
			events = append(events, event)
		}
	}

	reboots := make([]Reboot, 0, len(h.doc.Reboots))

	for _, reboot := range h.doc.Reboots {
		if reboot.T != 0 {
			reboots = append(reboots, reboot)
		}
	}

	response := Response{State: h.state, Events: events, Reboots: reboots, Nodes: make(map[string]Node)}

	if h.doc.Since != 0 {
		since := h.doc.Since
		response.Since = &since
	}

	for mac, state := range h.states {
		if !state.present {
			continue
		}

		node := Node{
			Parent: state.member.Parent, LinkType: state.member.Link.Type, Since: state.parentAt,
			Recent: h.recent(mac, state.member.Parent), Parents: append([]Parent{}, h.doc.Links[mac]...),
		}

		sort.Slice(node.Parents, func(left, right int) bool {
			if node.Parents[left].LastUsedAt == node.Parents[right].LastUsedAt {
				return node.Parents[left].MAC < node.Parents[right].MAC
			}

			return node.Parents[left].LastUsedAt > node.Parents[right].LastUsedAt
		})

		response.Nodes[mac] = node
	}

	return response
}

func (h *History) FlushIfDue(now time.Time) (bool, error) {
	h.mu.Lock()

	defer h.mu.Unlock()

	if !h.dirty || h.store == nil || now.Unix() < ValidClockAfter {
		return false, nil
	}

	if h.lastFlushAt.IsZero() {
		if h.dirtySince.IsZero() {
			h.dirtySince = now

			return false, nil
		}

		if now.Sub(h.dirtySince) < 5*time.Minute {
			return false, nil
		}
	}

	if !h.lastFlushAt.IsZero() && now.Sub(h.lastFlushAt) < 5*time.Minute {
		return false, nil
	}

	if err := h.flushLocked(now); err != nil {
		return false, err
	}

	return true, nil
}

func (h *History) Flush(now time.Time) error {
	h.mu.Lock()

	defer h.mu.Unlock()

	if (!h.dirty && !h.hasPendingMetrics) || h.store == nil || now.Unix() < ValidClockAfter {
		return nil
	}

	return h.flushLocked(now)
}

func (h *History) flushLocked(now time.Time) error {
	h.prune(now)

	saved, err := h.store.Save(h.doc)
	if err != nil {
		return err
	}

	h.doc = saved
	h.dirty = false
	h.hasPendingMetrics = false
	h.lastFlushAt = now
	h.dirtySince = time.Time{}

	return nil
}

func (h *History) stampLateEvents(now int64) {
	changed := false

	for index := range h.doc.Events {
		if h.doc.Events[index].T == 0 {
			h.doc.Events[index].T = now
			h.doc.Events[index].Late = true
			changed = true
		}
	}

	for index := range h.doc.Reboots {
		if h.doc.Reboots[index].T == 0 {
			h.doc.Reboots[index].T = now
			h.doc.Reboots[index].Late = true
			changed = true
		}
	}

	if changed {
		h.markDirty(time.Unix(now, 0))
	}
}

func (h *History) addEvent(now time.Time, event Event) {
	if now.Unix() < ValidClockAfter {
		event.T = 0
	} else {
		event.T = now.Unix()
	}

	event.Link = cleanLink(event.Link)
	h.doc.Events = append(h.doc.Events, event)

	h.markDirty(now)
}

// RecordReboot notes a reboot that mndw sent to the extender with this MAC. It is recorded whether or not the
// extender was seen offline: the history is the only place that tells who started it.
func (h *History) RecordReboot(mac string, now time.Time) {
	if !validMAC(mac) {
		return
	}

	h.mu.Lock()

	defer h.mu.Unlock()

	reboot := Reboot{T: now.Unix(), MAC: strings.ToLower(mac)}

	if !clockValid(now) {
		reboot.T = 0
	}

	h.doc.Reboots = append(h.doc.Reboots, reboot)

	h.markDirty(now)
}

func (h *History) addUsedMinutes(mac, parent string, elapsed time.Duration) {
	if parent == "" || elapsed <= 0 {
		return
	}

	parents := h.doc.Links[mac]

	for index := range parents {
		if parents[index].MAC == parent {
			parents[index].Minutes += elapsed.Minutes()
			h.doc.Links[mac] = parents
			h.hasPendingMetrics = true

			return
		}
	}
}

func (h *History) touchParent(mac, parent string, at int64) {
	if !validMAC(parent) {
		return
	}

	parents := h.doc.Links[mac]

	for index := range parents {
		if parents[index].MAC == parent {
			if at > 0 {
				if parents[index].LastUsedAt != at {
					h.hasPendingMetrics = true
				}

				parents[index].LastUsedAt = at
			}

			h.doc.Links[mac] = parents

			return
		}
	}

	parents = append(parents, Parent{MAC: parent, LastUsedAt: at})

	if len(parents) > MaxParentsPerNode {
		oldestIndex := -1
		oldestAt := int64(1<<63 - 1)

		for index, candidate := range parents {
			if candidate.MAC == parent {
				continue
			}

			if candidate.LastUsedAt < oldestAt {
				oldestIndex = index
				oldestAt = candidate.LastUsedAt
			}
		}

		if oldestIndex >= 0 {
			parents = append(parents[:oldestIndex], parents[oldestIndex+1:]...)
		}
	}

	sort.SliceStable(parents, func(left, right int) bool { return parents[left].LastUsedAt > parents[right].LastUsedAt })

	h.doc.Links[mac] = parents

	h.markDirty(time.Unix(at, 0))
}

func (h *History) trimWindows(mac string) {
	keep := make(map[string]bool)

	for _, parent := range h.doc.Links[mac] {
		keep[parent.MAC] = true
	}

	state := h.states[mac]

	for parent := range state.windows {
		if !keep[parent] {
			delete(state.windows, parent)
		}
	}

	h.states[mac] = state
}

func (h *History) setParentMedian(mac, parent string, window []sample) {
	parents := h.doc.Links[mac]

	for index := range parents {
		if parents[index].MAC != parent {
			continue
		}

		rssiMedian := medianSamples(window, func(item sample) *float64 { return item.rssi })
		txrateMedian := medianSamples(window, func(item sample) *float64 { return item.txrate })

		if !sameNumber(parents[index].RSSIMedian, rssiMedian) || !sameNumber(parents[index].TXRateMedian, txrateMedian) {
			h.hasPendingMetrics = true
		}

		parents[index].RSSIMedian = rssiMedian
		parents[index].TXRateMedian = txrateMedian
		h.doc.Links[mac] = parents

		return
	}
}

func sameNumber(left, right *float64) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}

	return *left == *right
}

func (h *History) recent(mac, parent string) Recent {
	state := h.states[mac]
	window := state.windows[parent]

	if len(window) > 10 {
		window = window[len(window)-10:]
	}

	return Recent{
		RSSIMedian:   medianSamples(window, func(item sample) *float64 { return item.rssi }),
		TXRateMedian: medianSamples(window, func(item sample) *float64 { return item.txrate }),
		Samples:      len(window),
	}
}

func (h *History) prune(now time.Time) bool {
	changed := false
	cutoff := now.Add(-Retention).Unix()
	kept := h.doc.Events[:0]

	for _, event := range h.doc.Events {
		if event.T == 0 || event.T >= cutoff {
			kept = append(kept, event)
		}
	}

	if len(kept) != len(h.doc.Events) {
		changed = true
	}

	h.doc.Events = kept

	for mac, parents := range h.doc.Links {
		keptParents := parents[:0]

		for _, parent := range parents {
			if parent.LastUsedAt == 0 || parent.LastUsedAt >= cutoff {
				keptParents = append(keptParents, parent)
			}
		}

		if len(keptParents) != len(parents) {
			changed = true
		}

		if len(keptParents) > MaxParentsPerNode {
			sort.SliceStable(keptParents, func(left, right int) bool { return keptParents[left].LastUsedAt > keptParents[right].LastUsedAt })

			keptParents = keptParents[:MaxParentsPerNode]
			changed = true
		}

		if len(keptParents) == 0 {
			delete(h.doc.Links, mac)
		} else {
			h.doc.Links[mac] = keptParents
		}

		h.trimWindows(mac)
	}

	for mac, state := range h.states {
		if !state.present && now.Sub(state.seenAt) > Retention {
			delete(h.states, mac)
		}
	}

	sort.SliceStable(h.doc.Events, func(left, right int) bool { return h.doc.Events[left].T < h.doc.Events[right].T })

	counts := make(map[string]int)
	keptEvents := make([]Event, 0, len(h.doc.Events))

	for index := len(h.doc.Events) - 1; index >= 0; index-- {
		event := h.doc.Events[index]

		if counts[event.MAC] < MaxEventsPerNode {
			keptEvents = append(keptEvents, event)
			counts[event.MAC]++
		}
	}

	if len(keptEvents) != len(h.doc.Events) {
		changed = true
	}

	for left, right := 0, len(keptEvents)-1; left < right; left, right = left+1, right-1 {
		keptEvents[left], keptEvents[right] = keptEvents[right], keptEvents[left]
	}

	h.doc.Events = keptEvents

	if len(h.doc.Events) > MaxEventsTotal {
		h.doc.Events = append([]Event{}, h.doc.Events[len(h.doc.Events)-MaxEventsTotal:]...)
		changed = true
	}

	if h.pruneReboots(cutoff) {
		changed = true
	}

	return changed
}

// pruneReboots applies to the reboot list the same three limits as to the events: the retention, the count per node
// and the count in all.
func (h *History) pruneReboots(cutoff int64) bool {
	if len(h.doc.Reboots) == 0 {
		return false
	}

	sort.SliceStable(h.doc.Reboots, func(left, right int) bool { return h.doc.Reboots[left].T < h.doc.Reboots[right].T })

	counts := make(map[string]int)
	kept := make([]Reboot, 0, len(h.doc.Reboots))

	for index := len(h.doc.Reboots) - 1; index >= 0; index-- {
		reboot := h.doc.Reboots[index]

		if reboot.T != 0 && reboot.T < cutoff {
			continue
		}

		if counts[reboot.MAC] >= MaxEventsPerNode || len(kept) >= MaxEventsTotal {
			continue
		}

		kept = append(kept, reboot)
		counts[reboot.MAC]++
	}

	changed := len(kept) != len(h.doc.Reboots)

	for left, right := 0, len(kept)-1; left < right; left, right = left+1, right-1 {
		kept[left], kept[right] = kept[right], kept[left]
	}

	if len(kept) == 0 {
		kept = nil
	}

	h.doc.Reboots = kept

	return changed
}

func (h *History) markDirty(now time.Time) {
	h.dirty = true

	if h.dirtySince.IsZero() && !now.IsZero() && now.Unix() != 0 {
		h.dirtySince = now
	}
}

func clockValid(now time.Time) bool {
	return now.Unix() >= ValidClockAfter
}

func parseMembers(raw []byte) ([]member, error) {
	trimmed := bytes.TrimSpace(raw)

	if len(trimmed) > 0 && trimmed[0] == '{' {
		var envelope map[string]json.RawMessage

		if err := json.Unmarshal(trimmed, &envelope); err != nil {
			return nil, fmt.Errorf("decode mws member envelope: %w", err)
		}

		if nested, ok := envelope["show"]; ok {
			var show map[string]json.RawMessage

			if err := json.Unmarshal(nested, &show); err != nil {
				return nil, fmt.Errorf("decode mws member show result: %w", err)
			}

			if nested, ok = show["mws"]; ok {
				var mws map[string]json.RawMessage

				if err := json.Unmarshal(nested, &mws); err != nil {
					return nil, fmt.Errorf("decode mws member result: %w", err)
				}

				if nested, ok = mws["member"]; ok {
					raw = nested
				}
			}
		} else if nested, ok := envelope["member"]; ok {
			raw = nested
		}
	}

	var values []json.RawMessage

	if err := json.Unmarshal(raw, &values); err != nil {
		return nil, fmt.Errorf("decode mws member list: %w", err)
	}

	result := make([]member, 0, len(values))

	for index, value := range values {
		var fields map[string]json.RawMessage

		if err := json.Unmarshal(value, &fields); err != nil {
			return nil, fmt.Errorf("decode mws member %d: %w", index, err)
		}

		var mac string

		if err := json.Unmarshal(fields["mac"], &mac); err != nil || !validMAC(mac) {
			continue
		}

		parsed := member{MAC: strings.ToLower(mac)}

		if rawBackhaul, ok := fields["backhaul"]; ok && string(rawBackhaul) != "null" {
			var backhaul map[string]json.RawMessage

			if err := json.Unmarshal(rawBackhaul, &backhaul); err != nil {
				return nil, fmt.Errorf("decode mws backhaul for %s: %w", parsed.MAC, err)
			}

			parsed.Online = true
			parsed.Parent = parentMAC(stringValue(backhaul["bridge"]))
			parsed.Link = parseLink(backhaul)
			parsed.Uptime, parsed.HasUptime = number(backhaul["uptime"])
		}

		result = append(result, parsed)
	}

	return result, nil
}

func parentMAC(bridge string) string {
	if bridge == "" {
		return ""
	}

	parent := stripPriority(bridge)

	if !validMAC(parent) {
		return ""
	}

	return parent
}

func stripPriority(value string) string {
	if len(value) > 5 && value[4] == '.' {
		return strings.ToLower(value[5:])
	}

	return strings.ToLower(value)
}

func parseLink(fields map[string]json.RawMessage) Link {
	link := Link{}

	if _, ok := fields["ap"]; ok {
		link.Type = "wireless"
	} else if _, ok := fields["rssi"]; ok {
		link.Type = "wireless"
	} else if _, ok := fields["port-label"]; ok {
		link.Type = "wired"
	} else if _, ok := fields["speed"]; ok {
		link.Type = "wired"
	}

	link.RSSI = optionalNumber(fields["rssi"])
	link.TXRate = optionalNumber(fields["txrate"])
	link.Cost = optionalNumber(fields["cost"])
	link.Speed = optionalNumber(fields["speed"])

	return cleanLink(link)
}

func cleanLink(link Link) Link {
	return Link{Type: link.Type, RSSI: copyNumber(link.RSSI), TXRate: copyNumber(link.TXRate), Cost: copyNumber(link.Cost), Speed: copyNumber(link.Speed)}
}

func copyNumber(value *float64) *float64 {
	if value == nil {
		return nil
	}

	copy := *value

	return &copy
}

func optionalNumber(raw json.RawMessage) *float64 {
	value, ok := number(raw)

	if !ok {
		return nil
	}

	return &value
}

func number(raw json.RawMessage) (float64, bool) {
	if len(raw) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return 0, false
	}

	var value float64

	if err := json.Unmarshal(raw, &value); err == nil {
		return value, true
	}

	var text string

	if err := json.Unmarshal(raw, &text); err != nil {
		return 0, false
	}

	value, err := strconv.ParseFloat(text, 64)

	return value, err == nil
}

func stringValue(raw json.RawMessage) string {
	var value string
	_ = json.Unmarshal(raw, &value)

	return value
}

func validMAC(value string) bool {
	if len(value) != 17 {
		return false
	}

	for index, char := range value {
		if index%3 == 2 {
			if char != ':' {
				return false
			}

			continue
		}

		if (char < '0' || char > '9') && (char < 'a' || char > 'f') && (char < 'A' || char > 'F') {
			return false
		}
	}

	return true
}

func appendSample(values []sample, value sample) []sample {
	if value.rssi == nil && value.txrate == nil {
		return values
	}

	if last := len(values) - 1; last >= 0 {
		// A read that comes soon after the previous sample adds nothing; a clock that went back adds a sample.
		if gap := value.at.Sub(values[last].at); gap >= 0 && gap < sampleSpacing {
			return values
		}
	}

	values = append(values, value)

	if len(values) > MaxSamples {
		values = append([]sample{}, values[len(values)-MaxSamples:]...)
	}

	return values
}

func medianSamples(values []sample, pick func(sample) *float64) *float64 {
	numbers := make([]float64, 0, len(values))

	for _, value := range values {
		if selected := pick(value); selected != nil {
			numbers = append(numbers, *selected)
		}
	}

	if len(numbers) == 0 {
		return nil
	}

	sort.Float64s(numbers)

	middle := len(numbers) / 2
	median := numbers[middle]

	if len(numbers)%2 == 0 {
		median = (numbers[middle-1] + numbers[middle]) / 2
	}

	return &median
}
