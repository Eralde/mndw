package frame

import (
	"bytes"
	"testing"
)

func FuzzDecodeFrame(f *testing.F) {
	fixtures, err := readProtocolFixtures()
	if err != nil {
		f.Fatal(err)
	}

	for _, fixture := range fixtures {
		for _, frame := range fixture.Frames {
			f.Add(frame.wire)
		}
	}

	f.Add([]byte{})
	f.Add([]byte{0, 0, 0, 0})

	f.Fuzz(func(t *testing.T, input []byte) {
		reader := bytes.NewReader(input)
		decoded, err := DecodeFrame(reader)
		if err != nil {
			return
		}

		encoded, err := EncodeFrame(decoded)
		if err != nil {
			t.Fatalf("EncodeFrame rejected a decoded frame: %v", err)
		}

		if _, err := DecodeFrame(bytes.NewReader(encoded)); err != nil {
			t.Fatalf("encoded frame cannot be decoded: %v", err)
		}
	})
}
