package ttyd

import (
	"strings"
	"testing"
)

func TestTailBufferKeepsLastLines(t *testing.T) {
	tail := newTailBuffer(3, 4096)
	_, _ = tail.Write([]byte("a\nb\n"))
	_, _ = tail.Write([]byte("c\nd"))
	_, _ = tail.Write([]byte("\ne\n"))

	if got := tail.String(); got != "c\nd\ne" {
		t.Fatalf("tail = %q, want %q", got, "c\nd\ne")
	}
}

func TestTailBufferCapsBytes(t *testing.T) {
	tail := newTailBuffer(20, 16)
	input := strings.Repeat("0123456789", 10)
	_, _ = tail.Write([]byte(input))

	got := tail.String()

	if len(got) > 16 || got != input[84:] {
		t.Fatalf("tail = %q (len %d), want last 16 bytes %q", got, len(got), input[84:])
	}
}
