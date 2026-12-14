package schedule

import (
	"encoding/json"
	"strconv"
	"strings"

	cron "github.com/netresearch/go-cron"
)

// FieldValue is one parsed field: every value of the field's range (`*`), or the
// values it selects, ascending. Sunday is 0 in the day of week.
type FieldValue struct {
	Any    bool
	Values []int
}

// MarshalJSON writes "*" or the list, the shape of the preview's fields.
func (v FieldValue) MarshalJSON() ([]byte, error) {
	if v.Any {
		return []byte(`"*"`), nil
	}

	return json.Marshal(v.Values)
}

// Fields are the five parsed fields and how the two day fields combine.
type Fields struct {
	Minute   FieldValue `json:"minute"`
	Hour     FieldValue `json:"hour"`
	Dom      FieldValue `json:"dom"`
	Month    FieldValue `json:"month"`
	Dow      FieldValue `json:"dow"`
	DayMatch string     `json:"dayMatch"`
}

func fieldsOf(spec *cron.SpecSchedule) Fields {
	fields := Fields{
		Minute: valuesOf(spec.Minute, 0, 59),
		Hour:   valuesOf(spec.Hour, 0, 23),
		Dom:    valuesOf(spec.Dom, 1, 31),
		Month:  valuesOf(spec.Month, 1, 12),
		Dow:    valuesOf(spec.Dow, 0, 6),
	}

	fields.DayMatch = dayMatch(spec.Dom&starBit != 0, spec.Dow&starBit != 0, fields.Dom.Any, fields.Dow.Any)

	return fields
}

func valuesOf(mask uint64, low, high int) FieldValue {
	var values []int

	for value := low; value <= high; value++ {
		if mask&(1<<uint(value)) != 0 {
			values = append(values, value)
		}
	}

	return FieldValue{Any: len(values) == high-low+1, Values: values}
}

// dayMatch follows Vixie cron: a day field that starts with * (a step included)
// is unrestricted for the choice between OR and AND, and when either is, both
// must match. Only two restricted fields are ORed.
func dayMatch(domStar, dowStar, domAny, dowAny bool) string {
	switch {
	case !domStar && !dowStar:
		// Two restricted fields are ORed, so one that covers every day makes every
		// day match.
		if domAny || dowAny {
			return DayEvery
		}

		return DayEither
	case domAny && dowAny:
		return DayEvery
	case dowAny:
		return DayDom
	case domAny:
		return DayDow
	default:
		return DayBoth
	}
}

// notesOf flags a day-of-month step that runs to the end of the month (`*/2`,
// `5/10`, `1-31/2`): its count starts again on the 1st. A range that ends sooner
// (`1-15/2`) does not run past its end, so it is left alone.
func notesOf(fields []string) []string {
	for part := range strings.SplitSeq(fields[2], ",") {
		rangeText, stepText, hasStep := strings.Cut(part, "/")

		if !hasStep {
			continue
		}

		step, _ := strconv.Atoi(stepText)
		_, end, isRange := strings.Cut(rangeText, "-")
		last, _ := strconv.Atoi(end)

		if step > 1 && (!isRange || last == fieldSpecs[2].max) {
			return []string{NoteDomStepRestarts}
		}
	}

	return nil
}
