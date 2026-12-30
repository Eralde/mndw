package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/authz"
	"mndwd/internal/backend"
	"mndwd/internal/events"
	"mndwd/internal/manifest"
	"mndwd/internal/mwsevents"
	"mndwd/internal/palette"
	"mndwd/internal/registry"
	"mndwd/internal/selfupdate"
	"mndwd/internal/state"
)

type stubSelfUpdateStatus struct{}

func (stubSelfUpdateStatus) Status() (selfupdate.Status, error) { return selfupdate.Status{}, nil }

func newTestEventLifecycle(t *testing.T) (*eventLifecycle, *events.Bus) {
	t.Helper()

	bus := events.NewBus()
	normalizer := events.NewNormalizer(time.Now, nil)
	lifecycle := &eventLifecycle{
		bus:                bus,
		normalizer:         normalizer,
		internal:           events.NewInternalPublisher(bus, normalizer),
		ingest:             events.NewDeduplicatingPublisher(bus, events.NewDeduplicator(time.Now)),
		selfUpdate:         stubSelfUpdateStatus{},
		selfUpdateStateDir: t.TempDir(),
		dataDir:            t.TempDir(),
		logger:             slog.New(slog.NewTextHandler(io.Discard, nil)),
	}

	t.Cleanup(lifecycle.Close)

	return lifecycle, bus
}

func daemonEvents(t *testing.T, bus *events.Bus, topic contractEvents.Topic) []events.Event {
	t.Helper()

	filter, err := events.ParseTopicFilter([]string{"daemon"})
	if err != nil {
		t.Fatal(err)
	}

	snapshot, err := bus.Snapshot("", filter)
	if err != nil {
		t.Fatal(err)
	}

	matched := make([]events.Event, 0, len(snapshot))

	for _, event := range snapshot {
		if event.Topic == topic {
			matched = append(matched, event)
		}
	}

	return matched
}

func TestEventLifecycleStartIsIdempotent(t *testing.T) {
	lifecycle, bus := newTestEventLifecycle(t)

	for range 2 {
		if err := lifecycle.Start(context.Background()); err != nil {
			t.Fatal(err)
		}
	}

	if got := len(daemonEvents(t, bus, contractEvents.TopicDaemonStarted)); got != 1 {
		t.Fatalf("daemon.started published %d times, want 1", got)
	}
}

func TestEventLifecycleStartDoesNotReplayPluginInstalled(t *testing.T) {
	lifecycle, bus := newTestEventLifecycle(t)

	if err := lifecycle.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	filter, err := events.ParseTopicFilter([]string{"plugin.installed"})
	if err != nil {
		t.Fatal(err)
	}

	installed, err := bus.Snapshot("", filter)
	if err != nil {
		t.Fatal(err)
	}

	if len(installed) != 0 {
		t.Fatalf("plugin.installed events at daemon start = %d, want 0", len(installed))
	}
}

func TestEventLifecyclePublishesDeviceUptimeWhenAvailable(t *testing.T) {
	lifecycle, bus := newTestEventLifecycle(t)

	if err := lifecycle.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	started := daemonEvents(t, bus, contractEvents.TopicDaemonStarted)

	if len(started) != 1 {
		t.Fatalf("daemon.started events = %d, want 1", len(started))
	}

	var payload contractEvents.DaemonStartedPayload

	if err := json.Unmarshal(started[0].Payload, &payload); err != nil {
		t.Fatalf("decode daemon.started payload: %v", err)
	}

	if runtime.GOOS != "linux" {
		if payload.DeviceUptimeMs != nil {
			t.Fatalf("device_uptime_ms = %d on unsupported %s", *payload.DeviceUptimeMs, runtime.GOOS)
		}

		return
	}

	if payload.DeviceUptimeMs == nil || *payload.DeviceUptimeMs <= 0 {
		t.Fatalf("device_uptime_ms = %v, want a positive value on Linux", payload.DeviceUptimeMs)
	}
}

func TestEventLifecycleOmitsUnknownDeviceRebootStatusOnFirstStart(t *testing.T) {
	lifecycle, bus := newTestEventLifecycle(t)
	lifecycle.deviceBootID = func() (string, error) {
		return "00112233445566778899aabbccddeeff", nil
	}

	if err := lifecycle.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	started := daemonEvents(t, bus, contractEvents.TopicDaemonStarted)

	if len(started) != 1 {
		t.Fatalf("daemon.started events = %d, want 1", len(started))
	}

	var payload contractEvents.DaemonStartedPayload

	if err := json.Unmarshal(started[0].Payload, &payload); err != nil {
		t.Fatalf("decode daemon.started payload: %v", err)
	}

	if payload.DeviceRebooted != nil {
		t.Fatalf("first device_rebooted = %t, want absent", *payload.DeviceRebooted)
	}

	if got := persistAndCompareDeviceBootID(lifecycle.dataDir, "00112233445566778899aabbccddeeff"); got == nil || *got {
		t.Fatalf("same-boot device_rebooted = %v, want false", got)
	}

	if got := persistAndCompareDeviceBootID(lifecycle.dataDir, "ffeeddccbbaa99887766554433221100"); got == nil || !*got {
		t.Fatalf("new-boot device_rebooted = %v, want true", got)
	}
}

func TestPersistAndCompareDeviceBootIDSkipsWriteForSameID(t *testing.T) {
	dataDir := t.TempDir()
	const bootID = "00112233445566778899aabbccddeeff"

	if got := persistAndCompareDeviceBootID(dataDir, bootID); got != nil {
		t.Fatalf("first device_rebooted = %t, want absent", *got)
	}

	path := filepath.Join(dataDir, "device-boot-id")
	oldTime := time.Date(2001, time.January, 2, 3, 4, 5, 0, time.UTC)

	if err := os.Chtimes(path, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	got := persistAndCompareDeviceBootID(dataDir, bootID)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	if got == nil || *got {
		t.Fatalf("same-boot device_rebooted = %v, want false", got)
	}

	if !info.ModTime().Equal(before.ModTime()) {
		t.Fatalf("device boot ID modified at %s, want unchanged %s", info.ModTime(), before.ModTime())
	}
}

func TestPersistAndCompareDeviceBootIDOmittedWhenChangedIDWriteFails(t *testing.T) {
	dataDir := t.TempDir()
	const previousID = "00112233445566778899aabbccddeeff"
	const currentID = "ffeeddccbbaa99887766554433221100"

	if got := persistAndCompareDeviceBootID(dataDir, previousID); got != nil {
		t.Fatalf("first device_rebooted = %t, want absent", *got)
	}

	got := persistAndCompareDeviceBootIDWithWriter(dataDir, currentID, func(string, string) error {
		return errors.New("storage unavailable")
	})

	if got != nil {
		t.Fatalf("unwritable changed boot ID produced device_rebooted = %t, want absent", *got)
	}
}

func TestDeviceRebootStatusIsAbsentWhenBootIDOrStorageIsUnavailable(t *testing.T) {
	if got := persistAndCompareDeviceBootID(t.TempDir(), ""); got != nil {
		t.Fatalf("empty boot ID produced device_rebooted = %t, want absent", *got)
	}

	readerFailure := &eventLifecycle{
		dataDir: t.TempDir(),
		deviceBootID: func() (string, error) {
			return "", context.Canceled
		},
	}

	if got := readerFailure.readDeviceRebooted(); got != nil {
		t.Fatalf("unavailable boot ID produced device_rebooted = %t, want absent", *got)
	}

	root := t.TempDir()
	blockedDataDir := filepath.Join(root, "file")

	if err := os.WriteFile(blockedDataDir, []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}

	if got := persistAndCompareDeviceBootID(blockedDataDir, "00112233445566778899aabbccddeeff"); got != nil {
		t.Fatalf("unwritable state produced device_rebooted = %t, want absent", *got)
	}

	dataDir := t.TempDir()
	bootIDPath := filepath.Join(dataDir, "device-boot-id")

	if err := os.Mkdir(bootIDPath, 0o700); err != nil {
		t.Fatal(err)
	}

	if got := persistAndCompareDeviceBootID(dataDir, "00112233445566778899aabbccddeeff"); got != nil {
		t.Fatalf("unreadable stored boot ID produced device_rebooted = %t, want absent", *got)
	}
}

func TestPublishBackendFailureEventCarriesLastExit(t *testing.T) {
	bus := events.NewBus()
	normalizer := events.NewNormalizer(time.Now, nil)
	publisher := events.NewInternalPublisher(bus, normalizer)

	newBackendLifecyclePublisher(publisher, nil).Publish(backend.LifecycleEvent{
		Plugin: "demo", State: backend.LifecycleStopped, Reason: backend.LifecycleReasonFailed, Error: "exit status 1",
	})

	filter, err := events.ParseTopicFilter([]string{"plugin.stopped"})
	if err != nil {
		t.Fatal(err)
	}

	snapshot, err := bus.Snapshot("", filter)
	if err != nil {
		t.Fatal(err)
	}

	if len(snapshot) != 1 {
		t.Fatalf("plugin.stopped events = %d, want 1", len(snapshot))
	}

	var payload contractEvents.PluginStoppedPayload

	if err := json.Unmarshal(snapshot[0].Payload, &payload); err != nil {
		t.Fatalf("decode plugin.stopped payload: %v", err)
	}

	if payload.Reason != "failed" || payload.Error == nil || *payload.Error != "exit status 1" ||
		payload.Label == nil || *payload.Label != "demo" {
		t.Fatalf("plugin.stopped payload = %+v, want failed and last exit", payload)
	}
}

type lifecycleTestResolver struct {
	plugin  *registry.Plugin
	present bool
}

func (r *lifecycleTestResolver) Resolve(string) (*registry.Plugin, bool) {
	return r.plugin, r.present
}

func TestBackendLifecycleEventsKeepTheManifestLabelAfterRemoval(t *testing.T) {
	bus := events.NewBus()
	normalizer := events.NewNormalizer(time.Now, nil)
	publisher := events.NewInternalPublisher(bus, normalizer)
	resolver := &lifecycleTestResolver{
		plugin: &registry.Plugin{Dir: t.TempDir(), Manifest: &manifest.Manifest{Label: "History check"}}, present: true,
	}
	backendEvents := newBackendLifecyclePublisher(publisher, resolver)

	backendEvents.Publish(backend.LifecycleEvent{Plugin: "event-history-check", State: backend.LifecycleStarted})

	resolver.present = false

	backendEvents.Publish(backend.LifecycleEvent{
		Plugin: "event-history-check", State: backend.LifecycleStopped, Reason: backend.LifecycleReasonRemoved,
	})

	filter, err := events.ParseTopicFilter([]string{"plugin"})
	if err != nil {
		t.Fatal(err)
	}

	snapshot, err := bus.Snapshot("", filter)
	if err != nil {
		t.Fatal(err)
	}

	if len(snapshot) != 2 || snapshot[0].Topic != contractEvents.TopicPluginStarted ||
		snapshot[1].Topic != contractEvents.TopicPluginStopped {
		t.Fatalf("plugin lifecycle events = %#v; want started then stopped", snapshot)
	}

	for _, event := range snapshot {
		var payload struct {
			Label string `json:"label"`
		}

		if err := json.Unmarshal(event.Payload, &payload); err != nil {
			t.Fatal(err)
		}

		if payload.Label != "History check" {
			t.Errorf("%s label = %q; want manifest label", event.Topic, payload.Label)
		}
	}
}

func TestDeviceUptimeIsOmittedWhenClockCannotBeRead(t *testing.T) {
	if got := optionalDeviceUptimeMs(func() (int64, error) {
		return 0, context.Canceled
	}); got != nil {
		t.Fatalf("device uptime after clock read error = %d, want omitted", *got)
	}
}

func TestEventLifecycleStopBeforeStartPublishesNothing(t *testing.T) {
	lifecycle, bus := newTestEventLifecycle(t)

	lifecycle.Stop("shutdown")

	if got := len(daemonEvents(t, bus, contractEvents.TopicDaemonStopping)); got != 0 {
		t.Fatalf("daemon.stopping published %d times before Start, want 0", got)
	}
}

func TestEventLifecycleStopAfterStartAnnouncesReason(t *testing.T) {
	lifecycle, bus := newTestEventLifecycle(t)

	if err := lifecycle.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	lifecycle.Stop("shutdown")

	stopping := daemonEvents(t, bus, contractEvents.TopicDaemonStopping)

	if len(stopping) != 1 || !strings.Contains(string(stopping[0].Payload), `"shutdown"`) {
		t.Fatalf("daemon.stopping events = %#v, want one with reason shutdown", stopping)
	}
}

func TestEventLifecycleCloseIsSafeWithoutStartAndTwice(t *testing.T) {
	lifecycle, _ := newTestEventLifecycle(t)

	lifecycle.Close()
	lifecycle.Close()
}

func TestEventLifecycleIgnoresLateMWSObserverCalls(t *testing.T) {
	lifecycle, _ := newTestEventLifecycle(t)
	lifecycle.mws = mwsevents.NewRuntime(mwsevents.RuntimeConfig{})

	lifecycle.mws.Start(context.Background())

	lifecycle.Close()

	if lifecycle.submitSession(mwsevents.SessionSignal{CID: "node", To: "dead", At: time.Now()}) {
		t.Fatal("late session observer call was accepted after event teardown")
	}

	if lifecycle.submitMembers(mwsevents.MembersSignal{At: time.Now()}) {
		t.Fatal("late member observer call was accepted after event teardown")
	}
}

func TestEventLifecycleUnsubscribesSessionTransitionsOnClose(t *testing.T) {
	lifecycle, _ := newTestEventLifecycle(t)
	unsubscribed := false
	lifecycle.unsubscribeSession = func() { unsubscribed = true }

	lifecycle.Close()

	if !unsubscribed {
		t.Fatal("session transition observer stayed subscribed after event teardown")
	}
}

type lifecycleEventPublisher struct {
	events chan events.Event
}

func (p lifecycleEventPublisher) Publish(event events.Event) { p.events <- event }

func TestEventLifecycleSubmitBackhaulReachesTracker(t *testing.T) {
	published := make(chan events.Event, 2)
	runtime := mwsevents.NewRuntime(mwsevents.RuntimeConfig{
		Publisher:  lifecycleEventPublisher{events: published},
		Normalizer: events.NewNormalizer(nil, nil),
	})

	runtime.Start(context.Background())
	runtime.UpdateController(mwsevents.ControllerState{Active: true, FeaturesOn: true, MWSAllowed: true, Epoch: 1, Mutation: true})
	runtime.ControllerLogReady(time.UTC, nil)
	t.Cleanup(runtime.Close)

	lifecycle := &eventLifecycle{mws: runtime}
	member := mwsevents.Member{CID: "node", MAC: "50:ff:20:00:00:01"}
	at := time.Now()

	if !lifecycle.submitMembers(mwsevents.MembersSignal{Epoch: 1, At: at, Members: []mwsevents.Member{member}}) {
		t.Fatal("member signal was refused")
	}

	if !lifecycle.submitBackhaul(mwsevents.BackhaulSignal{Epoch: 1, MAC: member.MAC, Connected: true, At: at}) {
		t.Fatal("backhaul signal was refused")
	}

	select {
	case event := <-published:
		if event.Topic != contractEvents.TopicMWSExtenderConnected {
			t.Fatalf("tracker event = %s, want extender connected", event.Topic)
		}
	case <-time.After(time.Second):
		t.Fatal("backhaul signal did not reach the tracker")
	}
}

func TestEventLifecycleCloseWaitsForLogPoller(t *testing.T) {
	lifecycle, _ := newTestEventLifecycle(t)
	pollerDone := make(chan struct{})
	lifecycle.logPollerDone = pollerDone
	lifecycle.cancel = func() {}
	closeDone := make(chan struct{})

	go func() {
		lifecycle.Close()
		close(closeDone)
	}()

	select {
	case <-closeDone:
		t.Fatal("Close returned before the log poller stopped")
	case <-time.After(20 * time.Millisecond):
	}

	close(pollerDone)

	select {
	case <-closeDone:
	case <-time.After(time.Second):
		t.Fatal("Close did not return after the log poller stopped")
	}
}

const eventServiceManifest = `{"manifestVersion":1,"name":"demo","version":"1.0.0","type":"page","label":"demo","entry":"index.js","route":"/demo","capabilities":["events:wan"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`

// dialEventSocket opens the plugin's event socket and waits for the hello frame.
func dialEventSocket(t *testing.T, path string) *websocket.Conn {
	t.Helper()

	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", path)
		},
	}

	t.Cleanup(transport.CloseIdleConnections)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "http://events/ws/events", &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: transport},
	})
	if err != nil {
		t.Fatalf("dial event socket: %v", err)
	}

	t.Cleanup(func() { _ = connection.CloseNow() })

	message, err := json.Marshal(map[string]any{"type": "subscribe", "topics": []string{"wan"}})
	if err != nil {
		t.Fatal(err)
	}

	if err := connection.Write(ctx, websocket.MessageText, message); err != nil {
		t.Fatalf("subscribe: %v", err)
	}

	if _, _, err := connection.Read(ctx); err != nil {
		t.Fatalf("read hello: %v", err)
	}

	return connection
}

func assertEventSocketClosedWithGoingAway(t *testing.T, connection *websocket.Conn) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	_, _, err := connection.Read(ctx)

	if code := websocket.CloseStatus(err); code != websocket.StatusGoingAway {
		t.Fatalf("event socket close = %v (code %d), want close code 1001", err, code)
	}
}

func TestPluginEventSocketsFollowTheRegistry(t *testing.T) {
	store, err := state.Open(filepath.Join(t.TempDir(), "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["demo"] = &state.Plugin{
			Name: "demo", Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: true,
			Manifest: []byte(eventServiceManifest),
		}

		return nil
	}); err != nil {
		t.Fatalf("seed plugin: %v", err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	reg := registry.NewWithLogger(store, t.TempDir(), t.TempDir(), logger)
	runtimeRoot := shortTempDir(t)
	socketPath := filepath.Join(runtimeRoot, "demo", "events.sock")
	sockets := newPluginEventSockets(reg, runtimeRoot, events.NewBus(), logger)

	if socketExists(socketPath) {
		t.Fatal("socket exists before the first reconcile")
	}

	sockets.ReconcileEventSockets()

	if !socketExists(socketPath) {
		t.Fatal("reconcile did not open the socket of an approved, enabled plugin with an events grant")
	}

	connection := dialEventSocket(t, socketPath)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["demo"].Enabled = false

		return nil
	}); err != nil {
		t.Fatalf("disable plugin: %v", err)
	}

	sockets.ReconcileEventSockets()
	assertEventSocketClosedWithGoingAway(t, connection)

	if socketExists(socketPath) {
		t.Fatal("socket of a disabled plugin is still open")
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["demo"].Enabled = true

		return nil
	}); err != nil {
		t.Fatalf("enable plugin: %v", err)
	}

	sockets.Close()
	sockets.ReconcileEventSockets()

	if socketExists(socketPath) {
		t.Fatal("a reconcile after Close opened a socket")
	}
}

// Two management requests reconcile at the same time. The pass that read the registry first is held before it
// applies; the second one sees the plugin disabled. Each pass must read and apply as one step, or the older list is
// applied last and the disabled plugin gets its socket back.
func TestPluginEventSocketsApplyTheNewestRegistryReadLast(t *testing.T) {
	store, err := state.Open(filepath.Join(t.TempDir(), "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["demo"] = &state.Plugin{
			Name: "demo", Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: true,
			Manifest: []byte(eventServiceManifest),
		}

		return nil
	}); err != nil {
		t.Fatalf("seed plugin: %v", err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	reg := registry.NewWithLogger(store, t.TempDir(), t.TempDir(), logger)
	runtimeRoot := shortTempDir(t)
	socketPath := filepath.Join(runtimeRoot, "demo", "events.sock")
	sockets := newPluginEventSockets(reg, runtimeRoot, events.NewBus(), logger)

	t.Cleanup(sockets.Close)

	held := make(chan struct{})
	release := make(chan struct{})

	var passes atomic.Int32

	sockets.afterList = func() {
		if passes.Add(1) == 1 {
			close(held)

			<-release
		}
	}

	firstDone := make(chan struct{})

	go func() {
		defer close(firstDone)

		sockets.ReconcileEventSockets()
	}()

	<-held

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["demo"].Enabled = false

		return nil
	}); err != nil {
		t.Fatalf("disable plugin: %v", err)
	}

	secondDone := make(chan struct{})

	go func() {
		defer close(secondDone)

		sockets.ReconcileEventSockets()
	}()

	// Without the mutex the second pass finishes while the first is held; with it, the pass waits for the first.
	select {
	case <-secondDone:
	case <-time.After(50 * time.Millisecond):
	}

	close(release)

	<-firstDone
	<-secondDone

	if socketExists(socketPath) {
		t.Fatal("the older registry read was applied last: the disabled plugin has its socket")
	}
}

func TestPluginEventSocketsIgnoreANilReceiver(*testing.T) {
	var sockets *pluginEventSockets

	sockets.ReconcileEventSockets()
	sockets.Close()
}

func TestDaemonOpensEventSocketsAtStartAndClosesThemFirst(t *testing.T) {
	device := newFrontDoorIPv4Server(http.NotFoundHandler())

	t.Cleanup(device.Close)

	fixture := newCleanupFixture(t, device.URL)

	if err := fixture.store.Mutate(func(st *state.State) error {
		st.Plugins["demo"].Manifest = []byte(eventServiceManifest)

		return nil
	}); err != nil {
		t.Fatalf("seed events grant: %v", err)
	}

	paletteStore, err := palette.Open(fixture.cfg.PaletteFile())
	if err != nil {
		t.Fatalf("palette.Open: %v", err)
	}

	verifier := authz.New(fixture.cfg.DeviceURL, fixture.cfg.Dev, fixture.logger, authz.Options{})
	c, err := buildComponents(fixture.cfg, fixture.store, paletteStore, verifier, fixture.logger, context.Background())

	t.Cleanup(func() { _ = c.Close(context.Background()) })

	if err != nil {
		t.Fatalf("buildComponents: %v", err)
	}

	socketPath := filepath.Join(fixture.cfg.PluginRuntimeRoot, "demo", "events.sock")

	if socketExists(socketPath) {
		t.Fatal("the event socket exists before start")
	}

	if err := c.start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}

	if !socketExists(socketPath) {
		t.Fatal("start did not open the event socket of the approved plugin")
	}

	connection := dialEventSocket(t, socketPath)

	if err := c.Close(context.Background()); err != nil {
		t.Fatalf("Close: %v", err)
	}

	assertEventSocketClosedWithGoingAway(t, connection)
}
