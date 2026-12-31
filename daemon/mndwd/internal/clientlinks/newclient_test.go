package clientlinks

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// announcements collects what a store tells about new clients.
type announcements struct {
	got []NewClient
}

func listen(store *Store) *announcements {
	collected := &announcements{}

	store.OnNewClient(func(client NewClient) { collected.got = append(collected.got, client) })

	return collected
}

func (a *announcements) macs() []string {
	macs := []string{}

	for _, client := range a.got {
		macs = append(macs, client.MAC)
	}

	return macs
}

func online(indexes ...int) []Observation {
	observations := make([]Observation, 0, len(indexes))

	for _, index := range indexes {
		observations = append(observations, Observation{MAC: macOfIndex(index), Link: wiredLink})
	}

	return observations
}

func span(from, to int) []int {
	indexes := make([]int, 0, to-from)

	for index := from; index < to; index++ {
		indexes = append(indexes, index)
	}

	return indexes
}

// openSettledStore is a memory that knows the given clients and is out of its learning period: a file with clients
// and no silent time, opened again, as after a restart a long time into the life of the daemon.
func openSettledStore(t *testing.T, at time.Time, known ...int) (*Store, string) {
	t.Helper()

	store, path := openTestStore(t, at)

	for _, index := range known {
		store.Observe(macOfIndex(index), wiredLink, at)
	}

	if err := store.Flush(at, true); err != nil {
		t.Fatal(err)
	}

	return OpenStore(path, at, nil), path
}

// Whatever made the memory forget, the first read that has a client only learns, and a client that is new after that
// is announced.
func TestAMemoryThatKnowsNothingLearnsTheFirstReadSilently(t *testing.T) {
	dir := t.TempDir()

	unknownFormat := filepath.Join(dir, "unknown-format.json")
	unreadable := filepath.Join(dir, "unreadable.json")
	_, afterGapPath := openSettledStore(t, t0.Add(-48*time.Hour), 9)

	if err := os.WriteFile(unknownFormat, []byte(`{"version":9,"entries":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(unreadable, []byte(`{"version":1,"entries":[]}`), 0o000); err != nil {
		t.Fatal(err)
	}

	cleared := OpenStore(filepath.Join(dir, "cleared.json"), t0, nil)

	cleared.ObserveBatch(online(9), t0.Add(-time.Minute))

	if err := cleared.Clear(); err != nil {
		t.Fatal(err)
	}

	stores := map[string]*Store{
		"first start":    OpenStore(filepath.Join(dir, "missing.json"), t0, nil),
		"unknown format": OpenStore(unknownFormat, t0, nil),
		"after DELETE":   cleared,
		"after a gap":    OpenStore(afterGapPath, t0, nil),
	}

	// A process that may read any file (root) cannot make one unreadable.
	if _, err := os.ReadFile(unreadable); err != nil {
		stores["unreadable"] = OpenStore(unreadable, t0, nil)
	}

	for name, store := range stores {
		t.Run(name, func(t *testing.T) {
			collected := listen(store)

			// Reads with no client say nothing about the network: they do not end the learning.
			store.ObserveBatch(nil, t0)
			store.ObserveBatch(nil, t0.Add(ReadInterval))
			store.ObserveBatch(online(1, 2, 3), t0.Add(2*ReadInterval))

			if len(collected.got) != 0 || len(store.Entries()) < 3 {
				t.Fatalf("announced %v, entries %d; want none announced and 3 learned", collected.macs(), len(store.Entries()))
			}

			store.ObserveBatch(online(1, 2, 3, 4), t0.Add(3*ReadInterval))

			if got := collected.macs(); !reflect.DeepEqual(got, []string{macOfIndex(4)}) {
				t.Fatalf("announced %v after the second read, want only %s", got, macOfIndex(4))
			}
		})
	}
}

// A client the device has registered has a place already: it is recorded, and never announced, neither as new nor
// later, and it does not count toward the limit of a read.
func TestARegisteredClientIsNeverAnnounced(t *testing.T) {
	store, _ := openSettledStore(t, t0, 0)
	collected := listen(store)
	registered := online(1, 2)

	for index := range registered {
		registered[index].Registered = true
	}

	// Ten others are new in the same read: the limit counts only the ones that would be announced.
	store.ObserveBatch(append(registered, online(span(10, 20)...)...), t0.Add(ReadInterval))

	if got := len(collected.got); got != 10 {
		t.Fatalf("announced %d, want the 10 that are not registered", got)
	}

	for _, client := range collected.got {
		if client.MAC == macOfIndex(1) || client.MAC == macOfIndex(2) {
			t.Fatalf("announced the registered client %s", client.MAC)
		}
	}

	if len(store.Entries()) != 13 {
		t.Fatalf("entries = %d, want the registered clients recorded as well (13)", len(store.Entries()))
	}

	// Registered later, or removed from the list later: the memory knows the client, so no second event.
	collected.got = nil

	store.ObserveBatch(append(online(0, 1, 2), online(span(10, 20)...)...), t0.Add(2*ReadInterval))

	if len(collected.got) != 0 {
		t.Fatalf("announced %v for clients the memory knows, want none", collected.macs())
	}
}

// The announcement is made after the file holds the client: a restart in between must not find it new again.
func TestANewClientIsWrittenBeforeItIsAnnouncedAndNotAnnouncedAgainAfterARestart(t *testing.T) {
	store, path := openSettledStore(t, t0, 1)
	collected := listen(store)

	var onDiskAtAnnouncement bool

	store.OnNewClient(func(client NewClient) {
		onDiskAtAnnouncement = strings.Contains(fileText(t, path), client.MAC)
		collected.got = append(collected.got, client)
	})

	store.ObserveBatch(online(1, 2), t0.Add(ReadInterval))

	if len(collected.got) != 1 || !onDiskAtAnnouncement {
		t.Fatalf("announced %v, on disk at the announcement: %t; want one client already written", collected.macs(), onDiskAtAnnouncement)
	}

	restarted := OpenStore(path, t0.Add(2*ReadInterval), nil)
	again := listen(restarted)

	restarted.ObserveBatch(online(1, 2), t0.Add(2*ReadInterval))

	if len(again.got) != 0 {
		t.Fatalf("announced %v after a restart, want none", again.macs())
	}
}

// Clients learned without an announcement are on disk too, so a restart does not forget what the first read learned.
func TestAClientLearnedSilentlyIsWrittenAtOnce(t *testing.T) {
	store, path := openTestStore(t, t0)

	store.ObserveBatch(online(1, 2), t0)

	restarted := OpenStore(path, t0.Add(ReadInterval), nil)
	collected := listen(restarted)

	restarted.ObserveBatch(online(1, 2, 3), t0.Add(ReadInterval))

	if got := collected.macs(); !reflect.DeepEqual(got, []string{macOfIndex(3)}) {
		t.Fatalf("announced %v after a restart, want only %s", got, macOfIndex(3))
	}
}

// failingDisk makes the next writes of the store fail until the returned function is called.
func failingDisk(t *testing.T, path string) func() {
	t.Helper()

	dir := filepath.Dir(path)

	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(dir, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	return func() {
		if err := os.Remove(dir); err != nil {
			t.Fatal(err)
		}
	}
}

func TestANewClientWaitsForTheWriteAndIsAnnouncedOnce(t *testing.T) {
	store, path := openSettledStore(t, t0, 1)
	collected := listen(store)
	repair := failingDisk(t, path)

	store.ObserveBatch(online(1, 2), t0.Add(ReadInterval))

	if len(collected.got) != 0 {
		t.Fatalf("announced %v while the write failed, want none", collected.macs())
	}

	repair()

	store.ObserveBatch(online(1, 2), t0.Add(2*ReadInterval))
	store.ObserveBatch(online(1, 2), t0.Add(3*ReadInterval))

	if got := collected.macs(); !reflect.DeepEqual(got, []string{macOfIndex(2)}) {
		t.Fatalf("announced %v, want %s once, after the write worked", got, macOfIndex(2))
	}
}

// Clients that waited for a disk that came back are announced only by a read that could announce them itself.
func TestClientsWaitingForTheDiskAreDroppedWhenTheReadCannotAnnounceThem(t *testing.T) {
	t.Run("more than ten wait", func(t *testing.T) {
		store, path := openSettledStore(t, t0, 1)
		collected := listen(store)
		repair := failingDisk(t, path)

		for read := 1; read <= 3; read++ {
			store.ObserveBatch(online(span(1, 1+4*read)...), t0.Add(time.Duration(read)*ReadInterval))
		}

		repair()

		store.ObserveBatch(online(span(1, 13)...), t0.Add(4*ReadInterval))
		store.ObserveBatch(online(span(1, 14)...), t0.Add(5*ReadInterval))

		if got := collected.macs(); !reflect.DeepEqual(got, []string{macOfIndex(13)}) {
			t.Fatalf("announced %v, want only the client that came after the disk was back (%s)", got, macOfIndex(13))
		}
	})

	t.Run("a long gap", func(t *testing.T) {
		store, path := openSettledStore(t, t0, 1)
		collected := listen(store)
		repair := failingDisk(t, path)

		store.ObserveBatch(online(1, 2), t0.Add(ReadInterval))

		repair()

		store.ObserveBatch(online(1, 2), t0.Add(30*24*time.Hour))
		store.ObserveBatch(online(1, 2), t0.Add(31*24*time.Hour))

		if len(collected.got) != 0 {
			t.Fatalf("announced %v after a month, want none", collected.macs())
		}
	})
}

// Past the bound the memory has lost clients it cannot name, so a client that is missing may be one of them.
func TestAFullMemoryAnnouncesNothingUntilThePushedOutClientsWouldHaveExpired(t *testing.T) {
	store, path := openSettledStore(t, t0, span(0, MaxEntries)...)
	collected := listen(store)

	pushedOutAt := t0.Add(ReadInterval)

	// The 501st client is really new: nothing was lost before this read. The bound then pushes one out.
	store.ObserveBatch(online(span(0, MaxEntries+1)...), pushedOutAt)

	if len(collected.got) != 1 || len(store.Entries()) != MaxEntries {
		t.Fatalf("announced %v, entries %d; want the 501st announced and 500 kept", collected.macs(), len(store.Entries()))
	}

	if err := store.Flush(pushedOutAt, true); err != nil {
		t.Fatal(err)
	}

	collected.got = nil
	restarted := OpenStore(path, pushedOutAt, nil)
	afterRestart := listen(restarted)

	// The pushed out client comes back, and a really new one arrives: neither can be told apart.
	restarted.ObserveBatch(online(span(0, MaxEntries+2)...), pushedOutAt.Add(ReadInterval))

	if len(afterRestart.got) != 0 {
		t.Fatalf("announced %v while the memory was full, want none", afterRestart.macs())
	}

	// It reads every day until the last pushed out client would have expired, and then a really new one arrives.
	day := pushedOutAt.Add(24 * time.Hour)

	for day.UnixMilli() < restarted.blindUntil {
		restarted.ObserveBatch(online(span(0, MaxEntries)...), day)

		day = day.Add(24 * time.Hour)
	}

	restarted.ObserveBatch(online(append(span(0, MaxEntries), 900)...), day)

	if got := afterRestart.macs(); !reflect.DeepEqual(got, []string{macOfIndex(900)}) {
		t.Fatalf("announced %v once the pushed out clients would have expired, want only %s", got, macOfIndex(900))
	}
}

// A file with a blind time far ahead (a wrong clock when it was written) cannot keep the event off for good.
func TestABlindTimeFarAheadInTheFileIsCutToTheRetention(t *testing.T) {
	_, path := openSettledStore(t, t0, 1)

	if err := os.WriteFile(path, []byte(`{"version":1,"entries":[`+
		`{"mac":"`+macOfIndex(1)+`","kind":"wired","node":{"kind":"controller"},"firstSeen":`+fmt.Sprint(t0.UnixMilli())+
		`,"lastSeen":`+fmt.Sprint(t0.UnixMilli())+`}],"blindUntil":`+fmt.Sprint(t0.AddDate(10, 0, 0).UnixMilli())+`}`), 0o600); err != nil {
		t.Fatal(err)
	}

	store := OpenStore(path, t0, nil)

	if want := t0.Add(Retention).UnixMilli(); store.blindUntil != want {
		t.Fatalf("blind until %d, want it cut to %d", store.blindUntil, want)
	}
}

func TestAClientUnseenForNinetyDaysCountsAsNew(t *testing.T) {
	store, _ := openTestStore(t, t0)
	collected := listen(store)

	// 0 stays online; 1 is seen once and comes back on day 89, 2 on day 91.
	store.ObserveBatch(online(0, 1, 2), t0)

	for day := 1; day <= 91; day++ {
		observed := []int{0}

		switch day {
		case 89:
			observed = append(observed, 1)
		case 91:
			observed = append(observed, 2)
		}

		store.ObserveBatch(online(observed...), t0.Add(time.Duration(day)*24*time.Hour))
	}

	if got := collected.macs(); !reflect.DeepEqual(got, []string{macOfIndex(2)}) {
		t.Fatalf("announced %v, want only the client back after 91 days (%s)", got, macOfIndex(2))
	}
}

func TestAReadWithMoreThanTenNewClientsAnnouncesNone(t *testing.T) {
	store, _ := openSettledStore(t, t0, 0)
	collected := listen(store)

	store.ObserveBatch(online(span(0, 11)...), t0.Add(ReadInterval))

	if got := len(collected.got); got != 10 {
		t.Fatalf("announced %d, want the limit of 10 to still pass", got)
	}

	collected.got = nil

	store.ObserveBatch(online(span(0, 22)...), t0.Add(2*ReadInterval))

	if len(collected.got) != 0 || len(store.Entries()) != 22 {
		t.Fatalf("announced %d, entries %d; want none announced and all learned", len(collected.got), len(store.Entries()))
	}
}

func TestAReadAfterALongGapLearnsSilently(t *testing.T) {
	// A process that kept running, with nobody on the network: only the time of its last read says how long ago.
	idle, _ := openSettledStore(t, t0, 1)
	idleEvents := listen(idle)

	idle.ObserveBatch(nil, t0)
	idle.MarkRead(t0)
	idle.ObserveBatch(nil, t0.Add(25*time.Hour))
	idle.MarkRead(t0.Add(25 * time.Hour))
	idle.ObserveBatch(online(1, 2), t0.Add(25*time.Hour+ReadInterval))

	if len(idleEvents.got) != 0 {
		t.Fatalf("announced %v after a gap of more than a day, want none", idleEvents.macs())
	}

	idle.ObserveBatch(online(1, 2, 3), t0.Add(26*time.Hour))

	if got := idleEvents.macs(); !reflect.DeepEqual(got, []string{macOfIndex(3)}) {
		t.Fatalf("announced %v on the read after the one that learned, want only %s", got, macOfIndex(3))
	}

	// A restart: the file's newest lastSeen says how long ago.
	tests := []struct {
		name string
		gap  time.Duration
		want bool
	}{
		{name: "just under", gap: 24 * time.Hour, want: true},
		{name: "over", gap: 24*time.Hour + time.Minute},
	}

	for _, testCase := range tests {
		t.Run(testCase.name, func(t *testing.T) {
			_, path := openSettledStore(t, t0, 1)
			restarted := OpenStore(path, t0.Add(testCase.gap), nil)
			events := listen(restarted)

			restarted.ObserveBatch(online(1, 2), t0.Add(testCase.gap))

			if got := len(events.got) > 0; got != testCase.want {
				t.Fatalf("announced %v after a gap of %v, want announcement %t", events.macs(), testCase.gap, testCase.want)
			}
		})
	}
}

// A read with a clock that went back must not make the clients it saw look old, or the next read finds them new.
func TestAClockThatWentBackDoesNotMakeKnownClientsNew(t *testing.T) {
	store, _ := openSettledStore(t, t0, 1, 2, 3, 4, 5)
	collected := listen(store)

	// Client 5 is away, so its lastSeen is the newest and hides the gap from the memory.
	store.ObserveBatch(online(1, 2, 3, 4), t0.Add(-200*24*time.Hour))
	store.ObserveBatch(online(1, 2, 3, 4), t0.Add(ReadInterval))

	if len(collected.got) != 0 {
		t.Fatalf("announced %v after one read with a wrong clock, want none", collected.macs())
	}
}

// Clear forgets the full memory and its blindness too: the next client is learned silently, and the one after is new.
func TestClearEndsTheBlindnessOfAFullMemory(t *testing.T) {
	store, _ := openSettledStore(t, t0, span(0, MaxEntries)...)

	store.ObserveBatch(online(span(0, MaxEntries+1)...), t0.Add(ReadInterval))

	if err := store.Clear(); err != nil {
		t.Fatal(err)
	}

	collected := listen(store)

	store.ObserveBatch(online(1), t0.Add(2*ReadInterval))
	store.ObserveBatch(online(1, 2), t0.Add(3*ReadInterval))

	if got := collected.macs(); !reflect.DeepEqual(got, []string{macOfIndex(2)}) {
		t.Fatalf("announced %v after DELETE, want %s: the old blindness must be gone", got, macOfIndex(2))
	}
}

func TestANewClientIsDescribedByItsRow(t *testing.T) {
	store, _ := openSettledStore(t, t0, 0)
	collected := listen(store)

	body := `[{"show":{"device-list":{"host":[
		{"mac":"02:00:00:00:00:00","active":true,"port":"1"},
		{"mac":"a4:bb:cc:00:00:01","active":true,"name":"Kitchen tablet","hostname":"tablet","ip":"192.0.2.5",
			"mws":{"cid":"cid-1","ap":"WifiMaster1/AccessPoint0"}},
		{"mac":"fa:bb:cc:00:00:02","active":true,"name":"","hostname":"phone","ip":"0.0.0.0","port":"3"},
		{"mac":"a4:bb:cc:00:00:03","active":true,"name":" ","hostname":"","ip":"","ap":"WifiMaster0/AccessPoint0"},
		{"mac":"a4:bb:cc:00:00:04","active":true,"system-mode":"extender","name":"Extender","ip":"192.0.2.9","port":"1"},
		{"mac":"a4:bb:cc:00:00:05","active":true,"mws-backhaul":true,"port":"1"},
		{"mac":"a4:bb:cc:00:00:06","active":true,"registered":true,"name":"Printer","ip":"192.0.2.6","port":"1"},
		{"mac":"a4:bb:cc:00:00:07","active":true,"registered":"yes","name":"Guest","ip":"192.0.2.7","port":"1"}
	]}}}]`

	observations, err := ParseDeviceList([]byte(body))
	if err != nil {
		t.Fatal(err)
	}

	store.ObserveBatch(observations, t0.Add(ReadInterval))

	extender := Node{Kind: NodeExtender, CID: "cid-1"}
	want := []NewClient{
		{
			MAC: "a4:bb:cc:00:00:01", Name: "Kitchen tablet", IP: "192.0.2.5",
			Link: Link{Kind: KindWiFi, Node: extender, Band: "5"},
		},
		{
			MAC: "fa:bb:cc:00:00:02", RandomMAC: true, Name: "phone",
			Link: Link{Kind: KindWired, Node: Node{Kind: NodeController}, Port: "3"},
		},
		{
			MAC:  "a4:bb:cc:00:00:03",
			Link: Link{Kind: KindWiFi, Node: Node{Kind: NodeController}, Band: "2.4"},
		},
		{
			MAC: "a4:bb:cc:00:00:07", Name: "Guest", IP: "192.0.2.7",
			Link: Link{Kind: KindWired, Node: Node{Kind: NodeController}, Port: "1"},
		},
	}

	if !reflect.DeepEqual(collected.got, want) {
		t.Fatalf("announced %+v\nwant %+v", collected.got, want)
	}
}

// The read does nothing while the clock is unset, so the memory cannot take a wrong time as the first sighting.
func TestPollerAnnouncesNothingWhileTheClockIsUnset(t *testing.T) {
	rig := newPollerRig(t)
	rig.store, _ = openSettledStore(t, t0, 1)
	rig.poller = NewPoller(PollerConfig{
		Store:  rig.store,
		Do:     rig.device.do,
		Active: func() bool { return rig.active },
		Now:    func() time.Time { return rig.now },
	})
	collected := listen(rig.store)

	rig.device.reply = fmt.Sprintf(`[{"show":{"device-list":{"host":[{"mac":%q,"active":true,"port":"2"}]}}}]`, macOfIndex(7))
	rig.now = time.Unix(100, 0)

	rig.poller.refresh(context.Background())

	if len(collected.got) != 0 || hasEntry(rig.store, macOfIndex(7)) {
		t.Fatalf("announced %v, recorded: %t; want nothing while the clock is unset", collected.macs(), hasEntry(rig.store, macOfIndex(7)))
	}

	rig.now = t0.Add(ReadInterval)

	rig.poller.refresh(context.Background())

	if got := collected.macs(); !reflect.DeepEqual(got, []string{macOfIndex(7)}) {
		t.Fatalf("announced %v once the clock was right, want %s", got, macOfIndex(7))
	}
}
