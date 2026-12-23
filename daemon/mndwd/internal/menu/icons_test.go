package menu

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
	"sync"
	"testing"
)

func testSVG(label string) string {
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><title>` + label + `</title><path d="M0 0"/></svg>`
}

func TestStoreIconDeduplicatesByBytesAndPersistsUploadOrder(t *testing.T) {
	dir := t.TempDir()
	store, err := OpenWithIcons(filepath.Join(dir, "menu.json"), filepath.Join(dir, "menu-icons.json"))
	if err != nil {
		t.Fatal(err)
	}

	first, created, err := store.AddIcon("router", testSVG("one"))
	if err != nil || !created {
		t.Fatalf("first AddIcon = %#v, %t, %v; want created", first, created, err)
	}

	again, created, err := store.AddIcon("other name", first.SVG)
	if err != nil || created || again != first {
		t.Fatalf("duplicate AddIcon = %#v, %t, %v; want existing icon", again, created, err)
	}

	second, created, err := store.AddIcon("switch", testSVG("two"))
	if err != nil || !created || second.ID == first.ID {
		t.Fatalf("second AddIcon = %#v, %t, %v; want another icon", second, created, err)
	}

	if got := store.GetIcons(); len(got) != 2 || got[0] != first || got[1] != second {
		t.Fatalf("upload order = %#v, want first then second", got)
	}

	document, err := os.ReadFile(filepath.Join(dir, "menu-icons.json"))
	if err != nil || !strings.Contains(string(document), `"version": 1`) || !strings.Contains(string(document), `"icons": [`) {
		t.Fatalf("menu icon document = %q, err = %v", document, err)
	}

	fileInfo, err := os.Stat(filepath.Join(dir, "menu-icons.json"))
	if err != nil || fileInfo.Mode().Perm() != 0o600 {
		t.Fatalf("menu icon file mode = %v, err = %v; want 600", fileInfo, err)
	}

	reopened, err := OpenWithIcons(filepath.Join(dir, "menu.json"), filepath.Join(dir, "menu-icons.json"))
	if err != nil {
		t.Fatal(err)
	}

	if got := reopened.GetIcons(); len(got) != 2 || got[0] != first || got[1] != second {
		t.Fatalf("reopened icons = %#v, want persisted icons in order", got)
	}
}

func TestStoreIconLibraryCapChecksDedupeBeforeFull(t *testing.T) {
	store, openErr := Open(filepath.Join(t.TempDir(), "menu.json"))

	if openErr != nil {
		t.Fatal(openErr)
	}

	var first UploadedIcon

	for index := 0; index < MaxIcons; index++ {
		icon, created, err := store.AddIcon(fmt.Sprintf("icon-%d", index), testSVG(fmt.Sprintf("%d", index)))
		if err != nil || !created {
			t.Fatalf("AddIcon(%d) = %t, %v; want created", index, created, err)
		}

		if index == 0 {
			first = icon
		}
	}

	if got := len(store.GetIcons()); got != MaxIcons {
		t.Fatalf("icon count = %d, want %d", got, MaxIcons)
	}

	if _, _, fullErr := store.AddIcon("seventeenth", testSVG("new")); !errors.Is(fullErr, errIconLibraryFull) {
		t.Fatalf("17th new icon error = %v, want full", fullErr)
	}

	again, created, err := store.AddIcon("same bytes", first.SVG)
	if err != nil || created || again != first {
		t.Fatalf("duplicate at capacity = %#v, %t, %v; want existing icon", again, created, err)
	}
}

func TestStoreDeleteIconClearsReferencesAcrossGroups(t *testing.T) {
	path := filepath.Join(t.TempDir(), "menu.json")
	store, openErr := Open(path)

	if openErr != nil {
		t.Fatal(openErr)
	}

	icon, _, err := store.AddIcon("router", testSVG("router"))
	if err != nil {
		t.Fatal(err)
	}

	reference := "upload:" + icon.ID
	first := group("g-network", "Network", item("plugin:router"), separator("s-break"))
	first.Icon = ptr(reference)
	second := group("g-tools", "Tools", item("host:packages"))
	second.Icon = ptr(reference)
	want := layout(item("host:dashboard"), first, second)

	if setErr := store.Set(want); setErr != nil {
		t.Fatal(setErr)
	}

	found, err := store.DeleteIcon(icon.ID)
	if err != nil || !found {
		t.Fatalf("DeleteIcon = %t, %v; want deleted", found, err)
	}

	got, ok := store.Get()

	if !ok || !reflectMenuWithoutIcons(got, want) {
		t.Fatalf("layout after icon delete = %#v, want same groups/items with icons cleared", got)
	}

	if got := store.GetIcons(); len(got) != 0 {
		t.Fatalf("icons after delete = %#v, want empty", got)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}

	if persisted, _ := reopened.Get(); !reflectMenuWithoutIcons(persisted, want) || len(reopened.GetIcons()) != 0 {
		t.Fatalf("reopened state = %#v, icons %#v; want cleared refs and library", persisted, reopened.GetIcons())
	}
}

func TestStoreDeleteIconWritesMenuBeforeFailedLibrarySave(t *testing.T) {
	dir := t.TempDir()
	menuPath := filepath.Join(dir, "menu.json")
	iconsPath := filepath.Join(dir, "menu-icons.json")
	store, err := OpenWithIcons(menuPath, iconsPath)
	if err != nil {
		t.Fatal(err)
	}

	icon, _, err := store.AddIcon("router", testSVG("router"))
	if err != nil {
		t.Fatal(err)
	}

	groupEntry := group("g-router", "Router", item("plugin:router"))
	groupEntry.Icon = ptr("upload:" + icon.ID)

	if setErr := store.Set(layout(groupEntry)); setErr != nil {
		t.Fatal(setErr)
	}

	if removeErr := os.Remove(iconsPath); removeErr != nil {
		t.Fatal(removeErr)
	}

	if mkdirErr := os.Mkdir(iconsPath, 0o700); mkdirErr != nil {
		t.Fatal(mkdirErr)
	}

	found, deleteErr := store.DeleteIcon(icon.ID)

	if !found || deleteErr == nil {
		t.Fatalf("DeleteIcon with failed library save = %t, %v; want found and error", found, deleteErr)
	}

	var document persistedDocument
	menuBytes, err := os.ReadFile(menuPath)
	if err != nil {
		t.Fatal(err)
	}

	if decodeErr := json.Unmarshal(menuBytes, &document); decodeErr != nil {
		t.Fatal(decodeErr)
	}

	if document.Menu == nil || document.Menu.Items[0].Icon != nil {
		t.Fatalf("menu on disk after failed library save = %#v; want cleared reference", document.Menu)
	}

	if got := store.GetIcons(); len(got) != 1 || got[0].ID != icon.ID {
		t.Fatalf("icons after failed library save = %#v; want icon retained", got)
	}

	if removeErr := os.Remove(iconsPath); removeErr != nil {
		t.Fatal(removeErr)
	}

	found, err = store.DeleteIcon(icon.ID)
	if !found || err != nil {
		t.Fatalf("retry DeleteIcon = %t, %v; want success", found, err)
	}

	if got := store.GetIcons(); len(got) != 0 {
		t.Fatalf("icons after retry = %#v; want empty", got)
	}
}

func reflectMenuWithoutIcons(got *MenuLayoutV1, want MenuLayoutV1) bool {
	expected := cloneLayout(&want)

	for index := range want.Items {
		if expected.Items[index].Kind == "group" {
			expected.Items[index].Icon = nil
		}
	}

	return got != nil && reflect.DeepEqual(got, expected)
}

func TestStoreSetDropsUnknownUploadReferences(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "menu.json"))
	if err != nil {
		t.Fatal(err)
	}

	icon, _, err := store.AddIcon("router", testSVG("router"))
	if err != nil {
		t.Fatal(err)
	}

	unknown := group("g-old", "Old", item("plugin:old"))
	unknown.Icon = ptr("upload:0123456789ab")
	known := group("g-router", "Router", item("plugin:router"))
	known.Icon = ptr("upload:" + icon.ID)

	if err := store.Set(layout(unknown, known)); err != nil {
		t.Fatal(err)
	}

	got, ok := store.Get()

	if !ok || got.Items[0].Icon != nil || got.Items[1].Icon == nil || *got.Items[1].Icon != "upload:"+icon.ID {
		t.Fatalf("stored icons = %#v; want unknown removed and existing reference retained", got)
	}
}

func TestStoreQuarantinesCorruptAndUnknownVersionIconLibraries(t *testing.T) {
	duplicateSVG := "<svg/>"
	duplicateIcon := UploadedIcon{ID: iconID([]byte(duplicateSVG)), Name: "router", SVG: duplicateSVG}
	duplicateData, err := json.Marshal(iconDocument{Version: schemaVersion, Icons: []UploadedIcon{duplicateIcon, duplicateIcon}})
	if err != nil {
		t.Fatal(err)
	}

	overfullData, err := json.Marshal(iconDocument{Version: schemaVersion, Icons: make([]UploadedIcon, MaxIcons+1)})
	if err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name string
		data string
	}{
		{name: "malformed", data: `{"version":1,"icons":`},
		{name: "unknown version", data: `{"version":2,"icons":[]}`},
		{name: "unknown field", data: `{"version":1,"icons":[],"extra":true}`},
		{name: "duplicate id", data: string(duplicateData)},
		{name: "overfull library", data: string(overfullData)},
		{name: "invalid id format", data: `{"version":1,"icons":[{"id":"invalid","name":"router","svg":"<svg/>"}]}`},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			iconsPath := filepath.Join(dir, "menu-icons.json")

			if err := os.WriteFile(iconsPath, []byte(test.data), 0o600); err != nil {
				t.Fatal(err)
			}

			store, err := OpenWithIcons(filepath.Join(dir, "menu.json"), iconsPath)
			if err != nil {
				t.Fatalf("OpenWithIcons: %v", err)
			}

			if got := store.GetIcons(); len(got) != 0 {
				t.Fatalf("loaded icons = %#v, want empty", got)
			}

			backups, err := filepath.Glob(iconsPath + ".bak-*")
			if err != nil || len(backups) != 1 {
				t.Fatalf("icon backup files = %v, err = %v", backups, err)
			}

			backup, err := os.ReadFile(backups[0])
			if err != nil || string(backup) != test.data {
				t.Fatalf("backup = %q, err = %v; want source bytes", backup, err)
			}

			empty, err := os.ReadFile(iconsPath)
			if err != nil || !strings.Contains(string(empty), `"icons": []`) {
				t.Fatalf("fresh icon document = %q, err = %v", empty, err)
			}
		})
	}
}

func TestStoreLoadDropsOnlyIndividuallyInvalidIcons(t *testing.T) {
	dir := t.TempDir()
	menuPath := filepath.Join(dir, "menu.json")
	iconsPath := filepath.Join(dir, "menu-icons.json")
	validSVG := testSVG("kept")
	invalidSVG := "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 16 16\" class=\"legacy\"/>"
	directionSVG := testSVG("direction")
	formatSVG := testSVG("format")
	replacementNameSVG := testSVG("replacement-name")
	replacementSVG := testSVG("bad\ufffd")
	idMismatchSVG := testSVG("id-mismatch")
	idMismatchID := "000000000000"

	if idMismatchID == iconID([]byte(idMismatchSVG)) {
		idMismatchID = "ffffffffffff"
	}

	document := iconDocument{Version: schemaVersion, Icons: []UploadedIcon{
		{ID: iconID([]byte(validSVG)), Name: "kept", SVG: validSVG},
		{ID: iconID([]byte(directionSVG)), Name: "bad\u200e", SVG: directionSVG},
		{ID: iconID([]byte(formatSVG)), Name: "\u200b", SVG: formatSVG},
		{ID: iconID([]byte(replacementNameSVG)), Name: "bad\ufffd", SVG: replacementNameSVG},
		{ID: iconID([]byte(replacementSVG)), Name: "replacement-svg", SVG: replacementSVG},
		{ID: idMismatchID, Name: "mismatch", SVG: idMismatchSVG},
		{ID: iconID([]byte(invalidSVG)), Name: "dropped", SVG: invalidSVG},
	}}
	data, err := json.Marshal(document)
	if err != nil {
		t.Fatal(err)
	}

	if writeErr := os.WriteFile(iconsPath, data, 0o600); writeErr != nil {
		t.Fatal(writeErr)
	}

	var warnings bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&warnings, nil))
	store, err := OpenWithIcons(menuPath, iconsPath, logger)
	if err != nil {
		t.Fatal(err)
	}

	if got := store.GetIcons(); len(got) != 1 || got[0].Name != "kept" {
		t.Fatalf("loaded icons = %#v, want only checker-valid icon", got)
	}

	if strings.Count(warnings.String(), "stored menu icon rejected") != 6 {
		t.Fatalf("load warnings = %q, want one warning for each of six dropped icons", warnings.String())
	}

	persisted, err := os.ReadFile(iconsPath)
	if err != nil {
		t.Fatal(err)
	}

	var saved iconDocument

	if err := json.Unmarshal(persisted, &saved); err != nil || len(saved.Icons) != 1 || saved.Icons[0].Name != "kept" {
		t.Fatalf("saved icon document = %#v, decode error %v; want filtered library", saved, err)
	}

	if backups, err := filepath.Glob(iconsPath + ".bak-*"); err != nil || len(backups) != 0 {
		t.Fatalf("filtered library backups = %v, err = %v; checker failure should not quarantine file", backups, err)
	}
}

func TestStoreOpenPreservesMenuReferencesWhenIconFileIsCorrupt(t *testing.T) {
	menuPath, iconsPath, menuBytes := seedMenuWithIconReference(t)
	corrupt := []byte("{\"version\":1,\"icons\":")

	if err := os.WriteFile(iconsPath, corrupt, 0o600); err != nil {
		t.Fatal(err)
	}

	store, err := OpenWithIcons(menuPath, iconsPath)
	if err != nil {
		t.Fatal(err)
	}

	assertMenuReference(t, store, "upload:")

	if got, err := os.ReadFile(menuPath); err != nil || !bytes.Equal(got, menuBytes) {
		t.Fatalf("menu file after corrupt icon recovery = %q, err = %v; want unchanged bytes", got, err)
	}

	if backups, err := filepath.Glob(iconsPath + ".bak-*"); err != nil || len(backups) != 1 {
		t.Fatalf("icon backup files = %v, err = %v; want one backup", backups, err)
	}
}

func TestStoreOpenPreservesFilesWhenCorruptIconBackupFails(t *testing.T) {
	menuPath, iconsPath, menuBytes := seedMenuWithIconReference(t)
	corrupt := []byte("{\"version\":1,\"icons\":")

	if err := os.WriteFile(iconsPath, corrupt, 0o600); err != nil {
		t.Fatal(err)
	}

	backupErr := errors.New("backup rename failed")
	previousRename := renameBackupFile
	renameBackupFile = func(_, _ string) error { return backupErr }

	t.Cleanup(func() { renameBackupFile = previousRename })

	store, err := OpenWithIcons(menuPath, iconsPath)
	if err != nil {
		t.Fatal(err)
	}

	assertMenuReference(t, store, "upload:")

	if got, err := os.ReadFile(menuPath); err != nil || !bytes.Equal(got, menuBytes) {
		t.Fatalf("menu file after failed backup = %q, err = %v; want unchanged bytes", got, err)
	}

	if got, err := os.ReadFile(iconsPath); err != nil || !bytes.Equal(got, corrupt) {
		t.Fatalf("icon file after failed backup = %q, err = %v; want original corrupt bytes", got, err)
	}

	if backups, err := filepath.Glob(iconsPath + ".bak-*"); err != nil || len(backups) != 0 {
		t.Fatalf("icon backups after failed rename = %v, err = %v", backups, err)
	}
}

func seedMenuWithIconReference(t *testing.T) (string, string, []byte) {
	t.Helper()

	dir := t.TempDir()
	menuPath := filepath.Join(dir, "menu.json")
	iconsPath := filepath.Join(dir, "menu-icons.json")
	store, err := OpenWithIcons(menuPath, iconsPath)
	if err != nil {
		t.Fatal(err)
	}

	icon, _, err := store.AddIcon("router", testSVG("router"))
	if err != nil {
		t.Fatal(err)
	}

	groupEntry := group("g-router", "Router", item("plugin:router"))
	groupEntry.Icon = ptr("upload:" + icon.ID)

	if setErr := store.Set(layout(groupEntry)); setErr != nil {
		t.Fatal(setErr)
	}

	menuBytes, err := os.ReadFile(menuPath)
	if err != nil {
		t.Fatal(err)
	}

	return menuPath, iconsPath, menuBytes
}

func assertMenuReference(t *testing.T, store *Store, prefix string) {
	t.Helper()

	stored, ok := store.Get()

	if !ok || stored.Items[0].Icon == nil || !strings.HasPrefix(*stored.Items[0].Icon, prefix) {
		t.Fatalf("stored menu after Open = %#v, want upload reference", stored)
	}
}

func TestIconHandlerUploadListDeleteAndMenuReset(t *testing.T) {
	store, handler := testHandler(t)
	list := performIconRequest(handler, http.MethodGet, "/api/mgmt/menu/icons", "")

	if list.Code != http.StatusOK || strings.TrimSpace(list.Body.String()) != `{"icons":[]}` || list.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("empty icon GET = %d %q, cache %q", list.Code, list.Body.String(), list.Header().Get("Cache-Control"))
	}

	requestBody, err := json.Marshal(iconUploadRequest{Name: "router", SVG: testSVG("router")})
	if err != nil {
		t.Fatal(err)
	}

	created := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", string(requestBody))

	if created.Code != http.StatusCreated {
		t.Fatalf("POST icon = %d %q, want 201", created.Code, created.Body.String())
	}

	if got := created.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("POST Cache-Control = %q, want no-store", got)
	}

	if got := created.Header().Get("Content-Type"); !strings.HasPrefix(got, "application/json") {
		t.Fatalf("POST Content-Type = %q, want JSON", got)
	}

	var createdAnswer iconCreatedResponse

	if decodeErr := json.Unmarshal(created.Body.Bytes(), &createdAnswer); decodeErr != nil {
		t.Fatal(decodeErr)
	}

	if createdAnswer.Icon.Name != "router" || createdAnswer.Icon.SVG != testSVG("router") || createdAnswer.Icon.ID != iconID([]byte(testSVG("router"))) {
		t.Fatalf("POST response icon = %#v; want exact stored SVG and content hash", createdAnswer.Icon)
	}

	requestBody, err = json.Marshal(iconUploadRequest{Name: "ignored", SVG: testSVG("router")})
	if err != nil {
		t.Fatal(err)
	}

	deduplicated := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", string(requestBody))

	if deduplicated.Code != http.StatusOK || !strings.Contains(deduplicated.Body.String(), `"name":"router"`) {
		t.Fatalf("duplicate POST = %d %q; want existing icon", deduplicated.Code, deduplicated.Body.String())
	}

	groupEntry := group("g-network", "Network", item("plugin:router"))
	groupEntry.Icon = ptr("upload:" + createdAnswer.Icon.ID)

	if err := store.Set(layout(groupEntry)); err != nil {
		t.Fatal(err)
	}

	reset := performRequest(handler, http.MethodDelete, "")

	if reset.Code != http.StatusNoContent || len(store.GetIcons()) != 1 {
		t.Fatalf("DELETE menu = %d, icons %#v; want layout reset and library kept", reset.Code, store.GetIcons())
	}

	deleted := performIconRequest(handler, http.MethodDelete, "/api/mgmt/menu/icons/"+createdAnswer.Icon.ID, "")

	if deleted.Code != http.StatusNoContent {
		t.Fatalf("DELETE icon = %d %q, want 204", deleted.Code, deleted.Body.String())
	}

	missing := performIconRequest(handler, http.MethodDelete, "/api/mgmt/menu/icons/0123456789ab", "")

	if missing.Code != http.StatusNotFound || !strings.Contains(missing.Body.String(), `"code":"NOT_FOUND"`) {
		t.Fatalf("DELETE missing icon = %d %q, want NOT_FOUND", missing.Code, missing.Body.String())
	}
}

func TestIconHandlerRejectsSVGsWithRuleIDsAndInvalidNames(t *testing.T) {
	_, handler := testHandler(t)
	tests := []struct {
		name   string
		svg    string
		reason string
	}{
		{name: "wrong root", svg: `<html/>`, reason: "not-svg:"},
		{name: "event attribute", svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" onload="x"/>`, reason: "event-attribute:"},
		{name: "missing viewbox", svg: `<svg xmlns="http://www.w3.org/2000/svg"/>`, reason: "no-viewbox:"},
		{name: "style attribute", svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" style="fill:red"/>`, reason: "attribute-not-allowed:"},
		{name: "class attribute", svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1" class="icon"/>`, reason: "attribute-not-allowed:"},
		{name: "external href", svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path href="https://example.test"/></svg>`, reason: "external-reference:"},
		{name: "too large svg", svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><title>` + strings.Repeat("x", MaxIconBytes) + `</title></svg>`, reason: "too-large:"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			body, err := json.Marshal(iconUploadRequest{Name: "router", SVG: test.svg})
			if err != nil {
				t.Fatal(err)
			}

			response := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", string(body))

			if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), test.reason) || !strings.Contains(response.Body.String(), `"code":"BAD_REQUEST"`) {
				t.Fatalf("POST SVG = %d %q; want BAD_REQUEST with %s", response.Code, response.Body.String(), test.reason)
			}
		})
	}

	invalidNames := []string{
		" router",
		"router ",
		"router\n",
		"rou\nter",
		strings.Repeat("r", MaxIconNameLength+1),
		"\u200b",
		"\u00ad",
		"\u0301",
	}

	for _, character := range []rune{
		'\u2028', '\u2029', '\u061c', '\u200e', '\u200f',
		'\u202a', '\u202b', '\u202c', '\u202d', '\u202e',
		'\u2066', '\u2067', '\u2068', '\u2069',
	} {
		invalidNames = append(invalidNames, "router"+string(character)+"label")
	}

	for _, name := range invalidNames {
		body, err := json.Marshal(iconUploadRequest{Name: name, SVG: testSVG("valid")})
		if err != nil {
			t.Fatal(err)
		}

		response := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", string(body))

		if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), `"code":"BAD_REQUEST"`) {
			t.Fatalf("POST name %q = %d %q, want BAD_REQUEST", name, response.Code, response.Body.String())
		}
	}

	for index, name := range []string{"a\u200cb", "👩\u200d💻"} {
		body, err := json.Marshal(iconUploadRequest{Name: name, SVG: testSVG(fmt.Sprintf("joiner-%d", index))})
		if err != nil {
			t.Fatal(err)
		}

		response := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", string(body))

		if response.Code != http.StatusCreated {
			t.Fatalf("POST name with allowed joiner %q = %d %q, want 201", name, response.Code, response.Body.String())
		}
	}

	validBoundaryBody, err := json.Marshal(iconUploadRequest{Name: strings.Repeat("r", MaxIconNameLength), SVG: testSVG("boundary")})
	if err != nil {
		t.Fatal(err)
	}

	validBoundary := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", string(validBoundaryBody))

	if validBoundary.Code != http.StatusCreated {
		t.Fatalf("POST 64-character name = %d %q, want 201", validBoundary.Code, validBoundary.Body.String())
	}
}

func TestIconHandlerRejectsInvalidUTF8AndReplacementEscapes(t *testing.T) {
	_, handler := testHandler(t)
	validBody, err := json.Marshal(iconUploadRequest{Name: "router", SVG: testSVG("valid")})
	if err != nil {
		t.Fatal(err)
	}

	quotedSVG, err := json.Marshal(testSVG("valid"))
	if err != nil {
		t.Fatal(err)
	}

	rawName := append([]byte(`{"name":"a`), 0xff)
	rawName = append(rawName, []byte(`b","svg":`)...)
	rawName = append(rawName, quotedSVG...)
	rawName = append(rawName, '}')
	rawSVG := bytes.Replace(validBody, []byte("valid"), []byte{'a', 0xff, 'b'}, 1)
	escapedName := []byte(`{"name":"router\ud800","svg":`)
	escapedName = append(escapedName, quotedSVG...)
	escapedName = append(escapedName, '}')
	escapedSVG := bytes.Replace(validBody, []byte("valid"), []byte(`\ud800`), 1)
	tests := []struct {
		name    string
		body    []byte
		message string
	}{
		{name: "raw invalid UTF-8 in name", body: rawName, message: "Invalid icon request."},
		{name: "raw invalid UTF-8 in SVG", body: rawSVG, message: "Invalid icon request."},
		{name: "surrogate escape in name", body: escapedName, message: invalidReplacementMessage},
		{name: "surrogate escape in SVG", body: escapedSVG, message: invalidReplacementMessage},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			response := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", string(test.body))

			if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), test.message) {
				t.Fatalf("POST = %d %q; want BAD_REQUEST with fixed message %q", response.Code, response.Body.String(), test.message)
			}

			if response.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", response.Header().Get("Cache-Control"))
			}
		})
	}
}

func TestIconHandlerReportsHashCollision(t *testing.T) {
	store, handler := testHandler(t)
	incomingSVG := testSVG("incoming")
	stored, _, err := store.AddIcon("stored", testSVG("stored"))
	if err != nil {
		t.Fatal(err)
	}

	store.mu.Lock()

	store.icons[0].ID = iconID([]byte(incomingSVG))

	store.mu.Unlock()

	body, err := json.Marshal(iconUploadRequest{Name: "incoming", SVG: incomingSVG})
	if err != nil {
		t.Fatal(err)
	}

	response := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", string(body))

	if response.Code != http.StatusConflict ||
		!strings.Contains(response.Body.String(), `"code":"CONFLICT"`) ||
		!strings.Contains(response.Body.String(), "An icon id already exists with different contents.") {
		t.Fatalf("collision POST = %d %q; want fixed CONFLICT", response.Code, response.Body.String())
	}

	if stored.SVG == incomingSVG {
		t.Fatal("collision fixture must use different SVG bytes")
	}
}

func TestIconHandlerStrictDecodeBodyCapAndFullConflict(t *testing.T) {
	store, handler := testHandler(t)
	invalidBodies := []string{
		`{"name":"router","svg":"x","extra":true}`,
		`{"name":"router","svg":"<svg/>"} {}`,
		`{"name":`,
	}

	for _, body := range invalidBodies {
		response := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", body)

		if response.Code != http.StatusBadRequest ||
			!strings.Contains(response.Body.String(), `"code":"BAD_REQUEST"`) ||
			!strings.Contains(response.Body.String(), `"message":"Invalid icon request."`) {
			t.Fatalf("POST invalid body %q = %d %q, want fixed BAD_REQUEST", body, response.Code, response.Body.String())
		}
	}

	tooLarge := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", strings.Repeat(" ", maxIconRequestBytes+1))

	if tooLarge.Code != http.StatusBadRequest || !strings.Contains(tooLarge.Body.String(), "too large") {
		t.Fatalf("oversized POST = %d %q, want body-cap error", tooLarge.Code, tooLarge.Body.String())
	}

	var first UploadedIcon

	for index := 0; index < MaxIcons; index++ {
		icon, _, err := store.AddIcon(fmt.Sprintf("icon-%d", index), testSVG(fmt.Sprintf("%d", index)))
		if err != nil {
			t.Fatal(err)
		}

		if index == 0 {
			first = icon
		}
	}

	fullBody, err := json.Marshal(iconUploadRequest{Name: "new", SVG: testSVG("new")})
	if err != nil {
		t.Fatal(err)
	}

	full := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", string(fullBody))

	if full.Code != http.StatusConflict || !strings.Contains(full.Body.String(), `"code":"CONFLICT"`) || !strings.Contains(full.Body.String(), "The icon library is full.") {
		t.Fatalf("17th new icon = %d %q; want CONFLICT", full.Code, full.Body.String())
	}

	duplicateBody, err := json.Marshal(iconUploadRequest{Name: "duplicate", SVG: first.SVG})
	if err != nil {
		t.Fatal(err)
	}

	duplicate := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", string(duplicateBody))

	if duplicate.Code != http.StatusOK {
		t.Fatalf("duplicate at capacity = %d %q; want 200", duplicate.Code, duplicate.Body.String())
	}
}

func TestConcurrentIconPostDeleteAndMenuPut(t *testing.T) {
	store, handler := testHandler(t)
	svg := testSVG("concurrent")
	icon, _, err := store.AddIcon("router", svg)
	if err != nil {
		t.Fatal(err)
	}

	menuBody := fmt.Sprintf(`{"version":1,"items":[{"kind":"group","id":"g-router","title":"Router","icon":"upload:%s","items":[{"kind":"item","id":"plugin:router"}]}]}`, icon.ID)

	var wait sync.WaitGroup

	for index := 0; index < 24; index++ {
		wait.Add(1)

		go func(index int) {
			defer wait.Done()

			switch index % 4 {
			case 0:
				body, err := json.Marshal(iconUploadRequest{Name: "router", SVG: svg})
				if err != nil {
					t.Errorf("marshal icon: %v", err)

					return
				}

				response := performIconRequest(handler, http.MethodPost, "/api/mgmt/menu/icons", string(body))

				if response.Code != http.StatusOK && response.Code != http.StatusCreated {
					t.Errorf("concurrent POST = %d %q", response.Code, response.Body.String())
				}
			case 1:
				response := performIconRequest(handler, http.MethodDelete, "/api/mgmt/menu/icons/"+icon.ID, "")

				if response.Code != http.StatusNoContent && response.Code != http.StatusNotFound {
					t.Errorf("concurrent DELETE = %d %q", response.Code, response.Body.String())
				}
			case 2:
				response := performRequest(handler, http.MethodPut, menuBody)

				if response.Code != http.StatusNoContent {
					t.Errorf("concurrent PUT = %d %q", response.Code, response.Body.String())
				}
			case 3:
				response := performIconRequest(handler, http.MethodGet, "/api/mgmt/menu/icons", "")

				if response.Code != http.StatusOK {
					t.Errorf("concurrent GET icons = %d %q", response.Code, response.Body.String())
				}
			}
		}(index)
	}

	wait.Wait()

	stored, ok := store.Get()

	if ok && stored.Items[0].Icon != nil {
		found := false

		for _, current := range store.GetIcons() {
			if "upload:"+current.ID == *stored.Items[0].Icon {
				found = true
			}
		}

		if !found {
			t.Fatalf("stored menu references missing icon: %#v", stored.Items[0].Icon)
		}
	}
}

func performIconRequest(handler http.Handler, method, path, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	response := httptest.NewRecorder()

	handler.ServeHTTP(response, request)

	return response
}
