package backend

import (
	"bufio"
	"bytes"
	"slices"
	"strings"
	"sync"
)

type StderrRing struct {
	mu       sync.Mutex
	maxBytes int
	maxLines int
	data     []byte
	// inLine is set while the start of the line now being written was cut away: the rest of that line must go too.
	inLine bool
}

func NewStderrRing(maxBytes, maxLines int) *StderrRing {
	return &StderrRing{maxBytes: maxBytes, maxLines: maxLines}
}

func (r *StderrRing) Write(data []byte) (int, error) {
	r.mu.Lock()

	defer r.mu.Unlock()

	r.data = append(r.data, data...)

	if r.maxBytes > 0 && len(r.data) > r.maxBytes {
		cut := len(r.data) - r.maxBytes
		r.inLine = r.data[cut-1] != '\n'
		r.data = r.data[cut:]
	}

	// A line that lost its start can lose its name too: `Authorization: Bearer <token>` cut after the colon leaves
	// a token that redaction cannot recognize. So only whole lines are kept.
	if r.inLine {
		if index := bytes.IndexByte(r.data, '\n'); index >= 0 {
			r.data = r.data[index+1:]
			r.inLine = false
		} else {
			r.data = r.data[:0]
		}
	}

	if r.maxLines > 0 {
		for bytes.Count(r.data, []byte{'\n'}) > r.maxLines {
			if index := bytes.IndexByte(r.data, '\n'); index >= 0 {
				r.data = r.data[index+1:]
			} else {
				break
			}
		}
	}

	return len(data), nil
}

func (r *StderrRing) Bytes() []byte {
	r.mu.Lock()

	defer r.mu.Unlock()

	return slices.Clone(r.data)
}

func (r *StderrRing) Lines() []string {
	r.mu.Lock()

	defer r.mu.Unlock()

	scanner := bufio.NewScanner(bytes.NewReader(r.data))
	lines := make([]string, 0)

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())

		if line != "" {
			lines = append(lines, line)
		}
	}

	return lines
}
