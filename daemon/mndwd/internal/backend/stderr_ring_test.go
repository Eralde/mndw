package backend

import (
	"reflect"
	"testing"
)

func TestStderrRingKeepsOnlyWholeLinesAfterByteTrim(t *testing.T) {
	tests := []struct {
		name     string
		maxBytes int
		writes   []string
		want     []string
	}{
		// Without the rule the ring would start at `Bearer abc123`, which has no name to redact.
		{"credential split by the trim", 21, []string{"Authorization: Bearer abc123\nexit 1\n"}, []string{"exit 1"}},
		{"trim at a line start", 7, []string{"first\nexit 1\n"}, []string{"exit 1"}},
		// The second write fits, so only the state kept from the first write can drop `abc123`.
		{"cut line ends in a later write", 16, []string{"Authorization: Bearer ", "abc123\nok\n"}, []string{"ok"}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			ring := NewStderrRing(test.maxBytes, 0)

			for _, data := range test.writes {
				ring.Write([]byte(data))
			}

			if got := ring.Lines(); !reflect.DeepEqual(got, test.want) {
				t.Fatalf("lines = %q, want %q", got, test.want)
			}
		})
	}
}

func TestStderrRingBoundsBytesAndLines(t *testing.T) {
	ring := NewStderrRing(12, 2)

	ring.Write([]byte("first\nsecond\nthird\n"))

	lines := ring.Lines()

	if len(lines) > 2 {
		t.Fatalf("lines = %#v", lines)
	}

	if len(ring.Bytes()) > 12 {
		t.Fatalf("ring bytes = %d", len(ring.Bytes()))
	}
}

func TestStderrRingKeepsAtMostConfiguredNewlines(t *testing.T) {
	ring := NewStderrRing(0, 2)

	ring.Write([]byte("first\nsecond\nthird\n"))

	if got := ring.Lines(); len(got) != 2 || got[0] != "second" || got[1] != "third" {
		t.Fatalf("lines = %#v", got)
	}
}

func TestStderrRingZeroMaxLinesDoesNotTrim(t *testing.T) {
	ring := NewStderrRing(0, 0)

	ring.Write([]byte("first\nsecond\nthird\n"))

	if got := ring.Lines(); len(got) != 3 {
		t.Fatalf("lines = %#v", got)
	}
}
