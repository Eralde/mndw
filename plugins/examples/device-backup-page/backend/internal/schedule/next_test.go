package schedule

import (
	"reflect"
	"testing"
	"time"
)

// These rows pin the library's results at v0.19.0: a version bump that changes
// the day rule, the spring gap, the autumn repeat or the search span fails here.
func TestNextRuns(t *testing.T) {
	berlin := loadZone(t, "Europe/Berlin")
	moscow := loadZone(t, "Europe/Moscow")

	for _, test := range []struct {
		name string
		text string
		loc  *time.Location
		from string
		want []string
	}{
		{
			"daily", "30 3 * * *", berlin, "2026-12-13T12:00:00+01:00",
			[]string{"2026-12-14T03:30:00+01:00", "2026-12-15T03:30:00+01:00"},
		},
		{
			"a run at the start instant is not after it", "30 3 * * *", berlin, "2026-12-14T03:30:00+01:00",
			[]string{"2026-12-15T03:30:00+01:00"},
		},
		{
			"a restricted day of month or weekday is an OR", "0 3 1 * 1", berlin, "2026-12-13T00:30:00+01:00",
			[]string{
				"2026-12-14T03:00:00+01:00", "2026-12-21T03:00:00+01:00", "2026-12-28T03:00:00+01:00",
				"2027-01-01T03:00:00+01:00",
			},
		},
		{
			"a star step with a weekday is an AND", "0 3 */2 * 1", berlin, "2026-12-13T00:30:00+01:00",
			[]string{
				"2026-12-21T03:00:00+01:00", "2027-01-11T03:00:00+01:00", "2027-01-25T03:00:00+01:00",
				"2027-02-01T03:00:00+01:00",
			},
		},
		{
			"a day step restarts on the 1st", "0 3 */2 * *", berlin, "2026-12-28T12:00:00+01:00",
			[]string{"2026-12-29T03:00:00+01:00", "2026-12-31T03:00:00+01:00", "2027-01-01T03:00:00+01:00"},
		},
		{
			"29 February", "0 3 29 2 *", berlin, "2026-12-27T00:00:00+01:00",
			[]string{"2028-02-29T03:00:00+01:00", "2032-02-29T03:00:00+01:00"},
		},
		{
			"29 February over the century gap is within the search span", "0 3 29 2 *", berlin,
			"2096-03-01T00:00:00+01:00", []string{"2104-02-29T03:00:00+01:00"},
		},
		{
			"named months and weekdays", "0 3 * JAN-MAR MON-FRI", berlin, "2026-12-13T00:30:00+01:00",
			[]string{"2027-01-01T03:00:00+01:00", "2027-01-04T03:00:00+01:00"},
		},
		{
			"spring gap shifts the run by the gap", "30 2 * * *", berlin, "2027-03-26T12:00:00+01:00",
			[]string{"2027-03-27T02:30:00+01:00", "2027-03-28T03:30:00+02:00", "2027-03-29T02:30:00+02:00"},
		},
		{
			"hourly through the spring gap", "0 * * * *", berlin, "2027-03-28T00:30:00+01:00",
			[]string{"2027-03-28T01:00:00+01:00", "2027-03-28T03:00:00+02:00", "2027-03-28T04:00:00+02:00"},
		},
		{
			"autumn repeat runs once, at the first occurrence", "30 2 * * *", berlin, "2027-10-30T12:00:00+02:00",
			[]string{"2027-10-31T02:30:00+02:00", "2027-11-01T02:30:00+01:00"},
		},
		{
			"autumn repeat is not run again from inside the second copy", "30 2 * * *", berlin,
			"2027-10-31T02:10:00+01:00", []string{"2027-11-01T02:30:00+01:00"},
		},
		{
			"hourly through the autumn repeat", "0 * * * *", berlin, "2027-10-31T00:30:00+02:00",
			[]string{
				"2027-10-31T01:00:00+02:00", "2027-10-31T02:00:00+02:00", "2027-10-31T03:00:00+01:00",
				"2027-10-31T04:00:00+01:00",
			},
		},
		{
			"a zone without DST", "30 3 * * *", moscow, "2027-03-26T12:00:00+03:00",
			[]string{"2027-03-27T03:30:00+03:00", "2027-03-28T03:30:00+03:00"},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			from := rfc(t, test.from)
			schedule := mustParse(t, test.text, test.loc, from)

			var got []string

			for _, run := range schedule.NextN(from, len(test.want)) {
				got = append(got, run.Format(time.RFC3339))
			}

			if !reflect.DeepEqual(got, test.want) {
				t.Fatalf("got  %v\nwant %v", got, test.want)
			}
		})
	}
}

func TestAutumnRepeatNeedsTheWrapper(t *testing.T) {
	berlin := loadZone(t, "Europe/Berlin")
	from := rfc(t, "2027-10-31T02:30:00+02:00")
	schedule := mustParse(t, "30 2 * * *", berlin, from)

	// The library alone returns the repeated wall time as a second run. If a
	// release stops doing that the wrapper's rule is dead code; this test says so.
	if raw := schedule.spec.Next(from); !raw.Equal(rfc(t, "2027-10-31T02:30:00+01:00")) {
		t.Fatalf("the library returned %s", raw.Format(time.RFC3339))
	}

	if got := schedule.Next(from); !got.Equal(rfc(t, "2027-11-01T02:30:00+01:00")) {
		t.Fatalf("Next returned %s", got.Format(time.RFC3339))
	}
}

func TestNextWorksOnTheLocationBuiltFromTheRule(t *testing.T) {
	berlin := loadZone(t, "Europe/Berlin")
	fromRule := brusselsZone().Location

	for _, text := range []string{"30 2 * * *", "0 * * * *", "0 3 1 * 1"} {
		for _, from := range []string{"2027-03-27T12:00:00+01:00", "2027-10-30T12:00:00+02:00"} {
			start := rfc(t, from)
			want := mustParse(t, text, berlin, start).NextN(start, 6)
			got := mustParse(t, text, fromRule, start).NextN(start, 6)

			for index := range want {
				if !got[index].Equal(want[index]) {
					t.Fatalf("%q from %s: run %d is %s, want %s", text, from, index, got[index], want[index])
				}
			}
		}
	}
}

func TestNeverRunsWithinTheSearchSpan(t *testing.T) {
	_, err := Parse("0 3 30 2 *", time.UTC, rfc(t, "2026-12-13T12:00:00Z"))
	if err == nil || err.Code != CodeNeverRuns {
		t.Fatalf("got %v", err)
	}
}
