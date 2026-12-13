package zone

import (
	"strings"
	"testing"
	"time"
	_ "time/tzdata" // the reference for the rules; the plugin binary does not link it
)

// Rule -> zone database name: DST north and south of the equator, a fixed offset, a half-hour offset.
var referenceRules = []struct {
	name string
	rule string
	zone string
}{
	{"Europe/Brussels", "CET-1CEST,M3.5.0,M10.5.0/3", "Europe/Brussels"},
	{"fixed offset", "MSK-3", "Europe/Moscow"},
	{"southern hemisphere", "AEST-10AEDT,M10.1.0,M4.1.0/3", "Australia/Sydney"},
	{"west of Greenwich", "EST5EDT,M3.2.0,M11.1.0", "America/New_York"},
	{"half-hour offset", "IST-5:30", "Asia/Kolkata"},
}

func TestRuleMatchesZoneDatabaseAroundEveryTransition(t *testing.T) {
	end := time.Date(2031, time.January, 1, 0, 0, 0, 0, time.UTC)

	for _, test := range referenceRules {
		t.Run(test.name, func(t *testing.T) {
			reference, err := time.LoadLocation(test.zone)
			if err != nil {
				t.Fatal(err)
			}

			location, err := FromRule(test.zone, test.rule)
			if err != nil {
				t.Fatal(err)
			}

			var instants []time.Time

			// Every week, so that fixed zones are checked too.
			for week := time.Date(2026, time.January, 1, 0, 30, 0, 0, time.UTC); week.Before(end); week = week.AddDate(0, 0, 7) {
				instants = append(instants, week)
			}

			// A second either side of every transition of the zone database.
			for cursor := time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC); ; {
				_, boundary := cursor.In(reference).ZoneBounds()

				if boundary.IsZero() || !boundary.Before(end) {
					break
				}

				instants = append(instants, boundary.Add(-time.Second), boundary, boundary.Add(time.Second))
				cursor = boundary
			}

			for _, instant := range instants {
				wantName, wantOffset := instant.In(reference).Zone()
				gotName, gotOffset := instant.In(location).Zone()

				if gotName != wantName || gotOffset != wantOffset {
					t.Fatalf("%s: got %s %d, want %s %d", instant.Format(time.RFC3339), gotName, gotOffset, wantName, wantOffset)
				}
			}
		})
	}
}

func TestUnreadableRuleGivesUTC(t *testing.T) {
	for _, rule := range []string{
		"",
		"garbage,,",
		"CET",
		"CET-1CEST,M3.5.0",
		"CET-1CEST,M13.5.0,M10.5.0/3",
		"CET-1\nfoo",
		"CET-1 CEST",
		strings.Repeat("A", maxRuleLength+1),
	} {
		got := Resolve("Europe/Brussels", rule)

		if got.Known || got.Location != time.UTC || got.Name != "UTC" {
			t.Errorf("rule %q: got %+v, want unknown UTC", rule, got)
		}
	}
}

func TestQuotedAbbreviationRuleIsReadable(t *testing.T) {
	got := Resolve("", "<+03>-3")

	name, offset := time.Date(2026, time.July, 1, 0, 0, 0, 0, got.Location).Zone()

	if !got.Known || name != "+03" || offset != 3*3600 {
		t.Fatalf("got %+v, %s %d", got, name, offset)
	}
}

func TestZoneNameIsTheLocalityOtherwiseTheRule(t *testing.T) {
	const rule = "CET-1CEST,M3.5.0,M10.5.0/3"

	for locality, want := range map[string]string{
		"Europe/Brussels":       "Europe/Brussels",
		"":                      rule,
		"bad\nname":             rule,
		strings.Repeat("x", 65): rule,
	} {
		if got := Resolve(locality, rule).Name; got != want {
			t.Errorf("locality %q: name %q, want %q", locality, got, want)
		}
	}
}
