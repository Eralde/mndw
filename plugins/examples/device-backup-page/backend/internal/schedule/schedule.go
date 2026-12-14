// Package schedule owns the backup plugin's cron dialect: one parser for the
// page's preview and for the scheduler that runs the backups. It checks the
// syntax itself, so that errors name a field and a code, and lets
// github.com/netresearch/go-cron turn the checked text into bit masks and
// find the next run.
package schedule

import (
	"strings"
	"time"

	cron "github.com/netresearch/go-cron"
)

const (
	// MaxLength bounds the text the parser looks at.
	MaxLength = 256

	// MaxSearchYears covers 29 February (up to 8 years between two of them).
	MaxSearchYears = 8

	// A run list or an autumn repeat never needs more than this many library
	// calls per slot.
	maxRepeatSkips = 24

	starBit uint64 = 1 << 63
)

// Day match modes of Fields.DayMatch.
const (
	DayEvery  = "every"  // both day fields are *
	DayDom    = "dom"    // only the day of month restricts
	DayDow    = "dow"    // only the day of week restricts
	DayEither = "either" // both restrict: a day matches if either field matches
	DayBoth   = "both"   // a *-step with another restriction: both must match
)

// NoteDomStepRestarts marks a day-of-month step that counts from the 1st of
// every month, so that `*/2` runs on the 31st and again on the 1st.
const NoteDomStepRestarts = "dom-step-restarts-monthly"

// parser accepts the five Vixie fields only: no seconds, descriptors, L, W or #.
// DowOrDom with StepWildcard is Vixie's day rule. The library's default for a
// run in a DST gap, a run shifted by the gap's length, is kept.
var parser = cron.NewParser(
	cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow | cron.DowOrDom | cron.StepWildcard,
).WithMaxSearchYears(MaxSearchYears)

// Schedule is a parsed, checked cron text bound to the router's time zone.
type Schedule struct {
	text   string
	spec   *cron.SpecSchedule
	loc    *time.Location
	fields Fields
	notes  []string
}

// Parse checks text against the dialect and binds it to loc. now only decides
// whether the schedule ever runs: the search is MaxSearchYears long.
//
// The minute field is a single value, so there is at most one run per
// wall-clock hour. Where the clocks change by less than an hour (Lord Howe
// Island shifts by 30 minutes) two runs can be closer than an hour.
func Parse(text string, loc *time.Location, now time.Time) (*Schedule, *Error) {
	if len(text) > MaxLength {
		return nil, newError("", "", CodeTooLong).withBounds(0, MaxLength)
	}

	fields := strings.Fields(text)

	if err := checkShape(fields); err != nil {
		return nil, err
	}

	if err := checkFields(fields); err != nil {
		return nil, err
	}

	parsed, err := parser.Parse(strings.Join(fields, " "))
	if err != nil {
		return nil, newError("", text, CodeInvalid)
	}

	spec, ok := parsed.(*cron.SpecSchedule)

	if !ok {
		return nil, newError("", text, CodeInvalid)
	}

	spec.Location = loc

	if bits := spec.Minute &^ starBit; bits&(bits-1) != 0 {
		return nil, newError(FieldMinute, fields[0], CodeOneMinute)
	}

	schedule := &Schedule{
		text:   strings.Join(fields, " "),
		spec:   spec,
		loc:    loc,
		fields: fieldsOf(spec),
		notes:  notesOf(fields),
	}

	if schedule.Next(now).IsZero() {
		return nil, newError("", schedule.text, CodeNeverRuns)
	}

	return schedule, nil
}

// checkShape refuses what is not five fields: the prefixes and macros first,
// because `TZ=Europe/Berlin 30 3 * * *` would otherwise read as six fields.
func checkShape(fields []string) *Error {
	if len(fields) > 0 {
		first := fields[0]

		upper := strings.ToUpper(first)

		if strings.HasPrefix(first, "@") || strings.HasPrefix(upper, "TZ=") || strings.HasPrefix(upper, "CRON_TZ=") {
			return newError("", first, CodeSupported)
		}
	}

	if len(fields) != len(fieldSpecs) {
		found := len(fields)
		err := newError("", "", CodeFieldCount)
		err.Found = &found

		return err
	}

	return nil
}

// Text is the cron text with single spaces between the fields.
func (s *Schedule) Text() string {
	return s.text
}

// Location is the router's time zone the fields are matched in.
func (s *Schedule) Location() *time.Location {
	return s.loc
}

// Fields are the parsed fields, for the page to word.
func (s *Schedule) Fields() Fields {
	return s.fields
}

// Notes are codes of extra lines the page shows under the reading.
func (s *Schedule) Notes() []string {
	return s.notes
}

// Next is the first run after the given instant, in the schedule's zone, or the
// zero time when there is none within MaxSearchYears.
//
// The library returns both copies of a wall time that repeats when the clocks go
// back; the second copy is dropped, so a run happens once, at the first
// occurrence. A wall time that the clocks skip forward runs once, shifted by the
// gap (the library's own rule).
func (s *Schedule) Next(after time.Time) time.Time {
	after = after.In(s.loc)

	for range maxRepeatSkips {
		next := s.spec.Next(after)

		if next.IsZero() || !isRepeatedCopy(next) {
			return next
		}

		after = next
	}

	return time.Time{}
}

// Prev is the latest slot strictly before the given instant, in the schedule's
// zone, or the zero time. It does not drop the repeated copy of an autumn wall
// time: it only dates the "missed" report, where an hour's difference is
// harmless.
func (s *Schedule) Prev(before time.Time) time.Time {
	return s.spec.Prev(before.In(s.loc))
}

// NextN lists up to count runs after the given instant.
func (s *Schedule) NextN(after time.Time, count int) []time.Time {
	runs := make([]time.Time, 0, count)

	for len(runs) < count {
		next := s.Next(after)

		if next.IsZero() {
			break
		}

		runs = append(runs, next)
		after = next
	}

	return runs
}

// isRepeatedCopy reports whether t lies in the first shift after the start of
// its zone period and the clocks went back at that start: the same wall time
// was already shown by the period before.
func isRepeatedCopy(t time.Time) bool {
	start, _ := t.ZoneBounds()

	if start.IsZero() {
		return false
	}

	_, offset := t.Zone()
	_, before := start.Add(-time.Second).Zone()

	shift := time.Duration(before-offset) * time.Second

	return shift > 0 && t.Sub(start) < shift
}
