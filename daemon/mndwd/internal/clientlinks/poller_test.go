package clientlinks

import (
	"context"
	"net/http"
	"sync"
	"testing"
	"time"

	"mndwd/internal/rcisession/proxy"
)

const deviceListReply = `[{"show":{"device-list":{"host":[
	{"mac":"02:00:00:00:00:01","active":true,"port":"2"},
	{"mac":"02:00:00:00:00:02","active":true,"ap":"WifiMaster0/AccessPoint0"}
]}}}]`

// fakeDevice answers every request with reply and keeps the requests it saw.
type fakeDevice struct {
	mu       sync.Mutex
	reply    string
	requests []proxy.Request
}

func (d *fakeDevice) do(_ context.Context, request proxy.Request) (proxy.Response, error) {
	d.mu.Lock()

	defer d.mu.Unlock()

	d.requests = append(d.requests, request)

	return proxy.Response{Status: http.StatusOK, Body: []byte(d.reply)}, nil
}

func (d *fakeDevice) count() int {
	d.mu.Lock()

	defer d.mu.Unlock()

	return len(d.requests)
}

type pollerRig struct {
	store  *Store
	path   string
	device *fakeDevice
	active bool
	now    time.Time
	poller *Poller
}

func newPollerRig(t *testing.T) *pollerRig {
	t.Helper()

	rig := &pollerRig{device: &fakeDevice{reply: deviceListReply}, active: true, now: t0}
	rig.store, rig.path = openTestStore(t, t0)
	rig.poller = NewPoller(PollerConfig{
		Store:  rig.store,
		Do:     rig.device.do,
		Active: func() bool { return rig.active },
		Now:    func() time.Time { return rig.now },
	})

	return rig
}

func TestPollerReadsNothingWhileTheSessionIsAbsent(t *testing.T) {
	rig := newPollerRig(t)
	rig.active = false

	rig.poller.refresh(context.Background())

	if got := rig.device.count(); got != 0 {
		t.Fatalf("device requests = %d, want 0", got)
	}
}

func TestPollerKeepsTheFileWhenTheSessionGoesAway(t *testing.T) {
	rig := newPollerRig(t)

	rig.poller.refresh(context.Background())

	rig.active = false
	rig.now = t0.Add(ReadInterval)

	rig.poller.refresh(context.Background())

	if got := OpenStore(rig.path, rig.now, nil).Entries(); len(got) != 2 {
		t.Fatalf("remembered after the session went away = %d, want 2", len(got))
	}

	if got := rig.device.count(); got != 1 {
		t.Fatalf("device requests = %d, want the one before the session went away", got)
	}
}

func TestPollerAsksForTheBatchedDeviceList(t *testing.T) {
	rig := newPollerRig(t)

	rig.poller.refresh(context.Background())

	want := proxy.Request{
		Target: "controller",
		Method: http.MethodPost,
		Path:   "rci/",
		Body:   []byte(`[{"show":{"device-list":{}}}]`),
	}

	if len(rig.device.requests) != 1 {
		t.Fatalf("device requests = %d, want 1", len(rig.device.requests))
	}

	got := rig.device.requests[0]

	if got.Target != want.Target || got.Method != want.Method || got.Path != want.Path || string(got.Body) != string(want.Body) {
		t.Fatalf("request = %+v, want %+v", got, want)
	}
}

func TestPollerRecordsNothingWhileTheClockIsUnset(t *testing.T) {
	rig := newPollerRig(t)
	rig.now = time.Unix(100, 0)

	rig.poller.refresh(context.Background())

	if got := len(rig.store.Entries()); got != 0 || rig.device.count() != 0 {
		t.Fatalf("entries = %d, requests = %d; want 0, 0", got, rig.device.count())
	}
}

func hasEntry(store *Store, mac string) bool {
	for _, entry := range store.Entries() {
		if entry.MAC == mac {
			return true
		}
	}

	return false
}

// A clean stop writes what the wear policy was still holding back.
func TestPollerWritesPendingChangesWhenItStops(t *testing.T) {
	rig := newPollerRig(t)

	rig.poller.refresh(context.Background())

	rig.now = t0.Add(time.Minute)

	rig.store.Observe("02:00:00:00:00:07", wifiLink, rig.now)

	ctx, cancel := context.WithCancel(context.Background())

	cancel()
	rig.poller.Run(ctx)

	if !hasEntry(OpenStore(rig.path, rig.now, nil), "02:00:00:00:00:07") {
		t.Fatal("the entry added a minute before the stop was not written")
	}
}

func TestPollerReadsOnEachTick(t *testing.T) {
	rig := newPollerRig(t)
	ticks := make(chan time.Time)
	rig.poller.cfg.Ticker = ticks

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})

	go func() {
		defer close(done)

		rig.poller.Run(ctx)
	}()

	ticks <- t0.Add(ReadInterval)
	ticks <- t0.Add(2 * ReadInterval)

	cancel()
	<-done

	if got := rig.device.count(); got != 3 {
		t.Fatalf("device requests = %d, want the start read and one per tick", got)
	}
}
