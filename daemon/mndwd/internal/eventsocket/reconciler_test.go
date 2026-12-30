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

func TestReconcilerOpensEveryEnabledServiceKindWithEventGrants(t *testing.T) {
	runtimeRoot := eventSocketTestDir(t)
	reconciler := NewReconciler(runtimeRoot, events.NewBus(), nil)

	t.Cleanup(reconciler.Close)

	plugin := eventServicePlugin(t, "demo", []string{"events:wan"}, "", true)
	disabled := eventServicePlugin(t, "disabled", []string{"events:wan"}, "", false)
	hostedLua := eventServicePlugin(t, "hosted-lua", []string{"events:wan"}, manifest.BackendRuntimeEmbeddedLua, true)
	hostedGuest := eventServicePlugin(t, "hosted-guest", []string{"events:wan"}, manifest.BackendRuntimeNativeGuest, true)
	withoutEvents := eventServicePlugin(t, "plain", []string{"exec:./probe"}, "", true)

	reconciler.Reconcile([]*registry.Plugin{disabled, hostedLua, hostedGuest, withoutEvents, plugin})

	for _, skipped := range []*registry.Plugin{disabled, withoutEvents} {
		if _, err := os.Stat(eventSocketPath(runtimeRoot, skipped.Name)); !os.IsNotExist(err) {
			t.Fatalf("socket opened for %q: %v", skipped.Name, err)
		}
	}

	for _, opened := range []*registry.Plugin{plugin, hostedLua, hostedGuest} {
		if _, err := os.Stat(eventSocketPath(runtimeRoot, opened.Name)); err != nil {
			t.Fatalf("socket missing for enabled %q service with events grant: %v", opened.Name, err)
		}
	}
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

	if err := blocker.Close(); err != nil {
		t.Fatalf("close blocking socket: %v", err)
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

	if err := os.Remove(path); err != nil {
		t.Fatalf("remove blocked regular file: %v", err)
	}

	reconciler.Reconcile([]*registry.Plugin{plugin})

	if err := os.Remove(path); err != nil {
		t.Fatalf("remove owned socket before replacement: %v", err)
	}

	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatalf("replace lost socket with a regular file: %v", err)
	}

	reconciler.Reconcile(nil)

	data, err = os.ReadFile(path)
	if err != nil || string(data) != contents {
		t.Fatalf("regular file after server close = %q, error = %v; want unchanged contents", data, err)
	}

	if err := os.Remove(path); err != nil {
		t.Fatalf("remove regular file before reopening: %v", err)
	}

	reconciler.Reconcile([]*registry.Plugin{plugin})

	if err := os.Remove(path); err != nil {
		t.Fatalf("remove owned socket before foreign socket: %v", err)
	}

	foreign, err := net.Listen("unix", path)
	if err != nil {
		t.Fatalf("bind foreign socket: %v", err)
	}

	defer foreign.Close()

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
		server.drainTimeout = time.Second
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
