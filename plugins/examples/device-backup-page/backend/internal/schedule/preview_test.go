package schedule

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"device-backup-page/internal/zone"
)

func previewJSON(t *testing.T, text string, count int, now string, z zone.Zone) string {
	t.Helper()

	encoded, err := json.Marshal(PreviewOf(text, count, rfc(t, now), z))
	if err != nil {
		t.Fatal(err)
	}

	return string(encoded)
}

func TestPreviewWireShape(t *testing.T) {
	const want = `{"ok":true,"fields":{"minute":[30],"hour":[3],"dom":"*","month":"*","dow":[1,2,3,4,5],` +
		`"dayMatch":"dow"},"next":["2026-12-14T03:30:00+01:00","2026-12-15T03:30:00+01:00",` +
		`"2026-12-16T03:30:00+01:00","2026-12-17T03:30:00+01:00","2026-12-18T03:30:00+01:00"],` +
		`"zone":"Europe/Brussels","zoneKnown":true}`

	if got := previewJSON(t, "30 3 * * 1-5", 5, "2026-12-13T10:00:00+01:00", brusselsZone()); got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

func TestPreviewErrorWireShape(t *testing.T) {
	for _, test := range []struct {
		text string
		want string
	}{
		{"0 25 * * *", `{"ok":false,"error":{"field":"hour","token":"25","code":"out-of-range","min":0,"max":23}}`},
		{"30 3 * *", `{"ok":false,"error":{"code":"field-count","found":4}}`},
		{"0 3 30 2 *", `{"ok":false,"error":{"token":"0 3 30 2 *","code":"never-runs"}}`},
	} {
		if got := previewJSON(t, test.text, 5, "2026-12-13T10:00:00+01:00", brusselsZone()); got != test.want {
			t.Errorf("%q:\ngot  %s\nwant %s", test.text, got, test.want)
		}
	}
}

func TestPreviewCountIsClamped(t *testing.T) {
	now := rfc(t, "2026-12-13T10:00:00+01:00")

	for count, want := range map[int]int{0: DefaultPreviewCount, -3: DefaultPreviewCount, 2: 2, 99: MaxPreviewCount} {
		if got := len(PreviewOf("30 3 * * *", count, now, brusselsZone()).Next); got != want {
			t.Errorf("count %d lists %d runs, want %d", count, got, want)
		}
	}
}

func TestPreviewWithoutTheRouterZoneUsesUTC(t *testing.T) {
	const want = `"next":["2026-12-14T03:30:00Z"],"zone":"UTC","zoneKnown":false`

	got := previewJSON(t, "30 3 * * *", 1, "2026-12-13T10:00:00+01:00", zone.Resolve("", ""))

	if !strings.Contains(got, want) {
		t.Fatalf("got %s, want it to contain %s", got, want)
	}
}

func TestPreviewListsTheNotes(t *testing.T) {
	got := PreviewOf("0 3 */2 * *", 1, time.Date(2026, 12, 13, 0, 0, 0, 0, time.UTC), brusselsZone())

	if len(got.Notes) != 1 || got.Notes[0] != NoteDomStepRestarts {
		t.Fatalf("notes %v", got.Notes)
	}
}
