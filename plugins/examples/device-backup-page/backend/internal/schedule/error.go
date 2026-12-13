package schedule

import "fmt"

// Error codes of a rejected schedule. The page turns them into sentences, so
// they are part of the wire contract of the preview route.
const (
	CodeFieldCount = "field-count" // not five fields; Found holds the count
	CodeTooLong    = "too-long"    // longer than MaxLength
	CodeSyntax     = "syntax"      // the token does not fit the dialect
	CodeUnknown    = "unknown-name"
	CodeRange      = "out-of-range" // Min and Max hold the field's bounds
	CodeOrder      = "range-order"  // a range whose start is after its end
	CodeStep       = "bad-step"     // Min and Max hold the steps this range allows
	CodeSupported  = "unsupported"  // ?, L, W, #, @macros, TZ=, CRON_TZ=
	CodeOneMinute  = "one-minute"   // the minute field is not a single value
	CodeNeverRuns  = "never-runs"   // no run within MaxSearchYears
	CodeInvalid    = "invalid"      // the library refused what the token check let through
)

// Field names, as used in Error.Field and as keys of the preview's fields.
const (
	FieldMinute = "minute"
	FieldHour   = "hour"
	FieldDom    = "dom"
	FieldMonth  = "month"
	FieldDow    = "dow"
)

// Error says what is wrong with a schedule and where, with data instead of
// English text so that the page can word it in its own language.
type Error struct {
	Field string `json:"field,omitempty"`
	Token string `json:"token,omitempty"`
	Code  string `json:"code"`
	Min   *int   `json:"min,omitempty"`
	Max   *int   `json:"max,omitempty"`
	Found *int   `json:"found,omitempty"`
}

func (e *Error) Error() string {
	text := "schedule: " + e.Code

	if e.Field != "" {
		text += " in " + e.Field
	}

	if e.Token != "" {
		text += fmt.Sprintf(" (%q)", e.Token)
	}

	return text
}

func newError(field, token, code string) *Error {
	return &Error{Field: field, Token: token, Code: code}
}

func (e *Error) withBounds(min, max int) *Error {
	e.Min, e.Max = &min, &max

	return e
}
