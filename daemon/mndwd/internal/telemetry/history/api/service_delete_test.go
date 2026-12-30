package api

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/telemetry/history/store"
)

// recordingStore fails the delete of chosen plugins and records what the service declared last.
type recordingStore struct {
	DataStore
	failDelete   map[string]bool
	setSeriesErr error
	declared     []store.SeriesDeclaration
}

func (s *recordingStore) DeletePlugin(ctx context.Context, pluginID string) error {
	if s.failDelete[pluginID] {
		return errors.New("injected delete failure")
	}

	return s.DataStore.DeletePlugin(ctx, pluginID)
}

func (s *recordingStore) SetSeries(ctx context.Context, declarations []store.SeriesDeclaration) error {
	if s.setSeriesErr != nil {
		return s.setSeriesErr
	}

	s.declared = slices.Clone(declarations)

	return s.DataStore.SetSeries(ctx, declarations)
}

func (s *recordingStore) declaredPlugins() []string {
	plugins := []string{}

	for _, declaration := range s.declared {
		if !slices.Contains(plugins, declaration.PluginID) {
			plugins = append(plugins, declaration.PluginID)
		}
	}

	slices.Sort(plugins)

	return plugins
}

var wanSeries = manifest.HistorySeries{
	ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m",
	Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}},
}

func newDeleteHarness(t *testing.T, failing ...string) (*Service, *recordingStore, string) {
	t.Helper()

	// A short path: the history socket lives below it and unix socket paths are limited.
	root, err := os.MkdirTemp("", "hd")

	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(root) })

	pendingPath := filepath.Join(root, "history-pending-deletes.json")
	service := NewService(filepath.Join(root, "runtime"), true, nil)

	t.Cleanup(func() { _ = service.Close() })

	if err := service.SetPendingDeletesFile(pendingPath); err != nil {
		t.Fatal(err)
	}

	recording := &recordingStore{DataStore: openHistoryStore(t, root, nil), failDelete: map[string]bool{}}

	for _, pluginID := range failing {
		recording.failDelete[pluginID] = true
	}

	return service, recording, pendingPath
}

func TestAnUndeletableFolderDoesNotStopTheHistoryOfOtherPlugins(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	pendingPath := filepath.Join(root, "history-pending-deletes.json")

	if err := os.WriteFile(pendingPath, []byte(`["bad"]`), 0o600); err != nil {
		t.Fatal(err)
	}

	service := NewService(filepath.Join(root, "runtime"), true, nil)

	t.Cleanup(func() { _ = service.Close() })

	if err := service.SetPendingDeletesFile(pendingPath); err != nil {
		t.Fatal(err)
	}

	for _, pluginID := range []string{"bad", "good"} {
		if err := service.ConfigurePlugin(ctx, pluginID, []manifest.HistorySeries{wanSeries}, true); err != nil {
			t.Fatalf("configure %s: %v", pluginID, err)
		}
	}

	recording := &recordingStore{DataStore: openHistoryStore(t, root, nil), failDelete: map[string]bool{"bad": true}}

	if err := service.SetStore(ctx, recording); err != nil {
		t.Fatalf("SetStore with one undeletable folder = %v; want the store attached", err)
	}

	if service.Store() == nil {
		t.Fatal("the store was put back to nil because of one plugin's folder")
	}

	if declared := recording.declaredPlugins(); !slices.Equal(declared, []string{"good"}) {
		t.Fatalf("declared plugins = %v; want only the healthy one, the queued one stays out", declared)
	}

	if err := service.ConfigurePlugin(ctx, "other", []manifest.HistorySeries{wanSeries}, true); err != nil {
		t.Fatalf("configure a healthy plugin after a failed delete = %v", err)
	}

	if contents, _ := os.ReadFile(pendingPath); string(contents) != `["bad"]` {
		t.Fatalf("pending file = %q; want the undeletable plugin still listed", contents)
	}

	recording.failDelete["bad"] = false

	if err := service.ConfigurePlugin(ctx, "other", []manifest.HistorySeries{wanSeries}, true); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(pendingPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("pending file after the delete worked: %v; want it gone", err)
	}
}

func TestRemovePluginSaysWhetherThisPluginsHistoryIsKept(t *testing.T) {
	tests := []struct {
		name       string
		prepare    func(*testing.T, *Service, *recordingStore)
		plugin     string
		withSeries bool
		want       bool
	}{
		{
			name:       "store not open yet",
			prepare:    func(*testing.T, *Service, *recordingStore) {},
			plugin:     "plug",
			withSeries: true,
			want:       true,
		},
		{
			name: "store cannot delete this plugin",
			prepare: func(_ *testing.T, _ *Service, recording *recordingStore) {
				recording.failDelete["plug"] = true
			},
			plugin:     "plug",
			withSeries: true,
			want:       true,
		},
		{
			name: "plugin without history, store cannot delete it",
			prepare: func(_ *testing.T, _ *Service, recording *recordingStore) {
				recording.failDelete["plain"] = true
			},
			plugin: "plain",
			want:   false,
		},
		{
			name: "another plugin's delete is open",
			prepare: func(t *testing.T, service *Service, recording *recordingStore) {
				recording.failDelete["stuck"] = true

				if _, err := service.RemovePlugin(context.Background(), "stuck", true); err != nil {
					t.Fatal(err)
				}
			},
			plugin:     "plug",
			withSeries: true,
			want:       false,
		},
		{
			name: "folder removed while the store refuses declarations",
			prepare: func(_ *testing.T, _ *Service, recording *recordingStore) {
				recording.setSeriesErr = store.ErrUnavailable
			},
			plugin:     "plug",
			withSeries: true,
			want:       false,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			ctx := context.Background()
			service, recording, _ := newDeleteHarness(t)

			if test.withSeries {
				if err := service.ConfigurePlugin(ctx, test.plugin, []manifest.HistorySeries{wanSeries}, true); err != nil {
					t.Fatal(err)
				}
			}

			if test.name != "store not open yet" {
				if err := service.SetStore(ctx, recording); err != nil {
					t.Fatal(err)
				}
			}

			test.prepare(t, service, recording)

			kept, err := service.RemovePlugin(ctx, test.plugin, true)

			if err != nil {
				t.Fatalf("RemovePlugin error = %v; an open delete is not an error", err)
			}

			if kept != test.want {
				t.Fatalf("kept = %v, want %v", kept, test.want)
			}
		})
	}
}

func TestRemovePluginKeepingTheHistoryIsNotKept(t *testing.T) {
	ctx := context.Background()
	service, _, _ := newDeleteHarness(t)

	if err := service.ConfigurePlugin(ctx, "plug", []manifest.HistorySeries{wanSeries}, true); err != nil {
		t.Fatal(err)
	}

	kept, err := service.RemovePlugin(ctx, "plug", false)

	if err != nil || kept {
		t.Fatalf("RemovePlugin(keep) = %v, %v; want false: the person chose to keep it", kept, err)
	}
}

func TestPendingDeleteDropsTheRetiredSeriesOfThePlugin(t *testing.T) {
	root := t.TempDir()
	retiredPath := filepath.Join(root, "history-retired.json")
	pendingPath := filepath.Join(root, "history-pending-deletes.json")

	if err := os.WriteFile(retiredPath, []byte(`{"gone":[{"id":"wan","kind":"gauge","step":"1m","fields":[{"name":"up","unit":"ratio"}]}]}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(pendingPath, []byte(`["gone"]`), 0o600); err != nil {
		t.Fatal(err)
	}

	service := NewService(filepath.Join(root, "runtime"), true, nil)

	t.Cleanup(func() { _ = service.Close() })

	if err := service.SetRetiredSeriesFile(retiredPath); err != nil {
		t.Fatal(err)
	}

	if err := service.SetPendingDeletesFile(pendingPath); err != nil {
		t.Fatal(err)
	}

	if service.HasPlugin("gone") {
		t.Fatal("a plugin whose history is being deleted still has retired series")
	}
}
