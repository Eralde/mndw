package core

import (
	"bufio"
	"io"
	"strings"
	"testing"
)

type readCountingReader struct {
	reader io.Reader
	reads  int
}

func (reader *readCountingReader) Read(value []byte) (int, error) {
	reader.reads++

	return reader.reader.Read(value)
}

func TestReadLinesUsesFewReads(t *testing.T) {
	const lineCount = 10_000
	counting := &readCountingReader{reader: strings.NewReader(strings.Repeat("line\n", lineCount))}
	buffered := bufio.NewReader(counting)

	for index := 0; index < lineCount; index++ {
		line, complete, err := readCompleteLine(buffered, nil)
		if err != nil {
			t.Fatalf("read line %d: %v", index, err)
		}

		if !complete || string(line) != "line" {
			t.Fatalf("line %d = %q, complete %t", index, line, complete)
		}
	}

	if counting.reads >= 100 {
		t.Fatalf("reading %d lines used %d underlying reads, want fewer than 100", lineCount, counting.reads)
	}
}
