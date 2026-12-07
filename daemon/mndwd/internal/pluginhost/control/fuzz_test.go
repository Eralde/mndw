package control

import (
	"bytes"
	"testing"
)

func FuzzReceive(f *testing.F) {
	seeds := []Message{
		Hello{Version: Version},
		Load{Plugin: "p", Args: []string{"a"}, Env: map[string]string{"PATH": "/bin"}},
		Loaded{Plugin: "p", Pid: 7},
		Loaded{Plugin: "p", Reason: "no room"},
		Unload{Plugin: "p"},
		Kill{Plugin: "p"},
		Exited{Plugin: "p", Code: -1, Signal: "killed"},
		Log{Plugin: "p", Line: "line"},
	}

	for _, seed := range seeds {
		var stream bytes.Buffer

		if err := NewConn(&stream).Send(seed); err != nil {
			f.Fatal(err)
		}

		f.Add(stream.Bytes())
	}

	f.Add([]byte{})
	f.Add([]byte{0, 0, 0, 0})

	f.Fuzz(func(t *testing.T, input []byte) {
		decoded, err := NewConn(bytes.NewBuffer(input)).Receive()
		if err != nil {
			return
		}

		// What the decoder accepts the encoder must write back, and the second
		// pass must be stable: a nil list and an empty one are the same message.
		var first bytes.Buffer

		if err := NewConn(&first).Send(decoded); err != nil {
			t.Fatalf("Send rejected a decoded message %#v: %v", decoded, err)
		}

		again, err := NewConn(bytes.NewBuffer(first.Bytes())).Receive()
		if err != nil {
			t.Fatalf("encoded message cannot be decoded: %v", err)
		}

		var second bytes.Buffer

		if err := NewConn(&second).Send(again); err != nil {
			t.Fatal(err)
		}

		if !bytes.Equal(first.Bytes(), second.Bytes()) {
			t.Fatalf("round trip is not stable\nfirst:  %q\nsecond: %q", first.Bytes(), second.Bytes())
		}
	})
}
