package schedule

import (
	"testing"
	"time"
	_ "time/tzdata" // the reference zone for the tests; the plugin binary does not link it

	"device-backup-page/internal/zone"
)

const brusselsRule = "CET-1CEST,M3.5.0,M10.5.0/3"

func loadZone(t *testing.T, name string) *time.Location {
	t.Helper()

	location, err := time.LoadLocation(name)
	if err != nil {
		t.Fatal(err)
	}

	return location
}

// rfc parses a time with an offset, the way the preview writes it.
func rfc(t *testing.T, text string) time.Time {
	t.Helper()

	parsed, err := time.Parse(time.RFC3339, text)
	if err != nil {
		t.Fatal(err)
	}

	return parsed
}

func mustParse(t *testing.T, text string, loc *time.Location, now time.Time) *Schedule {
	t.Helper()

	schedule, err := Parse(text, loc, now)
	if err != nil {
		t.Fatalf("Parse(%q): %v", text, err)
	}

	return schedule
}

func brusselsZone() zone.Zone {
	return zone.Resolve("Europe/Brussels", brusselsRule)
}
