package backend

import (
	"reflect"
	"testing"
)

// The shared rule has its own table in internal/redact; this checks only what stderr adds to it.
func TestRedactStderrLines(t *testing.T) {
	got := redactStderrLines([]string{"Authorization: Bearer abc123", "a\x00b"})

	if want := []string{"Authorization: [redacted]", "a[redacted]b"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("redactStderrLines = %q, want %q", got, want)
	}
}

func TestRedactStderrStopsAtLineEnd(t *testing.T) {
	got := redactStderr([]byte("Cookie: a=b; c=d\nexit status 1\n"))

	if want := "Cookie: [redacted]\nexit status 1\n"; got != want {
		t.Fatalf("redactStderr = %q, want %q", got, want)
	}
}
