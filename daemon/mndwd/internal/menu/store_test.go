package menu

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestStoreRoundTripClearAndCopy(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "menu.json")
	store, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if _, ok := store.Get(); ok {
		t.Fatal("new store has a stored layout")
	}

	groupEntry := group("g-network", "Network", item("plugin:router"), separator("s-break"))
	groupEntry.Icon = ptr("network")
	want := layout(item("host:dashboard"), groupEntry)
	if err = store.Set(want); err != nil {
		t.Fatalf("Set: %v", err)
	}

	got, ok := store.Get()
	if !ok || !reflect.DeepEqual(got, &want) {
		t.Fatalf("Get() = %#v, %t; want %#v, true", got, ok, want)
	}
	got.Items[0].ID = "plugin:mutated"
	*got.Items[1].Title = "Changed"
	if current, _ := store.Get(); current.Items[0].ID != "host:dashboard" || *current.Items[1].Title != "Network" {
		t.Fatalf("mutating returned copy changed stored value: %#v", current)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	if current, ok := reopened.Get(); !ok || current.Items[0].ID != "host:dashboard" {
		t.Fatalf("reopened value = %#v, %t", current, ok)
	}

	if err = reopened.Clear(); err != nil {
		t.Fatalf("Clear: %v", err)
	}
	if _, ok := reopened.Get(); ok {
		t.Fatal("cleared store still has a layout")
	}
	cleared, readErr := os.ReadFile(path)
	if readErr != nil || !strings.Contains(string(cleared), `"menu": null`) {
		t.Fatalf("cleared document = %q, err = %v", cleared, readErr)
	}

	fileInfo, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat menu file: %v", err)
	}
	if fileInfo.Mode().Perm() != 0o600 {
		t.Fatalf("menu file permissions = %o, want 600", fileInfo.Mode().Perm())
	}
	if leftovers, err := filepath.Glob(filepath.Join(filepath.Dir(path), ".atomic-*")); err != nil || len(leftovers) != 0 {
		t.Fatalf("atomic temporary files = %v, err = %v", leftovers, err)
	}
}

func TestStoreRejectsInvalidSetWithoutChangingCurrentValue(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "menu.json"))
	if err != nil {
		t.Fatal(err)
	}
	want := layout(item("host:dashboard"))
	if err = store.Set(want); err != nil {
		t.Fatal(err)
	}
	if err = store.Set(layout(item("host:settings"))); err == nil {
		t.Fatal("Set accepted host:settings")
	}
	if got, _ := store.Get(); !reflect.DeepEqual(got, &want) {
		t.Fatalf("failed Set changed current layout: %#v", got)
	}
}

func TestStoreQuarantinesCorruptAndUnknownVersionDocuments(t *testing.T) {
	tests := []struct {
		name string
		data string
	}{
		{name: "malformed json", data: `{"version":1,"menu":`},
		{name: "unknown version", data: `{"version":9,"menu":null}`},
		{name: "invalid menu", data: `{"version":1,"menu":{"version":1,"items":[{"kind":"item","id":"host:settings"}]}}`},
		{name: "missing menu", data: `{"version":1}`},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "menu.json")
			if err := os.WriteFile(path, []byte(test.data), 0o600); err != nil {
				t.Fatal(err)
			}

			store, err := Open(path)
			if err != nil {
				t.Fatalf("Open: %v", err)
			}
			if _, ok := store.Get(); ok {
				t.Fatal("corrupt document loaded a menu")
			}

			backups, err := filepath.Glob(path + ".bak-*")
			if err != nil || len(backups) != 1 {
				t.Fatalf("backup files = %v, err = %v", backups, err)
			}
			backup, err := os.ReadFile(backups[0])
			if err != nil {
				t.Fatalf("read backup %q: %v", backups[0], err)
			}
			if !bytes.Equal(backup, []byte(test.data)) {
				t.Fatalf("backup bytes = %q, want original %q", backup, test.data)
			}
			if _, err := os.Stat(path); err != nil {
				t.Fatalf("new empty document missing: %v", err)
			}
		})
	}
}

func TestStoreDoesNotOverwriteCorruptDocumentWhenBackupFails(t *testing.T) {
	path := filepath.Join(t.TempDir(), "menu.json")
	original := []byte(`{"version":9,"menu":null}`)
	if err := os.WriteFile(path, original, 0o600); err != nil {
		t.Fatalf("seed corrupt menu: %v", err)
	}

	backupErr := errors.New("backup rename failed")
	previousRename := renameBackupFile
	renameBackupFile = func(_, _ string) error { return backupErr }
	t.Cleanup(func() { renameBackupFile = previousRename })

	store, err := Open(path)
	if err != nil {
		t.Fatalf("Open after backup failure: %v", err)
	}
	if _, ok := store.Get(); ok {
		t.Fatal("recovered store reports a stored menu")
	}

	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read source after backup failure: %v", err)
	}
	if !bytes.Equal(got, original) {
		t.Fatalf("source after backup failure = %q, want original %q", got, original)
	}
	if backups, err := filepath.Glob(path + ".bak-*"); err != nil || len(backups) != 0 {
		t.Fatalf("backups after injected failure = %v, err = %v", backups, err)
	}
}

func TestStoreRejectsTrailingDataInDocument(t *testing.T) {
	path := filepath.Join(t.TempDir(), "menu.json")
	data, err := json.Marshal(persistedDocument{Version: schemaVersion, Menu: ptr(layout(item("host:dashboard")))})
	if err != nil {
		t.Fatal(err)
	}
	data = append(data, []byte(` {"version":1,"menu":null}`)...)
	if err = os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}

	store, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := store.Get(); ok {
		t.Fatal("document with trailing data loaded a menu")
	}
	if backups, err := filepath.Glob(path + ".bak-*"); err != nil || len(backups) != 1 {
		t.Fatalf("backup files = %v, err = %v", backups, err)
	}
}
