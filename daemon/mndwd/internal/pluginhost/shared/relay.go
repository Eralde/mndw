package shared

import (
	"bytes"
	"io"
	"sync"

	"mndwd/internal/pluginhost/control"
)

// relay turns what one source writes into control.Log messages: one per line,
// split at every newline and at control.MaxLogLineBytes. A tenant has two,
// one for its host's own lines and one for its guest's output, so a partial
// line of one source is never glued to a line of the other.
//
// A write sends from the goroutine that made it, under the relay's own lock,
// so the lines of one source keep their order and a stuck connection holds
// only the writers of that source, besides the connection's own write lock.
type relay struct {
	plugin string
	send   func(control.Log) error

	mu      sync.Mutex
	partial []byte
	closed  bool
}

func newRelay(plugin string, send func(control.Log) error) *relay {
	return &relay{plugin: plugin, send: send}
}

// Write never fails because of the connection: a log line is not worth ending
// a tenant over, and a broken connection ends the tenants by itself. It fails
// only after Close.
func (r *relay) Write(p []byte) (int, error) {
	r.mu.Lock()

	defer r.mu.Unlock()

	if r.closed {
		return 0, io.ErrClosedPipe
	}

	r.partial = append(r.partial, p...)

	rest := r.partial

	for {
		end := bytes.IndexByte(rest, '\n')

		if end < 0 {
			// A line of exactly the limit waits for its newline.
			for len(rest) > control.MaxLogLineBytes {
				r.emit(rest[:control.MaxLogLineBytes])

				rest = rest[control.MaxLogLineBytes:]
			}

			break
		}

		line := rest[:end]
		rest = rest[end+1:]

		for len(line) > control.MaxLogLineBytes {
			r.emit(line[:control.MaxLogLineBytes])

			line = line[control.MaxLogLineBytes:]
		}

		r.emit(line)
	}

	r.partial = append(r.partial[:0], rest...)

	return len(p), nil
}

// Flush sends a partial line now, as a line of its own.
func (r *relay) Flush() {
	r.mu.Lock()

	defer r.mu.Unlock()

	r.flush()
}

// Close flushes a partial line and refuses further writes.
func (r *relay) Close() {
	r.mu.Lock()

	defer r.mu.Unlock()

	r.flush()

	r.closed = true
}

func (r *relay) flush() {
	if len(r.partial) == 0 {
		return
	}

	r.emit(r.partial)

	r.partial = r.partial[:0]
}

func (r *relay) emit(line []byte) {
	_ = r.send(control.Log{Plugin: r.plugin, Line: string(line)})
}
