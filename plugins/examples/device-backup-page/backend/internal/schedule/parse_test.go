package schedule

import (
	"reflect"
	"testing"
	"time"
)

func bounds(low, high int) []*int {
	return []*int{&low, &high}
}

func TestParseAcceptsEveryForm(t *testing.T) {
	for _, text := range []string{
		"30 3 * * *",
		"0 0 1 1 *",
		"5 4 1-15 * *",
		"0 */2 * * *",
		"0 1-5/2 * * *",
		"0 2/6 * * *",
		"0 3 1,15,28 * *",
		"0 3 * * mon-fri",
		"0 3 * JAN,jun *",
		"0 3 * * MON,Wed",
		"0 3 * * 0",
		"0 3 * * 7",
		"0 3 * * 1-7",
		"0 3 */10 */3 */2",
		"0 0 * * *",
		"00 03 * * *",
		"  30   3\t*  * *  ",
		"0 * * * *",
	} {
		if _, err := Parse(text, time.UTC, rfc(t, "2026-12-13T12:00:00Z")); err != nil {
			t.Errorf("%q refused: %v", text, err)
		}
	}
}

func TestParseRefusesWithFieldAndCode(t *testing.T) {
	for _, test := range []struct {
		name  string
		text  string
		field string
		token string
		code  string
	}{
		{"empty text is no fields", "", "", "", CodeFieldCount},
		{"four fields", "30 3 * *", "", "", CodeFieldCount},
		{"six fields are seconds", "0 30 3 * * *", "", "", CodeFieldCount},
		{"text over the limit", "0 3 * * *" + string(make([]byte, MaxLength)), "", "", CodeTooLong},
		{"hour above 23", "0 25 * * *", FieldHour, "25", CodeRange},
		{"minute above 59", "60 3 * * *", FieldMinute, "60", CodeRange},
		{"day 0", "0 3 0 * *", FieldDom, "0", CodeRange},
		{"day 32", "0 3 32 * *", FieldDom, "32", CodeRange},
		{"month 13", "0 3 * 13 *", FieldMonth, "13", CodeRange},
		{"weekday 8", "0 3 * * 8", FieldDow, "8", CodeRange},
		{"huge number", "0 3 99999999999999999999 * *", FieldDom, "99999999999999999999", CodeRange},
		{"end of a range out of bounds", "0 3 1-40 * *", FieldDom, "40", CodeRange},
		{"range backwards", "0 3 15-5 * *", FieldDom, "15-5", CodeOrder},
		{"weekday range back to a numeric Sunday", "0 3 * * 5-0", FieldDow, "5-0", CodeOrder},
		{"Sunday to Sunday is one day, so no step", "0 3 * * sun-sun/2", FieldDow, "sun-sun/2", CodeStep},
		{"a range to Sunday counts its days for the step", "0 3 * * fri-sun/3", FieldDow, "fri-sun/3", CodeStep},
		{"weekday range through the week end", "0 3 * * fri-mon", FieldDow, "fri-mon", CodeOrder},
		{"hour range through midnight", "0 22-2 * * *", FieldHour, "22-2", CodeOrder},
		{"range with no start", "0 3 -5 * *", FieldDom, "-5", CodeSyntax},
		{"range with no end", "0 3 1- * *", FieldDom, "1-", CodeSyntax},
		{"step with no range", "0 3 /2 * *", FieldDom, "/2", CodeSyntax},
		{"lower case TZ prefix", "tz=UTC 30 3 * * *", "", "tz=UTC", CodeSupported},
		{"step zero", "0 */0 * * *", FieldHour, "*/0", CodeStep},
		{"step as large as the range", "0 */24 * * *", FieldHour, "*/24", CodeStep},
		{"step larger than the range", "0 1-5/9 * * *", FieldHour, "1-5/9", CodeStep},
		{"step not a number", "0 */x * * *", FieldHour, "*/x", CodeSyntax},
		{"two steps", "0 */2/3 * * *", FieldHour, "*/2/3", CodeSyntax},
		{"empty list element", "0 3 1,,2 * *", FieldDom, "1,,2", CodeSyntax},
		{"trailing comma", "0 3 1, * *", FieldDom, "1,", CodeSyntax},
		{"three-part range", "0 3 1-5-9 * *", FieldDom, "1-5-9", CodeSyntax},
		{"star in a range", "0 3 *-5 * *", FieldDom, "*-5", CodeSyntax},
		{"sign", "0 +3 * * *", FieldHour, "+3", CodeSyntax},
		{"unknown month name", "0 3 * foo *", FieldMonth, "foo", CodeUnknown},
		{"month name in the weekday", "0 3 * * jan", FieldDow, "jan", CodeUnknown},
		{"name in the hour", "0 mon * * *", FieldHour, "mon", CodeUnknown},
		{"question mark", "0 3 ? * *", FieldDom, "?", CodeSupported},
		{"question mark in the weekday", "0 3 * * ?", FieldDow, "?", CodeSupported},
		{"last day L", "0 3 L * *", FieldDom, "L", CodeSupported},
		{"last weekday LW", "0 3 LW * *", FieldDom, "LW", CodeSupported},
		{"offset from the end L-3", "0 3 L-3 * *", FieldDom, "L-3", CodeSupported},
		{"nearest weekday W", "0 3 15W * *", FieldDom, "15W", CodeSupported},
		{"last weekday of the month 5L", "0 3 * * 5L", FieldDow, "5L", CodeSupported},
		{"nth weekday #", "0 3 * * fri#3", FieldDow, "fri#3", CodeSupported},
		{"macro", "@daily", "", "@daily", CodeSupported},
		{"every macro", "@every 1h", "", "@every", CodeSupported},
		{"TZ prefix", "TZ=Europe/Berlin 30 3 * * *", "", "TZ=Europe/Berlin", CodeSupported},
		{"CRON_TZ prefix", "CRON_TZ=UTC 30 3 * * *", "", "CRON_TZ=UTC", CodeSupported},
		{"minute step", "*/15 * * * *", FieldMinute, "*/15", CodeOneMinute},
		{"minute list", "0,30 * * * *", FieldMinute, "0,30", CodeOneMinute},
		{"minute star", "* * * * *", FieldMinute, "*", CodeOneMinute},
		{"minute range", "0-5 * * * *", FieldMinute, "0-5", CodeOneMinute},
		{"minute from", "5/30 * * * *", FieldMinute, "5/30", CodeOneMinute},
		{"30 February", "0 3 30 2 *", "", "0 3 30 2 *", CodeNeverRuns},
		{"31 April", "0 3 31 4 *", "", "0 3 31 4 *", CodeNeverRuns},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, err := Parse(test.text, time.UTC, rfc(t, "2026-12-13T12:00:00Z"))
			if err == nil {
				t.Fatalf("Parse(%q) accepted", test.text)
			}

			if err.Field != test.field || err.Token != test.token || err.Code != test.code {
				t.Fatalf("got field %q token %q code %q, want %q %q %q", err.Field, err.Token, err.Code, test.field,
					test.token, test.code)
			}
		})
	}
}

func TestParseErrorCarriesTheBounds(t *testing.T) {
	for _, test := range []struct {
		text string
		min  int
		max  int
	}{
		{"0 25 * * *", 0, 23},
		{"60 3 * * *", 0, 59},
		{"0 3 0 * *", 1, 31},
		{"0 3 * 13 *", 1, 12},
		{"0 3 * * 8", 0, 7},
		{"0 */24 * * *", 1, 23},
		{"0 */0 * * *", 1, 23},
	} {
		_, err := Parse(test.text, time.UTC, rfc(t, "2026-12-13T12:00:00Z"))
		if err == nil || err.Min == nil || err.Max == nil || *err.Min != test.min || *err.Max != test.max {
			t.Errorf("%q: got %+v, want bounds %d-%d", test.text, err, test.min, test.max)
		}
	}
}

func TestParseFieldCountReportsHowManyWereFound(t *testing.T) {
	_, err := Parse("30 3 * *", time.UTC, rfc(t, "2026-12-13T12:00:00Z"))
	if err == nil || err.Found == nil || *err.Found != 4 {
		t.Fatalf("got %+v, want found 4", err)
	}
}

func TestSundayIsZeroAndSeven(t *testing.T) {
	now := rfc(t, "2026-12-13T12:00:00Z")
	zero := mustParse(t, "0 3 * * 0", time.UTC, now)
	seven := mustParse(t, "0 3 * * 7", time.UTC, now)
	name := mustParse(t, "0 3 * * SUN", time.UTC, now)

	if !reflect.DeepEqual(zero.Fields(), seven.Fields()) || !reflect.DeepEqual(zero.Fields(), name.Fields()) {
		t.Fatalf("fields differ: %+v %+v %+v", zero.Fields(), seven.Fields(), name.Fields())
	}

	if got := zero.Fields().Dow.Values; !reflect.DeepEqual(got, []int{0}) {
		t.Fatalf("Sunday is %v, want [0]", got)
	}

	if first := seven.Next(now); first.Weekday() != time.Sunday {
		t.Fatalf("7 runs on %s", first.Weekday())
	}
}

func TestParseFieldsAreTheValuesTheTextSelects(t *testing.T) {
	schedule := mustParse(t, "30 3 * * Mon-Fri", time.UTC, rfc(t, "2026-12-13T12:00:00Z"))

	want := Fields{
		Minute:   FieldValue{Values: []int{30}},
		Hour:     FieldValue{Values: []int{3}},
		Dom:      FieldValue{Any: true, Values: numbers(1, 31)},
		Month:    FieldValue{Any: true, Values: numbers(1, 12)},
		Dow:      FieldValue{Values: []int{1, 2, 3, 4, 5}},
		DayMatch: DayDow,
	}

	if !reflect.DeepEqual(schedule.Fields(), want) {
		t.Fatalf("got %+v", schedule.Fields())
	}

	if schedule.Text() != "30 3 * * Mon-Fri" {
		t.Fatalf("text %q", schedule.Text())
	}
}

func TestSundayEndsARangeFromMondayToSaturday(t *testing.T) {
	now := rfc(t, "2026-12-13T12:00:00Z")

	for text, want := range map[string][]int{
		"0 3 * * fri-sun":     {0, 5, 6},
		"0 3 * * FRI-Sun":     {0, 5, 6},
		"0 3 * * 5-sun":       {0, 5, 6},
		"0 3 * * mon-sun/2":   {0, 1, 3, 5},
		"0 3 * * sat-sun":     {0, 6},
		"0 3 * * sun-sun":     {0},
		"0 3 * * sun-mon":     {0, 1},
		"0 3 * * tue,fri-sun": {0, 2, 5, 6},
	} {
		schedule := mustParse(t, text, time.UTC, now)

		if got := schedule.Fields().Dow.Values; !reflect.DeepEqual(got, want) {
			t.Errorf("%q: weekdays %v, want %v", text, got, want)
		}

		if schedule.Text() != text {
			t.Errorf("%q: text %q, want the owner's words", text, schedule.Text())
		}
	}
}

func numbers(low, high int) []int {
	var values []int

	for value := low; value <= high; value++ {
		values = append(values, value)
	}

	return values
}

func TestDayMatchFollowsVixieCron(t *testing.T) {
	for text, want := range map[string]string{
		"0 3 * * *":       DayEvery,
		"0 3 15 * *":      DayDom,
		"0 3 * * 1":       DayDow,
		"0 3 1 * 1":       DayEither,
		"0 3 1-31 * 1":    DayEvery,
		"0 3 5 * 1-7":     DayEvery,
		"0 3 * * fri-sun": DayDow,
		"0 3 */2 * 1":     DayBoth,
		"0 3 1 * */2":     DayBoth,
		"0 3 */2 * *":     DayDom,
		"0 3 * * */2":     DayDow,
		"0 3 */2 * */3":   DayBoth,
		"0 3 * * 0-7":     DayEvery,
		"0 3 * * mon-sat": DayDow,
	} {
		if got := mustParse(t, text, time.UTC, rfc(t, "2026-12-13T12:00:00Z")).Fields().DayMatch; got != want {
			t.Errorf("%q: day match %q, want %q", text, got, want)
		}
	}
}

func TestDomStepRestartsMonthlyNote(t *testing.T) {
	for text, want := range map[string][]string{
		"0 3 */2 * *":    {NoteDomStepRestarts},
		"0 3 5/10 * *":   {NoteDomStepRestarts},
		"0 3 1,*/5 * *":  {NoteDomStepRestarts},
		"0 3 1-15/2 * *": nil,
		"0 3 1-31/2 * *": {NoteDomStepRestarts},
		"0 3 */01 * *":   nil,
		"0 3 */1 * *":    nil,
		"0 3 15 * *":     nil,
		"0 3 * * */2":    nil,
	} {
		if got := mustParse(t, text, time.UTC, rfc(t, "2026-12-13T12:00:00Z")).Notes(); !reflect.DeepEqual(got, want) {
			t.Errorf("%q: notes %v, want %v", text, got, want)
		}
	}
}
