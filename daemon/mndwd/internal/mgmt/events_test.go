package mgmt

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/state"
)

type failingManagementEventPublisher struct {
	calls     []string
	installed []contractEvents.PluginInstalledPayload
	approved  []contractEvents.PluginApprovedPayload
	removed   []contractEvents.PluginRemovedPayload
	onRemoved func()
	err       error
}

func (p *failingManagementEventPublisher) PublishPluginInstalled(payload contractEvents.PluginInstalledPayload) error {
	p.calls = append(p.calls, "plugin.installed")
	p.installed = append(p.installed, payload)

	return p.err
}

func (p *failingManagementEventPublisher) PublishPluginApproved(payload contractEvents.PluginApprovedPayload) error {
	p.calls = append(p.calls, "plugin.approved")
	p.approved = append(p.approved, payload)

	return p.err
}

func (p *failingManagementEventPublisher) PublishPluginRemoved(payload contractEvents.PluginRemovedPayload) error {
	p.calls = append(p.calls, "plugin.removed")
	p.removed = append(p.removed, payload)

	if p.onRemoved != nil {
		p.onRemoved()
	}

	return p.err
}

func TestPluginRemovedKeepsItsManifestLabelAfterRecordDrop(t *testing.T) {
	root := t.TempDir()
	store, err := state.Open(filepath.Join(root, "state", "state.json"))
	if err != nil {
		t.Fatal(err)
	}

	publisher := &failingManagementEventPublisher{}
	cfg := Config{
		StagingDir: filepath.Join(root, "staging"), UserPluginsDir: filepath.Join(root, "plugins"),
		MaxUploadBytes: 10 << 20, Runtime: passthroughRuntime{}, Store: store, EventPublisher: publisher,
	}

	withPluginRegistry(&cfg, store, filepath.Join(root, "builtins"))

	cfg.Logger = discardLogger()
	mux := http.NewServeMux()

	New(cfg).Register(mux)

	srv := httptest.NewServer(mux)

	t.Cleanup(srv.Close)

	uploadPending(t, srv, makeZip(t, map[string]string{
		"manifest.json": noBackendManifest,
		"index.js":      "export {}",
	}), "hello")
	approveName(t, srv, "hello")

	response := postName(t, srv, "/api/mgmt/delete", "hello")

	defer closeTestBody(t, response.Body)

	if response.StatusCode != http.StatusOK {
		t.Fatalf("delete status = %d, want 200", response.StatusCode)
	}

	if _, exists := store.Get("hello"); exists {
		t.Fatal("plugin record remains after delete")
	}

	if len(publisher.removed) != 1 || publisher.removed[0].Label == nil || *publisher.removed[0].Label != "Hello" {
		t.Fatalf("plugin.removed payloads = %#v; want pre-delete manifest label", publisher.removed)
	}
}

func (p *failingManagementEventPublisher) PublishTelemetryGatheringChanged(contractEvents.TelemetryGatheringChangedPayload) error {
	p.calls = append(p.calls, "telemetry.gathering_changed")

	return p.err
}

func TestManagementLogsAndIgnoresTypedPublishFailure(t *testing.T) {
	root := t.TempDir()
	builtinDir := filepath.Join(root, "builtins")
	cfg := Config{
		StagingDir:     filepath.Join(root, "staging"),
		UserPluginsDir: filepath.Join(root, "plugins"),
		MaxUploadBytes: 10 << 20,
		Runtime:        passthroughRuntime{},
		EventPublisher: &failingManagementEventPublisher{err: errors.New("bus unavailable")},
	}
	store, err := state.Open(filepath.Join(root, "state", "state.json"))
	if err != nil {
		t.Fatal(err)
	}

	cfg.Store = store

	withPluginRegistry(&cfg, store, builtinDir)

	cfg.Logger = discardLogger()

	mux := http.NewServeMux()

	New(cfg).Register(mux)

	srv := httptest.NewServer(mux)

	t.Cleanup(srv.Close)

	manifest := strings.Replace(
		noBackendManifest,
		`"entry": "index.js",`,
		`"entry": "index.js", "i18n": {"defaultLocale": "ru", "locales": {"ru": "i18n/ru.json"}},`,
		1,
	)

	uploadPending(t, srv, makeZip(t, map[string]string{
		"manifest.json": manifest,
		"index.js":      "export {}",
		"i18n/ru.json":  `{"manifest":{"label":"Русский ярлык"}}`,
	}), "hello")

	publisher := cfg.EventPublisher.(*failingManagementEventPublisher)

	if len(publisher.calls) != 0 {
		t.Fatalf("an upload that waits for the confirmation published %#v", publisher.calls)
	}

	approveName(t, srv, "hello")

	record, ok := store.Get("hello")

	if !ok || record.Approval != state.ApprovalApproved {
		t.Fatalf("approval was rolled back after event publish failure: %+v", record)
	}

	if len(publisher.calls) != 2 || publisher.calls[0] != "plugin.installed" || publisher.calls[1] != "plugin.approved" {
		t.Fatalf("published calls = %#v", publisher.calls)
	}

	if len(publisher.installed) != 1 || publisher.installed[0].PreviousVersion != nil ||
		publisher.installed[0].Label == nil || *publisher.installed[0].Label != "Русский ярлык" {
		t.Fatalf("installed payloads = %#v, want initial install without previous version", publisher.installed)
	}

	if len(publisher.approved) != 1 || publisher.approved[0].Label == nil || *publisher.approved[0].Label != "Русский ярлык" {
		t.Fatalf("approved payloads = %#v, want default-locale label", publisher.approved)
	}
}
