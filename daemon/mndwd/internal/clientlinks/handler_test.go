package clientlinks

import (
	"bytes"
	"encoding/json"
	"flag"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

var updateWireGoldens = flag.Bool("update", false, "rewrite contracts/clients/fixtures goldens from handler output")

// canonicalWireFixtureDir is the contracts/ source of truth. Tests read the generated copy under fixtures;
// -update writes only here, and pnpm generate-contracts refreshes the copy.
var canonicalWireFixtureDir = filepath.Join("..", "..", "..", "..", "contracts", "clients", "fixtures")

func assertWireGolden(t *testing.T, name string, actual []byte) {
	t.Helper()

	if *updateWireGoldens {
		var indented bytes.Buffer

		if err := json.Indent(&indented, actual, "", "  "); err != nil {
			t.Fatalf("indent %s: %v\n%s", name, err, actual)
		}

		indented.WriteByte('\n')

		if err := os.WriteFile(filepath.Join(canonicalWireFixtureDir, name), indented.Bytes(), 0o644); err != nil {
			t.Fatalf("write golden %s: %v", name, err)
		}

		return
	}

	raw, err := os.ReadFile(filepath.Join("fixtures", name))
	if err != nil {
		t.Fatalf("read fixture %s: %v (run with -update, then pnpm generate-contracts)", name, err)
	}

	var want, got any

	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatalf("decode fixture %s: %v", name, err)
	}

	if err := json.Unmarshal(actual, &got); err != nil {
		t.Fatalf("decode response for %s: %v\n%s", name, err, actual)
	}

	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s drifted from contracts/clients/fixtures/%s (rerun with -update if intended)\n got: %s", name, name, actual)
	}
}

func seededStore(t *testing.T) *Store {
	t.Helper()

	store, _ := openTestStore(t, t0)
	extender := Node{Kind: NodeExtender, CID: "00000000-0000-4000-8000-0000000000a1"}

	store.Observe("02:00:00:00:00:01", wiredLink, t0.Add(-3*24*time.Hour))
	store.Observe("02:00:00:00:00:02", Link{Kind: KindWired, Node: extender, Port: "0"}, t0.Add(-2*24*time.Hour))
	store.Observe("02:00:00:00:00:03", wifiLink, t0.Add(-time.Hour))
	store.Observe("02:00:00:00:00:04", Link{Kind: KindWiFi, Node: extender}, t0)

	return store
}

func serve(handler *Handler, method string) *httptest.ResponseRecorder {
	mux := http.NewServeMux()

	handler.Register(mux)

	recorder := httptest.NewRecorder()

	mux.ServeHTTP(recorder, httptest.NewRequest(method, "/api/mndw/client-links", nil))

	return recorder
}

func TestHandlerWireGoldens(t *testing.T) {
	on := true
	active := func() bool { return on }

	store := seededStore(t)
	handler := NewHandler(store, active, nil)

	// State on, before the first device read: entries from the file, no update time.
	assertWireGolden(t, "client-links-unread.json", serve(handler, http.MethodGet).Body.Bytes())

	store.MarkRead(t0)
	assertWireGolden(t, "client-links-on.json", serve(handler, http.MethodGet).Body.Bytes())

	// The extra features are off: the memory is kept but not shown.
	on = false

	assertWireGolden(t, "client-links-off.json", serve(handler, http.MethodGet).Body.Bytes())
}

func TestHandlerDeleteForgetsEvenWhileOff(t *testing.T) {
	store := seededStore(t)
	handler := NewHandler(store, func() bool { return false }, nil)

	if recorder := serve(handler, http.MethodDelete); recorder.Code != http.StatusNoContent {
		t.Fatalf("DELETE status = %d, want 204", recorder.Code)
	}

	if got := len(store.Entries()); got != 0 {
		t.Fatalf("entries after DELETE = %d, want 0", got)
	}
}
