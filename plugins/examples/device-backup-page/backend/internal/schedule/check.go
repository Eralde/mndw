package schedule

import (
	"strconv"
	"strings"
)

// maxValueDigits keeps a number far from overflowing before it is range
// checked.
const maxValueDigits = 4

type fieldSpec struct {
	name  string
	min   int
	max   int
	names map[string]int
}

var (
	monthNames = map[string]int{
		"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
		"jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
	}
	dowNames = map[string]int{"sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6}

	// The day of week runs to 7 because both 0 and 7 are Sunday.
	fieldSpecs = [5]fieldSpec{
		{FieldMinute, 0, 59, nil},
		{FieldHour, 0, 23, nil},
		{FieldDom, 1, 31, nil},
		{FieldMonth, 1, 12, monthNames},
		{FieldDow, 0, 7, dowNames},
	}
)

// checkFields validates the five whitespace-separated fields.
func checkFields(fields []string) *Error {
	for index, text := range fields {
		if err := checkField(fieldSpecs[index], text); err != nil {
			return err
		}
	}

	return nil
}

func checkField(spec fieldSpec, text string) *Error {
	for part := range strings.SplitSeq(text, ",") {
		if err := checkPart(spec, part, text); err != nil {
			return err
		}
	}

	return nil
}

// checkPart validates one comma-separated element: `*`, a value, `a-b`, `*/n`,
// `a-b/n` or `a/n`. field is the whole field, reported when the element is
// empty and so has no text of its own.
func checkPart(spec fieldSpec, part, field string) *Error {
	if part == "" {
		return newError(spec.name, field, CodeSyntax)
	}

	if strings.ContainsAny(part, "?#") || extendedDay(spec, part) {
		return newError(spec.name, part, CodeSupported)
	}

	rangeText, stepText, hasStep := strings.Cut(part, "/")

	if strings.Contains(stepText, "/") {
		return newError(spec.name, part, CodeSyntax)
	}

	low, high, err := checkRange(spec, rangeText, part)
	if err != nil {
		return err
	}

	if !hasStep {
		return nil
	}

	return checkStep(spec, stepText, part, low, high)
}

// extendedDay spots the Quartz-style day tokens: L, LW, L-3 and 15W in the day
// of month, 5L in the day of week. They are refused as a group, not reported as
// unknown names.
func extendedDay(spec fieldSpec, part string) bool {
	rangeText, _, _ := strings.Cut(part, "/")

	upper := strings.ToUpper(rangeText)

	switch spec.name {
	case FieldDom:
		return upper == "L" || upper == "LW" || isDigits(strings.TrimPrefix(upper, "L-")) && strings.HasPrefix(upper, "L-") ||
			isDigits(strings.TrimSuffix(upper, "W")) && strings.HasSuffix(upper, "W")
	case FieldDow:
		return isDigits(strings.TrimSuffix(upper, "L")) && strings.HasSuffix(upper, "L")
	default:
		return false
	}
}

// endsAtSunday reports whether a day-of-week range starting at Monday to
// Saturday ends at the name `sun`: then it runs on to Sunday as 7, so `fri-sun`
// is Friday, Saturday and Sunday. `sun-sun` stays Sunday, and a numeric end of 0
// is not accepted: `5-0` is an error, like any other range that goes back.
//
// The text goes to the library as the owner wrote it. The library reads the name
// as 0 and takes `fri-sun` as a range that wraps round the week, which selects
// the same days; its step rule for a wrapped range is looser than the one used
// here, so nothing the check accepts is refused by the library.
func endsAtSunday(spec fieldSpec, low int, end string) bool {
	return spec.name == FieldDow && strings.EqualFold(end, "sun") && low >= 1 && low <= 6
}

// checkRange returns the bounds a step would walk: the whole field for `*`, the
// range for `a-b`, and `a` to the field's end for a lone value (`a/n`).
func checkRange(spec fieldSpec, text, part string) (int, int, *Error) {
	if text == "*" {
		return spec.min, spec.max, nil
	}

	pieces := strings.Split(text, "-")

	if len(pieces) > 2 || strings.Contains(text, "*") {
		return 0, 0, newError(spec.name, part, CodeSyntax)
	}

	low, err := checkValue(spec, pieces[0], part)
	if err != nil {
		return 0, 0, err
	}

	if len(pieces) == 1 {
		return low, spec.max, nil
	}

	high, err := checkValue(spec, pieces[1], part)
	if err != nil {
		return 0, 0, err
	}

	if endsAtSunday(spec, low, pieces[1]) {
		high = spec.max
	}

	if low > high {
		return 0, 0, newError(spec.name, part, CodeOrder)
	}

	return low, high, nil
}

// checkValue reads one number or name. part is the whole element, reported when
// the value is empty and so has no text of its own.
func checkValue(spec fieldSpec, token, part string) (int, *Error) {
	switch {
	case token == "":
		return 0, newError(spec.name, part, CodeSyntax)
	case isDigits(token):
		if len(token) > maxValueDigits {
			return 0, newError(spec.name, token, CodeRange).withBounds(spec.min, spec.max)
		}

		value, _ := strconv.Atoi(token)

		if value < spec.min || value > spec.max {
			return 0, newError(spec.name, token, CodeRange).withBounds(spec.min, spec.max)
		}

		return value, nil
	case isLetters(token):
		value, ok := spec.names[strings.ToLower(token)]

		if !ok {
			return 0, newError(spec.name, token, CodeUnknown)
		}

		return value, nil
	default:
		return 0, newError(spec.name, token, CodeSyntax)
	}
}

// checkStep mirrors the library's step rule, so that nothing the library would
// refuse reaches it: a step is at least 1 and, above 1, smaller than the number
// of values it walks.
func checkStep(spec fieldSpec, text, part string, low, high int) *Error {
	if !isDigits(text) {
		return newError(spec.name, part, CodeSyntax)
	}

	size := high - low + 1
	allowed := max(size-1, 1)

	if len(text) > maxValueDigits {
		return newError(spec.name, part, CodeStep).withBounds(1, allowed)
	}

	step, _ := strconv.Atoi(text)

	if step == 0 || (step > 1 && step >= size) {
		return newError(spec.name, part, CodeStep).withBounds(1, allowed)
	}

	return nil
}

func isDigits(text string) bool {
	for _, char := range text {
		if char < '0' || char > '9' {
			return false
		}
	}

	return text != ""
}

func isLetters(text string) bool {
	for _, char := range text {
		if (char < 'a' || char > 'z') && (char < 'A' || char > 'Z') {
			return false
		}
	}

	return text != ""
}
