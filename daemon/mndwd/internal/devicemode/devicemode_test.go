package devicemode

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/manifest"
)

// dev3811Mode is the router's answer to GET /rci/show/system/mode, captured on 2026-12-08.
const dev3811Mode = `{"active": "router", "selected": "router", "supported": "router, extender", "hw_controlled": false, "hw_locked": false}`

const (
	extenderMode     = `{"active":"extender","selected":"extender"}`
	versionWithMWS   = `{"release":"5.01.C.6.0-1","ndw":{"features":"wifi5ghz","components":"acl,base,corewireless,mws,ssh"}}`
	versionWithoutMW = `{"release":"5.01.C.6.0-1","ndw":{"features":"wifi5ghz","components":"acl,base,corewireless,ssh"}}`
)

func TestParseModeReadsActive(t *testing.T) {
	cases := []struct {
		name string
		body string
		want Mode
	}{
		{"router", dev3811Mode, Mode{State: ModeRouter, Active: "router", Selected: "router"}},
		{"extender", extenderMode, Mode{State: ModeOther, Active: "extender", Selected: "extender"}},
		{"access point", `{"active":"ap"}`, Mode{State: ModeOther, Active: "ap"}},
		// selected is the mode after the next reboot; only active decides.
		{"router switching to extender", `{"active":"router","selected":"extender"}`, Mode{State: ModeRouter, Active: "router", Selected: "extender"}},
		{"extender switching to router", `{"active":"extender","selected":"router"}`, Mode{State: ModeOther, Active: "extender", Selected: "router"}},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			got, err := ParseMode([]byte(test.body))
			if err != nil {
				t.Fatalf("ParseMode: %v", err)
			}

			if got != test.want {
				t.Fatalf("ParseMode = %#v, want %#v", got, test.want)
			}
		})
	}
}

func TestParseModeRejectsAnswersWithoutActive(t *testing.T) {
	for _, body := range []string{
		``,
		`[]`,
		`[{"show":{"mws":{"member":[]}}}]`,
		`{}`,
		`{"active":""}`,
		`{"active":7}`,
		`{"status":[{"status":"error","code":"7405600","ident":"Command::Base","message":"no such command"}]}`,
	} {
		if mode, err := ParseMode([]byte(body)); err == nil {
			t.Errorf("ParseMode(%q) = %#v, want an error", body, mode)
		}
	}
}

func TestParseMWSComponent(t *testing.T) {
	cases := map[string]ComponentState{
		versionWithMWS:   ComponentPresent,
		versionWithoutMW: ComponentMissing,
		`{"ndw":{"components":"base, mws ,ssh"}}`: ComponentPresent,
		`{"ndw":{"components":"base,MWS"}}`:       ComponentPresent,
		`{"ndw":{"components":"base,mws-extra"}}`: ComponentMissing,
		`{"ndw":{"components":""}}`:               ComponentMissing,
	}

	for body, want := range cases {
		got, err := ParseMWSComponent([]byte(body))
		if err != nil {
			t.Fatalf("ParseMWSComponent(%s): %v", body, err)
		}

		if got != want {
			t.Errorf("ParseMWSComponent(%s) = %q, want %q", body, got, want)
		}
	}

	for _, body := range []string{``, `[]`, `{}`, `{"ndw":{}}`, `{"ndw":{"components":["mws"]}}`, `{"ndw":"mws"}`} {
		if state, err := ParseMWSComponent([]byte(body)); err == nil {
			t.Errorf("ParseMWSComponent(%q) = %q, want an error", body, state)
		}
	}
}

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()

	defer c.mu.Unlock()

	return c.now
}

func (c *fakeClock) Advance(duration time.Duration) {
	c.mu.Lock()

	c.now = c.now.Add(duration)

	c.mu.Unlock()
}

// fakeDevice answers the two reads by path and counts them.
type fakeDevice struct {
	mu      sync.Mutex
	answers map[string]string
	errs    map[string]error
	calls   map[string]int
}

func newFakeDevice(mode, version string) *fakeDevice {
	return &fakeDevice{answers: map[string]string{PathMode: mode, PathVersion: version}, errs: map[string]error{}, calls: map[string]int{}}
}

func (d *fakeDevice) read(_ context.Context, path string) ([]byte, error) {
	d.mu.Lock()

	defer d.mu.Unlock()

	d.calls[path]++

	if err := d.errs[path]; err != nil {
		return nil, err
	}

	return []byte(d.answers[path]), nil
}

func (d *fakeDevice) count(path string) int {
	d.mu.Lock()

	defer d.mu.Unlock()

	return d.calls[path]
}

func (d *fakeDevice) set(path, answer string, err error) {
	d.mu.Lock()

	d.answers[path] = answer
	d.errs[path] = err

	d.mu.Unlock()
}

func newTestStore(clock *fakeClock) *Store {
	return NewStore(Options{Now: clock.Now})
}

func TestStoreStartsUnknown(t *testing.T) {
	store := newTestStore(&fakeClock{now: time.Unix(1000, 0)})
	facts := store.Facts()

	if facts.Mode.State != ModeUnknown || facts.MWSComponent != ComponentUnknown {
		t.Fatalf("Facts = %#v, want both unknown", facts)
	}

	if store.Controller() {
		t.Fatal("unknown facts must not allow controller-only commands")
	}
}

func TestStoreAllowsControllerOnlyCommandsOnlyForARouterWithTheMWSComponent(t *testing.T) {
	cases := []struct {
		name    string
		mode    string
		version string
		want    bool
	}{
		{"router with mws", dev3811Mode, versionWithMWS, true},
		{"router without mws", dev3811Mode, versionWithoutMW, false},
		{"extender with mws", extenderMode, versionWithMWS, false},
		{"extender without mws", extenderMode, versionWithoutMW, false},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			store := newTestStore(&fakeClock{now: time.Unix(1000, 0)})

			store.Learn(context.Background(), "controller", newFakeDevice(test.mode, test.version).read)

			if got := store.Controller(); got != test.want {
				t.Fatalf("Controller() = %v, want %v (facts %#v)", got, test.want, store.Facts())
			}
		})
	}
}

func TestStoreKeepsKnownFactsWithoutReadingAgain(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	store := newTestStore(clock)
	device := newFakeDevice(extenderMode, versionWithMWS)

	store.Learn(context.Background(), "controller", device.read)

	clock.Advance(time.Hour)
	store.Learn(context.Background(), "controller", device.read)
	store.Learn(context.Background(), "cookie", device.read)

	if device.count(PathMode) != 1 || device.count(PathVersion) != 1 {
		t.Fatalf("reads = %d mode, %d version; want 1 each: known facts are kept for the process lifetime", device.count(PathMode), device.count(PathVersion))
	}

	want := Facts{Mode: Mode{State: ModeOther, Active: "extender", Selected: "extender"}, MWSComponent: ComponentPresent}

	if got := store.Facts(); got != want {
		t.Fatalf("Facts = %#v, want %#v", got, want)
	}
}

func TestStoreRetriesAtMostOncePerIntervalPerSourceAndOnlyTheUnknownFact(t *testing.T) {
	clock := &fakeClock{now: time.Unix(1000, 0)}
	store := newTestStore(clock)
	controller := newFakeDevice(dev3811Mode, "")
	cookie := newFakeDevice(`not json`, `not json`)

	controller.set(PathVersion, "", errors.New("timeout"))

	for range 5 {
		store.Learn(context.Background(), "controller", controller.read)
		store.Learn(context.Background(), "cookie", cookie.read)
	}

	if controller.count(PathVersion) != 1 || cookie.count(PathVersion) != 1 {
		t.Fatalf("version reads = %d controller, %d cookie; want 1 each inside the retry interval", controller.count(PathVersion), cookie.count(PathVersion))
	}

	if facts := store.Facts(); facts.Mode.State != ModeRouter || facts.MWSComponent != ComponentUnknown {
		t.Fatalf("Facts = %#v, want a known router with unknown components", facts)
	}

	clock.Advance(DefaultRetryInterval - time.Second)
	store.Learn(context.Background(), "controller", controller.read)

	if controller.count(PathVersion) != 1 {
		t.Fatalf("version reads = %d before the interval ends, want 1", controller.count(PathVersion))
	}

	controller.set(PathVersion, versionWithMWS, nil)
	clock.Advance(time.Second)
	store.Learn(context.Background(), "controller", controller.read)

	if controller.count(PathVersion) != 2 || controller.count(PathMode) != 1 {
		t.Fatalf("reads after the interval = %d version, %d mode; want 2 and 1 (the known mode is not read again)", controller.count(PathVersion), controller.count(PathMode))
	}

	if !store.Controller() {
		t.Fatalf("Facts = %#v, want a router with mws", store.Facts())
	}
}

func TestStoreNotifiesObserversWhenAFactIsLearned(t *testing.T) {
	store := newTestStore(&fakeClock{now: time.Unix(1000, 0)})
	notified := make(chan struct{}, 4)
	unsubscribe := store.Subscribe(func() { notified <- struct{}{} })
	device := newFakeDevice(dev3811Mode, "")

	device.set(PathVersion, "", errors.New("timeout"))
	store.Learn(context.Background(), "cookie", device.read)

	select {
	case <-notified:
	case <-time.After(5 * time.Second):
		t.Fatal("no notification after a read that learned the mode")
	}

	unsubscribe()
	device.set(PathVersion, versionWithMWS, nil)
	store.Learn(context.Background(), "controller", device.read)
	waitForFacts(t, store, Facts.Controller)
	time.Sleep(20 * time.Millisecond)

	if len(notified) != 0 {
		t.Fatalf("notifications after unsubscribe = %d, want 0", len(notified))
	}
}

func TestLearnWithCookieSendsTheOperatorCookieToTheDevice(t *testing.T) {
	var mu sync.Mutex
	var paths []string
	var cookies []string

	device := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		mu.Lock()

		paths = append(paths, request.Method+" "+request.URL.Path)
		cookies = append(cookies, request.Header.Get("Cookie"))

		mu.Unlock()

		if request.URL.Path == "/rci/show/version" {
			_, _ = writer.Write([]byte(versionWithMWS))

			return
		}

		_, _ = writer.Write([]byte(dev3811Mode))
	}))

	t.Cleanup(device.Close)

	store := NewStore(Options{CookieRead: CookieReader(device.Client(), device.URL)})

	store.LearnWithCookie(context.Background(), "")

	if len(paths) != 0 {
		t.Fatalf("a request without a cookie reached the device: %v", paths)
	}

	store.LearnWithCookie(context.Background(), "session=abc")

	slices.Sort(paths)

	if !slices.Equal(paths, []string{"GET /rci/show/system/mode", "GET /rci/show/version"}) {
		t.Fatalf("device saw %v", paths)
	}

	for _, cookie := range cookies {
		if cookie != "session=abc" {
			t.Fatalf("device saw cookie %q, want the operator's", cookie)
		}
	}

	if !store.Controller() {
		t.Fatalf("Facts = %#v, want a router with mws", store.Facts())
	}
}

func TestFetchTreatsANonSuccessAnswerAsAFailedRead(t *testing.T) {
	device := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusUnauthorized)
	}))

	t.Cleanup(device.Close)

	if _, err := Fetch(context.Background(), device.Client(), device.URL, PathMode, nil); err == nil {
		t.Fatal("Fetch accepted HTTP 401")
	}
}

func TestActivationBlockersNameEachMissingPart(t *testing.T) {
	type want = []backend.BlockerPrerequisite

	cases := []struct {
		name    string
		mode    string
		modeErr error
		version string
		verErr  error
		want    want
	}{
		{"router with mws", dev3811Mode, nil, versionWithMWS, nil, nil},
		{"extender with mws", extenderMode, nil, versionWithMWS, nil, want{backend.BlockerPrerequisiteRouterMode}},
		{"router without mws", dev3811Mode, nil, versionWithoutMW, nil, want{backend.BlockerPrerequisiteMWSComponent}},
		{"extender without mws", extenderMode, nil, versionWithoutMW, nil, want{backend.BlockerPrerequisiteRouterMode, backend.BlockerPrerequisiteMWSComponent}},
		{"nothing known", "", errors.New("down"), "", errors.New("down"), want{backend.BlockerPrerequisiteDeviceMode}},
		{"router, components unknown", dev3811Mode, nil, "", errors.New("down"), want{backend.BlockerPrerequisiteDeviceMode}},
		// A part known to be missing is named; the unknown part adds nothing more.
		{"extender, components unknown", extenderMode, nil, "", errors.New("down"), want{backend.BlockerPrerequisiteRouterMode}},
		{"mode unknown, no mws", "", errors.New("down"), versionWithoutMW, nil, want{backend.BlockerPrerequisiteMWSComponent}},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			store := newTestStore(&fakeClock{now: time.Unix(1000, 0)})
			device := newFakeDevice(test.mode, test.version)

			device.set(PathMode, test.mode, test.modeErr)
			device.set(PathVersion, test.version, test.verErr)
			store.Learn(context.Background(), "controller", device.read)

			got := store.ActivationBlockers("mws-page", manifest.MWSControllerCapability)

			if len(got) != len(test.want) {
				t.Fatalf("blockers = %#v, want prerequisites %v", got, test.want)
			}

			for index, blocker := range got {
				expected := backend.ActivationBlocker{
					Capability:   manifest.MWSControllerCapability,
					Reason:       backend.BlockerPrerequisiteUnavailable,
					Prerequisite: test.want[index],
				}

				if blocker != expected {
					t.Fatalf("blocker %d = %#v, want %#v", index, blocker, expected)
				}

				if !blocker.DeviceCondition() {
					t.Fatalf("blocker %#v must be a device condition", blocker)
				}
			}
		})
	}
}

func TestRegisteredGateBlocksMWSControllerOnly(t *testing.T) {
	store := newTestStore(&fakeClock{now: time.Unix(1000, 0)})
	gates := backend.NewActivationGateRegistry()

	store.RegisterActivationGates(gates)

	if gates.Satisfied("mws-page", []string{manifest.MWSControllerCapability}) {
		t.Fatal("the registered gate must block mws-controller while the device facts are unknown")
	}

	if !gates.Satisfied("other", []string{"events:wan"}) {
		t.Fatal("the gate must not touch other capabilities")
	}

	store.Learn(context.Background(), "controller", newFakeDevice(dev3811Mode, versionWithMWS).read)

	if !gates.Satisfied("mws-page", []string{manifest.MWSControllerCapability}) {
		t.Fatal("a router with mws must satisfy the gate")
	}
}

// blockingDevice holds every read until release is closed, or until the read's context ends.
type blockingDevice struct {
	*fakeDevice

	started chan string
	release chan struct{}
}

func newBlockingDevice(mode, version string) *blockingDevice {
	return &blockingDevice{fakeDevice: newFakeDevice(mode, version), started: make(chan string, 8), release: make(chan struct{})}
}

func (d *blockingDevice) read(ctx context.Context, path string) ([]byte, error) {
	d.started <- path

	select {
	case <-d.release:
		return d.fakeDevice.read(ctx, path)
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func waitForRead(t *testing.T, device *blockingDevice, path string) {
	t.Helper()

	select {
	case got := <-device.started:
		if got != path {
			t.Fatalf("read %q started, want %q", got, path)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("read %q never started", path)
	}
}

func waitForFacts(t *testing.T, store *Store, want func(Facts) bool) {
	t.Helper()

	deadline := time.Now().Add(5 * time.Second)

	for !want(store.Facts()) {
		if time.Now().After(deadline) {
			t.Fatalf("facts = %#v", store.Facts())
		}

		time.Sleep(5 * time.Millisecond)
	}
}

// A browser abort or a coordinator poke ends the caller's context: the caller stops waiting, but the read goes on
// on the store's own context, and it counts.
func TestAnEndedCallerStopsWaitingButTheReadGoesOn(t *testing.T) {
	store := NewStore(Options{})
	device := newBlockingDevice(dev3811Mode, versionWithMWS)
	ctx, cancel := context.WithCancel(context.Background())
	returned := make(chan struct{})

	go func() {
		store.Learn(ctx, "controller", device.read)
		close(returned)
	}()

	waitForRead(t, device, PathMode)
	cancel()

	select {
	case <-returned:
	case <-time.After(time.Second):
		t.Fatal("Learn kept waiting after its caller's context ended")
	}

	close(device.release)
	waitForFacts(t, store, Facts.Controller)
}

// A handler waits for the read at most the wait bound, then answers with what is known.
func TestLearnWithCookieWaitsAtMostTheWaitBound(t *testing.T) {
	device := newBlockingDevice(dev3811Mode, versionWithMWS)
	store := NewStore(Options{Wait: 50 * time.Millisecond, CookieRead: func(string) Reader { return device.read }})

	defer close(device.release)

	started := time.Now()

	store.LearnWithCookie(context.Background(), "session=abc")

	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("LearnWithCookie waited %v, want about the 50 ms bound", elapsed)
	}

	if missing := store.Facts().Missing(); !slices.Equal(missing, []backend.BlockerPrerequisite{backend.BlockerPrerequisiteDeviceMode}) {
		t.Fatalf("Missing = %v, want device-mode while the read is still running", missing)
	}
}

// A second source that asks while a read is running joins it: it neither queues its own reads behind it nor reads
// again right after it ends.
func TestASecondSourceJoinsTheRunningRead(t *testing.T) {
	store := NewStore(Options{})
	controller := newBlockingDevice(dev3811Mode, versionWithMWS)
	cookie := newFakeDevice(dev3811Mode, versionWithMWS)

	controller.set(PathMode, "", errors.New("device hangs, then fails"))
	controller.set(PathVersion, "", errors.New("device hangs, then fails"))

	done := make(chan struct{})

	go func() {
		store.Learn(context.Background(), "controller", controller.read)
		close(done)
	}()

	waitForRead(t, controller, PathMode)

	joined := make(chan struct{})

	go func() {
		store.Learn(context.Background(), "cookie", cookie.read)
		close(joined)
	}()

	time.Sleep(20 * time.Millisecond)
	close(controller.release)
	<-done
	<-joined

	if cookie.count(PathMode) != 0 || cookie.count(PathVersion) != 0 {
		t.Fatalf("cookie reads = %d mode, %d version; want none: it joined the controller's read", cookie.count(PathMode), cookie.count(PathVersion))
	}
}

// A read ended by the store's context (mndwd stopping) stops before the next request and does not count as an attempt.
func TestAReadEndedByTheStoreContextStopsAndDoesNotCount(t *testing.T) {
	lifetime, stop := context.WithCancel(context.Background())
	store := NewStore(Options{Context: lifetime})
	device := newBlockingDevice(dev3811Mode, versionWithMWS)
	done := make(chan struct{})

	go func() {
		store.Learn(context.Background(), "controller", device.read)
		close(done)
	}()

	waitForRead(t, device, PathMode)
	stop()
	<-done

	store.mu.Lock()

	_, attempted := store.attempts["controller"]

	store.mu.Unlock()

	if attempted {
		t.Fatal("a read ended by the store's context was counted as an attempt")
	}

	select {
	case path := <-device.started:
		t.Fatalf("read %q started after the store's context ended", path)
	default:
	}
}

// Learn does nothing for a caller whose context has already ended.
func TestLearnWithAnEndedContextReadsNothing(t *testing.T) {
	store := NewStore(Options{})
	device := newFakeDevice(dev3811Mode, versionWithMWS)
	ctx, cancel := context.WithCancel(context.Background())

	cancel()
	store.Learn(ctx, "controller", device.read)

	if device.count(PathMode) != 0 || device.count(PathVersion) != 0 {
		t.Fatalf("reads = %d mode, %d version; want none", device.count(PathMode), device.count(PathVersion))
	}
}
