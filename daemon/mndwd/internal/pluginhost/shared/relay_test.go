package shared

import (
	"strings"
	"sync"
	"testing"

	"mndwd/internal/pluginhost/control"
)

// collector records the log messages a relay sends.
type collector struct {
	mu    sync.Mutex
	lines []control.Log
}

func (c *collector) send(message control.Log) error {
	c.mu.Lock()

	defer c.mu.Unlock()

	c.lines = append(c.lines, message)

	return nil
}

func (c *collector) text() []string {
	c.mu.Lock()

	defer c.mu.Unlock()

	out := make([]string, 0, len(c.lines))

	for _, line := range c.lines {
		out = append(out, line.Line)
	}

	return out
}

func TestLongLineIsSplit(t *testing.T) {
	sink := &collector{}
	lines := newRelay("alpha", sink.send)

	long := strings.Repeat("x", control.MaxLogLineBytes*2+5)

	if _, err := lines.Write([]byte(long + "\nnext\n")); err != nil {
		t.Fatalf("write: %v", err)
	}

	got := sink.text()

	if len(got) != 4 {
		t.Fatalf("got %d lines, want 4 (two full pieces, a rest, the next line)", len(got))
	}

	if len(got[0]) != control.MaxLogLineBytes || len(got[1]) != control.MaxLogLineBytes || got[2] != "xxxxx" {
		t.Fatalf("piece lengths are %d, %d, %q", len(got[0]), len(got[1]), got[2])
	}

	if got[3] != "next" {
		t.Fatalf("the line after the long one is %q, want %q", got[3], "next")
	}

	if strings.Join(got[:3], "") != long {
		t.Fatal("the pieces do not add up to the written line")
	}
}

func TestLineOfExactlyTheLimitIsOnePiece(t *testing.T) {
	sink := &collector{}
	lines := newRelay("alpha", sink.send)

	exact := strings.Repeat("y", control.MaxLogLineBytes)

	// The newline comes in a second write: the relay must not cut at the limit
	// and then send an empty line for the newline.
	_, _ = lines.Write([]byte(exact))
	_, _ = lines.Write([]byte("\n"))

	got := sink.text()

	if len(got) != 1 || got[0] != exact {
		t.Fatalf("got %d lines, want the one line of %d bytes", len(got), len(exact))
	}
}

func TestLinesAreSplitAcrossWrites(t *testing.T) {
	sink := &collector{}
	lines := newRelay("alpha", sink.send)

	for _, chunk := range []string{"one", " two\nthr", "ee\n\nfour\n"} {
		_, _ = lines.Write([]byte(chunk))
	}

	got := strings.Join(sink.text(), "|")

	if got != "one two|three||four" {
		t.Fatalf("lines are %q, want %q", got, "one two|three||four")
	}
}

func TestPartialLineIsFlushedAtClose(t *testing.T) {
	sink := &collector{}
	lines := newRelay("alpha", sink.send)

	_, _ = lines.Write([]byte("whole\npartial"))

	if got := sink.text(); len(got) != 1 || got[0] != "whole" {
		t.Fatalf("before close: %q, want only the whole line", got)
	}

	lines.Close()

	got := sink.text()

	if len(got) != 2 || got[1] != "partial" {
		t.Fatalf("after close: %q, want the partial line last", got)
	}

	lines.Close()

	if len(sink.text()) != 2 {
		t.Fatal("a second close sent another line")
	}

	if _, err := lines.Write([]byte("late\n")); err == nil {
		t.Fatal("a write after close succeeded")
	}

	if len(sink.text()) != 2 {
		t.Fatal("a write after close sent a line")
	}
}

func TestHostAndGuestLinesAreNotGlued(t *testing.T) {
	sink := &collector{}
	host := newRelay("alpha", sink.send)
	guest := newRelay("alpha", sink.send)

	_, _ = guest.Write([]byte("guest starts a li"))
	_, _ = host.Write([]byte("host line\n"))
	_, _ = guest.Write([]byte("ne here\n"))

	got := strings.Join(sink.text(), "|")

	if got != "host line|guest starts a line here" {
		t.Fatalf("lines are %q", got)
	}
}

func TestRelayTagsEveryLineWithItsPlugin(t *testing.T) {
	sink := &collector{}
	lines := newRelay("beta", sink.send)

	_, _ = lines.Write([]byte("a\nb\n"))

	if len(sink.lines) != 2 {
		t.Fatalf("got %d lines, want 2", len(sink.lines))
	}

	for _, message := range sink.lines {
		if message.Plugin != "beta" {
			t.Fatalf("line %q is tagged %q", message.Line, message.Plugin)
		}
	}
}
