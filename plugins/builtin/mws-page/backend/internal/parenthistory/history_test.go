package parenthistory

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	nodeA = "02:7d:4a:91:c3:21"
	nodeB = "02:7d:4a:91:c3:32"
	root  = "02:7d:4a:91:c3:10"
)

func fixture(t *testing.T, name string) []byte {
	t.Helper()

	data, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}

	return data
}

func observe(t *testing.T, history *History, name string, at time.Time) {
	t.Helper()

	if err := history.Observe(fixture(t, name), at); err != nil {
		t.Fatalf("Observe(%s): %v", name, err)
	}
}

func TestSequenceRecordsParentOfflineOnlineReconnectAndLinkTypes(t *testing.T) {
	history := New()
	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	observe(t, history, "show-mws-member-base.json", start)

	snapshot := history.Snapshot()

	if snapshot.State != "ok" || snapshot.Nodes[nodeA].Parent != root || snapshot.Nodes[nodeA].LinkType != "wireless" {
		t.Fatalf("first snapshot = %#v", snapshot)
	}

	if snapshot.Nodes[nodeB].Parent != nodeA || snapshot.Nodes[nodeB].LinkType != "wired" {
		t.Fatalf("wired node = %#v", snapshot.Nodes[nodeB])
	}

	if got := snapshot.Nodes[nodeA].Recent.RSSIMedian; got == nil || *got != -35 {
		t.Fatalf("RSSI median = %v, want -35", got)
	}

	observe(t, history, "show-mws-member-parent-b.json", start.Add(time.Minute))
	observe(t, history, "show-mws-member-offline.json", start.Add(2*time.Minute))
	observe(t, history, "show-mws-member-base.json", start.Add(3*time.Minute))
	observe(t, history, "show-mws-member-reconnected.json", start.Add(4*time.Minute))

	events := history.Snapshot().Events
	gotKinds := make([]string, len(events))

	for index, event := range events {
		gotKinds[index] = event.Kind
	}

	wantKinds := []string{"parent", "offline", "online", "reconnect", "reconnect"}

	if strings.Join(gotKinds, ",") != strings.Join(wantKinds, ",") {
		t.Fatalf("event kinds = %v, want %v", gotKinds, wantKinds)
	}

	if events[0].From != root || events[0].To != nodeB || events[1].From != nodeB || events[2].To != root {
		t.Fatalf("event parents = %#v", events[:3])
	}
}

func TestSequenceTurnsDisappearingMemberOffline(t *testing.T) {
	history := New()
	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	observe(t, history, "show-mws-member-base.json", start)
	observe(t, history, "show-mws-member-disappeared.json", start.Add(time.Minute))

	snapshot := history.Snapshot()

	if _, exists := snapshot.Nodes[nodeA]; exists {
		t.Fatalf("disappeared node remains in current nodes: %#v", snapshot.Nodes[nodeA])
	}

	if len(snapshot.Events) != 1 || snapshot.Events[0].Kind != "offline" || snapshot.Events[0].MAC != nodeA {
		t.Fatalf("events = %#v, want one offline event for disappeared member", snapshot.Events)
	}
}

// After a power cycle the controller lists the extender online for a while with an empty bridge, so without a parent.
const memberWithoutParent = `[
  {"mac": "02:7d:4a:91:c3:21", "backhaul": {"bridge": "", "root": "", "ap": "WifiMaster1/Backhaul0"}},
  {"mac": "02:7d:4a:91:c3:32", "backhaul": {"bridge": "e000.02:7d:4a:91:c3:21", "root": "8000.02:7d:4a:91:c3:10", "port-label": "0", "speed": "1000", "uptime": "1000"}}
]`

func eventKinds(history *History) string {
	kinds := []string{}

	for _, event := range history.Snapshot().Events {
		if event.MAC == nodeA {
			kinds = append(kinds, event.Kind)
		}
	}

	return strings.Join(kinds, ",")
}

func TestMemberListedWithoutParentKeepsItsLastStateUntilItHasOne(t *testing.T) {
	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	t.Run("a return is recorded as online", func(t *testing.T) {
		history := New()

		observe(t, history, "show-mws-member-base.json", start)
		observe(t, history, "show-mws-member-offline.json", start.Add(time.Minute))

		if err := history.Observe([]byte(memberWithoutParent), start.Add(2*time.Minute)); err != nil {
			t.Fatal(err)
		}

		observe(t, history, "show-mws-member-base.json", start.Add(3*time.Minute))

		if got := eventKinds(history); got != "offline,online" {
			t.Fatalf("event kinds = %q, want offline,online", got)
		}
	})

	t.Run("a return after the member left the list is recorded as online", func(t *testing.T) {
		history := New()
		withoutA := `[{"mac":"` + nodeB + `","backhaul":{"bridge":"8000.` + root + `","root":"8000.` + root + `"}}]`

		observe(t, history, "show-mws-member-base.json", start)

		for step, read := range []string{withoutA, memberWithoutParent} {
			if err := history.Observe([]byte(read), start.Add(time.Duration(step+1)*time.Minute)); err != nil {
				t.Fatal(err)
			}
		}

		observe(t, history, "show-mws-member-base.json", start.Add(3*time.Minute))

		if got := eventKinds(history); got != "offline,online" {
			t.Fatalf("event kinds = %q, want offline,online", got)
		}
	})

	t.Run("a change of parent is recorded", func(t *testing.T) {
		history := New()

		observe(t, history, "show-mws-member-base.json", start)

		if err := history.Observe([]byte(memberWithoutParent), start.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}

		observe(t, history, "show-mws-member-parent-b.json", start.Add(2*time.Minute))

		if got := eventKinds(history); got != "parent" {
			t.Fatalf("event kinds = %q, want parent", got)
		}
	})
}

func TestConnectedSinceComesFromTheLinkUptimeOrFromAChangeThisHistorySaw(t *testing.T) {
	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	withoutUptime := func(bridge string) []byte {
		return []byte(`[{"mac": "` + nodeA + `", "backhaul": {"bridge": "` + bridge + `", "root": "8000.` + root + `", "ap": "WifiMaster1/Backhaul0"}}]`)
	}

	t.Run("the uptime of the link gives the start", func(t *testing.T) {
		history := New()

		observe(t, history, "show-mws-member-base.json", start)

		if got, want := history.Snapshot().Nodes[nodeA].Since, start.Unix()-300; got != want {
			t.Fatalf("since = %d, want %d", got, want)
		}
	})

	t.Run("a member first seen without an uptime has no start", func(t *testing.T) {
		history := New()

		if err := history.Observe(withoutUptime("8000."+root), start); err != nil {
			t.Fatal(err)
		}

		if err := history.Observe(withoutUptime("8000."+root), start.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}

		if got := history.Snapshot().Nodes[nodeA].Since; got != 0 {
			t.Fatalf("since = %d, want 0 (not known)", got)
		}
	})

	t.Run("a change seen without an uptime starts now", func(t *testing.T) {
		history := New()

		if err := history.Observe(withoutUptime("8000."+root), start); err != nil {
			t.Fatal(err)
		}

		if err := history.Observe(withoutUptime("e000."+nodeB), start.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}

		if got, want := history.Snapshot().Nodes[nodeA].Since, start.Add(time.Minute).Unix(); got != want {
			t.Fatalf("since = %d, want %d", got, want)
		}
	})
}

func TestInvalidClockHoldsEventsAndMarksThemLateAfterClockRecovers(t *testing.T) {
	history, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	invalid := time.Date(2025, 12, 30, 12, 0, 0, 0, time.UTC)

	observe(t, history, "show-mws-member-base.json", invalid)
	observe(t, history, "show-mws-member-offline.json", invalid.Add(time.Minute))

	if len(history.doc.Events) != 1 || history.doc.Events[0].T != 0 {
		t.Fatalf("stored invalid clock event = %#v", history.doc.Events)
	}

	if got := history.Snapshot(); len(got.Events) != 0 || got.Nodes[nodeA].Since != 0 || got.Nodes[nodeA].Parents[0].LastUsedAt != 0 {
		t.Fatalf("snapshot leaked invalid wall time: %#v", got)
	}

	if _, err := os.Stat(filepath.Join(filepath.Dir(history.store.Path()), "parent-history.json")); !os.IsNotExist(err) {
		t.Fatalf("history persisted with invalid clock: stat error = %v", err)
	}

	valid := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	observe(t, history, "show-mws-member-base.json", valid)

	recoveredEvents := history.Snapshot().Events

	if len(recoveredEvents) != 3 || recoveredEvents[1].Kind != "online" || recoveredEvents[2].Kind != "reconnect" {
		t.Fatalf("events after clock recovery = %#v, want late offline, online, and uptime reconnect", recoveredEvents)
	}

	event := recoveredEvents[0]

	if event.T != valid.Unix() || !event.Late {
		t.Fatalf("recovered event = %#v, want late event stamped at %d", event, valid.Unix())
	}

	if err := history.Flush(valid); err != nil {
		t.Fatalf("Flush after clock recovery: %v", err)
	}
}

func TestReloadThenObserveUsesLoadedParentSummary(t *testing.T) {
	dir := t.TempDir()
	history, openErr := Open(dir)

	if openErr != nil {
		t.Fatal(openErr)
	}

	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	observe(t, history, "show-mws-member-base.json", start)

	if err := history.Flush(start.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}

	reloaded, reloadErr := Open(dir)

	if reloadErr != nil {
		t.Fatal(reloadErr)
	}

	observe(t, reloaded, "show-mws-member-base.json", start.Add(2*time.Minute))

	if got := reloaded.Snapshot().Nodes[nodeA].Recent.Samples; got != 1 {
		t.Fatalf("samples after reload and observe = %d, want 1", got)
	}
}

func TestOneSamplePerPollAndWindowCap(t *testing.T) {
	history := New()
	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	data := fixture(t, "show-mws-member-base.json")

	for poll := 0; poll < MaxSamples+5; poll++ {
		if err := history.Observe(data, start.Add(time.Duration(poll)*time.Minute)); err != nil {
			t.Fatal(err)
		}

		if poll == 4 {
			if got := history.Snapshot().Nodes[nodeA].Recent.Samples; got != 5 {
				t.Fatalf("samples after five polls = %d, want 5", got)
			}
		}
	}

	if got := len(history.states[nodeA].windows[root]); got != MaxSamples {
		t.Fatalf("sample window = %d, want %d", got, MaxSamples)
	}

	if got := history.Snapshot().Nodes[nodeA].Recent.Samples; got != 10 {
		t.Fatalf("recent samples = %d, want 10", got)
	}
}

func TestClockJumpsAndLongPollGapsDoNotAddUsedMinutes(t *testing.T) {
	history := New()
	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	data := fixture(t, "show-mws-member-base.json")

	for _, at := range []time.Time{start, start.Add(3 * time.Hour), start.Add(3*time.Hour + time.Minute), start.Add(-time.Hour), start.Add(-time.Hour + time.Minute)} {
		if err := history.Observe(data, at); err != nil {
			t.Fatal(err)
		}
	}

	if got := rootParentFor(history.doc.Links[nodeA]).Minutes; got != 2 {
		t.Fatalf("used minutes after gaps and clock jumps = %v, want 2 regular minutes", got)
	}
}

func TestInvalidClockDoesNotExposeCurrentWallTimes(t *testing.T) {
	history := New()
	valid := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	invalid := time.Date(2025, 12, 23, 12, 0, 0, 0, time.UTC)
	data := fixture(t, "show-mws-member-base.json")

	if err := history.Observe(data, valid); err != nil {
		t.Fatal(err)
	}

	if err := history.Observe(data, invalid); err != nil {
		t.Fatal(err)
	}

	if got := history.Snapshot().Nodes[nodeA].Since; got != 0 {
		t.Fatalf("parent since after invalid clock = %d, want 0", got)
	}

	if got := rootParentFor(history.doc.Links[nodeA]).LastUsedAt; got != valid.Unix() {
		t.Fatalf("parent last used after invalid clock = %d, want previous valid time %d", got, valid.Unix())
	}
}

func TestLongParentStintRefreshesLastUsedWithoutDueWrites(t *testing.T) {
	dir := t.TempDir()
	history, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}

	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	base := fixture(t, "show-mws-member-base.json")

	observe(t, history, "show-mws-member-base.json", start)

	if wrote, err := history.FlushIfDue(start.Add(5 * time.Minute)); err != nil || !wrote {
		t.Fatalf("initial summary write = %v, %v; want write", wrote, err)
	}

	writes := 0
	lastPoll := start

	for hour := 1; hour <= 31*24; hour++ {
		lastPoll = start.Add(time.Duration(hour) * time.Hour)

		if err := history.Observe(base, lastPoll); err != nil {
			t.Fatal(err)
		}

		if wrote, err := history.FlushIfDue(lastPoll); err != nil {
			t.Fatal(err)
		} else if wrote {
			writes++
		}
	}

	if writes != 0 {
		t.Fatalf("steady 31-day stint writes = %d, want 0 after initial summary write", writes)
	}

	rootSummary := rootParentFor(history.doc.Links[nodeA])

	if rootSummary.MAC == "" || rootSummary.LastUsedAt != lastPoll.Unix() {
		t.Fatalf("31-day root summary = %#v; want retained through poll %d", rootSummary, lastPoll.Unix())
	}

	if got := len(history.states[nodeA].windows[root]); got != MaxSamples {
		t.Fatalf("31-day sample window = %d, want %d", got, MaxSamples)
	}

	nextHour := lastPoll.Add(time.Hour)

	observe(t, history, "show-mws-member-base.json", nextHour)

	if wrote, err := history.FlushIfDue(nextHour); err != nil || wrote {
		t.Fatalf("next-hour write = %v, %v; want no write", wrote, err)
	}

	parentSwitch := nextHour.Add(time.Minute)

	observe(t, history, "show-mws-member-parent-b.json", parentSwitch)

	lastPoll = parentSwitch.Add(time.Minute)

	observe(t, history, "show-mws-member-base.json", lastPoll)

	node := history.Snapshot().Nodes[nodeA]

	if len(node.Parents) < 2 || node.Parents[0].MAC != root {
		t.Fatalf("current parent order = %#v; want %s first", node.Parents, root)
	}

	if got := rootParentFor(node.Parents).LastUsedAt; got != lastPoll.Unix() {
		t.Fatalf("current parent lastUsedAt = %d, want last poll %d", got, lastPoll.Unix())
	}
}

func TestInvalidClockParentSummaryDoesNotSetDirtySince(t *testing.T) {
	history, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	invalid := time.Date(2025, 12, 23, 12, 0, 0, 0, time.UTC)

	observe(t, history, "show-mws-member-base.json", invalid)

	if !history.dirtySince.IsZero() {
		t.Fatalf("dirtySince = %s after zero timestamp, want unset", history.dirtySince)
	}
}

func TestPollFailureKeepsUnavailableState(t *testing.T) {
	history := New()

	history.SetUnavailable()
	history.PollFailed(true)

	if got := history.Snapshot().State; got != "unavailable" {
		t.Fatalf("state after unavailable poll failure = %q, want unavailable", got)
	}

	history.PollFailed(false)

	if got := history.Snapshot().State; got != "unavailable" {
		t.Fatalf("state after other poll failure = %q, want unavailable", got)
	}
}

func rootParentFor(parents []Parent) Parent {
	for _, parent := range parents {
		if parent.MAC == root {
			return parent
		}
	}

	return Parent{}
}

func TestHistoryStorageRoundTripModeAndAllowedKeys(t *testing.T) {
	dir := t.TempDir()
	history, openErr := Open(dir)

	if openErr != nil {
		t.Fatal(openErr)
	}

	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	observe(t, history, "show-mws-member-base.json", start)
	observe(t, history, "show-mws-member-parent-b.json", start.Add(time.Minute))

	if err := history.Flush(start.Add(2 * time.Minute)); err != nil {
		t.Fatalf("Flush: %v", err)
	}

	path := filepath.Join(dir, "parent-history.json")
	info, statErr := os.Stat(path)

	if statErr != nil {
		t.Fatal(statErr)
	}

	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o, want 600", info.Mode().Perm())
	}

	data, readErr := os.ReadFile(path)

	if readErr != nil {
		t.Fatal(readErr)
	}

	for _, forbidden := range []string{"psk", "secret", "license", "fqdn", "known-host", "Mesh Extender"} {
		if strings.Contains(string(data), forbidden) {
			t.Fatalf("persisted file contains forbidden text %q", forbidden)
		}
	}

	allowed := map[string]bool{
		"version": true, "since": true, "events": true, "links": true, "t": true, "mac": true,
		"kind": true, "from": true, "to": true, "link": true, "late": true, "type": true,
		"rssi": true, "txrate": true, "cost": true, "speed": true, "minutes": true,
		"rssiMedian": true, "txrateMedian": true, "lastUsedAt": true,
	}
	var checkKeys func(any)
	checkKeys = func(value any) {
		switch typed := value.(type) {
		case map[string]any:
			for key, child := range typed {
				if !allowed[key] && !validMAC(key) {
					t.Errorf("unexpected persisted key %q", key)
				}

				checkKeys(child)
			}
		case []any:
			for _, child := range typed {
				checkKeys(child)
			}
		}
	}
	var decoded any

	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}

	checkKeys(decoded)

	reopened, reopenErr := Open(dir)

	if reopenErr != nil {
		t.Fatalf("Open round-trip: %v", reopenErr)
	}

	if got := reopened.Snapshot().Events; len(got) != 1 || got[0].Kind != "parent" {
		t.Fatalf("restored events = %#v", got)
	}
}

func TestCorruptAndUnknownVersionFilesAreQuarantined(t *testing.T) {
	for _, contents := range []string{"not json", `{"version":2,"since":0,"events":[],"links":{}}`} {
		dir := t.TempDir()
		path := filepath.Join(dir, "parent-history.json")

		if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}

		_, err := Open(dir)
		if !errors.Is(err, ErrCorrupt) {
			t.Fatalf("Open error = %v, want ErrCorrupt", err)
		}

		if _, err := os.Stat(path + ".bad"); err != nil {
			t.Fatalf("quarantine file missing: %v", err)
		}

		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("original corrupt file still exists: %v", err)
		}
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "parent-history.json")

	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}

	if _, err := Open(dir); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("Open unreadable history error = %v, want ErrCorrupt", err)
	}

	if info, err := os.Stat(path + ".bad"); err != nil || !info.IsDir() {
		t.Fatalf("unreadable history quarantine = %v, %v; want directory", info, err)
	}
}

func TestRetentionAndPerNodeTotalAndParentLimits(t *testing.T) {
	history := New()
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	document := emptyDocument()

	for index := 0; index < 130; index++ {
		document.Events = append(document.Events, Event{T: now.Add(-time.Duration(index) * time.Minute).Unix(), MAC: nodeA, Kind: "parent"})
	}

	otherNodes := []string{
		"02:7d:4a:91:c3:40", "02:7d:4a:91:c3:41", "02:7d:4a:91:c3:42", "02:7d:4a:91:c3:43",
		"02:7d:4a:91:c3:44", "02:7d:4a:91:c3:45", "02:7d:4a:91:c3:46", "02:7d:4a:91:c3:47",
		"02:7d:4a:91:c3:48", "02:7d:4a:91:c3:49", "02:7d:4a:91:c3:4a",
	}

	for nodeIndex, mac := range otherNodes {
		for index := 0; index < 100; index++ {
			document.Events = append(document.Events, Event{T: now.Add(-time.Duration(nodeIndex*100+index) * time.Second).Unix(), MAC: mac, Kind: "online"})
		}
	}

	document.Events = append(document.Events, Event{T: now.Add(-31 * 24 * time.Hour).Unix(), MAC: nodeB, Kind: "offline"})
	history.doc = document

	history.prune(now)

	counts := map[string]int{}

	for _, event := range history.doc.Events {
		counts[event.MAC]++

		if event.T < now.Add(-Retention).Unix() {
			t.Fatalf("expired event retained: %#v", event)
		}
	}

	if len(history.doc.Events) != MaxEventsTotal {
		t.Fatalf("counts = %#v, total = %d", counts, len(history.doc.Events))
	}

	for mac, count := range counts {
		if count > MaxEventsPerNode {
			t.Fatalf("node %s has %d events, cap %d", mac, count, MaxEventsPerNode)
		}
	}

	perNode := New()
	perNode.doc = emptyDocument()

	for index := 0; index < 130; index++ {
		perNode.doc.Events = append(perNode.doc.Events, Event{T: now.Add(-time.Duration(index) * time.Minute).Unix(), MAC: nodeA, Kind: "parent"})
	}

	perNode.prune(now)

	if got := len(perNode.doc.Events); got != MaxEventsPerNode {
		t.Fatalf("per-node event count = %d, want %d", got, MaxEventsPerNode)
	}

	for index := 0; index < 10; index++ {
		history.touchParent(nodeA, "02:7d:4a:91:c3:4"+string(rune('0'+index)), now.Add(time.Duration(index)*time.Minute).Unix())
	}

	if got := len(history.doc.Links[nodeA]); got != MaxParentsPerNode {
		t.Fatalf("parent count = %d, want %d", got, MaxParentsPerNode)
	}

	if got := len(history.states[nodeA].windows); got > MaxParentsPerNode {
		t.Fatalf("sample windows = %d, parent cap = %d", got, MaxParentsPerNode)
	}
}

func TestStoreSizeLimitPrunesOldestEvents(t *testing.T) {
	store := NewStore(t.TempDir())
	document := emptyDocument()

	for index := 0; index < 1500; index++ {
		document.Events = append(document.Events, Event{T: int64(index + ValidClockAfter), MAC: nodeA, Kind: "parent", From: strings.Repeat("a", 100), To: strings.Repeat("b", 100)})
	}

	saved, err := store.Save(document)
	if err != nil {
		t.Fatal(err)
	}

	size, err := store.Size()
	if err != nil {
		t.Fatal(err)
	}

	if size > maxFileSize || len(saved.Events) >= len(document.Events) {
		t.Fatalf("size = %d, events = %d, input events = %d", size, len(saved.Events), len(document.Events))
	}

	if saved.Events[0].T <= document.Events[0].T {
		t.Fatalf("size prune did not remove oldest events: first = %d", saved.Events[0].T)
	}
}

func TestStoreSizeLimitPrunesOldestParentSummariesWhenEventsAreEmpty(t *testing.T) {
	store := NewStore(t.TempDir())
	document := emptyDocument()

	for nodeIndex := 0; nodeIndex < 300; nodeIndex++ {
		nodeMAC := fmt.Sprintf("02:00:00:00:%02x:%02x", nodeIndex/256, nodeIndex%256)
		parents := make([]Parent, 0, MaxParentsPerNode)

		for parentIndex := 0; parentIndex < MaxParentsPerNode; parentIndex++ {
			parents = append(parents, Parent{
				MAC: fmt.Sprintf("03:00:00:00:%02x:%02x", parentIndex, nodeIndex%256), Minutes: 180,
				RSSIMedian: numberPointer(-45.5), TXRateMedian: numberPointer(1200), LastUsedAt: int64(nodeIndex + parentIndex),
			})
		}

		document.Links[nodeMAC] = parents
	}

	saved, err := store.Save(document)
	if err != nil {
		t.Fatal(err)
	}

	size, err := store.Size()
	if err != nil {
		t.Fatal(err)
	}

	parentCount := 0

	for _, parents := range saved.Links {
		parentCount += len(parents)

		if len(parents) > MaxParentsPerNode {
			t.Fatalf("node parent count = %d, cap = %d", len(parents), MaxParentsPerNode)
		}
	}

	if size > maxFileSize || parentCount >= 300*MaxParentsPerNode {
		t.Fatalf("size = %d, parent count = %d; wanted bounded file with pruned summaries", size, parentCount)
	}
}

func TestStoreDropsEventsBeforeParentSummariesAtSizeLimit(t *testing.T) {
	store := NewStore(t.TempDir())
	document := emptyDocument()

	for nodeIndex := 0; nodeIndex < 260; nodeIndex++ {
		nodeMAC := fmt.Sprintf("02:00:00:%02x:%02x:%02x", nodeIndex>>16&0xff, nodeIndex>>8&0xff, nodeIndex&0xff)
		parents := make([]Parent, 0, MaxParentsPerNode)

		for parentIndex := 0; parentIndex < MaxParentsPerNode; parentIndex++ {
			parents = append(parents, Parent{
				MAC: fmt.Sprintf("03:00:00:%02x:%02x:%02x", parentIndex, nodeIndex>>8&0xff, nodeIndex&0xff), Minutes: 180,
				RSSIMedian: numberPointer(-45.5), TXRateMedian: numberPointer(1200), LastUsedAt: int64(nodeIndex + parentIndex),
			})
		}

		document.Links[nodeMAC] = parents
	}

	for index := 0; index < 20; index++ {
		document.Events = append(document.Events, Event{
			T: int64(ValidClockAfter + index), MAC: nodeA, Kind: "parent",
			From: strings.Repeat("a", 100), To: strings.Repeat("b", 100),
		})
	}

	saved, err := store.Save(document)
	if err != nil {
		t.Fatal(err)
	}

	if len(saved.Events) != 0 {
		t.Fatalf("events retained before link fallback = %d, want all events dropped", len(saved.Events))
	}

	parentCount := 0

	for _, parents := range saved.Links {
		parentCount += len(parents)
	}

	if parentCount >= 260*MaxParentsPerNode {
		t.Fatalf("parent summaries = %d, want link fallback to prune summaries", parentCount)
	}
}

func numberPointer(value float64) *float64 {
	return &value
}

func TestWritesAreCoalescedAndStopFlushesDirtyData(t *testing.T) {
	dir := t.TempDir()
	history, openErr := Open(dir)

	if openErr != nil {
		t.Fatal(openErr)
	}

	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	observe(t, history, "show-mws-member-base.json", start)

	for _, elapsed := range []time.Duration{0, 4*time.Minute + 59*time.Second} {
		wrote, err := history.FlushIfDue(start.Add(elapsed))
		if err != nil || wrote {
			t.Fatalf("FlushIfDue at %s = %v, %v; want no write", elapsed, wrote, err)
		}
	}

	if _, err := os.Stat(filepath.Join(dir, "parent-history.json")); !os.IsNotExist(err) {
		t.Fatalf("file exists before 5 minutes: %v", err)
	}

	if wrote, err := history.FlushIfDue(start.Add(5 * time.Minute)); err != nil || !wrote {
		t.Fatalf("first FlushIfDue = %v, %v; want write", wrote, err)
	}

	if wrote, err := history.FlushIfDue(start.Add(6 * time.Minute)); err != nil || wrote {
		t.Fatalf("unchanged FlushIfDue = %v, %v; want no write", wrote, err)
	}

	observe(t, history, "show-mws-member-parent-b.json", start.Add(6*time.Minute))

	if err := history.Flush(start.Add(7 * time.Minute)); err != nil {
		t.Fatalf("stop flush: %v", err)
	}

	reopened, reopenErr := Open(dir)

	if reopenErr != nil {
		t.Fatal(reopenErr)
	}

	if events := reopened.Snapshot().Events; len(events) != 1 || events[0].Kind != "parent" {
		t.Fatalf("stop-flushed events = %#v", events)
	}
}

func TestOneHourFixtureWriteBudget(t *testing.T) {
	dir := t.TempDir()
	history, openErr := Open(dir)

	if openErr != nil {
		t.Fatal(openErr)
	}

	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	data := fixture(t, "show-mws-member-base.json")
	writes := 0
	totalBytes := int64(0)
	maxBytes := int64(0)

	for minute := 0; minute <= 60; minute++ {
		if err := history.Observe(data, start.Add(time.Duration(minute)*time.Minute)); err != nil {
			t.Fatal(err)
		}

		if minute > 0 {
			if wrote, err := history.FlushIfDue(start.Add(time.Duration(minute) * time.Minute)); err != nil {
				t.Fatal(err)
			} else if wrote {
				writes++
				info, err := os.Stat(filepath.Join(dir, "parent-history.json"))
				if err != nil {
					t.Fatal(err)
				}

				totalBytes += info.Size()

				if info.Size() > maxBytes {
					maxBytes = info.Size()
				}
			}
		}
	}

	entries, readErr := os.ReadDir(dir)

	if readErr != nil {
		t.Fatal(readErr)
	}

	if len(entries) != 1 {
		t.Fatalf("data dir entries = %d, want one history file", len(entries))
	}

	info, infoErr := entries[0].Info()

	if infoErr != nil {
		t.Fatal(infoErr)
	}

	if info.Size() > maxFileSize {
		t.Fatalf("fixture file size = %d, cap = %d", info.Size(), maxFileSize)
	}

	if writes != 1 || info.Size() == 0 {
		t.Fatalf("fixture writes = %d, final bytes = %d; want 1 write and nonempty file", writes, info.Size())
	}

	t.Logf("fixture writes/hour=%d total bytes/hour=%d max write bytes=%d final bytes=%d", writes, totalBytes, maxBytes, info.Size())
}

func TestSteadyPollingMakesNoFlashWriteForMoreThanFiveMinutes(t *testing.T) {
	dir := t.TempDir()
	history, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}

	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	data := fixture(t, "show-mws-member-base.json")

	for minute := 0; minute <= 12; minute++ {
		if err := history.Observe(data, start.Add(time.Duration(minute)*time.Minute)); err != nil {
			t.Fatal(err)
		}

		if minute == 5 {
			if wrote, err := history.FlushIfDue(start.Add(5 * time.Minute)); err != nil || !wrote {
				t.Fatalf("initial flush = %v, %v; want write for new parent summaries", wrote, err)
			}
		} else if minute > 5 {
			if wrote, err := history.FlushIfDue(start.Add(time.Duration(minute) * time.Minute)); err != nil || wrote {
				t.Fatalf("steady flush at minute %d = %v, %v; want no write", minute, wrote, err)
			}
		}
	}
}

func TestMetricUpdatesRideNextEventWriteAndStopFlush(t *testing.T) {
	dir := t.TempDir()
	history, openErr := Open(dir)

	if openErr != nil {
		t.Fatal(openErr)
	}

	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	base := fixture(t, "show-mws-member-base.json")
	changedMetrics := []byte(strings.ReplaceAll(string(base), `"rssi": -35`, `"rssi": -25`))

	for minute := 0; minute <= 5; minute++ {
		if err := history.Observe(base, start.Add(time.Duration(minute)*time.Minute)); err != nil {
			t.Fatal(err)
		}
	}

	if wrote, err := history.FlushIfDue(start.Add(5 * time.Minute)); err != nil || !wrote {
		t.Fatalf("initial write = %v, %v; want write", wrote, err)
	}

	for minute := 6; minute <= 11; minute++ {
		if err := history.Observe(changedMetrics, start.Add(time.Duration(minute)*time.Minute)); err != nil {
			t.Fatal(err)
		}

		if wrote, err := history.FlushIfDue(start.Add(time.Duration(minute) * time.Minute)); err != nil || wrote {
			t.Fatalf("metric-only write at minute %d = %v, %v; want no write", minute, wrote, err)
		}
	}

	if err := history.Observe(fixture(t, "show-mws-member-parent-b.json"), start.Add(12*time.Minute)); err != nil {
		t.Fatal(err)
	}

	if wrote, err := history.FlushIfDue(start.Add(12 * time.Minute)); err != nil || !wrote {
		t.Fatalf("event write = %v, %v; want write", wrote, err)
	}

	reopened, reopenErr := Open(dir)

	if reopenErr != nil {
		t.Fatal(reopenErr)
	}

	rootSummary := rootParentFor(reopened.doc.Links[nodeA])

	if rootSummary.Minutes != 11 || rootSummary.RSSIMedian == nil || *rootSummary.RSSIMedian != -30 {
		t.Fatalf("event-flushed root summary = %#v; want 11 minutes and median -30", rootSummary)
	}

	stopDir := t.TempDir()
	stopHistory, stopOpenErr := Open(stopDir)

	if stopOpenErr != nil {
		t.Fatal(stopOpenErr)
	}

	if err := stopHistory.Observe(base, start); err != nil {
		t.Fatal(err)
	}

	if err := stopHistory.Flush(start.Add(5 * time.Minute)); err != nil {
		t.Fatal(err)
	}

	if err := stopHistory.Observe(changedMetrics, start.Add(6*time.Minute)); err != nil {
		t.Fatal(err)
	}

	if err := stopHistory.Flush(start.Add(6 * time.Minute)); err != nil {
		t.Fatal(err)
	}

	stopReloaded, stopReloadErr := Open(stopDir)

	if stopReloadErr != nil {
		t.Fatal(stopReloadErr)
	}

	stopSummary := rootParentFor(stopReloaded.doc.Links[nodeA])

	if stopSummary.RSSIMedian == nil || *stopSummary.RSSIMedian != -30 {
		t.Fatalf("stop-flushed summary = %#v; want median -30", stopSummary)
	}
}

func TestEmptyPollDoesNotScheduleAFlashWrite(t *testing.T) {
	history, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	when := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	if err := history.Observe([]byte("[]"), when); err != nil {
		t.Fatal(err)
	}

	if wrote, err := history.FlushIfDue(when.Add(time.Hour)); err != nil || wrote {
		t.Fatalf("FlushIfDue = %v, %v; want no write for unchanged empty history", wrote, err)
	}
}

func TestFiveXWiredFixtureWithBridgeNameHasUnknownParent(t *testing.T) {
	data := fixture(t, "show-mws-member-wired-5x.json")
	members, err := parseMembers(data)
	if err != nil {
		t.Fatal(err)
	}

	if len(members) == 0 {
		t.Fatal("five-x fixture produced no members")
	}

	foundWired := false

	for _, item := range members {
		if item.Online && item.Link.Type == "wired" {
			foundWired = true
		}
	}

	if !foundWired {
		t.Fatal("five-x fixture had no wired online member")
	}

	if members[0].Parent != "" {
		t.Fatalf("five-x wired parent = %q, want unknown for Bridge0", members[0].Parent)
	}

	history := New()
	when := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	for poll := 0; poll < 2; poll++ {
		if err := history.Observe(data, when.Add(time.Duration(poll)*time.Minute)); err != nil {
			t.Fatal(err)
		}
	}

	snapshot := history.Snapshot()

	if len(snapshot.Events) != 0 || len(history.doc.Links) != 0 || snapshot.Nodes["aa:bb:cc:dd:ee:ff"].Recent.Samples != 0 {
		t.Fatalf("unknown wired parent created history: snapshot=%#v links=%#v", snapshot, history.doc.Links)
	}
}

func TestOpenPrunesExpiredRecordsAndStaleTemporaryFiles(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	now := time.Now().UTC()
	document := emptyDocument()
	document.Events = append(document.Events, Event{T: now.Add(-31 * 24 * time.Hour).Unix(), MAC: nodeA, Kind: "offline"})
	document.Links[nodeA] = []Parent{
		{MAC: root, LastUsedAt: now.Add(-31 * 24 * time.Hour).Unix()},
		{MAC: nodeB, LastUsedAt: now.Unix()},
	}

	if _, err := store.Save(document); err != nil {
		t.Fatal(err)
	}

	temporaryPath := filepath.Join(dir, ".parent-history-stale")

	if err := os.WriteFile(temporaryPath, []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}

	history, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(temporaryPath); !os.IsNotExist(err) {
		t.Fatalf("stale temp file remains after Open: %v", err)
	}

	if len(history.doc.Events) != 0 || len(history.doc.Links[nodeA]) != 1 || history.doc.Links[nodeA][0].MAC != nodeB {
		t.Fatalf("Open did not prune expired data: %#v", history.doc)
	}
}

func observeUptime(t *testing.T, history *History, uptime int, at time.Time) {
	t.Helper()

	raw := []byte(fmt.Sprintf(`[{"mac":"%s","backhaul":{"bridge":"8000.%s","root":"8000.%s","ap":"WifiMaster1/Backhaul0","uptime":%d}}]`, nodeA, root, root, uptime))

	if err := history.Observe(raw, at); err != nil {
		t.Fatal(err)
	}
}

func TestConnectedSinceMovesOnlyWhenTheLinkReconnected(t *testing.T) {
	start := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	since := func(history *History) int64 {
		return history.Snapshot().Nodes[nodeA].Since
	}

	t.Run("a reconnect to the same parent starts a new connection", func(t *testing.T) {
		history := New()

		observeUptime(t, history, 3600, start)
		observeUptime(t, history, 201, start.Add(time.Minute))

		if got, want := since(history), start.Add(time.Minute).Unix()-201; got != want {
			t.Fatalf("since = %d, want %d", got, want)
		}

		if got := eventKinds(history); got != "reconnect" {
			t.Fatalf("event kinds = %q, want reconnect", got)
		}
	})

	t.Run("ordinary reads after it keep the start", func(t *testing.T) {
		history := New()

		observeUptime(t, history, 3600, start)
		observeUptime(t, history, 201, start.Add(time.Minute))

		want := since(history)

		observeUptime(t, history, 262, start.Add(2*time.Minute))
		observeUptime(t, history, 319, start.Add(3*time.Minute))

		if got := since(history); got != want {
			t.Fatalf("since = %d, want %d", got, want)
		}
	})

	t.Run("a drop of ten seconds does not move the start", func(t *testing.T) {
		history := New()

		observeUptime(t, history, 60, start)

		want := since(history)

		observeUptime(t, history, 50, start.Add(time.Minute))

		if got := since(history); got != want {
			t.Fatalf("since = %d, want %d", got, want)
		}

		if got := eventKinds(history); got != "" {
			t.Fatalf("event kinds = %q, want none", got)
		}
	})

	t.Run("a read without an uptime keeps the start", func(t *testing.T) {
		history := New()

		observeUptime(t, history, 300, start)

		want := since(history)
		raw := []byte(`[{"mac": "` + nodeA + `", "backhaul": {"bridge": "8000.` + root + `", "root": "8000.` + root + `", "ap": "WifiMaster1/Backhaul0"}}]`)

		if err := history.Observe(raw, start.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}

		if got := since(history); got != want {
			t.Fatalf("since = %d, want %d", got, want)
		}
	})
}

func TestReconnectBoundaryUsesTenSecondStrictGap(t *testing.T) {
	history := New()
	start := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)

	observeUptime(t, history, 60, start)
	observeUptime(t, history, 50, start.Add(time.Minute))

	if len(history.Snapshot().Events) != 0 {
		t.Fatalf("exact ten-second drop emitted event: %#v", history.Snapshot().Events)
	}

	observeUptime(t, history, 60, start.Add(2*time.Minute))
	observeUptime(t, history, 49, start.Add(3*time.Minute))

	if events := history.Snapshot().Events; len(events) != 1 || events[0].Kind != "reconnect" {
		t.Fatalf("eleven-second drop events = %#v, want reconnect", events)
	}
}

func memberWithRSSI(rssi int) []byte {
	return []byte(fmt.Sprintf(
		`[{"mac":%q,"backhaul":{"bridge":"8000.%s","root":"8000.%s","ap":"WifiMaster1/Backhaul0","rssi":%d,"txrate":1201}}]`,
		nodeA,
		root,
		root,
		rssi,
	))
}

func TestRebootIsAListOfItsOwnAndNeedsNoOfflineEvent(t *testing.T) {
	history := New()
	start := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	observe(t, history, "show-mws-member-base.json", start)
	history.RecordReboot(strings.ToUpper(nodeA), start.Add(10*time.Second))
	history.RecordReboot("not a mac", start.Add(11*time.Second))

	snapshot := history.Snapshot()

	if want := []Reboot{{T: start.Add(10 * time.Second).Unix(), MAC: nodeA}}; !slices.Equal(snapshot.Reboots, want) {
		t.Fatalf("reboots = %#v, want %#v", snapshot.Reboots, want)
	}

	if len(snapshot.Events) != 0 {
		t.Fatalf("a reboot added the event kinds an older page rejects: %#v", snapshot.Events)
	}

	observe(t, history, "show-mws-member-offline.json", start.Add(time.Minute))

	if got := eventKinds(history); got != "offline" || len(history.Snapshot().Reboots) != 1 {
		t.Fatalf("after the node went offline: events %q, reboots %#v; want the offline line and the same reboot", got, history.Snapshot().Reboots)
	}

	encoded, err := json.Marshal(history.Snapshot())

	if err != nil || !strings.Contains(string(encoded), `"reboots":[{"t":`) {
		t.Fatalf("history answer = %s, %v; want a reboots list", encoded, err)
	}
}

func TestARebootAloneIsWrittenAndLoadedAgainInTheFileOfTheSameVersion(t *testing.T) {
	dir := t.TempDir()
	history, err := Open(dir)

	if err != nil {
		t.Fatal(err)
	}

	start := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	observe(t, history, "show-mws-member-base.json", start)

	if flushErr := history.Flush(start); flushErr != nil {
		t.Fatal(flushErr)
	}

	history.RecordReboot(nodeA, start.Add(10*time.Second))

	if wrote, flushErr := history.FlushIfDue(start.Add(5 * time.Minute)); flushErr != nil || !wrote {
		t.Fatalf("flush after a reboot alone = %v, %v; want a write", wrote, flushErr)
	}

	data, err := os.ReadFile(filepath.Join(dir, "parent-history.json"))

	if err != nil {
		t.Fatal(err)
	}

	var file map[string]json.RawMessage

	if decodeErr := json.Unmarshal(data, &file); decodeErr != nil || string(file["version"]) != "1" || file["events"] == nil || file["links"] == nil {
		t.Fatalf("file = %s (%v); want version 1 with the same events and links keys", data, decodeErr)
	}

	reloaded, err := Open(dir)

	if want := []Reboot{{T: start.Add(10 * time.Second).Unix(), MAC: nodeA}}; err != nil || !slices.Equal(reloaded.Snapshot().Reboots, want) {
		t.Fatalf("reloaded reboots = %#v, %v; want %#v", reloaded.Snapshot().Reboots, err, want)
	}
}

func TestRebootsFollowTheRetentionAndTheCountLimits(t *testing.T) {
	now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	t.Run("older than 30 days", func(t *testing.T) {
		history := New()

		history.doc.Reboots = []Reboot{{T: now.Add(-Retention - time.Hour).Unix(), MAC: nodeA}, {T: now.Add(-time.Hour).Unix(), MAC: nodeA}}

		history.prune(now)

		if got := history.doc.Reboots; len(got) != 1 || got[0].T != now.Add(-time.Hour).Unix() {
			t.Fatalf("reboots = %#v, want only the recent one", got)
		}
	})

	t.Run("per node", func(t *testing.T) {
		history := New()

		for index := 0; index < MaxEventsPerNode+20; index++ {
			history.doc.Reboots = append(history.doc.Reboots, Reboot{T: now.Add(-time.Duration(index) * time.Minute).Unix(), MAC: nodeA})
		}

		history.prune(now)

		oldest := now.Add(-time.Duration(MaxEventsPerNode-1) * time.Minute).Unix()

		if got := history.doc.Reboots; len(got) != MaxEventsPerNode || got[0].T != oldest {
			t.Fatalf("reboots = %d, oldest %d; want the newest %d, oldest %d", len(got), got[0].T, MaxEventsPerNode, oldest)
		}
	})

	t.Run("in all", func(t *testing.T) {
		history := New()

		for node := 0; node < 12; node++ {
			for index := 0; index < MaxEventsPerNode; index++ {
				mac := fmt.Sprintf("02:7d:4a:91:c4:%02x", node)

				history.doc.Reboots = append(history.doc.Reboots, Reboot{T: now.Add(-time.Duration(index) * time.Second).Unix(), MAC: mac})
			}
		}

		history.prune(now)

		if len(history.doc.Reboots) != MaxEventsTotal {
			t.Fatalf("reboots = %d, want %d", len(history.doc.Reboots), MaxEventsTotal)
		}
	})
}

func TestLoadDropsRebootsWithoutAUsableMAC(t *testing.T) {
	dir := t.TempDir()
	recent := time.Now().Add(-time.Hour).Unix()
	file := fmt.Sprintf(
		`{"version":1,"since":1780000000,"events":[],"links":{},"reboots":[{"t":%d,"mac":"nope"},{"t":%d,"mac":"02:7D:4A:91:C3:21"}]}`,
		recent,
		recent,
	)

	if err := os.WriteFile(filepath.Join(dir, "parent-history.json"), []byte(file), 0o600); err != nil {
		t.Fatal(err)
	}

	history, err := Open(dir)

	if err != nil {
		t.Fatal(err)
	}

	if want := []Reboot{{T: recent, MAC: nodeA}}; !slices.Equal(history.Snapshot().Reboots, want) {
		t.Fatalf("reboots = %#v, want %#v", history.Snapshot().Reboots, want)
	}
}

func TestRebootWhileTheClockIsWrongGetsItsTimeFromTheFirstValidRead(t *testing.T) {
	history := New()
	wrong := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	valid := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	history.RecordReboot(nodeA, wrong)

	if got := history.Snapshot().Reboots; len(got) != 0 {
		t.Fatalf("a reboot without a time is shown: %#v", got)
	}

	observe(t, history, "show-mws-member-base.json", valid)

	if want := []Reboot{{T: valid.Unix(), MAC: nodeA, Late: true}}; !slices.Equal(history.Snapshot().Reboots, want) {
		t.Fatalf("reboots = %#v, want %#v", history.Snapshot().Reboots, want)
	}
}

func TestExtraReadsChangeNeitherTheMinutesNorTheMedians(t *testing.T) {
	start := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
	regular := New()
	frequent := New()

	for minute := 0; minute <= 10; minute++ {
		at := start.Add(time.Duration(minute) * time.Minute)

		if err := regular.Observe(memberWithRSSI(-40-minute), at); err != nil {
			t.Fatal(err)
		}

		if err := frequent.Observe(memberWithRSSI(-40-minute), at); err != nil {
			t.Fatal(err)
		}

		// Reads in between show a very different link; none of them may count as a sample.
		for extra := 1; extra <= 5 && minute < 10; extra++ {
			if err := frequent.Observe(memberWithRSSI(-90), at.Add(time.Duration(extra)*10*time.Second)); err != nil {
				t.Fatal(err)
			}
		}
	}

	want, got := regular.Snapshot().Nodes[nodeA], frequent.Snapshot().Nodes[nodeA]

	if got.Recent.Samples != want.Recent.Samples || *got.Recent.RSSIMedian != *want.Recent.RSSIMedian {
		t.Fatalf("recent = %#v, want %#v", got.Recent, want.Recent)
	}

	if len(got.Parents) != 1 || len(want.Parents) != 1 || *got.Parents[0].RSSIMedian != *want.Parents[0].RSSIMedian {
		t.Fatalf("parents = %#v, want %#v", got.Parents, want.Parents)
	}

	if math.Abs(got.Parents[0].Minutes-want.Parents[0].Minutes) > 1e-9 {
		t.Fatalf("minutes = %v, want %v", got.Parents[0].Minutes, want.Parents[0].Minutes)
	}
}

func TestARebootCostsOneWriteWithItsOfflineAndOnlineLines(t *testing.T) {
	dir := t.TempDir()
	history, err := Open(dir)

	if err != nil {
		t.Fatal(err)
	}

	start := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)

	observe(t, history, "show-mws-member-base.json", start)

	if flushErr := history.Flush(start); flushErr != nil {
		t.Fatal(flushErr)
	}

	history.RecordReboot(nodeA, start.Add(10*time.Second))
	observe(t, history, "show-mws-member-offline.json", start.Add(30*time.Second))
	observe(t, history, "show-mws-member-base.json", start.Add(90*time.Second))

	if wrote, flushErr := history.FlushIfDue(start.Add(2 * time.Minute)); flushErr != nil || wrote {
		t.Fatalf("flush two minutes after the last write = %v, %v; want none", wrote, flushErr)
	}

	if wrote, flushErr := history.FlushIfDue(start.Add(5 * time.Minute)); flushErr != nil || !wrote {
		t.Fatalf("flush five minutes after the last write = %v, %v; want one", wrote, flushErr)
	}

	reloaded, err := Open(dir)

	if err != nil || len(reloaded.Snapshot().Reboots) != 1 || eventKinds(reloaded) != "offline,online" {
		t.Fatalf("file holds reboots %#v and events %q (%v); want the reboot, offline and online", reloaded.Snapshot().Reboots, eventKinds(reloaded), err)
	}
}
