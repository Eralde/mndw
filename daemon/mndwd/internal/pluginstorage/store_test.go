package pluginstorage

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
)

const testID = "0123456789abcdef"

func TestLimitsMatchContractFixture(t *testing.T) {
	limits := readLimitsFixture(t)

	want := map[string]int{
		"maxPluginBytes":     maxPluginBytes,
		"maxTotalBytes":      maxTotalBytes,
		"maxKeyBytes":        maxKeyBytes,
		"maxKeys":            maxKeys,
		"maxPatchBodyBytes":  MaxPatchBodyBytes,
		"maxImportBodyBytes": MaxImportBodyBytes,
		"maxFileBytes":       maxFileBytes,
	}

	if !reflect.DeepEqual(limits, want) {
		t.Fatalf("limits = %v, want %v", limits, want)
	}
}

func TestHTTPResponseFixtures(t *testing.T) {
	t.Run("status", func(t *testing.T) {
		dir := t.TempDir()

		seedDocument(t, dir, diskDocument{
			Version: schemaVersion,
			ID:      testID,
			Entries: map[string]string{},
		})

		handler := NewHandler(openStore(t, dir, "mws-page"), slog.New(slog.DiscardHandler))
		response := serve(handler, http.MethodGet, "/api/mgmt/plugin-storage", "")

		assertFixture(t, response, http.StatusOK, "plugin-storage-status.json")

		if response.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("Cache-Control = %q, want no-store", response.Header().Get("Cache-Control"))
		}
	})

	t.Run("get", func(t *testing.T) {
		dir := t.TempDir()

		seedDocument(t, dir, diskDocument{
			Version: schemaVersion,
			ID:      testID,
			Entries: map[string]string{"mws-rssi-thresholds": `{"good":-60}`},
		})

		store := openStore(t, dir, "mws-page")
		handler := NewHandler(store, slog.New(slog.DiscardHandler))
		response := serve(handler, http.MethodGet, "/api/mgmt/plugin-storage/mws-page", "")

		assertFixture(t, response, http.StatusOK, "plugin-storage-get.json")

		if response.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("Cache-Control = %q, want no-store", response.Header().Get("Cache-Control"))
		}
	})

	t.Run("patch", func(t *testing.T) {
		dir := t.TempDir()

		seedDocument(t, dir, diskDocument{
			Version: schemaVersion,
			ID:      testID,
			Entries: map[string]string{},
		})

		store := openStore(t, dir, "mws-page")
		handler := NewHandler(store, slog.New(slog.DiscardHandler))
		body := "{\"id\":\"" + testID + "\",\"ops\":[{\"key\":\"mws-rssi-thresholds\",\"value\":\"{\\\"good\\\":-60}\"},{\"key\":\"large\",\"value\":\"" + strings.Repeat("x", maxPluginBytes) + "\"}]}"
		response := serve(handler, http.MethodPatch, "/api/mgmt/plugin-storage/mws-page", body)

		assertFixture(t, response, http.StatusOK, "plugin-storage-patch.json")
	})

	t.Run("import", func(t *testing.T) {
		store := openStore(t, t.TempDir(), "mws-page")
		handler := NewHandler(store, slog.New(slog.DiscardHandler))
		body := `{"plugins":{"mws-page":{"mws-rssi-thresholds":"{\"good\":-60}"},"old-plugin":{"key":"value"}}}`
		response := serve(handler, http.MethodPost, "/api/mgmt/plugin-storage/import", body)

		assertFixture(t, response, http.StatusOK, "plugin-storage-import.json")
	})

	t.Run("stale", func(t *testing.T) {
		store := openStore(t, t.TempDir(), "mws-page")
		handler := NewHandler(store, slog.New(slog.DiscardHandler))
		response := serve(handler, http.MethodPatch, "/api/mgmt/plugin-storage/mws-page",
			`{"id":"0123456789abcdef","ops":[]}`)

		assertFixture(t, response, http.StatusConflict, "plugin-storage-stale.json")
	})

	t.Run("storage full", func(t *testing.T) {
		store := openStore(t, t.TempDir(), "mws-page")
		store.writeFile = func(string, []byte, os.FileMode) error { return syscall.ENOSPC }
		handler := NewHandler(store, slog.New(slog.DiscardHandler))
		response := serve(handler, http.MethodPatch, "/api/mgmt/plugin-storage/mws-page",
			`{"id":"","ops":[{"key":"setting","value":"value"}]}`)

		assertFixture(t, response, http.StatusInsufficientStorage, "plugin-storage-storage-full.json")
	})
}

func TestFirstPatchCreatesIDAndSurvivesRestart(t *testing.T) {
	dir := t.TempDir()
	store := openStore(t, dir, "mws-page")
	patch, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "first"}})
	if err != nil {
		t.Fatal(err)
	}

	if len(patch.ID) != 16 {
		t.Fatalf("first patch id = %q, want a new id", patch.ID)
	}

	updated, err := store.Patch("mws-page", "", []Operation{{Key: "second", Value: "empty id accepted"}})
	if err != nil || updated.ID != patch.ID {
		t.Fatalf("empty id patch = %+v, %v", updated, err)
	}

	reopened := openStore(t, dir, "mws-page")
	id, entries, err := reopened.Get("mws-page")
	if err != nil {
		t.Fatal(err)
	}

	if id != patch.ID || entries["setting"] != "first" || entries["second"] != "empty id accepted" {
		t.Fatalf("reopened data = %q %v, want id %q and both saved values", id, entries, patch.ID)
	}
}

func TestGetWithNoFileReturnsEmptyIDAndEntries(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	response := serve(NewHandler(store, slog.New(slog.DiscardHandler)), http.MethodGet,
		"/api/mgmt/plugin-storage/mws-page", "")

	assertFixtureValue(t, response, http.StatusOK, map[string]any{"id": "", "entries": map[string]any{}})
}

func TestUnchangedPatchDoesNotNeedAWritableFile(t *testing.T) {
	dir := t.TempDir()
	store := openStore(t, dir, "mws-page")
	first, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "same"}})
	if err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(dir, "mws-page.json")

	if removeErr := os.Remove(path); removeErr != nil {
		t.Fatal(removeErr)
	}

	if mkdirErr := os.Mkdir(path, 0o700); mkdirErr != nil {
		t.Fatal(mkdirErr)
	}

	result, err := store.Patch("mws-page", first.ID, []Operation{{Key: "setting", Value: "same"}})
	if err != nil || result.ID != first.ID {
		t.Fatalf("unchanged patch result = %+v, %v", result, err)
	}

	if info, err := os.Stat(path); err != nil || !info.IsDir() {
		t.Fatalf("unchanged patch touched the file path: %v", err)
	}
}

func TestFailedWriteKeepsOldEntries(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	first, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "old"}})
	if err != nil {
		t.Fatal(err)
	}

	store.writeFile = func(string, []byte, os.FileMode) error { return errors.New("write failed") }

	if _, patchErr := store.Patch("mws-page", first.ID, []Operation{{Key: "setting", Value: "new"}}); patchErr == nil {
		t.Fatal("failed write returned success")
	}

	_, entries, err := store.Get("mws-page")
	if err != nil || entries["setting"] != "old" {
		t.Fatalf("entries after failed write = %v, %v", entries, err)
	}
}

func TestWriteReadbackAcceptsRenamedFileAfterSyncError(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")

	if _, err := store.Import(map[string]map[string]string{}); err != nil {
		t.Fatal(err)
	}

	store.writeFile = func(path string, data []byte, mode os.FileMode) error {
		if err := os.WriteFile(path, data, mode); err != nil {
			return err
		}

		return errors.New("folder sync failed")
	}

	result, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "saved"}})
	if err != nil || len(result.ID) != 16 {
		t.Fatalf("readback patch = %+v, %v", result, err)
	}
}

func TestReinstalledPluginGetsNewIDAndRejectsOldPage(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	first, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "old"}})
	if err != nil {
		t.Fatal(err)
	}

	if removeErr := store.Remove("mws-page"); removeErr != nil {
		t.Fatal(removeErr)
	}

	second, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "new"}})
	if err != nil {
		t.Fatal(err)
	}

	if first.ID == second.ID {
		t.Fatalf("reinstalled plugin reused id %q", first.ID)
	}

	if _, err := store.Patch("mws-page", first.ID, []Operation{{Key: "setting", Value: "stale"}}); !errors.Is(err, ErrStale) {
		t.Fatalf("old page patch after reinstall = %v, want ErrStale", err)
	}
}

func TestPatchCountsDecodedUTF8Bytes(t *testing.T) {
	utf8Store := openStore(t, t.TempDir(), "mws-page")
	utf8Value := strings.Repeat("é", maxPluginBytes/2)
	utf8Result, err := utf8Store.Patch("mws-page", "", []Operation{{Key: "a", Value: utf8Value}})
	if err != nil || !reflect.DeepEqual(utf8Result.Rejected, []Rejected{{Key: "a", Reason: "quota"}}) {
		t.Fatalf("UTF-8 byte quota result = %+v, %v", utf8Result, err)
	}
}

func TestPatchReplacingEmptyValueWithDifferentKeyIsSaved(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	first, err := store.Patch("mws-page", "", []Operation{{Key: "draft", Value: ""}})
	if err != nil {
		t.Fatal(err)
	}

	result, err := store.Patch("mws-page", first.ID, []Operation{
		{Key: "draft", Delete: true},
		{Key: "name", Value: "new"},
	})
	if err != nil || len(result.Rejected) != 0 {
		t.Fatalf("empty-value replacement patch = %+v, %v", result, err)
	}
	_, entries, err := store.Get("mws-page")
	if err != nil || !reflect.DeepEqual(entries, map[string]string{"name": "new"}) {
		t.Fatalf("empty-value replacement entries = %v, %v", entries, err)
	}
}

func TestPatchDeletesBeforeGrowth(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	value := strings.Repeat("x", maxPluginBytes-2)
	first, err := store.Patch("mws-page", "", []Operation{{Key: "é", Value: value}})
	if err != nil {
		t.Fatal(err)
	}

	result, err := store.Patch("mws-page", first.ID, []Operation{
		{Key: "b", Value: ""},
		{Key: "é", Delete: true},
	})
	if err != nil {
		t.Fatal(err)
	}

	if len(result.Rejected) != 0 {
		t.Fatalf("delete plus growth rejected = %v, want no rejection", result.Rejected)
	}

	_, entries, err := store.Get("mws-page")
	if err != nil {
		t.Fatal(err)
	}

	if len(entries) != 1 || entries["b"] != "" {
		t.Fatalf("entries after delete plus growth = %v", entries)
	}
}

func TestPatchRejectsThe257thKeyInOneRequest(t *testing.T) {
	dir := t.TempDir()
	store := openStore(t, dir, "mws-page")
	operations := make([]Operation, maxKeys+1)

	for index := range operations {
		operations[index] = Operation{Key: fmt.Sprintf("key-%03d", index)}
	}

	result, err := store.Patch("mws-page", "", operations)
	if err != nil || !reflect.DeepEqual(result.Rejected, []Rejected{{Key: "key-256", Reason: "quota"}}) {
		t.Fatalf("257-key patch = %+v, %v", result, err)
	}

	_, entries, err := openStore(t, dir, "mws-page").Get("mws-page")
	if err != nil || len(entries) != maxKeys {
		t.Fatalf("reopened key count = %d, %v, want %d", len(entries), err, maxKeys)
	}
}

func TestEmptyKeyAndValueCountTowardKeyLimit(t *testing.T) {
	dir := t.TempDir()
	store := openStore(t, dir, "mws-page")
	operations := make([]Operation, maxKeys)

	for index := range operations {
		operations[index] = Operation{Key: fmt.Sprintf("key-%03d", index)}
	}

	first, err := store.Patch("mws-page", "", operations)
	if err != nil || len(first.Rejected) != 0 {
		t.Fatalf("256-key patch = %+v, %v", first, err)
	}

	result, err := store.Patch("mws-page", first.ID, []Operation{{Key: "", Value: ""}})
	if err != nil || !reflect.DeepEqual(result.Rejected, []Rejected{{Key: "", Reason: "quota"}}) {
		t.Fatalf("empty key/value at limit = %+v, %v", result, err)
	}

	_, entries, err := openStore(t, dir, "mws-page").Get("mws-page")
	if err != nil || len(entries) != maxKeys {
		t.Fatalf("reopened key count = %d, %v, want %d", len(entries), err, maxKeys)
	}
}

func TestPatchShrinksBeforeGrowth(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	first, err := store.Patch("mws-page", "", []Operation{{Key: "a", Value: strings.Repeat("x", maxPluginBytes-1)}})
	if err != nil {
		t.Fatal(err)
	}

	result, err := store.Patch("mws-page", first.ID, []Operation{
		{Key: "b", Value: "x"},
		{Key: "a", Value: strings.Repeat("x", maxPluginBytes-3)},
	})
	if err != nil || len(result.Rejected) != 0 {
		t.Fatalf("shrink before growth = %+v, %v", result, err)
	}
}

func TestPatchAppliesValidOpsAfterQuotaRejection(t *testing.T) {
	names := make([]string, 17)
	plugins := make(map[string]map[string]string, len(names))

	for index := 0; index < 15; index++ {
		name := fmt.Sprintf("plugin-%02d", index)
		names[index] = name
		plugins[name] = map[string]string{"k": strings.Repeat("x", maxPluginBytes-1)}
	}

	target := "plugin-target"
	full := "plugin-full"
	names[15], names[16] = target, full
	plugins[target] = map[string]string{"small": "old"}
	plugins[full] = map[string]string{"k": strings.Repeat("x", maxPluginBytes-9)}
	store := openStore(t, t.TempDir(), names...)

	if _, err := store.Import(plugins); err != nil {
		t.Fatal(err)
	}

	id, _, err := store.Get(target)
	if err != nil {
		t.Fatal(err)
	}

	result, err := store.Patch(target, id, []Operation{
		{Key: "large", Value: "x"},
		{Key: "small", Value: "new"},
	})
	if err != nil || !reflect.DeepEqual(result.Rejected, []Rejected{{Key: "large", Reason: "device-full"}}) {
		t.Fatalf("patch with a rejected op = %+v, %v", result, err)
	}

	_, entries, err := store.Get(target)
	if err != nil || !reflect.DeepEqual(entries, map[string]string{"small": "new"}) {
		t.Fatalf("entries after quota rejection = %v, %v", entries, err)
	}
}

func TestDeviceQuotaTracksRestartDeletesAndRemove(t *testing.T) {
	names := make([]string, 18)
	full := make(map[string]map[string]string, 16)

	for index := range names {
		names[index] = fmt.Sprintf("plugin-%02d", index)

		if index < 16 {
			full[names[index]] = map[string]string{"k": strings.Repeat("x", maxPluginBytes-1)}
		}
	}

	dir := t.TempDir()
	store := openStore(t, dir, names...)

	if _, err := store.Import(full); err != nil {
		t.Fatal(err)
	}

	store = openStore(t, dir, names...)
	result, err := store.Patch(names[16], "", []Operation{{Key: "x", Value: ""}})
	if err != nil || !reflect.DeepEqual(result.Rejected, []Rejected{{Key: "x", Reason: "device-full"}}) {
		t.Fatalf("full device patch = %+v, %v", result, err)
	}

	id, _, err := store.Get(names[0])
	if err != nil {
		t.Fatal(err)
	}

	if _, patchErr := store.Patch(names[0], id, []Operation{{Key: "k", Delete: true}}); patchErr != nil {
		t.Fatal(patchErr)
	}

	result, err = store.Patch(names[16], "", []Operation{{Key: "x", Value: ""}})
	if err != nil || len(result.Rejected) != 0 {
		t.Fatalf("patch after deleted key = %+v, %v", result, err)
	}

	result, err = store.Patch(names[17], "", []Operation{{Key: "k", Value: strings.Repeat("x", maxPluginBytes-1)}})
	if err != nil || !reflect.DeepEqual(result.Rejected, []Rejected{{Key: "k", Reason: "device-full"}}) {
		t.Fatalf("patch after saved key = %+v, %v", result, err)
	}

	if removeErr := store.Remove(names[1]); removeErr != nil {
		t.Fatal(removeErr)
	}

	result, err = store.Patch(names[17], "", []Operation{{Key: "k", Value: strings.Repeat("x", maxPluginBytes-1)}})
	if err != nil || len(result.Rejected) != 0 {
		t.Fatalf("patch after remove = %+v, %v", result, err)
	}
}

func TestImportMarksEmptyDeviceAndRejectsSecondImport(t *testing.T) {
	dir := t.TempDir()
	store := openStore(t, dir)
	result, err := store.Import(map[string]map[string]string{})
	if err != nil {
		t.Fatal(err)
	}

	if !store.Filled() || len(result.Imported) != 0 || len(result.Skipped) != 0 {
		t.Fatalf("empty import result = %+v, filled = %t", result, store.Filled())
	}

	if _, err := store.Import(map[string]map[string]string{}); !errors.Is(err, ErrAlreadyFilled) {
		t.Fatalf("second import error = %v, want ErrAlreadyFilled", err)
	}

	reopened := openStore(t, dir)

	if !reopened.Filled() {
		t.Fatal("import marker was not durable")
	}
}

func TestSecondImportReturnsConflict(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	handler := NewHandler(store, slog.New(slog.DiscardHandler))
	first := serve(handler, http.MethodPost, "/api/mgmt/plugin-storage/import", "{\"plugins\":{}}")

	if first.Code != http.StatusOK {
		t.Fatalf("first import = %d %s, want 200", first.Code, first.Body.String())
	}

	second := serve(handler, http.MethodPost, "/api/mgmt/plugin-storage/import", "{\"plugins\":{}}")

	if second.Code != http.StatusConflict || !strings.Contains(second.Body.String(), "CONFLICT") {
		t.Fatalf("second import = %d %s, want 409 CONFLICT", second.Code, second.Body.String())
	}
}

func TestImportDiskFullCanRetryWithoutMarker(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	realWrite := store.writeFile
	store.writeFile = func(path string, data []byte, mode os.FileMode) error {
		if filepath.Base(path) == "mws-page.json" {
			return syscall.ENOSPC
		}

		return realWrite(path, data, mode)
	}

	_, err := store.Import(map[string]map[string]string{"mws-page": {"setting": "value"}})
	if !errors.Is(err, ErrStorageFull) || store.Filled() {
		t.Fatalf("full-disk import = %v, filled = %t", err, store.Filled())
	}

	if _, err := os.Stat(filepath.Join(store.dir, ".imported")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("marker after failed import = %v", err)
	}

	store.writeFile = realWrite

	if _, err := store.Import(map[string]map[string]string{"mws-page": {"setting": "value"}}); err != nil {
		t.Fatalf("retry after storage space is available: %v", err)
	}
}

func TestImportMarkerReadbackAcceptsRenamedMarker(t *testing.T) {
	dir := t.TempDir()
	store := openStore(t, dir, "mws-page")
	realWrite := store.writeFile
	store.writeFile = func(path string, data []byte, mode os.FileMode) error {
		if err := realWrite(path, data, mode); err != nil {
			return err
		}

		if filepath.Base(path) == ".imported" {
			return errors.New("folder sync failed")
		}

		return nil
	}

	if _, err := store.Import(map[string]map[string]string{"mws-page": {"setting": "value"}}); err != nil {
		t.Fatalf("import after marker rename: %v", err)
	}

	reopened := openStore(t, dir, "mws-page")
	_, entries, err := reopened.Get("mws-page")
	if err != nil || entries["setting"] != "value" {
		t.Fatalf("reopened import = %v, %v", entries, err)
	}
}

func TestImportMarkerWriteFailureRemovesPluginFiles(t *testing.T) {
	dir := t.TempDir()
	store := openStore(t, dir, "mws-page")
	realWrite := store.writeFile
	store.writeFile = func(path string, data []byte, mode os.FileMode) error {
		if filepath.Base(path) == ".imported" {
			return syscall.EIO
		}

		return realWrite(path, data, mode)
	}

	if _, err := store.Import(map[string]map[string]string{"mws-page": {"setting": "value"}}); err == nil {
		t.Fatal("marker write failure returned success")
	}

	if store.Filled() {
		t.Fatal("failed marker write filled the store")
	}

	if _, err := os.Stat(store.documentPath("mws-page")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("plugin file after marker failure = %v", err)
	}

	store.writeFile = realWrite

	if _, err := store.Import(map[string]map[string]string{"mws-page": {"setting": "value"}}); err != nil {
		t.Fatalf("import retry after marker failure: %v", err)
	}
}

func TestFirstPatchMarkerWriteFailureDoesNotFillStore(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	realWrite := store.writeFile
	store.writeFile = func(path string, data []byte, mode os.FileMode) error {
		if filepath.Base(path) == ".imported" {
			return syscall.ENOSPC
		}

		return realWrite(path, data, mode)
	}

	if _, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "value"}}); !errors.Is(err, ErrStorageFull) {
		t.Fatalf("first patch marker failure = %v", err)
	}

	if store.Filled() {
		t.Fatal("marker failure filled the store")
	}

	store.writeFile = realWrite

	if _, err := store.Import(map[string]map[string]string{"mws-page": {"setting": "value"}}); err != nil {
		t.Fatalf("import after marker failure: %v", err)
	}
}

func TestFailedImportFilesAreRemovedBeforeFirstPatch(t *testing.T) {
	dir := t.TempDir()
	store := openStore(t, dir, "a", "b", "c")
	realWrite := store.writeFile
	store.writeFile = func(path string, data []byte, mode os.FileMode) error {
		if filepath.Base(path) == "b.json" {
			return syscall.EIO
		}

		return realWrite(path, data, mode)
	}

	if _, err := store.Import(map[string]map[string]string{"a": {"private": "from failed import"}, "b": {"k": "v"}}); err == nil {
		t.Fatal("partial import returned success")
	}

	store.writeFile = realWrite

	if _, err := store.Patch("c", "", []Operation{{Key: "setting", Value: "saved"}}); err != nil {
		t.Fatal(err)
	}

	_, entries, err := openStore(t, dir, "a", "b", "c").Get("a")
	if err != nil || len(entries) != 0 {
		t.Fatalf("failed import data after restart = %v, %v", entries, err)
	}
}

func TestFailedFirstPatchRemovesMarker(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	realWrite := store.writeFile
	store.writeFile = func(path string, data []byte, mode os.FileMode) error {
		if filepath.Base(path) == "mws-page.json" {
			return syscall.ENOSPC
		}

		return realWrite(path, data, mode)
	}

	if _, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "value"}}); !errors.Is(err, ErrStorageFull) {
		t.Fatalf("failed first patch = %v, want ErrStorageFull", err)
	}

	if store.Filled() {
		t.Fatal("failed first patch left storage filled")
	}

	if _, err := os.Stat(filepath.Join(store.dir, ".imported")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("marker after failed first patch = %v", err)
	}
}

func TestImportWritesPluginsInNameOrderThenMarker(t *testing.T) {
	dir := t.TempDir()
	store := openStore(t, dir, "z-page", "a-page")
	leftover := filepath.Join(dir, "leftover.json")

	if err := os.WriteFile(leftover, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}

	var wrote []string
	store.writeFile = func(path string, data []byte, mode os.FileMode) error {
		wrote = append(wrote, filepath.Base(path))

		return os.WriteFile(path, data, mode)
	}

	if _, err := store.Import(map[string]map[string]string{"z-page": {"setting": "z"}, "a-page": {"setting": "a"}}); err != nil {
		t.Fatal(err)
	}

	if !reflect.DeepEqual(wrote, []string{"a-page.json", "z-page.json", ".imported"}) {
		t.Fatalf("import write order = %v", wrote)
	}

	if _, err := os.Stat(leftover); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("leftover file remains: %v", err)
	}
}

func TestFirstPatchWritesMarkerBeforePluginFile(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	var wrote []string
	store.writeFile = func(path string, data []byte, mode os.FileMode) error {
		wrote = append(wrote, filepath.Base(path))

		return os.WriteFile(path, data, mode)
	}

	if _, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "value"}}); err != nil {
		t.Fatal(err)
	}

	if !reflect.DeepEqual(wrote, []string{".imported", "mws-page.json"}) {
		t.Fatalf("first patch write order = %v", wrote)
	}
}

func TestPatchRejectsOverlongKey(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")

	if _, err := store.Patch("mws-page", "", []Operation{{Key: strings.Repeat("k", maxKeyBytes), Value: ""}}); err != nil {
		t.Fatalf("key at byte limit was rejected: %v", err)
	}

	if _, err := store.Patch("mws-page", "", []Operation{{Key: strings.Repeat("k", maxKeyBytes+1)}}); !errors.Is(err, ErrInvalidPatch) {
		t.Fatalf("overlong key error = %v, want ErrInvalidPatch", err)
	}
}

func TestImportRejectsPluginOverByteLimit(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	result, err := store.Import(map[string]map[string]string{
		"mws-page": {"k": strings.Repeat("x", maxPluginBytes)},
	})
	if err != nil || !reflect.DeepEqual(result.Skipped, []ImportSkip{{Name: "mws-page", Reason: "quota"}}) {
		t.Fatalf("over-limit import = %+v, %v", result, err)
	}
}

func TestImportRejectsPluginWithTooManyKeys(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	entries := make(map[string]string, maxKeys+1)

	for index := 0; index <= maxKeys; index++ {
		entries[fmt.Sprintf("key-%03d", index)] = "value"
	}

	result, err := store.Import(map[string]map[string]string{"mws-page": entries})
	if err != nil || !reflect.DeepEqual(result.Skipped, []ImportSkip{{Name: "mws-page", Reason: "invalid"}}) {
		t.Fatalf("too-many-keys import = %+v, %v", result, err)
	}
}

func TestImportRejectsDeviceOverByteLimit(t *testing.T) {
	names := make([]string, 17)
	plugins := make(map[string]map[string]string, len(names))

	for index := range names {
		name := fmt.Sprintf("plugin-%02d", index)
		names[index] = name
		plugins[name] = map[string]string{"k": strings.Repeat("x", maxPluginBytes-1)}
	}

	store := openStore(t, t.TempDir(), names...)
	result, err := store.Import(plugins)
	if err != nil || len(result.Imported) != 16 || !reflect.DeepEqual(result.Skipped, []ImportSkip{{Name: names[16], Reason: "device-full"}}) {
		t.Fatalf("over-limit device import = %+v, %v", result, err)
	}
}

func TestStoreAndFilesUsePrivateModes(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "plugin-storage")
	store := openStore(t, dir, "mws-page")

	if _, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "value"}}); err != nil {
		t.Fatal(err)
	}

	dirInfo, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}

	fileInfo, err := os.Stat(filepath.Join(dir, "mws-page.json"))
	if err != nil {
		t.Fatal(err)
	}

	if dirInfo.Mode().Perm() != 0o700 || fileInfo.Mode().Perm() != 0o600 {
		t.Fatalf("directory/file modes = %04o/%04o, want 0700/0600", dirInfo.Mode().Perm(), fileInfo.Mode().Perm())
	}
}

func TestUnmarkedFilesAreRemovedAtStartup(t *testing.T) {
	dir := t.TempDir()
	data, err := json.Marshal(diskDocument{
		Version: schemaVersion,
		ID:      testID,
		Entries: map[string]string{"token": "value"},
	})
	if err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(dir, "mws-page.json")

	if writeErr := os.WriteFile(path, data, 0o600); writeErr != nil {
		t.Fatal(writeErr)
	}

	temporary := filepath.Join(dir, ".atomic-abandoned")

	if err := os.WriteFile(temporary, []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}

	store := openStore(t, dir, "mws-page")

	if store.Filled() {
		t.Fatal("unmarked data made storage filled")
	}

	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unmarked plugin file remains: %v", err)
	}

	if _, err := os.Stat(temporary); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("atomic temporary file remains: %v", err)
	}
}

func TestLoadQuarantinesInvalidDocuments(t *testing.T) {
	valid := diskDocument{Version: schemaVersion, ID: testID, Entries: map[string]string{"private-key": "secret-value"}}
	validData, err := json.Marshal(valid)
	if err != nil {
		t.Fatal(err)
	}

	wrongVersion := valid
	wrongVersion.Version++
	wrongVersionData, err := json.Marshal(wrongVersion)
	if err != nil {
		t.Fatal(err)
	}

	longKey, err := json.Marshal(diskDocument{Version: schemaVersion, ID: testID, Entries: map[string]string{strings.Repeat("k", maxKeyBytes+1): "v"}})
	if err != nil {
		t.Fatal(err)
	}

	tooMany := make(map[string]string, maxKeys+1)

	for index := 0; index <= maxKeys; index++ {
		tooMany[fmt.Sprintf("key-%03d", index)] = "v"
	}

	tooManyData, err := json.Marshal(diskDocument{Version: schemaVersion, ID: testID, Entries: tooMany})
	if err != nil {
		t.Fatal(err)
	}

	tooLargePlugin, err := json.Marshal(diskDocument{Version: schemaVersion, ID: testID, Entries: map[string]string{"k": strings.Repeat("x", maxPluginBytes)}})
	if err != nil {
		t.Fatal(err)
	}

	tooLargeFile := append(validData, bytes.Repeat([]byte(" "), maxFileBytes+1-len(validData))...)

	cases := []struct {
		name string
		data []byte
	}{
		{name: "malformed or trailing JSON", data: append(append([]byte(nil), validData...), []byte(" {}")...)},
		{name: "wrong version", data: wrongVersionData},
		{name: "long key", data: longKey},
		{name: "too many keys", data: tooManyData},
		{name: "plugin byte limit", data: tooLargePlugin},
		{name: "file byte limit", data: tooLargeFile},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()

			seedDocument(t, dir, valid)

			path := filepath.Join(dir, "mws-page.json")

			if err := os.WriteFile(path, test.data, 0o600); err != nil {
				t.Fatal(err)
			}

			var logs bytes.Buffer
			store, err := Open(dir, func(name string) bool { return name == "mws-page" }, slog.New(slog.NewTextHandler(&logs, nil)))
			if err != nil {
				t.Fatal(err)
			}

			if _, statErr := os.Stat(path + ".bak"); statErr != nil {
				t.Fatalf("backup missing: %v", statErr)
			}

			_, entries, err := store.Get("mws-page")
			if err != nil || len(entries) != 0 {
				t.Fatalf("damaged data read = %v, %v", entries, err)
			}

			if strings.Contains(logs.String(), "private-key") || strings.Contains(logs.String(), "secret-value") {
				t.Fatal("plugin data leaked to logs")
			}
		})
	}
}

func TestReadFailureReturns500AndRetriesWithoutQuarantine(t *testing.T) {
	dir := t.TempDir()
	store := openStore(t, dir, "mws-page", "other-page")

	if _, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "preserved"}}); err != nil {
		t.Fatal(err)
	}

	if _, err := store.Patch("other-page", "", []Operation{{Key: "setting", Value: "available"}}); err != nil {
		t.Fatal(err)
	}

	path := store.documentPath("mws-page")
	backup := store.backupPath("mws-page")

	if err := os.WriteFile(backup, []byte("older backup"), 0o600); err != nil {
		t.Fatal(err)
	}

	read := store.readFile
	reads := 0
	store.readFile = func(name string) (diskDocument, error) {
		if name == path {
			reads++

			if reads < 3 {
				return diskDocument{}, syscall.EIO
			}
		}

		return read(name)
	}

	if err := store.loadDocument("mws-page"); err == nil {
		t.Fatal("startup read failure was ignored")
	}

	handler := NewHandler(store, slog.New(slog.DiscardHandler))
	other := serve(handler, http.MethodGet, "/api/mgmt/plugin-storage/other-page", "")

	if other.Code != http.StatusOK {
		t.Fatalf("unrelated plugin GET = %d, want 200", other.Code)
	}

	failed := serve(handler, http.MethodGet, "/api/mgmt/plugin-storage/mws-page", "")

	if failed.Code != http.StatusInternalServerError {
		t.Fatalf("unreadable plugin GET = %d, want 500", failed.Code)
	}

	for _, file := range []string{path, backup} {
		if _, err := os.Stat(file); err != nil {
			t.Fatalf("read failure changed %s: %v", filepath.Base(file), err)
		}
	}

	retried := serve(handler, http.MethodGet, "/api/mgmt/plugin-storage/mws-page", "")

	if retried.Code != http.StatusOK || !strings.Contains(retried.Body.String(), "\"preserved\"") {
		t.Fatalf("retried GET = %d %s, want preserved entry", retried.Code, retried.Body.String())
	}
}

func TestFailedDamageBackupBlocksSave(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "mws-page.json")

	seedDocument(t, dir, diskDocument{Version: schemaVersion, ID: testID, Entries: map[string]string{"key": "value"}})

	if err := os.Mkdir(path+".bak", 0o700); err != nil {
		t.Fatal(err)
	}

	store := openStore(t, dir, "mws-page")
	store.readFile = func(string) (diskDocument, error) { return diskDocument{}, errDamaged }

	if err := store.loadDocument("mws-page"); err == nil {
		t.Fatal("failed backup rename returned success")
	}

	response := serve(NewHandler(store, slog.New(slog.DiscardHandler)), http.MethodPatch,
		"/api/mgmt/plugin-storage/mws-page", "{\"id\":\"\",\"ops\":[{\"key\":\"new\",\"value\":\"value\"}]}")

	if response.Code != http.StatusInternalServerError {
		t.Fatalf("PATCH after failed backup = %d, want 500", response.Code)
	}

	if data, err := os.ReadFile(path); err != nil || !bytes.Contains(data, []byte("\"key\":\"value\"")) {
		t.Fatalf("damaged source file was overwritten: %q, %v", data, err)
	}
}

func TestLoadWarnsAndContinuesWhenLeftoverCannotBeRemoved(t *testing.T) {
	dir := t.TempDir()
	store := openStore(t, dir)
	leftover := filepath.Join(dir, ".atomic-blocked")

	if err := os.WriteFile(leftover, []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}

	var logs bytes.Buffer
	store.logger = slog.New(slog.NewTextHandler(&logs, nil))
	store.removeFile = func(path string) error {
		if path == leftover {
			return syscall.EACCES
		}

		return os.Remove(path)
	}

	if err := store.load(); err != nil {
		t.Fatalf("leftover cleanup stopped store startup: %v", err)
	}

	if !strings.Contains(logs.String(), "plugin storage temporary-file cleanup failed") {
		t.Fatalf("cleanup warning missing: %s", logs.String())
	}
}

func TestRemoveSyncsDirectory(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")

	if _, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "value"}}); err != nil {
		t.Fatal(err)
	}

	synced := false
	store.syncDir = func(string) error {
		synced = true

		return nil
	}

	if err := store.Remove("mws-page"); err != nil || !synced {
		t.Fatalf("Remove = %v, directory synced = %t", err, synced)
	}
}

func TestGetReturnsCopiedEntries(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")

	if _, err := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "saved"}}); err != nil {
		t.Fatal(err)
	}

	_, entries, err := store.Get("mws-page")
	if err != nil {
		t.Fatal(err)
	}

	entries["setting"] = "mutated"
	_, again, err := store.Get("mws-page")
	if err != nil || again["setting"] != "saved" {
		t.Fatalf("Get exposed internal entries: %v, %v", again, err)
	}
}

func TestKnownLookupRunsUnderStoreLockAndRemoveWinsLatePatch(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	var once bool
	store, err := Open(t.TempDir(), func(string) bool {
		if !once {
			once = true

			close(entered)
			<-release
		}

		return true
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}

	patchDone := make(chan error, 1)

	go func() {
		_, patchErr := store.Patch("mws-page", "", []Operation{{Key: "setting", Value: "value"}})
		patchDone <- patchErr
	}()

	select {
	case <-entered:
	case <-time.After(250 * time.Millisecond):
		t.Fatal("known-plugin lookup did not run")
	}

	removeDone := make(chan error, 1)

	go func() { removeDone <- store.Remove("mws-page") }()

	select {
	case err := <-removeDone:
		t.Fatalf("remove passed the held store lock: %v", err)
	case <-time.After(20 * time.Millisecond):
	}

	close(release)

	if err := <-patchDone; err != nil {
		t.Fatalf("patch error = %v", err)
	}

	if err := <-removeDone; err != nil {
		t.Fatalf("remove error = %v", err)
	}

	if _, err := os.Stat(filepath.Join(store.dir, "mws-page.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("late patch recreated removed data: %v", err)
	}
}

func TestStrictPatchRejectsDuplicateKeysAndUnknownFields(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	handler := NewHandler(store, slog.New(slog.DiscardHandler))
	longKey := strings.Repeat("k", maxKeyBytes+1)
	bodies := []string{
		`{"id":"","ops":[{"key":"same","value":"one"},{"key":"same","value":"two"}]}`,
		`{"id":"","extra":true,"ops":[]}`,
		`{"id":"","ops":[{"key":"setting","value":"value","extra":true}]}`,
		`{"id":"","ops":[{"key":"setting"}]}`,
		`{"ops":[]}`,
		`{"id":"","ops":null}`,
		`{"id":"","ops":[{"key":"setting","delete":false}]}`,
		`{"id":"","ops":[{"key":"setting","delete":true,"value":"value"}]}`,
		`{"id":"","ops":[]}` + ` {}`,
		`{"id":"","ops":[{"key":"` + longKey + `","value":"value"}]}`,
	}

	for _, body := range bodies {
		response := serve(handler, http.MethodPatch, "/api/mgmt/plugin-storage/mws-page", body)

		if response.Code != http.StatusBadRequest {
			t.Errorf("patch body %s status = %d, want 400", body, response.Code)
		}
	}
}

func TestImportRejectsInvalidRequestShapes(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	handler := NewHandler(store, slog.New(slog.DiscardHandler))

	for _, body := range []string{
		"{}",
		"{\"plugins\":null}",
		"{\"plugins\":{},\"extra\":true}",
		"{\"plugins\":{}} trailing",
	} {
		response := serve(handler, http.MethodPost, "/api/mgmt/plugin-storage/import", body)

		if response.Code != http.StatusBadRequest {
			t.Errorf("import body %s status = %d, want 400", body, response.Code)
		}
	}
}

func TestGetRejectsUnknownPluginBeforePathLookup(t *testing.T) {
	store := openStore(t, t.TempDir(), "mws-page")
	handler := NewHandler(store, slog.New(slog.DiscardHandler))
	response := serve(handler, http.MethodGet, "/api/mgmt/plugin-storage/old-plugin", "")

	if response.Code != http.StatusNotFound {
		t.Fatalf("unknown plugin status = %d, want 404", response.Code)
	}
}

func openStore(t *testing.T, dir string, known ...string) *Store {
	t.Helper()

	allowed := make(map[string]struct{}, len(known))

	for _, name := range known {
		allowed[name] = struct{}{}
	}

	store, err := Open(dir, func(name string) bool {
		_, exists := allowed[name]

		return exists
	}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatalf("open plugin storage: %v", err)
	}

	return store
}

func seedDocument(t *testing.T, dir string, doc diskDocument) {
	t.Helper()

	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}

	data, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(dir, ".imported"), []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(dir, "mws-page.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func serve(handler *Handler, method, path, body string) *httptest.ResponseRecorder {
	mux := http.NewServeMux()

	handler.RegisterProtected(mux)

	request := httptest.NewRequest(method, path, strings.NewReader(body))
	response := httptest.NewRecorder()

	mux.ServeHTTP(response, request)

	return response
}

func assertFixture(t *testing.T, response *httptest.ResponseRecorder, status int, name string) {
	t.Helper()
	assertFixtureValue(t, response, status, readFixtureValue(t, name))
}

func assertFixtureValue(t *testing.T, response *httptest.ResponseRecorder, status int, expected any) {
	t.Helper()

	if response.Code != status {
		t.Fatalf("status = %d, want %d: %s", response.Code, status, response.Body.String())
	}

	var actual any

	if err := json.Unmarshal(response.Body.Bytes(), &actual); err != nil {
		t.Fatalf("decode response: %v", err)
	}

	if !reflect.DeepEqual(actual, expected) {
		t.Fatalf("response = %v, want fixture %v", actual, expected)
	}
}

func readFixtureValue(t *testing.T, name string) any {
	t.Helper()

	var expected any

	if err := json.Unmarshal(readFixture(t, name), &expected); err != nil {
		t.Fatalf("decode fixture: %v", err)
	}

	return expected
}

func readFixture(t *testing.T, name string) []byte {
	t.Helper()

	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "contracts", "mgmt", "fixtures", name))
	if err != nil {
		t.Fatalf("read fixture %s: %v", name, err)
	}

	return data
}

func readLimitsFixture(t *testing.T) map[string]int {
	t.Helper()

	var limits map[string]int

	if err := json.Unmarshal(readFixture(t, "plugin-storage-limits.json"), &limits); err != nil {
		t.Fatalf("decode plugin storage limits: %v", err)
	}

	return limits
}
