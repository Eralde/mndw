package ttyd

import (
	"bytes"
	"strings"
	"testing"
	"time"
)

type fakeNow struct{ current time.Time }

func (clock *fakeNow) now() time.Time { return clock.current }

func newTestForwarder() (*Forwarder, *bytes.Buffer, *fakeNow) {
	var out bytes.Buffer

	clock := &fakeNow{current: time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)}

	return NewForwarder(&out, clock.now), &out, clock
}

func outputLines(out *bytes.Buffer) []string {
	text := strings.TrimSuffix(out.String(), "\n")

	if text == "" {
		return nil
	}

	return strings.Split(text, "\n")
}

func TestForwarderPassesEightLinesPerWindowAndSummarizesTheRest(t *testing.T) {
	forwarder, out, clock := newTestForwarder()

	for index := range 9 {
		forwarder.Forward("line " + string(rune('a'+index)))
	}

	if got := outputLines(out); len(got) != 8 || got[0] != "ttyd: line a" || got[7] != "ttyd: line h" {
		t.Fatalf("lines = %q, want the first 8 only", got)
	}

	clock.current = clock.current.Add(10 * time.Minute)

	forwarder.Forward("line j")

	got := outputLines(out)

	if len(got) != 10 || got[8] != "ttyd: 1 lines not shown" || got[9] != "ttyd: line j" {
		t.Fatalf("lines = %q, want the summary before the new line", got[8:])
	}
}

func TestForwarderSummarySpendsASlotOfItsOwn(t *testing.T) {
	forwarder, out, clock := newTestForwarder()

	forwarder.Forward("first")

	clock.current = clock.current.Add(time.Minute)

	forwarder.Forward("second")

	clock.current = clock.current.Add(8 * time.Minute)

	for range 6 {
		forwarder.Forward("filler")
	}

	forwarder.Forward("over budget")

	// The first line leaves the window: one slot is free, but a line that follows dropped ones needs two (itself and
	// the summary), so it is counted.
	clock.current = clock.current.Add(time.Minute)

	forwarder.Forward("one slot only")

	if got := outputLines(out); len(got) != 8 {
		t.Fatalf("lines = %q, want no new line with a single free slot", got[8:])
	}

	// The second line leaves too: two free slots carry the summary and the line.
	clock.current = clock.current.Add(time.Minute)

	forwarder.Forward("fits")
	forwarder.Forward("over again")

	got := outputLines(out)

	if len(got) != 10 || got[8] != "ttyd: 2 lines not shown" || got[9] != "ttyd: fits" {
		t.Fatalf("lines = %q", got)
	}
}

// timedLines records when each forwarded line (summaries included) was written.
type timedLines struct {
	clock *fakeNow
	times []time.Time
}

func (recorder *timedLines) Write(data []byte) (int, error) {
	for range bytes.Count(data, []byte("\n")) {
		recorder.times = append(recorder.times, recorder.clock.now())
	}

	return len(data), nil
}

func TestForwarderNeverPassesEightLinesInAnyWindowEvenWithSummaries(t *testing.T) {
	clock := &fakeNow{current: time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)}
	recorder := &timedLines{clock: clock}
	forwarder := NewForwarder(recorder, clock.now)

	// A sparse warning every 70 s fills the eight slots; then ttyd fails every 10 s. The slots free up one at a time,
	// so each free slot would carry a summary as well if summaries were free.
	for range 8 {
		forwarder.Forward("warning")

		clock.current = clock.current.Add(70 * time.Second)
	}

	for range 240 {
		forwarder.Forward("failing")

		clock.current = clock.current.Add(10 * time.Second)
	}

	for index, at := range recorder.times {
		inWindow := 0

		for _, other := range recorder.times[:index+1] {
			if at.Sub(other) < forwardWindow {
				inWindow++
			}
		}

		if inWindow > forwardBudget {
			t.Fatalf("%d lines in the 10 minutes up to %s, want at most %d", inWindow, at, forwardBudget)
		}
	}
}

func TestForwarderCleansLines(t *testing.T) {
	tests := []struct {
		name string
		line string
		want string
	}{
		{"timestamp removed", "[2026/12/05 10:00:00:1234] lws: bind failed", "ttyd: lws: bind failed"},
		{"cut to 120 bytes", strings.Repeat("x", 300), "ttyd: " + strings.Repeat("x", 120)},
		{"cut keeps runes whole", "x" + strings.Repeat("я", 100), "ttyd: x" + strings.Repeat("я", 59)},
		{"cut backtracks only a rune's width", strings.Repeat("\x80", 200), "ttyd: " + strings.Repeat("\x80", 117)},
		{"cut after the timestamp", "[2026/12/05 10:00:00:1234] " + strings.Repeat("y", 300), "ttyd: " + strings.Repeat("y", 120)},
		{"carriage return trimmed", "plain\r", "ttyd: plain"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			forwarder, out, _ := newTestForwarder()

			forwarder.Forward(test.line)

			if got := outputLines(out); len(got) != 1 || got[0] != test.want {
				t.Fatalf("lines = %q, want %q", got, test.want)
			}
		})
	}
}

func TestForwarderSkipsBlankLinesWithoutSpendingBudget(t *testing.T) {
	forwarder, out, _ := newTestForwarder()

	for range 20 {
		forwarder.Forward("[2026/12/05 10:00:00:1234] ")
		forwarder.Forward("")
	}

	forwarder.Forward("real")

	if got := outputLines(out); len(got) != 1 || got[0] != "ttyd: real" {
		t.Fatalf("lines = %q", got)
	}
}
