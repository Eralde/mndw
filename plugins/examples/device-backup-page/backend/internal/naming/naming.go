// Package naming makes and reads the names of backup files, in the firmware's
// format: <hw_id>_<sandbox>_<release>_<mode>_backup_<time>.
package naming

import (
	"regexp"
	"strings"
	"time"
)

const (
	// Unknown stands for a field the router did not give.
	Unknown = "unknown"

	maxFieldLength = 64
	timeLayout     = "2006-01-02T15-04-05.000Z"

	// UnconfirmedSuffix ends the name of a copy the router did not confirm. The
	// mark is in the name, not only in the index, so a rebuilt index knows it.
	UnconfirmedSuffix = ".unconfirmed"
)

// Fields are the router facts in the name.
type Fields struct {
	HWID    string
	Sandbox string
	Release string
	Mode    string
}

// Parsed is a name taken apart.
type Parsed struct {
	Fields Fields
	Time   time.Time
	// Unconfirmed: the name ends in UnconfirmedSuffix.
	Unconfirmed bool
}

// pattern accepts what Build makes; underscore is the separator, so a field
// never holds one.
var pattern = regexp.MustCompile(
	`^([A-Za-z0-9.-]+)_([A-Za-z0-9.-]+)_([A-Za-z0-9.-]+)_([A-Za-z0-9.-]+)_backup_(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)(\.unconfirmed)?$`,
)

// Build makes the name of a backup started at the given time.
func Build(fields Fields, at time.Time) string {
	return strings.Join([]string{
		Clean(fields.HWID), Clean(fields.Sandbox), Clean(fields.Release), Clean(fields.Mode),
		"backup", at.UTC().Format(timeLayout),
	}, "_")
}

// Unconfirmed is the name of a backup the router did not confirm.
func Unconfirmed(name string) string {
	return name + UnconfirmedSuffix
}

// Clean reduces a field to letters, digits, dot and dash, at most 64 of them.
// An empty result is Unknown.
func Clean(field string) string {
	var out strings.Builder

	for _, character := range field {
		if out.Len() == maxFieldLength {
			break
		}

		if character >= 'a' && character <= 'z' || character >= 'A' && character <= 'Z' ||
			character >= '0' && character <= '9' || character == '.' || character == '-' {
			out.WriteRune(character)
		}
	}

	if out.Len() == 0 {
		return Unknown
	}

	return out.String()
}

// Parse takes a name apart; false when it is not in the firmware's format.
func Parse(name string) (Parsed, bool) {
	match := pattern.FindStringSubmatch(name)

	if match == nil {
		return Parsed{}, false
	}

	at, err := time.Parse(timeLayout, match[5])

	if err != nil {
		return Parsed{}, false
	}

	return Parsed{
		Fields: Fields{HWID: match[1], Sandbox: match[2], Release: match[3], Mode: match[4]}, Time: at,
		Unconfirmed: match[6] != "",
	}, true
}
