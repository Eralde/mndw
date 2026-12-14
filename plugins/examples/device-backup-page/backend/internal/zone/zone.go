// Package zone turns the router's POSIX time zone rule into a *time.Location
// without a zone database: the standard library already reads such rules (they
// are the footer of every TZif file), so the rule is wrapped in a TZif file
// that has no transitions and loaded through time.LoadLocationFromTZData.
package zone

import (
	"encoding/binary"
	"errors"
	"strings"
	"time"
)

const maxRuleLength = 128

// ErrUnreadableRule means the rule is missing or Go cannot read it.
var ErrUnreadableRule = errors.New("zone: unreadable POSIX rule")

// Zone is the router's time zone as the plugin uses it.
type Zone struct {
	// Name is shown next to the run times: the router's locality, else the rule.
	Name string
	// Location is never nil.
	Location *time.Location
	// Known is false when the rule was missing or unreadable and Location is UTC.
	Known bool
}

// Resolve builds the zone from the `tz[0].locality` and `tz[0].rule` fields of
// `show clock date`. A missing or unreadable rule gives UTC with Known false.
func Resolve(locality, rule string) Zone {
	name := displayName(locality, rule)

	location, err := FromRule(name, rule)
	if err != nil {
		return Zone{Name: "UTC", Location: time.UTC}
	}

	return Zone{Name: name, Location: location, Known: true}
}

// FromRule loads a POSIX rule such as `CET-1CEST,M3.5.0,M10.5.0/3`. The
// location is named name.
func FromRule(name, rule string) (*time.Location, error) {
	if !plausibleRule(rule) {
		return nil, ErrUnreadableRule
	}

	location, err := time.LoadLocationFromTZData(name, buildTZif(rule))
	if err != nil {
		return nil, ErrUnreadableRule
	}

	// Go does not fail on a rule it cannot read: it keeps the file's single zone
	// type, UTC with an empty abbreviation. A readable rule always names its
	// zones, and Go's reading depends on the rule text only, not on the instant,
	// so one look decides.
	if abbreviation, _ := time.Date(2026, time.January, 15, 12, 0, 0, 0, location).Zone(); abbreviation == "" {
		return nil, ErrUnreadableRule
	}

	return location, nil
}

func displayName(locality, rule string) string {
	locality = strings.TrimSpace(locality)

	if locality != "" && len(locality) <= 64 && printable(locality) {
		return locality
	}

	return rule
}

func printable(text string) bool {
	for _, char := range text {
		if char < 0x20 || char > 0x7e {
			return false
		}
	}

	return true
}

// plausibleRule keeps the footer of the TZif file on one line of the characters
// a POSIX rule uses.
func plausibleRule(rule string) bool {
	if rule == "" || len(rule) > maxRuleLength {
		return false
	}

	for _, char := range rule {
		switch {
		case char >= 'a' && char <= 'z', char >= 'A' && char <= 'Z', char >= '0' && char <= '9':
		case strings.ContainsRune("<>+-:,./", char):
		default:
			return false
		}
	}

	return true
}

// buildTZif writes a TZif version 2 file (RFC 8536) with one zone type (UTC,
// empty abbreviation), no transitions and the rule as the footer. The 32-bit
// and the 64-bit blocks are the same because neither holds a 32/64-bit field.
func buildTZif(rule string) []byte {
	block := func() []byte {
		header := make([]byte, 0, 44)
		header = append(header, "TZif2"...)
		header = append(header, make([]byte, 15)...)

		// UTC/local indicators, standard/wall indicators, leap seconds,
		// transitions, zone types, abbreviation characters.
		for _, count := range []uint32{0, 0, 0, 0, 1, 1} {
			header = binary.BigEndian.AppendUint32(header, count)
		}

		// One zone type: offset 0, not DST, abbreviation at index 0; then the
		// abbreviation table, a single NUL.
		return append(header, 0, 0, 0, 0, 0, 0, 0)
	}

	data := append(block(), block()...)
	data = append(data, '\n')
	data = append(data, rule...)

	return append(data, '\n')
}
