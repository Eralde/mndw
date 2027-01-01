package eventsocket

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndwd/internal/events"
	"mndwd/internal/manifest"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

func TestReconcilerKeepsSocketOpenWhenGrantIsUnchanged(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	bus := events.NewBus()
	reconciler := NewReconciler(runtimeRoot, bus, nil)

	t.Cleanup(reconciler.Close)

	plugin := eventServicePlugin(t, "demo", []string{"events:wan"}, "", true)

	reconciler.Reconcile([]*registry.Plugin{plugin})

	connection, transport, hello := subscribeToEventSocket(t, eventSocketPath(runtimeRoot, plugin.Name), []string{"wan"})

	defer transport.CloseIdleConnections()

	if !slices.Equal(hello.Topics, []string{"wan"}) {
		t.Fatalf("hello topics = %v, want [wan]", hello.Topics)
	}

	reconciler.Reconcile([]*registry.Plugin{plugin})

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	message, err := json.Marshal(map[string]any{"type": "subscribe", "topics": []string{"wan"}})
	if err != nil {
		t.Fatal(err)
	}

	err = connection.Write(ctx, websocket.MessageText, message)
	if err != nil {
		t.Fatalf("event socket closed for an unchanged grant: %v", err)
	}

	_, data, err := connection.Read(ctx)
	if err != nil {
		t.Fatalf("read subscription acknowledgement after unchanged grant: %v", err)
	}

	var acknowledgement helloFrame

	if err := json.Unmarshal(data, &acknowledgement); err != nil {
		t.Fatalf("decode subscription acknowledgement: %v", err)
	}

	if acknowledgement.Type != "subscribed" {
		t.Fatalf("subscription acknowledgement type = %q, want subscribed", acknowledgement.Type)
	}
}

func TestReconcilerSplitsCommaSeparatedGrants(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	bus := events.NewBus()
	reconciler := NewReconciler(runtimeRoot, bus, nil)

	t.Cleanup(reconciler.Close)

	plugin := eventServicePlugin(t, "demo", []string{"events:wan,wifi", "events:wan"}, "", true)

	reconciler.Reconcile([]*registry.Plugin{plugin})

	topics := eventTopics(plugin.Manifest.Capabilities)

	if !slices.Equal(topics, []string{"wan", "wifi"}) {
		t.Fatalf("event topics = %v, want [wan wifi] after trimming duplicates", topics)
	}

	if got := eventTopics([]string{"events: wan, wifi", "events:wan"}); !slices.Equal(got, []string{"wan", "wifi"}) {
		t.Fatalf("trimmed event topics = %v, want [wan wifi]", got)
	}

	connections := make([]*websocket.Conn, 0, 2)
	transports := make([]*http.Transport, 0, 2)

	for _, requested := range [][]string{{"wan"}, {"*"}} {
		connection, transport, hello := subscribeToEventSocket(
			t,
			eventSocketPath(runtimeRoot, plugin.Name),
			requested,
		)
		connections = append(connections, connection)
		transports = append(transports, transport)

		wantTopics := []string{"wan"}

		if requested[0] == "*" {
			wantTopics = []string{"wan", "wifi"}
		}

		if !slices.Equal(hello.Topics, wantTopics) {
			t.Fatalf("hello topics for request %v = %v, want %v", requested, hello.Topics, wantTopics)
		}
	}

	for _, transport := range transports {
		defer transport.CloseIdleConnections()
	}

	bus.Publish(events.Event{ID: "wan-event", Topic: "wan.connected", Source: "internal", Payload: []byte(`{}`)})

	for index, connection := range connections {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		_, data, err := connection.Read(ctx)

		cancel()

		if err != nil {
			t.Fatalf("read wan event for request %d: %v", index, err)
		}

		var frame struct {
			Type  string       `json:"type"`
			Event events.Event `json:"event"`
		}

		if err := json.Unmarshal(data, &frame); err != nil {
			t.Fatalf("decode wan event for request %d: %v", index, err)
		}

		if frame.Type != "event" || frame.Event.ID != "wan-event" {
			t.Fatalf("frame for request %d = %#v, want wan-event", index, frame)
		}
	}
}

func TestReconcilerReopensSocketWhenGrantChanges(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	bus := events.NewBus()
	reconciler := NewReconciler(runtimeRoot, bus, nil)

	t.Cleanup(reconciler.Close)

	plugin := eventServicePlugin(t, "demo", []string{"events:wan"}, "", true)

	reconciler.Reconcile([]*registry.Plugin{plugin})

	connection, firstTransport, _ := subscribeToEventSocket(t, eventSocketPath(runtimeRoot, plugin.Name), []string{"wan"})

	defer firstTransport.CloseIdleConnections()

	changed := eventServicePlugin(t, "demo", []string{"events:mws"}, "", true)

	reconciler.Reconcile([]*registry.Plugin{changed})

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if _, _, err := connection.Read(ctx); err == nil {
		t.Fatal("socket stayed open after its grant changed")
	} else if closeCode := websocket.CloseStatus(err); closeCode != websocket.StatusGoingAway {
		t.Fatalf("old socket close code = %d, want %d", closeCode, websocket.StatusGoingAway)
	}

	newConnection, newTransport, hello := subscribeToEventSocket(
		t,
		eventSocketPath(runtimeRoot, plugin.Name),
		[]string{"wan", "mws"},
	)

	defer newTransport.CloseIdleConnections()

	t.Cleanup(func() { _ = newConnection.CloseNow() })

	if !slices.Equal(hello.Topics, []string{"mws"}) {
		t.Fatalf("hello topics = %v, want [mws]", hello.Topics)
	}

	if !slices.Equal(hello.Dropped, []string{"wan"}) {
		t.Fatalf("hello dropped topics = %v, want [wan]", hello.Dropped)
	}
}

func TestReconcilerKeepsNoticeLimitAcrossReconnectAndSocketRestart(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	bus := events.NewBus()
	reconciler := NewReconciler(runtimeRoot, bus, nil)

	t.Cleanup(reconciler.Close)

	currentTime := time.Unix(100, 0)
	reconciler.notices.now = func() time.Time { return currentTime }
	plugin := eventServicePlugin(t, "demo", []string{"events:wan"}, "", true)

	reconciler.Reconcile([]*registry.Plugin{plugin})

	for batch := 0; batch < 2; batch++ {
		connection, transport := dialEventSocket(t, eventSocketPath(runtimeRoot, plugin.Name))

		for index := 0; index < noticeLimitPerMinute/2; index++ {
			writeEventSocketFrame(t, connection, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"Accepted"}}`))
			assertPublished(t, connection)
		}

		_ = connection.CloseNow()

		transport.CloseIdleConnections()
	}

	changed := eventServicePlugin(t, "demo", []string{"events:mws"}, "", true)

	reconciler.Reconcile([]*registry.Plugin{changed})

	connection, transport := dialEventSocket(t, eventSocketPath(runtimeRoot, changed.Name))

	defer transport.CloseIdleConnections()

	writeEventSocketFrame(t, connection, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"Limited"}}`))
	assertPublishError(t, connection, "error-publish-limit.golden.json")

	currentTime = currentTime.Add(noticeLimitWindow)

	writeEventSocketFrame(t, connection, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"Accepted again"}}`))
	assertPublished(t, connection)

	filter, err := events.ParseTopicFilter([]string{"plugin.notice"})
	if err != nil {
		t.Fatal(err)
	}

	retained, err := bus.Snapshot("", filter)
	if err != nil || len(retained) != noticeLimitPerMinute+1 {
		t.Fatalf("ring contains %d notices, error %v; want %d", len(retained), err, noticeLimitPerMinute+1)
	}
}

func TestReconcilerOpensEveryEnabledServiceAndOnlyServices(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	bus := events.NewBus()
	reconciler := NewReconciler(runtimeRoot, bus, nil)

	t.Cleanup(reconciler.Close)

	plugin := eventServicePlugin(t, "demo", []string{"events:wan"}, "", true)
	disabled := eventServicePlugin(t, "disabled", []string{"events:wan"}, "", false)
	removalPending := eventServicePlugin(t, "removal-pending", []string{"events:wan"}, "", true)
	removalPending.RemovalPending = true
	hostedLua := eventServicePlugin(t, "hosted-lua", []string{"events:wan"}, manifest.BackendRuntimeEmbeddedLua, true)
	hostedGuest := eventServicePlugin(t, "hosted-guest", []string{"events:wan"}, manifest.BackendRuntimeNativeGuest, true)
	withoutEvents := eventServicePlugin(t, "plain", []string{"exec:./probe"}, "", true)
	exec := eventServicePlugin(t, "exec", []string{"events:wan"}, "", true)
	exec.Manifest.Backend.Kind = manifest.BackendKindExec
	pageOnly := eventServicePlugin(t, "page-only", []string{"events:wan"}, "", true)
	pageOnly.Manifest.Backend.Kind = manifest.BackendKindNone

	reconciler.Reconcile([]*registry.Plugin{disabled, removalPending, hostedLua, hostedGuest, withoutEvents, exec, pageOnly, plugin})

	for _, skipped := range []*registry.Plugin{disabled, removalPending, exec, pageOnly} {
		if _, err := os.Stat(eventSocketPath(runtimeRoot, skipped.Name)); !os.IsNotExist(err) {
			t.Fatalf("socket opened for %q: %v", skipped.Name, err)
		}
	}

	for _, opened := range []*registry.Plugin{plugin, hostedLua, hostedGuest, withoutEvents} {
		if _, err := os.Stat(eventSocketPath(runtimeRoot, opened.Name)); err != nil {
			t.Fatalf("socket missing for enabled %q service: %v", opened.Name, err)
		}
	}

	connection, transport := dialEventSocket(t, eventSocketPath(runtimeRoot, withoutEvents.Name))

	defer transport.CloseIdleConnections()

	writeEventSocketFrame(t, connection, []byte(`{"type":"subscribe","topics":["wan"]}`))

	var denied struct {
		Type    string `json:"type"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}

	if err := json.Unmarshal(readEventSocketFrame(t, connection), &denied); err != nil {
		t.Fatal(err)
	}

	if denied.Type != "error" || denied.Code != events.SocketCodeNotPermitted {
		t.Fatalf("ungranted subscription response = %#v, want not_permitted", denied)
	}

	writeEventSocketFrame(t, connection, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"Still open"}}`))

	var published struct {
		Type string `json:"type"`
	}

	if err := json.Unmarshal(readEventSocketFrame(t, connection), &published); err != nil {
		t.Fatal(err)
	}

	if published.Type != "published" {
		t.Fatalf("publish response after denied subscription = %#v, want published", published)
	}

	writeEventSocketFrame(t, connection, []byte(`{"type":"replay","after":"","limit":100}`))

	var replay struct {
		Type   string         `json:"type"`
		Events []events.Event `json:"events"`
	}

	if err := json.Unmarshal(readEventSocketFrame(t, connection), &replay); err != nil {
		t.Fatal(err)
	}

	if replay.Type != "replay" || len(replay.Events) != 0 {
		t.Fatalf("ungranted replay after own publish = %#v, want empty replay", replay)
	}

	writeEventSocketFrame(t, connection, []byte(`{"type":"history","id":1,"topics":["plugin.notice"],"last":10}`))

	var history struct {
		Type   string         `json:"type"`
		Events []events.Event `json:"events"`
	}

	if err := json.Unmarshal(readEventSocketFrame(t, connection), &history); err != nil {
		t.Fatal(err)
	}

	if history.Type != "history" || len(history.Events) != 0 {
		t.Fatalf("ungranted history after own publish = %#v, want empty history", history)
	}

	filter, err := events.ParseTopicFilter([]string{"plugin.notice"})
	if err != nil {
		t.Fatal(err)
	}

	ring, err := bus.Snapshot("", filter)
	if err != nil || len(ring) != 1 || ring[0].Topic != "plugin.notice" {
		t.Fatalf("published ring events = %#v, error %v; want one plugin.notice", ring, err)
	}
}

func TestReconcilerUsesLocalizedLabelAndReopensSocketForNewVersionLabel(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	bus := events.NewBus()
	reconciler := NewReconciler(runtimeRoot, bus, nil)

	t.Cleanup(reconciler.Close)

	plugin := eventServicePlugin(t, "localized", []string{"exec:./probe"}, "", true)
	plugin.Dir = eventSocketTestDir(t)
	plugin.Manifest.I18n = manifest.I18n{DefaultLocale: "en", Locales: map[string]string{"en": "i18n/en.json"}}

	writePluginCatalog(t, plugin.Dir, `{"manifest.label":"Localized one"}`)

	reconciler.Reconcile([]*registry.Plugin{plugin})

	firstServer := reconciler.servers[plugin.Name]
	firstConnection, firstTransport := dialEventSocket(t, eventSocketPath(runtimeRoot, plugin.Name))

	defer firstTransport.CloseIdleConnections()

	writeEventSocketFrame(t, firstConnection, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"First"}}`))
	assertPublished(t, firstConnection)

	firstPayload := pluginNoticePayload(t, bus, "First")

	if firstPayload.Label != "Localized one" {
		t.Fatalf("localized notice label = %q, want Localized one", firstPayload.Label)
	}

	if err := os.Remove(filepath.Join(plugin.Dir, "i18n", "en.json")); err != nil {
		t.Fatal(err)
	}

	reconciler.Reconcile([]*registry.Plugin{plugin})

	if reconciler.servers[plugin.Name] != firstServer {
		t.Fatal("temporary catalog read failure replaced the live socket")
	}

	plugin.Manifest.Version = "1.0.1"

	writePluginCatalog(t, plugin.Dir, `{"manifest.label":"Localized two"}`)
	reconciler.Reconcile([]*registry.Plugin{plugin})

	if reconciler.servers[plugin.Name] == firstServer {
		t.Fatal("new plugin version kept the previous label socket")
	}

	secondConnection, secondTransport := dialEventSocket(t, eventSocketPath(runtimeRoot, plugin.Name))

	defer secondTransport.CloseIdleConnections()

	writeEventSocketFrame(t, secondConnection, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"Second"}}`))
	assertPublished(t, secondConnection)

	secondPayload := pluginNoticePayload(t, bus, "Second")

	if secondPayload.Label != "Localized two" {
		t.Fatalf("updated localized notice label = %q, want Localized two", secondPayload.Label)
	}
}

func TestReconcilerKeepsNoticeLimitAcrossSocketLifecycles(t *testing.T) {
	for _, test := range []struct {
		name string
		edit func(*Reconciler, *registry.Plugin)
	}{
		{name: "reconnect"},
		{name: "socket replacement", edit: func(reconciler *Reconciler, plugin *registry.Plugin) {
			changed := eventServicePlugin(t, plugin.Name, []string{"events:mws"}, "", true)
			changed.Dir = plugin.Dir

			reconciler.Reconcile([]*registry.Plugin{changed})
		}},
		{name: "disable and enable", edit: func(reconciler *Reconciler, plugin *registry.Plugin) {
			plugin.Enabled = false

			reconciler.Reconcile([]*registry.Plugin{plugin})

			plugin.Enabled = true

			reconciler.Reconcile([]*registry.Plugin{plugin})
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			runtimeRoot := eventSocketTestDir(t)
			reconciler := NewReconciler(runtimeRoot, events.NewBus(), nil)

			t.Cleanup(reconciler.Close)

			currentTime := time.Unix(100, 0)
			reconciler.notices.now = func() time.Time { return currentTime }
			plugin := eventServicePlugin(t, "limited", []string{"events:wan"}, "", true)

			reconciler.Reconcile([]*registry.Plugin{plugin})

			connection, transport := dialEventSocket(t, eventSocketPath(runtimeRoot, plugin.Name))

			for range noticeLimitPerMinute {
				writeEventSocketFrame(t, connection, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"Accepted"}}`))
				assertPublished(t, connection)
			}

			transport.CloseIdleConnections()

			if test.edit != nil {
				test.edit(reconciler, plugin)
			}

			connection, transport = dialEventSocket(t, eventSocketPath(runtimeRoot, plugin.Name))

			defer transport.CloseIdleConnections()

			writeEventSocketFrame(t, connection, []byte(`{"type":"publish","notice":{"key":"test","level":"info","text":"Limited"}}`))
			assertPublishError(t, connection, "error-publish-limit.golden.json")
		})
	}
}

func writePluginCatalog(t *testing.T, dir, contents string) {
	t.Helper()

	path := filepath.Join(dir, "i18n", "en.json")

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
}

func pluginNoticePayload(t *testing.T, bus *events.Bus, text string) struct {
	Plugin string `json:"plugin"`
	Label  string `json:"label"`
	Text   string `json:"text"`
} {
	t.Helper()

	filter, err := events.ParseTopicFilter([]string{"plugin.notice"})
	if err != nil {
		t.Fatal(err)
	}

	events, err := bus.Snapshot("", filter)
	if err != nil {
		t.Fatal(err)
	}

	for index := len(events) - 1; index >= 0; index-- {
		var payload struct {
			Plugin string `json:"plugin"`
			Label  string `json:"label"`
			Text   string `json:"text"`
		}

		if err := json.Unmarshal(events[index].Payload, &payload); err != nil {
			t.Fatal(err)
		}

		if payload.Text == text {
			return payload
		}
	}

	t.Fatalf("notice text %q is missing from ring", text)

	return struct {
		Plugin string `json:"plugin"`
		Label  string `json:"label"`
		Text   string `json:"text"`
	}{}
}

func TestReconcilerRestartsSocketWhenItsFileWasDeleted(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	reconciler := NewReconciler(runtimeRoot, events.NewBus(), nil)

	t.Cleanup(reconciler.Close)

	plugin := eventServicePlugin(t, "demo", []string{"events:wan"}, "", true)

	reconciler.Reconcile([]*registry.Plugin{plugin})

	path := eventSocketPath(runtimeRoot, plugin.Name)

	if err := os.Remove(path); err != nil {
		t.Fatalf("remove event socket file: %v", err)
	}

	reconciler.Reconcile([]*registry.Plugin{plugin})

	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSocket == 0 {
		t.Fatalf("reconciled event socket info = %v, error = %v; want a socket", info, err)
	}

	_, transport, hello := subscribeToEventSocket(t, path, []string{"wan"})

	defer transport.CloseIdleConnections()

	if !slices.Equal(hello.Topics, []string{"wan"}) {
		t.Fatalf("reopened socket topics = %v, want [wan]", hello.Topics)
	}
}

func TestReconcilerRetriesAfterSocketStartFailure(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	plugin := eventServicePlugin(t, "demo", []string{"events:wan"}, "", true)
	path := eventSocketPath(runtimeRoot, plugin.Name)

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatalf("create event socket directory: %v", err)
	}

	blocker, err := net.Listen("unix", path)
	if err != nil {
		t.Fatalf("bind blocking socket: %v", err)
	}

	blockerInfo, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("inspect blocking socket: %v", err)
	}

	reconciler := NewReconciler(runtimeRoot, events.NewBus(), nil)

	t.Cleanup(reconciler.Close)
	reconciler.Reconcile([]*registry.Plugin{plugin})

	// Dialing alone cannot tell the blocking socket from a replacement served by our own server.
	afterInfo, err := os.Lstat(path)
	if err != nil || !os.SameFile(blockerInfo, afterInfo) {
		t.Fatalf("blocking socket was replaced after failed reconcile, error = %v", err)
	}

	if closeErr := blocker.Close(); closeErr != nil {
		t.Fatalf("close blocking socket: %v", closeErr)
	}

	reconciler.Reconcile([]*registry.Plugin{plugin})

	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSocket == 0 {
		t.Fatalf("reconciled event socket info = %v, error = %v; want a socket", info, err)
	}

	_, transport, hello := subscribeToEventSocket(t, path, []string{"wan"})

	defer transport.CloseIdleConnections()

	if !slices.Equal(hello.Topics, []string{"wan"}) {
		t.Fatalf("reopened socket topics = %v, want [wan]", hello.Topics)
	}
}

func TestReconcilerLeavesRegularFileAtSocketPath(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	plugin := eventServicePlugin(t, "demo", []string{"events:wan"}, "", true)
	path := eventSocketPath(runtimeRoot, plugin.Name)

	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatalf("create event socket directory: %v", err)
	}

	const contents = "keep this file"

	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatalf("create regular file at event socket path: %v", err)
	}

	reconciler := NewReconciler(runtimeRoot, events.NewBus(), nil)

	t.Cleanup(reconciler.Close)
	reconciler.Reconcile([]*registry.Plugin{plugin})

	data, err := os.ReadFile(path)
	if err != nil || string(data) != contents {
		t.Fatalf("regular file after reconcile = %q, error = %v; want unchanged contents", data, err)
	}

	if removeErr := os.Remove(path); removeErr != nil {
		t.Fatalf("remove blocked regular file: %v", removeErr)
	}

	reconciler.Reconcile([]*registry.Plugin{plugin})

	if removeErr := os.Remove(path); removeErr != nil {
		t.Fatalf("remove owned socket before replacement: %v", removeErr)
	}

	if writeErr := os.WriteFile(path, []byte(contents), 0o600); writeErr != nil {
		t.Fatalf("replace lost socket with a regular file: %v", writeErr)
	}

	reconciler.Reconcile(nil)

	data, err = os.ReadFile(path)
	if err != nil || string(data) != contents {
		t.Fatalf("regular file after server close = %q, error = %v; want unchanged contents", data, err)
	}

	if removeErr := os.Remove(path); removeErr != nil {
		t.Fatalf("remove regular file before reopening: %v", removeErr)
	}

	reconciler.Reconcile([]*registry.Plugin{plugin})

	if removeErr := os.Remove(path); removeErr != nil {
		t.Fatalf("remove owned socket before foreign socket: %v", removeErr)
	}

	foreign, err := net.Listen("unix", path)
	if err != nil {
		t.Fatalf("bind foreign socket: %v", err)
	}

	defer func() { _ = foreign.Close() }()

	reconciler.Reconcile(nil)

	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSocket == 0 {
		t.Fatalf("foreign socket after server close = %v, error = %v; want it kept", info, err)
	}
}

func TestReconcilerClosesBusyServersInParallel(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	reconciler := NewReconciler(runtimeRoot, events.NewBus(), nil)

	plugins := []*registry.Plugin{
		eventServicePlugin(t, "first", []string{"events:wan"}, "", true),
		eventServicePlugin(t, "second", []string{"events:wan"}, "", true),
		eventServicePlugin(t, "third", []string{"events:wan"}, "", true),
	}

	reconciler.Reconcile(plugins)

	for _, server := range reconciler.servers {
		server.drainTimeout = 20 * time.Millisecond
	}

	transports := make([]*http.Transport, 0, len(plugins))

	for _, plugin := range plugins {
		_, transport, _ := subscribeToEventSocket(t, eventSocketPath(runtimeRoot, plugin.Name), []string{"wan"})
		transports = append(transports, transport)
	}

	for _, transport := range transports {
		defer transport.CloseIdleConnections()
	}

	started := time.Now()

	reconciler.Close()

	elapsed := time.Since(started)

	if elapsed >= 2500*time.Millisecond {
		t.Fatalf("closing three busy event sockets took %s, want under 2.5s (one drain interval plus CI margin)", elapsed)
	}
}

func TestReconcilerOpensNothingAfterClose(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	reconciler := NewReconciler(runtimeRoot, events.NewBus(), nil)

	reconciler.Close()

	plugin := eventServicePlugin(t, "demo", []string{"events:wan"}, "", true)

	reconciler.Reconcile([]*registry.Plugin{plugin})

	if _, err := os.Stat(eventSocketPath(runtimeRoot, plugin.Name)); !os.IsNotExist(err) {
		t.Fatalf("socket opened after Close: %v", err)
	}
}

func TestReconcilerRejectsInvalidPluginIDs(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	reconciler := NewReconciler(runtimeRoot, events.NewBus(), nil)

	t.Cleanup(reconciler.Close)

	plugin := eventServicePlugin(t, "demo", []string{"events:wan"}, "", true)
	plugin.Name = "../escape"

	reconciler.Reconcile([]*registry.Plugin{plugin})

	if _, err := os.Stat(filepath.Join(runtimeRoot, "..", "escape", "events.sock")); !os.IsNotExist(err) {
		t.Fatalf("socket was opened outside runtime root: %v", err)
	}
}

type helloFrame struct {
	Type    string   `json:"type"`
	Topics  []string `json:"topics"`
	Dropped []string `json:"dropped"`
}

func subscribeToEventSocket(t *testing.T, path string, topics []string) (*websocket.Conn, *http.Transport, helloFrame) {
	t.Helper()

	connection, transport := dialEventSocket(t, path)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	message, err := json.Marshal(map[string]any{"type": "subscribe", "topics": topics})
	if err != nil {
		t.Fatal(err)
	}

	err = connection.Write(ctx, websocket.MessageText, message)
	if err != nil {
		t.Fatalf("subscribe to event socket: %v", err)
	}

	_, data, err := connection.Read(ctx)
	if err != nil {
		t.Fatalf("read event socket hello: %v", err)
	}

	var hello helloFrame

	if err := json.Unmarshal(data, &hello); err != nil {
		t.Fatalf("decode event socket hello: %v", err)
	}

	if hello.Type != "hello" {
		t.Fatalf("first event socket frame type = %q, want hello (%s)", hello.Type, fmt.Sprint(string(data)))
	}

	return connection, transport, hello
}

func dialEventSocket(t *testing.T, path string) (*websocket.Conn, *http.Transport) {
	t.Helper()

	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", path)
		},
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "http://events/ws/events", &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: transport},
	})
	if err != nil {
		t.Fatalf("dial event socket: %v", err)
	}

	t.Cleanup(func() { _ = connection.CloseNow() })

	return connection, transport
}

func writeEventSocketFrame(t *testing.T, connection *websocket.Conn, frame []byte) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := connection.Write(ctx, websocket.MessageText, frame); err != nil {
		t.Fatalf("write event socket frame: %v", err)
	}
}

func readEventSocketFrame(t *testing.T, connection *websocket.Conn) []byte {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	_, frame, err := connection.Read(ctx)
	if err != nil {
		t.Fatalf("read event socket frame: %v", err)
	}

	return frame
}

func eventServicePlugin(t *testing.T, name string, capabilities []string, runtime string, enabled bool) *registry.Plugin {
	t.Helper()

	capabilityJSON, err := json.Marshal(capabilities)
	if err != nil {
		t.Fatal(err)
	}

	runtimeField := ""
	command := "backend/server"

	if runtime != "" {
		runtimeField = fmt.Sprintf(",\"runtime\":%q", runtime)
	}

	if runtime == manifest.BackendRuntimeEmbeddedLua {
		command = "backend/main.lua"
	}

	data := fmt.Sprintf(
		`{"manifestVersion":1,"name":%q,"version":"1.0.0","type":"page","label":%q,"entry":"index.js","route":"/%s","capabilities":%s,"backend":{"kind":"service","protocolVersion":1%s,"command":%q,"routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`,
		name,
		name,
		name,
		capabilityJSON,
		runtimeField,
		command,
	)
	parsed, err := manifest.Validate([]byte(data))
	if err != nil {
		t.Fatalf("validate event service manifest: %v", err)
	}

	return &registry.Plugin{
		Name:     name,
		Dir:      filepath.Join("/plugins", name),
		Manifest: parsed,
		Approval: state.ApprovalApproved,
		Enabled:  enabled,
	}
}

func eventSocketTestDir(t *testing.T) string {
	t.Helper()

	directory, err := os.MkdirTemp("", "evr")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(directory) })

	return directory
}

func eventSocketPath(runtimeRoot, pluginID string) string {
	return filepath.Join(runtimeRoot, pluginID, "events.sock")
}
