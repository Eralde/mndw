package control

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"

	"mndwd/internal/pluginhost/frame"
)

func TestEveryMessageRoundTrips(t *testing.T) {
	messages := []Message{
		Hello{Version: Version},
		Load{
			Plugin: "traceroute",
			Args:   []string{"--flag", "value with spaces"},
			Env: map[string]string{
				"PATH":                    "/opt/bin:/usr/bin",
				"MNDW_PLUGIN_ID":          "traceroute",
				"MNDW_HOST_DECLARATIONS":  `{"capabilities":["exec:traceroute"]}`,
				"MNDW_BACKEND_PROTOCOL":   "1",
				"MNDW_PLUGIN_RUNTIME_DIR": "/tmp/mndw/traceroute",
			},
		},
		Load{Plugin: "empty", Args: []string{}, Env: map[string]string{}},
		Loaded{Plugin: "traceroute", Pid: 4242},
		Loaded{Plugin: "traceroute", Reason: "descriptor budget exhausted"},
		Unload{Plugin: "traceroute"},
		Kill{Plugin: "traceroute"},
		Exited{Plugin: "traceroute", Code: 3},
		Exited{Plugin: "traceroute", Code: -1, Signal: "killed"},
		Log{Plugin: "traceroute", Line: "probe 3: timeout \"quoted\" é"},
		Log{Plugin: "traceroute", Line: ""},
	}

	var stream bytes.Buffer

	conn := NewConn(&stream)

	for _, message := range messages {
		if err := conn.Send(message); err != nil {
			t.Fatalf("Send(%#v): %v", message, err)
		}
	}

	for _, want := range messages {
		got, err := conn.Receive()
		if err != nil {
			t.Fatalf("Receive for %#v: %v", want, err)
		}

		if !reflect.DeepEqual(got, want) {
			t.Errorf("Receive = %#v, want %#v", got, want)
		}
	}
}

func TestReceiveBuffersLongFrameHeaders(t *testing.T) {
	const headerSize = 100
	header := []byte(`{"padding":"` + strings.Repeat("x", 68) + `","t":"hello","v":1}`)

	if len(header) != headerSize {
		t.Fatalf("test header length = %d, want %d", len(header), headerSize)
	}

	bodyLength := len(header) + 1
	wire := make([]byte, 4+bodyLength)

	binary.BigEndian.PutUint32(wire[:4], uint32(bodyLength))
	copy(wire[4:], header)

	wire[4+len(header)] = '\n'

	reader, writer := io.Pipe()
	stream := &countingPipe{reader: reader, writer: writer}
	connection := NewConn(stream)
	writeDone := make(chan error, 1)

	go func() {
		_, err := writer.Write(wire)
		_ = writer.Close()
		writeDone <- err
	}()

	message, err := connection.Receive()
	if err != nil {
		t.Fatalf("Receive: %v", err)
	}

	if _, ok := message.(Hello); !ok {
		t.Fatalf("Receive = %#v, want Hello", message)
	}

	if stream.reads >= 10 {
		t.Fatalf("one frame with a %d-byte header used %d underlying reads, want buffered reads", headerSize, stream.reads)
	}

	if err := <-writeDone; err != nil {
		t.Fatalf("write frame: %v", err)
	}
}

type countingPipe struct {
	reader *io.PipeReader
	writer *io.PipeWriter
	reads  int
}

func (stream *countingPipe) Read(p []byte) (int, error) {
	stream.reads++

	return stream.reader.Read(p)
}

func (stream *countingPipe) Write(p []byte) (int, error) {
	return stream.writer.Write(p)
}

func TestControlPayloadLimitIs64KiB(t *testing.T) {
	t.Run("receive drains oversize and stays aligned", func(t *testing.T) {
		oversized, err := frame.EncodeFrame(frame.Frame{
			Header:  map[string]json.RawMessage{"plugin": json.RawMessage(`"test"`), "t": json.RawMessage(`"log"`)},
			Payload: bytes.Repeat([]byte("x"), 70<<10),
		})
		if err != nil {
			t.Fatal(err)
		}
		next, err := frame.EncodeFrame(frame.Frame{Header: map[string]json.RawMessage{
			"t": json.RawMessage(`"hello"`), "v": json.RawMessage(`1`),
		}})
		if err != nil {
			t.Fatal(err)
		}
		conn := NewConn(bytes.NewBuffer(append(oversized, next...)))

		_, err = conn.Receive()
		var tooLarge *frame.PayloadTooLargeError
		if !errors.As(err, &tooLarge) {
			t.Fatalf("Receive oversized payload error = %v, want PayloadTooLargeError", err)
		}
		got, err := conn.Receive()
		if err != nil {
			t.Fatalf("Receive after drained payload: %v", err)
		}
		if _, ok := got.(Hello); !ok {
			t.Fatalf("Receive after drained payload = %#v, want Hello", got)
		}
	})

	t.Run("send rejects oversize before writing", func(t *testing.T) {
		var stream bytes.Buffer
		err := NewConn(&stream).Send(Log{Plugin: "test", Line: strings.Repeat("x", 70<<10)})
		if err == nil {
			t.Fatal("Send accepted a 70 KiB control payload")
		}
		if stream.Len() != 0 {
			t.Fatalf("Send wrote %d bytes before rejecting payload", stream.Len())
		}
	})
}

func TestUnknownMessageIsAnError(t *testing.T) {
	tests := []struct {
		name    string
		header  string
		payload string
		wantErr error
	}{
		{name: "unknown type", header: `{"t":"restart","plugin":"p"}`, wantErr: ErrUnknownMessage},
		{name: "unload without plugin", header: `{"t":"unload"}`},
		{name: "empty plugin id", header: `{"t":"kill","plugin":""}`},
		{name: "hello without version", header: `{"t":"hello"}`},
		{name: "mistyped pid", header: `{"t":"loaded","plugin":"p","pid":"7"}`},
		{name: "load without body", header: `{"t":"load","plugin":"p"}`},
		{name: "load body without members", header: `{"t":"load","plugin":"p"}`, payload: `{}`},
		{name: "load body without env", header: `{"t":"load","plugin":"p"}`, payload: `{"args":[]}`},
		{name: "load env null", header: `{"t":"load","plugin":"p"}`, payload: `{"args":[],"env":null}`},
		{name: "load args null", header: `{"t":"load","plugin":"p"}`, payload: `{"args":null,"env":{}}`},
		{name: "loaded without pid", header: `{"t":"loaded","plugin":"p"}`},
		{name: "loaded pid null", header: `{"t":"loaded","plugin":"p","pid":null}`},
		{name: "loaded pid zero", header: `{"t":"loaded","plugin":"p","pid":0}`},
		{name: "loaded pid negative", header: `{"t":"loaded","plugin":"p","pid":-1}`},
		{name: "exited without code", header: `{"t":"exited","plugin":"p"}`},
		{name: "exited code null", header: `{"t":"exited","plugin":"p","code":null}`},
		{name: "exited signal with code 0", header: `{"t":"exited","plugin":"p","code":0,"signal":"killed"}`},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			wire, err := frame.EncodeFrame(frame.Frame{
				Header:  mustHeader(t, test.header),
				Payload: []byte(test.payload),
			})
			if err != nil {
				t.Fatal(err)
			}

			_, err = NewConn(bytes.NewBuffer(wire)).Receive()
			if err == nil {
				t.Fatal("Receive accepted the frame")
			}

			if test.wantErr != nil && !errors.Is(err, test.wantErr) {
				t.Fatalf("Receive error = %v, want %v", err, test.wantErr)
			}
		})
	}
}

func TestUnsendableMessagesAreRefused(t *testing.T) {
	tests := []struct {
		name    string
		message Message
	}{
		{name: "loaded success without pid", message: Loaded{Plugin: "p"}},
		{name: "loaded success negative pid", message: Loaded{Plugin: "p", Pid: -3}},
		{name: "exited signal with code 0", message: Exited{Plugin: "p", Code: 0, Signal: "killed"}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var stream bytes.Buffer

			if err := NewConn(&stream).Send(test.message); err == nil {
				t.Fatal("Send accepted the message")
			}

			if stream.Len() != 0 {
				t.Fatalf("Send wrote %d bytes for a refused message", stream.Len())
			}
		})
	}
}

func TestConcurrentSendsWriteWholeFrames(t *testing.T) {
	const senders, perSender = 8, 50

	// The recorder has no lock of its own: only Conn's mutex keeps its slice
	// safe, which -race checks.
	recorder := &recordingStream{}
	conn := NewConn(recorder)

	var group sync.WaitGroup

	for sender := range senders {
		group.Add(1)

		go func() {
			defer group.Done()

			for range perSender {
				if err := conn.Send(Log{Plugin: fmt.Sprintf("p%d", sender), Line: "line"}); err != nil {
					t.Errorf("Send: %v", err)
				}
			}
		}()
	}

	group.Wait()

	if len(recorder.writes) != senders*perSender {
		t.Fatalf("Write calls = %d, want one per message (%d)", len(recorder.writes), senders*perSender)
	}

	counts := map[string]int{}

	for _, wire := range recorder.writes {
		reader := bytes.NewReader(wire)

		in, err := frame.DecodeFrame(reader)
		if err != nil {
			t.Fatalf("a Write call is not a frame: %v", err)
		}

		message, err := decode(in)
		if err != nil {
			t.Fatal(err)
		}

		if reader.Len() != 0 {
			t.Fatalf("a Write call holds %d bytes beyond one frame", reader.Len())
		}

		counts[message.(Log).Plugin]++
	}

	for sender := range senders {
		if got := counts[fmt.Sprintf("p%d", sender)]; got != perSender {
			t.Errorf("messages of sender %d = %d, want %d", sender, got, perSender)
		}
	}
}

func TestVersionMismatchIsRefused(t *testing.T) {
	tests := []struct {
		name       string
		message    Message
		wantErr    error
		wantErrAny bool
	}{
		{name: "same version", message: Hello{Version: Version}},
		{name: "newer peer", message: Hello{Version: Version + 1}, wantErr: ErrVersionMismatch},
		{name: "older peer", message: Hello{Version: Version - 1}, wantErr: ErrVersionMismatch},
		{name: "no hello first", message: Unload{Plugin: "p"}, wantErrAny: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var stream bytes.Buffer

			conn := NewConn(&stream)

			if err := conn.Send(test.message); err != nil {
				t.Fatal(err)
			}

			err := conn.ExpectHello()

			switch {
			case test.wantErr != nil && !errors.Is(err, test.wantErr):
				t.Fatalf("ExpectHello error = %v, want %v", err, test.wantErr)
			case test.wantErrAny && err == nil:
				t.Fatal("ExpectHello accepted a message that is not hello")
			case test.wantErr == nil && !test.wantErrAny && err != nil:
				t.Fatalf("ExpectHello: %v", err)
			}
		})
	}
}

func TestSizeCheckedBeforeAllocation(t *testing.T) {
	var prefix [4]byte

	binary.BigEndian.PutUint32(prefix[:], 1<<30)

	reader := &prefixOnlyStream{prefix: prefix[:]}

	runtime.GC()

	var before, after runtime.MemStats

	runtime.ReadMemStats(&before)

	if _, err := NewConn(reader).Receive(); err == nil {
		t.Fatal("Receive accepted a frame larger than the protocol limit")
	}

	runtime.ReadMemStats(&after)

	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 1<<20 {
		t.Fatalf("oversized frame allocated %d bytes before rejection", allocated)
	}

	if reader.reads != 1 {
		t.Fatalf("stream reads = %d, want only the 4-byte length prefix", reader.reads)
	}
}

func TestLoadWithRemoteRunnerSettingIsRefused(t *testing.T) {
	env := map[string]string{"PATH": "/usr/bin", RemoteRunnerEnv: `{"target":"root@router"}`}

	var stream bytes.Buffer

	conn := NewConn(&stream)

	err := conn.Send(Load{Plugin: "p", Args: []string{}, Env: env})
	if !errors.Is(err, ErrRemoteRunnerSetting) {
		t.Fatalf("Send error = %v, want ErrRemoteRunnerSetting", err)
	}

	if stream.Len() != 0 {
		t.Fatalf("Send wrote %d bytes for a refused load", stream.Len())
	}

	// A peer that does not use this codec can still put the variable on the
	// wire; the decoder must refuse it too.
	wire, err := frame.EncodeFrame(frame.Frame{
		Header:  mustHeader(t, `{"t":"load","plugin":"p"}`),
		Payload: []byte(`{"args":[],"env":{"` + RemoteRunnerEnv + `":"x"}}`),
	})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := NewConn(bytes.NewBuffer(wire)).Receive(); !errors.Is(err, ErrRemoteRunnerSetting) {
		t.Fatalf("Receive error = %v, want ErrRemoteRunnerSetting", err)
	}
}

// recordingStream keeps a copy of every Write call.
type recordingStream struct {
	io.Reader

	writes [][]byte
}

func (s *recordingStream) Write(p []byte) (int, error) {
	s.writes = append(s.writes, bytes.Clone(p))

	return len(p), nil
}

// prefixOnlyStream serves a length prefix and fails any further read, so a
// decoder that reads or allocates the announced body shows up.
type prefixOnlyStream struct {
	prefix []byte
	reads  int
}

func (s *prefixOnlyStream) Read(p []byte) (int, error) {
	s.reads++

	if s.reads > 1 {
		return 0, errors.New("read past the length prefix")
	}

	return copy(p, s.prefix), nil
}

func (s *prefixOnlyStream) Write([]byte) (int, error) { return 0, errors.New("read only") }

func mustHeader(t *testing.T, text string) map[string]json.RawMessage {
	t.Helper()

	var header map[string]json.RawMessage

	if err := json.NewDecoder(strings.NewReader(text)).Decode(&header); err != nil {
		t.Fatal(err)
	}

	return header
}
