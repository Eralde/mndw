package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/devicemode"
	"mndwd/internal/events"
	"mndwd/internal/mwsevents"
	"mndwd/internal/rcisession"
	"mndwd/internal/rcisession/coordinator"
	"mndwd/internal/rcisession/establisher"
	"mndwd/internal/rcisession/heartbeat"
	"mndwd/internal/rcisession/model"
	"mndwd/internal/rcisession/sessionmanager"
	rcisessionsocket "mndwd/internal/rcisession/socket"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

type mwsTestRequest struct {
	at                 time.Duration
	host, method, path string
}
type mwsTestExtender struct {
	cid, mac, name string
	gone, dead     bool // gone: listed without ip/backhaul; dead: no answer
	absent         bool
	boot           time.Time
	frozen         time.Time
	log            map[int]string
	next           int
}
type mwsTestDevice struct {
	mu            sync.Mutex
	start         time.Time
	reqs          []mwsTestRequest
	exts          []*mwsTestExtender
	log           map[int]string
	next          int
	mwsLog        map[int]string
	mwsNext       int
	mwsCursor     int
	failMWS       bool
	cursor        map[string]int
	latency       time.Duration
	extLat        time.Duration
	factLat       time.Duration
	hook          func(host, method, path string) (int, time.Duration)
	listFail      bool
	zone          string
	plain         bool
	interfaceRead chan struct{}
	interfaceOnce sync.Once
}

func (d *mwsTestDevice) down(index int) {
	d.set(func() { d.exts[index].dead, d.exts[index].frozen = true, time.Now() })
}

func (d *mwsTestDevice) up(index int) {
	d.set(func() {
		d.exts[index].dead, d.exts[index].gone, d.exts[index].frozen, d.exts[index].boot = false, false, time.Time{}, time.Now()
		d.exts[index].log = map[int]string{1: "boot"}
		d.exts[index].next = 2
		d.cursor[d.exts[index].cid] = 0
	})
}

func mwsLive(rig *mwsTestRig) int {
	live := 0

	for _, member := range rig.svc.SessionManager().Snapshot().Members {
		if member.State == sessionmanager.StateLive {
			live++
		}
	}

	return live
}

func newMWSTestDevice(n int) *mwsTestDevice {
	d := &mwsTestDevice{start: time.Now(), log: map[int]string{1: "boot"}, next: 2, mwsLog: map[int]string{}, mwsNext: 1,
		cursor: map[string]int{}, latency: 20 * time.Millisecond, extLat: 100 * time.Millisecond}

	for i := range n {
		d.exts = append(d.exts, &mwsTestExtender{cid: fmt.Sprintf("cid-%d", i+1), mac: fmt.Sprintf("50:ff:20:00:00:%02x", i+1), name: fmt.Sprintf("Ext%d", i+1), boot: time.Now().Add(-time.Hour), log: map[int]string{1: "boot"}, next: 2})
	}

	return d
}
func (d *mwsTestDevice) line(msg string) {
	d.mu.Lock()

	defer d.mu.Unlock()

	d.log[d.next] = msg
	d.next++
}
func (d *mwsTestDevice) clientLine(mac, ap, left string, band int) {
	d.mu.Lock()

	defer d.mu.Unlock()

	d.mwsLog[d.mwsNext] = fmt.Sprintf(`{"timestamp":%q,"mac":%q,"ap":%q,"left":%s,"band":%d}`, d.stamp(), mac, ap, left, band)
	d.mwsNext++
}

func (d *mwsTestDevice) set(f func()) { d.mu.Lock(); defer d.mu.Unlock(); f() }
func (d *mwsTestDevice) logJSON(log map[int]string, key, method string) string {
	from := d.cursor[key]

	if method == "POST" {
		from = 0
	}

	parts := []string{}

	for id, msg := range log {
		if id > from {
			m, _ := json.Marshal(msg)
			parts = append(parts, fmt.Sprintf(`"%d":{"timestamp":%q,"ident":"ndm","message":{"message":%s}}`, id, d.stamp(), m))

			if id > d.cursor[key] {
				d.cursor[key] = id
			}
		}
	}

	return `{"log":{` + strings.Join(parts, ",") + `}}`
}
func (d *mwsTestDevice) RoundTrip(r *http.Request) (*http.Response, error) {
	body := ""

	if r.Body != nil {
		b, _ := io.ReadAll(r.Body)
		body = string(b)
	}

	host, path := r.URL.Hostname(), r.URL.Path

	if path == "/rci/" {
		path = body
	}

	lat := d.latency

	if host != "ctrl.test" {
		lat = d.extLat
	}

	if strings.Contains(path, "system/mode") {
		lat += d.factLat
	}

	code := 200

	d.mu.Lock()

	d.reqs = append(d.reqs, mwsTestRequest{time.Since(d.start), host, r.Method, path})
	hook := d.hook

	d.mu.Unlock()

	if hook != nil {
		c, extra := hook(host, r.Method, path)

		if c != 0 {
			code = c
		}

		lat += extra
	}

	wait := time.After(lat)

	if lat == 0 {
		c := make(chan time.Time, 1)
		c <- time.Now()
		wait = c
	}

	select {
	case <-wait:
	case <-r.Context().Done():
		return nil, r.Context().Err()
	}

	d.mu.Lock()

	defer d.mu.Unlock()

	out, hdr := "{}", http.Header{}
	mk := func() *http.Response {
		return &http.Response{StatusCode: code, Header: hdr, Body: io.NopCloser(strings.NewReader(out)), Request: r}
	}

	if code != 200 {
		return mk(), nil
	}

	if host == "ctrl.test" {
		switch {
		case strings.HasSuffix(path, "show/system/mode"):
			out = `{"active":"router","selected":"router"}`
		case strings.HasSuffix(path, "show/version"):
			out = `{"ndw":{"components":"base,mws"}}`

			if d.plain {
				out = `{"ndw":{"components":"base"}}`
			}
		case strings.Contains(path, `"auth-url"`):
			for _, e := range d.exts {
				if strings.Contains(path, e.cid) {
					out = fmt.Sprintf(`[{"mws":{"member":{"auth-url":{"url":"https://%s.keenetic.io/auth?x-ndma-tkn=t"}}}}]`, e.cid)
				}
			}
		case strings.Contains(path, `"member"`):
			if d.listFail {
				code = 500

				return mk(), nil
			}

			l := []string{}

			for _, e := range d.exts {
				if e.absent {
					continue
				}

				if e.gone {
					l = append(l, fmt.Sprintf(`{"cid":%q,"mac":%q,"known-host":%q,"fqdn":"%s.keenetic.io","fqdn-certificate-valid":true,"capabilities":{"auth-token":true}}`, e.cid, e.mac, e.name, e.cid))

					continue
				}

				up := time.Since(e.boot).Seconds()

				if !e.frozen.IsZero() {
					up = e.frozen.Sub(e.boot).Seconds()
				}

				l = append(l, fmt.Sprintf(`{"cid":%q,"mac":%q,"known-host":%q,"ip":"192.0.2.9","fqdn":"%s.keenetic.io","fqdn-certificate-valid":true,"capabilities":{"auth-token":true},"backhaul":{"ap":"x"},"system":{"uptime":"%d"}}`, e.cid, e.mac, e.name, e.cid, int(up)))
			}

			out = `[{"show":{"mws":{"member":[` + strings.Join(l, ",") + `]}}}]`
		case strings.Contains(path, `"clock"`):
			out = `[{"show":{"clock":{"date":{"tz":[{"locality":"UTC"}]}}}}]`

			if d.zone != "" {
				out = strings.Replace(out, "UTC", d.zone, 1)
			}
		case strings.HasSuffix(path, "show/log"):
			if r.Method != "DELETE" {
				out = d.logJSON(d.log, "ctrl", r.Method)
			}
		case strings.HasSuffix(path, "show/interface"):
			out = d.interfaceJSON(host)

			d.interfaceOnce.Do(func() {
				if d.interfaceRead != nil {
					close(d.interfaceRead)
				}
			})
		case strings.HasSuffix(path, "show/mws/log"):
			if r.Method != "DELETE" && d.failMWS {
				code = http.StatusInternalServerError

				return mk(), nil
			}

			out = d.mwsJSON(r.Method)
		}

		return mk(), nil
	}

	for _, e := range d.exts {
		if !strings.HasPrefix(host, e.cid+".") {
			continue
		}

		if e.dead {
			return nil, fmt.Errorf("no route to host")
		}

		switch {
		case path == "/auth":
			hdr.Add("Set-Cookie", "__Host-x=1; Path=/; Secure")
		case strings.HasSuffix(path, "show/interface"):
			out = d.interfaceJSON(host)
		case strings.HasSuffix(path, "show/log"):
			if r.Method != "DELETE" {
				out = d.logJSON(e.log, e.cid, r.Method)
			}
		}
	}

	return mk(), nil
}
func (d *mwsTestDevice) mwsJSON(method string) string {
	from := d.mwsCursor

	if method == "POST" {
		from = 0
	}

	parts := []string{}
	ids := make([]int, 0, len(d.mwsLog))

	for id := range d.mwsLog {
		ids = append(ids, id)
	}

	sort.Ints(ids)

	for _, id := range ids {
		if id > from {
			parts = append(parts, fmt.Sprintf(`%q:%s`, strconv.Itoa(id), d.mwsLog[id]))

			if id > d.mwsCursor {
				d.mwsCursor = id
			}
		}
	}

	return `{"log":{` + strings.Join(parts, ",") + `}}`
}
func (d *mwsTestDevice) interfaceJSON(host string) string {
	if host == "ctrl.test" {
		return `{"interfaces":[{"id":"GigabitEthernet0/0","type":"Port","label":"1","description":"Broadband connection"},{"id":"WifiMaster1/AccessPoint0","type":"AccessPoint","mac":"02:10:00:00:00:ff"}]}`
	}

	for index, member := range d.exts {
		if strings.HasPrefix(host, member.cid+".") {
			return fmt.Sprintf(`{"interfaces":[{"id":"GigabitEthernet0/0","type":"Port","label":"1"},{"id":"WifiMaster0/AccessPoint0","type":"AccessPoint","mac":%q}]}`, mwsTestExtenderAP(index))
		}
	}

	return mwsTestPorts
}
func (d *mwsTestDevice) count(from, to time.Duration, host, sub string) int {
	d.mu.Lock()

	defer d.mu.Unlock()

	n := 0

	for _, r := range d.reqs {
		if r.at >= from && r.at < to && strings.Contains(r.host, host) && strings.Contains(r.method+" "+r.path, sub) {
			n++
		}
	}

	return n
}

type mwsTestStore struct {
	mu   sync.Mutex
	doc  model.Document
	fail bool
}

func (s *mwsTestStore) State() model.StoreState { return model.StateOK }
func (s *mwsTestStore) Snapshot() (model.Document, error) {
	s.mu.Lock()

	defer s.mu.Unlock()

	if s.doc.Controller != nil {
		c := *s.doc.Controller

		return model.Document{Controller: &c}, nil
	}

	return model.Document{}, nil
}
func (s *mwsTestStore) ReplaceController(r model.TokenRecord) error {
	s.mu.Lock()

	defer s.mu.Unlock()

	if s.fail {
		return fmt.Errorf("disk full")
	}

	s.doc.Controller = &r

	return nil
}
func (s *mwsTestStore) DeleteController() error {
	s.mu.Lock()

	defer s.mu.Unlock()

	s.doc.Controller = nil

	return nil
}

type mwsTestEnabled struct {
	mu      sync.Mutex
	on, set bool
	fail    bool
}

func (e *mwsTestEnabled) PersistentRCIEnabled() (bool, bool) {
	e.mu.Lock()

	defer e.mu.Unlock()

	return e.on, e.set
}
func (e *mwsTestEnabled) SetPersistentRCIEnabled(v bool) error {
	e.mu.Lock()

	defer e.mu.Unlock()

	if e.fail {
		return fmt.Errorf("enabled state write failed")
	}

	e.on, e.set = v, true

	return nil
}

type mwsTestMode rcisession.AuthMode

func (m mwsTestMode) Mode() rcisession.AuthMode                  { return rcisession.AuthMode(m) }
func (m mwsTestMode) Detect(context.Context) rcisession.AuthMode { return rcisession.AuthMode(m) }

type mwsTestTester struct{}

func (mwsTestTester) Test(context.Context, string) (rcisession.ControllerVerdict, error) {
	return rcisession.ControllerValid, nil
}

type mwsTestRig struct {
	dev     *mwsTestDevice
	svc     *rcisession.Service
	life    *eventLifecycle
	co      *coordinator.Coordinator
	store   *mwsTestStore
	enabled *mwsTestEnabled
	bus     *events.Bus
	cancel  func()
	closed  bool
}

func newMWSTestRig(t *testing.T, dev *mwsTestDevice, mode rcisession.AuthMode, knownFacts, enabled bool) *mwsTestRig {
	t.Helper()

	logger := slog.New(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelError}))
	ctx, cancel := context.WithCancel(context.Background())
	client := &http.Client{Transport: dev, Timeout: 30 * time.Second}
	r := &mwsTestRig{dev: dev, store: &mwsTestStore{}, enabled: &mwsTestEnabled{on: enabled, set: true}, cancel: cancel}

	if mode == rcisession.AuthModeToken {
		r.store.doc.Controller = &model.TokenRecord{Token: "tok", Support: model.SupportSupported}
	}

	facts := devicemode.NewStore(devicemode.Options{Context: ctx, Logger: logger})
	svc, err := rcisession.NewService(rcisession.ServiceConfig{
		Store: r.store, HTTPClient: client, ProxyHTTPClient: client, ControllerURL: "http://ctrl.test", MaxResponseBytes: 1 << 20,
		OperationTimeout: 30 * time.Second, Manager: sessionmanager.New(sessionmanager.Options{Context: ctx}), EnabledStore: r.enabled,
		AuthModeSource: mwsTestMode(mode), DeviceFacts: facts, Logger: logger,
	})
	if err != nil {
		t.Fatal(err)
	}

	r.svc = svc

	if knownFacts {
		svc.LearnDeviceFacts(ctx)
	}

	root := t.TempDir()
	st, err := state.Open(root + "/state/state.json")
	if err != nil {
		t.Fatal(err)
	}

	r.co = coordinator.New(coordinator.Config{Service: svc, Store: st, RuntimeRoot: root + "/run",
		Registry:   registry.NewWithLogger(st, root+"/plugins", root+"/builtins", logger),
		Reconciler: rcisessionsocket.NewReconciler(rcisessionsocket.Config{Logger: logger}, svc), Establisher: establisher.Establisher{AuthURLer: svc, HTTPClient: client, MaxResponseBytes: 1 << 20},
		Heartbeat: heartbeat.Probe{Timeout: 5 * time.Second}, Logger: logger, Parent: ctx})
	rc, err := newControllerRCIClient(svc.Do)
	if err != nil {
		t.Fatal(err)
	}

	r.bus = events.NewBus()
	norm := events.NewNormalizer(time.Now, nil)
	r.life = &eventLifecycle{bus: r.bus, normalizer: norm, internal: events.NewInternalPublisher(r.bus, norm),
		ingest: events.NewDeduplicatingPublisher(r.bus, events.NewDeduplicator(time.Now)), selfUpdate: stubSelfUpdateStatus{}, selfUpdateStateDir: t.TempDir(),
		rciClient: rc, session: svc, logger: logger,
		startSession:       func(f func(coordinator.EnumerationResult)) { r.co.SetEnumerationObserver(f); r.co.Start() },
		requestEnumeration: r.co.RequestEnumeration}
	r.life.snapshotMembers = r.co.SnapshotMembers

	return r
}

func TestEventLifecycleLoadsWANDescriptionsAtSessionStart(t *testing.T) {
	device := newMWSTestDevice(0)
	rig := newMWSTestRig(t, device, rcisession.AuthModeToken, true, true)

	defer rig.close()

	rig.start(t)

	_, err := rig.life.normalizer.NormalizeHook(events.HookRequest{
		Hook: "ifipchanged.d",
		Payload: map[string]any{
			"interface": "GigabitEthernet0/0", "systemName": "ppp0", "address": "192.0.2.1",
			"mask": "255.255.255.0", "link": "up", "connected": true,
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	deadline := time.NewTimer(2 * time.Second)

	defer deadline.Stop()

	ticker := time.NewTicker(time.Millisecond)

	defer ticker.Stop()

	for {
		event, normalizeErr := rig.life.normalizer.NormalizeHook(events.HookRequest{
			Hook: "wan.d", Action: "stop", Payload: map[string]any{"interface": "ppp0"},
		})

		if normalizeErr != nil {
			t.Fatal(normalizeErr)
		}

		var payload contractEvents.WanDisconnectedPayload

		if err := json.Unmarshal(event.Payload, &payload); err != nil {
			t.Fatal(err)
		}

		if payload.Label != nil {
			if *payload.Label != "Broadband connection" {
				t.Fatalf("WAN label = %q; want connection description loaded by lifecycle", *payload.Label)
			}

			return
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatal("WAN connection label did not become available after the interface request")
		}
	}
}
func (r *mwsTestRig) start(t *testing.T) {
	if err := r.life.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
}
func (r *mwsTestRig) close() {
	if r.closed {
		return
	}

	r.closed = true

	r.life.Close()
	r.co.Close()
	r.cancel()
}
func (r *mwsTestRig) rows() []string {
	filter, _ := events.ParseTopicFilter([]string{"mws", "wifi", "port"})
	snap, _ := r.bus.Snapshot("", filter)
	out := []string{}

	for _, e := range snap {
		var p map[string]any
		_ = json.Unmarshal(e.Payload, &p)
		out = append(out, fmt.Sprintf("%s t=%.0fs cid=%v reason=%v", e.Topic, time.UnixMilli(e.Ts).Sub(r.dev.start).Seconds(), p["cid"], p["reason"]))
	}

	return out
}

func mwsTopicRows(rows []string, topic string) []string {
	matched := []string{}

	for _, row := range rows {
		if strings.HasPrefix(row, topic+" ") {
			matched = append(matched, row)
		}
	}

	return matched
}

func mwsEventSeconds(t *testing.T, row, topic string) float64 {
	t.Helper()

	field := strings.SplitN(strings.TrimPrefix(row, topic+" t="), "s ", 2)[0]
	seconds, err := strconv.ParseFloat(field, 64)
	if err != nil {
		t.Fatalf("event time in %q: %v", row, err)
	}

	return seconds
}

func mwsWaitForTopic(t *testing.T, r *mwsTestRig, topic string, count int) []string {
	t.Helper()
	synctest.Wait()

	rows := r.rows()

	if len(mwsTopicRows(rows, topic)) >= count {
		return rows
	}

	t.Fatalf("topic %s has %d rows, want at least %d; rows=%q", topic, len(mwsTopicRows(rows, topic)), count, rows)

	return nil
}

const mwsTestPorts = `{"GigabitEthernet0/0":{"id":"GigabitEthernet0/0","type":"Port","label":"1","link":"up"}}`
const mwsTestControllerAP = "02:10:00:00:00:ff"

func mwsTestExtenderAP(index int) string { return fmt.Sprintf("02:10:00:00:00:%02x", index+1) }

const mwsLeaveLine = `Network::Interface::Mtk::WifiMonitor: "WifiMaster1/Backhaul0": STA(52:ff:20:00:00:01) had disassociated (reason: x).`
const mwsJoinLine = `Network::Interface::Mtk::WifiMonitor: "WifiMaster1/Backhaul0": STA(52:ff:20:00:00:01) had associated.`

// 1. Start of mndwd with extenders up and device facts not known yet (the normal start).
func TestMWSRuntimeAdoptsSessionsAndMembersAtStartup(t *testing.T) {
	for _, known := range []bool{true, false} {
		for _, ext := range []time.Duration{50 * time.Millisecond, 300 * time.Millisecond, 1500 * time.Millisecond} {
			synctest.Test(t, func(t *testing.T) {
				d := newMWSTestDevice(2)
				d.extLat = ext
				r := newMWSTestRig(t, d, rcisession.AuthModeNone, known, true)

				r.start(t)

				defer r.close()

				time.Sleep(20 * time.Second)
				// reboot of extender 1 seen in the controller log
				d.set(func() { d.exts[0].dead, d.exts[0].frozen = true, time.Now() })
				d.line(mwsLeaveLine)
				time.Sleep(50 * time.Second)
				d.set(func() {
					d.exts[0].dead, d.exts[0].frozen = false, time.Time{}
					d.exts[0].boot = time.Now()
					d.exts[0].log = map[int]string{1: "boot"}
				})
				d.line(mwsJoinLine)
				time.Sleep(120 * time.Second)

				live := 0

				for _, m := range r.svc.SessionManager().Snapshot().Members {
					if m.State == sessionmanager.StateLive {
						live++
					}
				}

				t.Logf("facts known at start=%v extender latency=%v: live sessions=%d; ext1 show/log requests in 20 s=%d ext2 in 190 s=%d; member lists in 20 s=%d", known, ext, live,
					d.count(0, 20*time.Second, "cid-1", "show/log"), d.count(0, 190*time.Second, "cid-2", "show/log"), d.count(0, 20*time.Second, "ctrl", `"member":{}`))

				rows := r.rows()
				disconnected := mwsTopicRows(rows, "mws.extender_disconnected")
				connected := mwsTopicRows(rows, "mws.extender_connected")

				if live != 2 || d.count(0, 20*time.Second, "cid-1", "show/log") == 0 {
					t.Fatalf("startup did not start both live sessions and extender readers: live=%d requests=%d", live, d.count(0, 20*time.Second, "cid-1", "show/log"))
				}

				if len(disconnected) != 1 || len(connected) != 1 || len(mwsTopicRows(rows, "mws.extender_added")) != 0 || len(mwsTopicRows(rows, "mws.session_up")) != 0 {
					t.Fatalf("restart rows = %#v; want one confirmed disconnect/connect and no startup replay", rows)
				}

				if at := mwsEventSeconds(t, disconnected[0], "mws.extender_disconnected"); at < 20 || at > 30 {
					t.Fatalf("disconnect evidence time = %.1f s, want 20..30 s", at)
				}

				if at := mwsEventSeconds(t, connected[0], "mws.extender_connected"); at < 70 || at > 80 {
					t.Fatalf("connect evidence time = %.1f s, want 70..80 s", at)
				}
			})
		}
	}
}

func (d *mwsTestDevice) stamp() string {
	loc := time.UTC

	if d.zone != "" {
		loc, _ = time.LoadLocation(d.zone)
	}

	return time.Now().In(loc).Format("Jan _2 15:04:05")
}

func TestControllerReader401InvalidatesWithoutWaitingForItsOwnDelete(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		device := newMWSTestDevice(1)
		device.latency, device.extLat = 0, 0
		rig := newMWSTestRig(t, device, rcisession.AuthModeToken, true, true)

		rig.start(t)

		defer rig.close()

		epoch := rig.svc.ControllerEpoch()

		time.Sleep(1500 * time.Millisecond)
		device.set(func() {
			device.hook = func(host, _ string, path string) (int, time.Duration) {
				if host == "ctrl.test" && strings.HasSuffix(path, "/show/mws/log") {
					return http.StatusUnauthorized, 0
				}

				return 0, 0
			}
		})
		time.Sleep(5 * time.Second)

		document, _ := rig.store.Snapshot()

		if document.Controller == nil || document.Controller.Support != model.SupportInvalid || rig.svc.ControllerEpoch() != epoch+1 {
			t.Fatalf("token after controller log 401 = %#v epoch=%d, want invalid at %d", document.Controller, rig.svc.ControllerEpoch(), epoch+1)
		}

		done := make(chan struct{})

		go func() { rig.close(); close(done) }()

		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("Close waited for the reader to DELETE after its controller token was refused")
		}
	})
}

func TestFeatureDisableStopsReadersAndReenableRefreshesState(t *testing.T) {
	for phase := range 10 {
		t.Run(fmt.Sprintf("phase%d", phase), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				device := newMWSTestDevice(2)
				device.latency, device.extLat = 0, 0
				device.extLat = 1200 * time.Millisecond
				rig := newMWSTestRig(t, device, rcisession.AuthModeNone, true, true)

				rig.start(t)

				defer rig.close()

				time.Sleep(30*time.Second + time.Duration(phase)*100*time.Millisecond)

				if mwsLive(rig) != 2 || len(rig.co.SnapshotMembers(rig.svc.ControllerEpoch())) != 2 {
					t.Fatalf("rig not ready before disable: live=%d members=%d", mwsLive(rig), len(rig.co.SnapshotMembers(rig.svc.ControllerEpoch())))
				}

				if _, err := rig.svc.SetTokenlessEnabled(context.Background(), mwsTestTester{}, false); err != nil {
					t.Fatal(err)
				}

				rows := mwsWaitForTopic(t, rig, "mws.session_down", 2)
				disabled := 0

				for _, row := range rows {
					if strings.HasPrefix(row, "mws.session_down ") && strings.Contains(row, "reason=disabled") {
						disabled++
					}
				}

				if disabled != 2 {
					t.Fatalf("disabled session_down rows=%d, want one per extender; rows=%q", disabled, rows)
				}

				offAt := time.Since(device.start)

				synctest.Wait()

				controllerRequests := device.count(0, offAt+time.Nanosecond, "ctrl", "POST /rci/show/mws/log")
				extenderRequests := device.count(0, offAt+time.Nanosecond, "cid-", "/rci/show/log")

				time.Sleep(5 * time.Second)

				if got := device.count(0, offAt+5*time.Second, "ctrl", "POST /rci/show/mws/log"); got != controllerRequests {
					t.Fatalf("controller MWS log continued while off: %d new POSTs", got-controllerRequests)
				}

				if got := device.count(0, offAt+5*time.Second, "cid-", "/rci/show/log"); got != extenderRequests {
					t.Fatalf("extender log readers continued while off: %d new requests", got-extenderRequests)
				}

				if _, err := rig.svc.SetTokenlessEnabled(context.Background(), mwsTestTester{}, true); err != nil {
					t.Fatal(err)
				}

				onAt := time.Since(device.start)

				time.Sleep(12 * time.Second)

				if got := device.count(onAt, onAt+12*time.Second, "ctrl", `"member":{}`); got == 0 {
					t.Fatal("feature-on did not refresh members within 12 s")
				}

				if got := device.count(onAt, onAt+12*time.Second, "cid-1", "/rci/show/log"); got == 0 {
					t.Fatal("feature-on did not restart extender readers within 12 s")
				}

				device.down(0)
				device.line(mwsLeaveLine)
				time.Sleep(50 * time.Second)
				device.up(0)
				device.line(mwsJoinLine)
				time.Sleep(120 * time.Second)

				events := rig.rows()

				if len(mwsTopicRows(events, "mws.extender_disconnected")) != 1 || len(mwsTopicRows(events, "mws.extender_connected")) != 1 {
					t.Fatalf("restart after feature toggle = %#v, want one disconnect/connect pair", events)
				}
			})
		})
	}
}

func TestFailedControllerSaveRestartsExistingReaders(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		device := newMWSTestDevice(1)
		device.latency, device.extLat = 0, 0
		rig := newMWSTestRig(t, device, rcisession.AuthModeToken, true, true)

		rig.start(t)

		defer rig.close()

		time.Sleep(30 * time.Second)

		rig.store.mu.Lock()

		rig.store.fail = true

		rig.store.mu.Unlock()

		if _, err := rig.svc.SaveController(context.Background(), mwsTestTester{}, "replacement"); err == nil {
			t.Fatal("SaveController succeeded while token store was configured to fail")
		}

		afterFailure := time.Since(device.start)

		time.Sleep(10 * time.Minute)

		if got := device.count(afterFailure, afterFailure+10*time.Minute, "ctrl", "POST /rci/show/mws/log"); got == 0 {
			t.Fatal("controller MWS reader did not resume after failed token save")
		}

		if got := device.count(afterFailure, afterFailure+10*time.Minute, "cid-1", "/rci/show/log"); got == 0 {
			t.Fatal("extender reader did not resume after failed token save")
		}
	})
}

func TestFailedFeatureDisableRestartsExistingReaders(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		device := newMWSTestDevice(1)
		device.latency, device.extLat = 0, 0
		rig := newMWSTestRig(t, device, rcisession.AuthModeNone, true, true)

		rig.start(t)

		defer rig.close()

		time.Sleep(30 * time.Second)

		if mode := rig.svc.DetectAuthMode(context.Background()); mode != rcisession.AuthModeNone {
			t.Fatalf("detected auth mode = %s; want tokenless", mode)
		}

		rig.life.syncController(false)
		synctest.Wait()

		rig.enabled.mu.Lock()

		rig.enabled.fail = true

		rig.enabled.mu.Unlock()

		if _, err := rig.svc.SetTokenlessEnabled(context.Background(), mwsTestTester{}, false); err == nil {
			t.Fatal("feature disable succeeded while enabled-state store was configured to fail")
		}

		if !rig.svc.Enabled() {
			t.Fatal("failed feature disable changed the active feature state")
		}

		failedAt := time.Since(device.start)

		time.Sleep(30 * time.Second)

		if got := device.count(failedAt, failedAt+30*time.Second, "ctrl", "POST /rci/show/mws/log"); got == 0 {
			t.Fatal("controller MWS reader did not resume after failed feature disable")
		}

		if got := device.count(failedAt, failedAt+30*time.Second, "cid-1", "/rci/show/log"); got == 0 {
			t.Fatal("extender reader did not resume after failed feature disable")
		}
	})
}

func TestControllerEpochRefreshesMembersAndTokenDeleteStopsReaders(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		device := newMWSTestDevice(1)
		device.latency, device.extLat = 0, 0
		rig := newMWSTestRig(t, device, rcisession.AuthModeToken, true, true)

		rig.start(t)

		defer rig.close()

		time.Sleep(63 * time.Second)

		beforeReplace := time.Since(device.start)

		if _, err := rig.svc.SaveController(context.Background(), mwsTestTester{}, "replacement"); err != nil {
			t.Fatal(err)
		}

		time.Sleep(30 * time.Second)

		if got := device.count(beforeReplace, beforeReplace+30*time.Second, "ctrl", `"member":{}`); got == 0 {
			t.Fatal("new controller epoch did not get a fresh member list inside 30 s")
		}

		if got := device.count(beforeReplace, beforeReplace+30*time.Second, "cid-1", "/rci/show/log"); got == 0 {
			t.Fatal("new controller epoch did not restart extender reader")
		}

		time.Sleep(60 * time.Second)

		if err := rig.svc.DeleteController(); err != nil {
			t.Fatal(err)
		}

		time.Sleep(time.Millisecond)

		deletedAt := time.Since(device.start)
		rows := mwsWaitForTopic(t, rig, "mws.session_down", 1)
		disabled := 0

		for _, row := range rows {
			if strings.HasPrefix(row, "mws.session_down ") && strings.Contains(row, "reason=disabled") {
				disabled++
			}
		}

		if disabled != 1 {
			t.Fatalf("token deletion emitted %d disabled rows, want one", disabled)
		}

		time.Sleep(5 * time.Second)

		if got := device.count(deletedAt, deletedAt+5*time.Second, "ctrl", "POST /rci/show/mws/log"); got != 0 {
			t.Fatalf("controller MWS log continued after token deletion: %d requests", got)
		}

		if got := device.count(deletedAt, deletedAt+5*time.Second, "cid-1", "/rci/show/log"); got != 0 {
			t.Fatalf("extender log continued after token deletion: %d requests", got)
		}
	})
}

func TestMWSClientMovesAndLogFallbackRecovers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		device := newMWSTestDevice(2)
		device.latency, device.extLat = 0, 0
		rig := newMWSTestRig(t, device, rcisession.AuthModeNone, true, true)

		rig.start(t)

		defer rig.close()

		time.Sleep(5 * time.Second)

		client := "02:40:00:00:00:01"

		device.clientLine(client, mwsTestExtenderAP(0), `""`, 1)
		time.Sleep(4 * time.Second)
		device.clientLine(client, mwsTestExtenderAP(1), fmt.Sprintf(`{"ap":%q,"band":1}`, mwsTestExtenderAP(0)), 0)
		time.Sleep(4 * time.Second)

		moves := mwsClientEvents(t, rig, contractEvents.TopicWifiClientMove)

		if len(moves) != 1 || moves[0]["from_node"] != "cid-1" || moves[0]["node"] != "cid-2" {
			t.Fatalf("initial node move events = %#v, want cid-1 to cid-2 once", moves)
		}

		memberListsBefore := device.count(0, time.Since(device.start), "ctrl", `"member":{}`)

		device.set(func() { device.listFail = true })
		device.line(mwsLeaveLine)
		time.Sleep(12 * time.Second)

		memberListsAfter := device.count(0, time.Since(device.start), "ctrl", `"member":{}`)

		if memberListsAfter <= memberListsBefore {
			t.Fatal("tracker list request did not reach the controller coordinator")
		}

		retainedClient := "02:40:00:00:00:03"

		device.clientLine(retainedClient, mwsTestExtenderAP(0), `""`, 1)
		time.Sleep(4 * time.Second)

		joins := mwsClientEvents(t, rig, contractEvents.TopicWifiClientJoin)

		if len(joins) != 1 || joins[0]["mac"] != retainedClient || joins[0]["node"] != "cid-1" {
			t.Fatalf("client event after failed member list = %#v, want AP mapping retained", joins)
		}

		controllerOnlyClient := "02:40:00:00:00:04"

		device.line(fmt.Sprintf(`Network::Interface::Mtk::WifiMonitor: "WifiMaster1/AccessPoint0": STA(%s) had associated.`, controllerOnlyClient))
		time.Sleep(4 * time.Second)

		for _, join := range mwsClientEvents(t, rig, contractEvents.TopicWifiClientJoin) {
			if join["mac"] == controllerOnlyClient {
				t.Fatal("controller client log published while the MWS client log was healthy")
			}
		}

		device.set(func() { device.failMWS = true })
		time.Sleep(10 * time.Second)
		device.line(`Network::Interface::Mtk::WifiMonitor: "WifiMaster1/AccessPoint0": STA(02:40:00:00:00:02) had associated.`)
		device.line(`Network::Interface::Mtk::WifiMonitor: "WifiMaster1/AccessPoint0": STA(02:40:00:00:00:02) had disassociated (reason: x).`)
		time.Sleep(4 * time.Second)

		joins = mwsClientEvents(t, rig, contractEvents.TopicWifiClientJoin)
		leaves := mwsClientEvents(t, rig, contractEvents.TopicWifiClientLeave)

		if len(joins) != 2 || len(leaves) != 1 || joins[1]["mac"] != "02:40:00:00:00:02" || leaves[0]["mac"] != "02:40:00:00:00:02" {
			t.Fatalf("controller-log fallback join/leave = %#v / %#v, want one each", joins, leaves)
		}

		device.set(func() { device.failMWS = false })
		time.Sleep(4 * time.Second)
		device.clientLine(client, mwsTestControllerAP, fmt.Sprintf(`{"ap":%q,"band":0}`, mwsTestExtenderAP(1)), 1)
		time.Sleep(4 * time.Second)

		moves = mwsClientEvents(t, rig, contractEvents.TopicWifiClientMove)

		if len(moves) != 2 || moves[1]["from_node"] != "cid-2" || moves[1]["node"] != nil {
			t.Fatalf("recovered MWS log move events = %#v, want one cid-2 to controller move", moves)
		}
	})
}

func mwsClientEvents(t *testing.T, rig *mwsTestRig, topic contractEvents.Topic) []map[string]any {
	t.Helper()

	filter, err := events.ParseTopicFilter([]string{"wifi"})
	if err != nil {
		t.Fatal(err)
	}

	snapshot, err := rig.bus.Snapshot("", filter)
	if err != nil {
		t.Fatal(err)
	}

	matched := []map[string]any{}

	for _, event := range snapshot {
		if event.Topic != topic {
			continue
		}

		var payload map[string]any

		if err := json.Unmarshal(event.Payload, &payload); err != nil {
			t.Fatal(err)
		}

		matched = append(matched, payload)
	}

	return matched
}

func TestControllerLogWakeAndTimezoneForMWSAndPlainRouters(t *testing.T) {
	for _, plain := range []bool{false, true} {
		t.Run(map[bool]string{false: "mws", true: "plain"}[plain], func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				device := newMWSTestDevice(0)
				device.latency, device.extLat, device.zone, device.plain = 0, 0, "Europe/Moscow", plain
				rig := newMWSTestRig(t, device, rcisession.AuthModeNone, false, false)

				rig.start(t)

				defer rig.close()

				time.Sleep(10 * time.Second)

				if _, err := rig.svc.SetTokenlessEnabled(context.Background(), mwsTestTester{}, true); err != nil {
					t.Fatal(err)
				}

				wakeAt := time.Since(device.start)

				time.Sleep(3 * time.Second)

				if got := device.count(wakeAt, wakeAt+3*time.Second, "ctrl", "/rci/show/log"); got == 0 {
					t.Fatal("controller log poller did not wake within 3 s of feature-on")
				}

				if plain {
					if got := device.count(wakeAt, wakeAt+3*time.Second, "ctrl", "/rci/show/mws/log"); got != 0 {
						t.Fatalf("plain router received %d MWS log requests", got)
					}

					if got := device.count(wakeAt, wakeAt+3*time.Second, "ctrl", `"member":{}`); got != 0 {
						t.Fatalf("plain router received %d MWS member requests", got)
					}
				}

				device.line(`Network::Interface::Switch: "GigabitEthernet0/0": switch link up at port 1 (100FD/AN).`)

				now := time.Now()

				time.Sleep(4 * time.Second)

				filter, _ := events.ParseTopicFilter([]string{"port"})
				snapshot, _ := rig.bus.Snapshot("", filter)

				if len(snapshot) != 1 {
					t.Fatalf("port rows for plain=%v: got %d, want one", plain, len(snapshot))
				}

				if delta := time.UnixMilli(snapshot[0].Ts).Sub(now); delta < -5*time.Second || delta > 5*time.Second {
					t.Fatalf("port timestamp offset %v with device zone Europe/Moscow", delta)
				}
			})
		})
	}
}

func TestControllerTimerChangeWakesLogPoller(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		device := newMWSTestDevice(0)
		rig := newMWSTestRig(t, device, rcisession.AuthModeNone, true, false)

		defer rig.cancel()

		runtime := mwsevents.NewRuntime(mwsevents.RuntimeConfig{Publisher: events.NewBus(), Normalizer: events.NewNormalizer(nil, nil)})

		runtime.Start(context.Background())

		defer runtime.Close()

		lifecycle := &eventLifecycle{session: rig.svc, mws: runtime}

		lifecycle.syncController(false)

		controllerWake := make(chan bool, 1)
		logWake := make(chan struct{}, 1)
		ctx, cancel := context.WithCancel(context.Background())

		defer cancel()

		controllerDone := make(chan struct{})

		go func() {
			defer close(controllerDone)

			lifecycle.watchController(ctx, controllerWake, logWake)
		}()

		rig.enabled.mu.Lock()

		rig.enabled.on = true

		rig.enabled.mu.Unlock()
		time.Sleep(time.Second)

		select {
		case <-logWake:
		case <-time.After(time.Second):
			t.Fatal("controller timer transition did not wake the log poller")
		}

		cancel()
		<-controllerDone
	})
}
