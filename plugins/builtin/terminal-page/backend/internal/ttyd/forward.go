package ttyd

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	// forwardBudget lines in forwardWindow keep ttyd's share of the daemon's per-plugin stderr ring (4 KB, 64 lines)
	// at about a quarter, so the backend's own lines are never pushed out, even while ttyd fails in a loop.
	forwardBudget  = 8
	forwardWindow  = 10 * time.Minute
	forwardMaxLine = 120
	// maxPendingLine bounds a partial line that never gets its newline.
	maxPendingLine = 4096
)

// libwebsockets starts its log lines with "[YYYY/MM/DD hh:mm:ss:ffff] ". The daemon's ring has no use for it.
var lwsTimestamp = regexp.MustCompile(`^\[\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2}:\d+\]\s*`)

// Forwarder relays ttyd's output lines to the backend's stderr within a budget. One Forwarder serves every console, so
// they share the budget. A line over the budget is counted, and one "N lines not shown" line precedes the next line
// that is let through; that summary spends a slot of its own.
type Forwarder struct {
	mu      sync.Mutex
	out     io.Writer
	now     func() time.Time
	sent    []time.Time
	dropped int
}

// NewForwarder returns a Forwarder that writes to out and reads time from now.
func NewForwarder(out io.Writer, now func() time.Time) *Forwarder {
	return &Forwarder{out: out, now: now}
}

// Forward offers one ttyd output line, without its newline.
func (forwarder *Forwarder) Forward(line string) {
	line = cleanLine(line)

	if line == "" {
		return
	}

	forwarder.mu.Lock()

	defer forwarder.mu.Unlock()

	now := forwarder.now()
	kept := forwarder.sent[:0]

	for _, at := range forwarder.sent {
		if now.Sub(at) < forwardWindow {
			kept = append(kept, at)
		}
	}

	forwarder.sent = kept

	// A line that follows dropped ones carries the summary, which spends a slot like any line, so the ring never
	// holds more than forwardBudget ttyd lines in a window.
	need := 1

	if forwarder.dropped > 0 {
		need = 2
	}

	if len(forwarder.sent)+need > forwardBudget {
		forwarder.dropped++

		return
	}

	var text strings.Builder

	if forwarder.dropped > 0 {
		forwarder.sent = append(forwarder.sent, now)

		_, _ = fmt.Fprintf(&text, "ttyd: %d lines not shown\n", forwarder.dropped)

		forwarder.dropped = 0
	}

	forwarder.sent = append(forwarder.sent, now)

	text.WriteString("ttyd: ")
	text.WriteString(line)
	text.WriteByte('\n')

	// One write, so the summary and its line stay together.
	_, _ = io.WriteString(forwarder.out, text.String())
}

func cleanLine(line string) string {
	line = strings.TrimSpace(lwsTimestamp.ReplaceAllString(strings.TrimSpace(line), ""))

	if len(line) <= forwardMaxLine {
		return line
	}

	cut := forwardMaxLine

	// Back off at most to the start of a rune; a longer run of continuation bytes is not UTF-8 and is cut as is.
	for cut > forwardMaxLine-(utf8.UTFMax-1) && !utf8.RuneStart(line[cut]) {
		cut--
	}

	return strings.TrimSpace(line[:cut])
}

// stderrWriter writes to whatever os.Stderr is at the time of the call.
type stderrWriter struct{}

func (stderrWriter) Write(data []byte) (int, error) { return os.Stderr.Write(data) }

// lineWriter splits a byte stream into lines and hands each complete line to emit.
type lineWriter struct {
	mu      sync.Mutex
	pending []byte
	emit    func(string)
}

func (writer *lineWriter) Write(data []byte) (int, error) {
	writer.mu.Lock()

	defer writer.mu.Unlock()

	writer.pending = append(writer.pending, data...)

	for {
		index := bytes.IndexByte(writer.pending, '\n')

		if index < 0 {
			break
		}

		writer.emit(string(writer.pending[:index]))

		writer.pending = writer.pending[index+1:]
	}

	if len(writer.pending) > maxPendingLine {
		writer.emit(string(writer.pending))

		writer.pending = nil
	}

	return len(data), nil
}

// flush emits an unterminated last line.
func (writer *lineWriter) flush() {
	writer.mu.Lock()

	defer writer.mu.Unlock()

	if len(writer.pending) > 0 {
		writer.emit(string(writer.pending))

		writer.pending = nil
	}
}

// outputStream is one of ttyd's output pipes. Every byte goes to the tail buffer, which is shown when a start fails,
// and each complete line is also offered to the forwarder. Stdout and stderr each get their own stream because
// os/exec copies them in separate goroutines.
type outputStream struct {
	tail  *tailBuffer
	lines *lineWriter
}

func newOutputStream(tail *tailBuffer, forwarder *Forwarder) *outputStream {
	stream := &outputStream{tail: tail}

	if forwarder != nil {
		stream.lines = &lineWriter{emit: forwarder.Forward}
	}

	return stream
}

func (stream *outputStream) Write(data []byte) (int, error) {
	_, _ = stream.tail.Write(data)

	if stream.lines != nil {
		_, _ = stream.lines.Write(data)
	}

	return len(data), nil
}

func (stream *outputStream) flush() {
	if stream.lines != nil {
		stream.lines.flush()
	}
}
