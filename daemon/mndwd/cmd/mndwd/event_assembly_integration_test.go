package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndwd/internal/authz"
	"mndwd/internal/backend"
	"mndwd/internal/events"
	"mndwd/internal/httpx"
	"mndwd/internal/palette"
	"mndwd/internal/rcisession/coordinator"
	"mndwd/internal/state"
)

func TestEventAssemblyPublishesHookAndInternalEvents(t *testing.T) {
	cfg := frontDoorTestConfig(t, "", "http://127.0.0.1:80")
	cfg.RRDDir = filepath.Join(cfg.DataDir, "rrd")

	if err := os.MkdirAll(cfg.UserPluginsDir, 0o700); err != nil {
		t.Fatal(err)
	}

	store, err := state.Open(cfg.StateFile())
	if err != nil {
		t.Fatal(err)
	}

	paletteStore, err := palette.Open(cfg.PaletteFile())
	if err != nil {
		t.Fatal(err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	verifier := authz.New(cfg.DeviceURL, cfg.Dev, logger, authz.Options{})
	c, err := assemble(cfg, store, paletteStore, verifier, logger, context.Background())
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}

	t.Cleanup(func() { _ = c.Close(context.Background()) })

	if err := c.events.Start(context.Background()); err != nil {
		t.Fatal(err)
	}

	defer c.events.Stop("shutdown")

	server := newFrontDoorIPv4Server(c.handler)

	defer server.Close()

	connection, upgrade, err := websocket.Dial(context.Background(), "ws"+server.URL[4:]+"/ws/events", nil)
	if err != nil {
		t.Fatal(err)
	}

	contentPolicy, reportOnlyPolicy, _ := httpx.ContentSecurityPolicyHeaders("enforce", nil)

	if got := upgrade.Header.Get("Content-Security-Policy"); got != contentPolicy {
		t.Errorf("upgrade Content-Security-Policy = %q, want %q", got, contentPolicy)
	}

	if got := upgrade.Header.Get("Content-Security-Policy-Report-Only"); got != reportOnlyPolicy {
		t.Errorf("upgrade Content-Security-Policy-Report-Only = %q, want %q", got, reportOnlyPolicy)
	}

	defer connection.Close(websocket.StatusNormalClosure, "")

	writeJSON := func(value any) {
		t.Helper()

		encoded, encodeErr := json.Marshal(value)

		if encodeErr != nil {
			t.Fatal(encodeErr)
		}

		if writeErr := connection.Write(context.Background(), websocket.MessageText, encoded); writeErr != nil {
			t.Fatal(writeErr)
		}
	}

	readMessage := func() []byte {
		t.Helper()

		readContext, cancel := context.WithTimeout(context.Background(), time.Second)

		defer cancel()

		_, message, readErr := connection.Read(readContext)

		if readErr != nil {
			t.Fatal(readErr)
		}

		return message
	}

	writeJSON(map[string]any{"type": "subscribe", "topics": []string{"*"}})
	writeJSON(map[string]any{"type": "replay", "after": "", "limit": 100})

	// The daemon greets an accepted subscription with its limits before the replay answer.
	if hello := readMessage(); !strings.Contains(string(hello), `"hello"`) {
		t.Fatalf("first frame = %s, want the hello frame", hello)
	}

	var replay struct {
		Type   string `json:"type"`
		Events []struct {
			Topic string `json:"topic"`
		} `json:"events"`
	}

	if err := json.Unmarshal(readMessage(), &replay); err != nil {
		t.Fatal(err)
	}

	if replay.Type != "replay" || len(replay.Events) != 1 || replay.Events[0].Topic != "daemon.started" {
		t.Fatalf("startup replay = %#v", replay)
	}

	writeJSON(map[string]any{"type": "subscribe", "topics": []string{"wan"}})

	request, err := http.NewRequest(http.MethodPost, server.URL+"/_internal/hook", strings.NewReader(`{"hook":"wan.d","action":"start","payload":{"interface":"ppp0","address":"192.0.2.10","mask":"255.255.255.0","gateway":"192.0.2.1"}}`))
	if err != nil {
		t.Fatal(err)
	}

	response, err := server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusNoContent {
		t.Fatalf("hook response = %d, want %d", response.StatusCode, http.StatusNoContent)
	}

	var hook struct {
		Type  string `json:"type"`
		Event struct {
			Topic string `json:"topic"`
		} `json:"event"`
	}

	if err := json.Unmarshal(readMessage(), &hook); err != nil {
		t.Fatal(err)
	}

	if hook.Type != "event" || hook.Event.Topic != "wan.connected" {
		t.Fatalf("hook event = %#v", hook)
	}
}

func TestBackendStartingWithDaemonReadsStartupFactsFromHistory(t *testing.T) {
	cfg := frontDoorTestConfig(t, "", "http://127.0.0.1:80")
	cfg.PluginRuntimeRoot = shortTempDir(t)
	pluginName := "event-history-check"
	pluginDir := filepath.Join(cfg.UserPluginsDir, pluginName)
	backendDir := filepath.Join(pluginDir, "backend")

	if err := os.MkdirAll(backendDir, 0o700); err != nil {
		t.Fatal(err)
	}

	buildActivationServiceHelper(t, filepath.Join(backendDir, "server"))

	store, err := state.Open(cfg.StateFile())
	if err != nil {
		t.Fatal(err)
	}

	manifest := `{"manifestVersion":1,"name":"event-history-check","version":"1.0.0","type":"page","label":"History check","entry":"index.js","route":"/history-check","capabilities":["events:*"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`

	if mutateErr := store.Mutate(func(st *state.State) error {
		st.Plugins[pluginName] = &state.Plugin{
			Name: pluginName, Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: true,
			Manifest: []byte(manifest),
		}

		return nil
	}); mutateErr != nil {
		t.Fatal(mutateErr)
	}

	if mkdirErr := os.MkdirAll(cfg.SelfUpdateStateDir, 0o700); mkdirErr != nil {
		t.Fatal(mkdirErr)
	}

	if writeErr := os.WriteFile(filepath.Join(cfg.SelfUpdateStateDir, "self-update.completed"),
		[]byte(`{"operation":"update","previousVersion":"1.0.0","targetVersion":"1.0.1"}`), 0o600); writeErr != nil {
		t.Fatal(writeErr)
	}

	paletteStore, err := palette.Open(cfg.PaletteFile())
	if err != nil {
		t.Fatal(err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	verifier := authz.New(cfg.DeviceURL, cfg.Dev, logger, authz.Options{})
	components, err := assemble(cfg, store, paletteStore, verifier, logger, context.Background())
	if err != nil {
		t.Fatalf("assemble: %v", err)
	}

	t.Cleanup(func() { _ = components.Close(context.Background()) })

	startSession := components.events.startSession

	if startSession == nil {
		t.Fatal("event lifecycle has no session producer")
	}

	startupReady := false
	checkStartupFacts := func(stage string) {
		filter, filterErr := events.ParseTopicFilter([]string{"daemon"})

		if filterErr != nil {
			t.Fatal(filterErr)
		}

		facts, snapshotErr := components.events.bus.Snapshot("", filter)

		if snapshotErr != nil {
			t.Fatal(snapshotErr)
		}

		if len(facts) != 2 || string(facts[0].Topic) != "daemon.updated" || string(facts[1].Topic) != "daemon.started" {
			t.Fatalf("daemon facts at %s = %#v; want updated then started", stage, facts)
		}
	}

	components.events.startSession = func(onEnumeration func(coordinator.EnumerationResult)) {
		socketPath := filepath.Join(cfg.PluginRuntimeRoot, pluginName, "events.sock")

		if info, statErr := os.Lstat(socketPath); statErr != nil || info.Mode()&os.ModeSocket == 0 {
			t.Fatalf("event socket before session producer = %v, %v; want socket", info, statErr)
		}

		checkStartupFacts("session producer start")

		startupReady = true

		startSession(onEnumeration)
	}

	reconcileBackends := components.reconcileBackends
	components.reconcileBackends = func(ctx context.Context) {
		checkStartupFacts("backend reconciliation")
		reconcileBackends(ctx)
	}

	if startErr := components.start(context.Background()); startErr != nil {
		t.Fatal(startErr)
	}

	if !startupReady {
		t.Fatal("session producer did not observe startup facts and event socket")
	}

	waitForRuntimeState(t, components.runtime, pluginName, backend.StateReady)

	historyBytes, err := os.ReadFile(filepath.Join(pluginDir, "startup-history.json"))
	if err != nil {
		t.Fatalf("backend history response: %v", err)
	}

	var history struct {
		Type   string `json:"type"`
		Events []struct {
			Topic string `json:"topic"`
		} `json:"events"`
	}

	if err := json.Unmarshal(historyBytes, &history); err != nil {
		t.Fatalf("decode backend history: %v", err)
	}

	if history.Type != "history" || len(history.Events) < 2 || history.Events[0].Topic != "daemon.updated" ||
		history.Events[1].Topic != "daemon.started" {
		t.Fatalf("startup facts in backend history = %#v", history)
	}
}
