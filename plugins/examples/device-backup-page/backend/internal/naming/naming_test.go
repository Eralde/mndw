package naming

import (
	"strings"
	"testing"
	"time"
)

const firmwareName = "KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-12T20-23-06.813Z"

var firmwareTime = time.Date(2026, time.December, 12, 20, 23, 6, 813_000_000, time.UTC)

var firmwareFields = Fields{HWID: "KN-3811", Sandbox: "nightly", Release: "6.00.A.0.0-0", Mode: "router"}

func TestBuildMakesTheFirmwaresName(t *testing.T) {
	// The time zone of the input must not matter: the name is UTC.
	local := firmwareTime.In(time.FixedZone("CET", 3600))

	if got := Build(firmwareFields, local); got != firmwareName {
		t.Fatalf("got %s", got)
	}
}

func TestCleanKeepsTheSeparatorFree(t *testing.T) {
	tests := []struct{ in, want string }{
		{"KN-3811", "KN-3811"},
		{"a_b c/d:e", "abcde"},
		{"", Unknown},
		{"___", Unknown},
		{"../..", "...."},
		{strings.Repeat("x", 100), strings.Repeat("x", 64)},
	}

	for _, test := range tests {
		if got := Clean(test.in); got != test.want {
			t.Errorf("Clean(%q) = %q, want %q", test.in, got, test.want)
		}
	}
}

func TestBuildNamesAMissingFieldUnknown(t *testing.T) {
	name := Build(Fields{HWID: "KN-1", Release: "5.1"}, firmwareTime)

	if want := "KN-1_unknown_5.1_unknown_backup_2026-12-12T20-23-06.813Z"; name != want {
		t.Fatalf("got %s, want %s", name, want)
	}

	if _, ok := Parse(name); !ok {
		t.Fatal("a name with unknown fields must still be found by the index rebuild")
	}
}

func TestParseTakesTheFirmwaresNameApartAndRejectsTheRest(t *testing.T) {
	parsed, ok := Parse(firmwareName)

	if !ok || parsed.Fields != firmwareFields || !parsed.Time.Equal(firmwareTime) {
		t.Fatalf("got %+v, %v", parsed, ok)
	}

	for _, name := range []string{
		"", "backup", firmwareName + ".bak", firmwareName + ".unconfirmed.unconfirmed", firmwareName + ".Unconfirmed", "x" + firmwareName[1:] + "_",
		"KN-3811_nightly_6.00_router_backup_2026-12-12T20:23:06.813Z",
		"KN-3811_nightly_router_backup_2026-12-12T20-23-06.813Z",
		"mndw-incoming-abcdefghij12",
		"KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-13-45T20-23-06.813Z",
	} {
		if _, ok := Parse(name); ok {
			t.Errorf("%q must not parse", name)
		}
	}
}

func TestTheUnconfirmedMarkIsPartOfTheNameAndSurvivesParsing(t *testing.T) {
	name := Unconfirmed(firmwareName)

	if name != firmwareName+".unconfirmed" {
		t.Fatalf("got %s", name)
	}

	marked, ok := Parse(name)
	plain, _ := Parse(firmwareName)

	if !ok || !marked.Unconfirmed || plain.Unconfirmed || marked.Fields != plain.Fields || !marked.Time.Equal(plain.Time) {
		t.Fatalf("got %+v, %v and %+v", marked, ok, plain)
	}
}
