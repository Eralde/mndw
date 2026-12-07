package rcisock

import (
	"bytes"
	"errors"
	"io"
	"reflect"
	"testing"
)

func FuzzReaderNext(f *testing.F) {
	f.Add([]byte(`{"id":7,"op":"targets"}` + "\n"))
	f.Add([]byte(`{"id":1}` + "\n" + `{"id":2}` + "\n"))
	f.Add([]byte(`{"status":0}` + "\n"))
	f.Add([]byte(`{"id":123456789}`))
	f.Add([]byte(`{"id":`))
	f.Add([]byte{})

	f.Fuzz(func(t *testing.T, data []byte) {
		frame, err := NewReader[RequestFrame](bytes.NewReader(data), defaultMaxFrameBytes).Next()
		if err != nil {
			if !errors.Is(err, io.EOF) && !errors.Is(err, ErrMalformedFrame) {
				t.Fatalf("Reader.Next() error = %v, want EOF or ErrMalformedFrame", err)
			}

			return
		}

		var encoded bytes.Buffer

		if err := WriteFrame(&encoded, frame); err != nil {
			t.Fatalf("WriteFrame(parsed frame): %v", err)
		}

		roundTripped, err := NewReader[RequestFrame](&encoded, defaultMaxFrameBytes).Next()
		if err != nil {
			t.Fatalf("Reader.Next(round-trip frame): %v", err)
		}

		if !reflect.DeepEqual(roundTripped, frame) {
			t.Fatalf("Reader.Next round trip = %+v, want %+v", roundTripped, frame)
		}
	})
}
