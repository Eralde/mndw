package mgmt

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/state"
)

type failingManagementEventPublisher struct {
	calls     []string
	installed []contractEvents.PluginInstalledPayload
	err       error
}

func (p *failingManagementEventPublisher) PublishPluginInstalled(payload contractEvents.PluginInstalledPayload) error {
	p.calls = append(p.calls, "plugin.installed")
	p.installed = append(p.installed, payload)

	return p.err
}

func (p *failingManagementEventPublisher) PublishPluginApproved(contractEvents.PluginApprovedPayload) error {
	p.calls = append(p.calls, "plugin.approved")

	return p.err
}

func (p *failingManagementEventPublisher) PublishPluginRemoved(contractEvents.PluginRemovedPayload) error {
	p.calls = append(p.calls, "plugin.removed")

	return p.err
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

	uploadPending(t, srv, makeZip(t, map[string]string{
		"manifest.json": noBackendManifest,
		"index.js":      "export {}",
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

	if len(publisher.installed) != 1 || publisher.installed[0].PreviousVersion != nil {
		t.Fatalf("installed payloads = %#v, want initial install without previous version", publisher.installed)
	}
}
