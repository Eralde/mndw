package ttyd

import (
	"strings"
	"sync"
)

const (
	stderrTailLines = 20
	stderrTailBytes = 4096
)

type tailBuffer struct {
	mu       sync.Mutex
	content  string
	maxLines int
	maxBytes int
}

func newTailBuffer(maxLines, maxBytes int) *tailBuffer {
	return &tailBuffer{maxLines: maxLines, maxBytes: maxBytes}
}

func (tail *tailBuffer) Write(data []byte) (int, error) {
	written := len(data)

	if written == 0 {
		return 0, nil
	}

	tail.mu.Lock()

	defer tail.mu.Unlock()

	if tail.maxBytes <= 0 || tail.maxLines <= 0 {
		tail.content = ""

		return written, nil
	}

	tail.content += string(data)

	if len(tail.content) > tail.maxBytes {
		tail.content = tail.content[len(tail.content)-tail.maxBytes:]
	}

	trailingNewline := strings.HasSuffix(tail.content, "\n")
	lines := strings.Split(tail.content, "\n")

	if trailingNewline {
		lines = lines[:len(lines)-1]
	}

	if len(lines) > tail.maxLines {
		lines = lines[len(lines)-tail.maxLines:]
		tail.content = strings.Join(lines, "\n")

		if trailingNewline {
			tail.content += "\n"
		}
	}

	return written, nil
}

func (tail *tailBuffer) String() string {
	tail.mu.Lock()

	defer tail.mu.Unlock()

	return strings.TrimRight(tail.content, "\n")
}
