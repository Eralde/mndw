package frame

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

type protocolFixture struct {
	Name   string
	Frames []fixtureFrame
}

type fixtureFrame struct {
	from string
	wire []byte
}

type protocolFixtureJSON struct {
	Name   string `json:"name"`
	Frames []struct {
		From          string  `json:"from"`
		Header        string  `json:"header"`
		Payload       *string `json:"payload"`
		PayloadHex    string  `json:"payloadHex"`
		PayloadRepeat *struct {
			Byte  string `json:"byte"`
			Count int    `json:"count"`
		} `json:"payloadRepeat"`
		HexPrefix string `json:"hexPrefix"`
		Hex       string `json:"hex"`
	} `json:"frames"`
}

func TestCodecReplaysEveryFixture(t *testing.T) {
	fixtures, err := readProtocolFixtures()
	if err != nil {
		t.Fatal(err)
	}

	wantNames := []string{
		"busy-payload",
		"cancel-call",
		"capture-outputs",
		"credit-per-message",
		"diagnostics-unsupported",
		"events-publish",
		"events-stream",
		"handshake",
		"history-calls",
		"host-timers",
		"http-call",
		"large-answer",
		"large-call",
		"ping",
		"process-stream",
		"rci-calls",
		"route-limits",
		"shutdown-calls",
		"storage-calls",
		"unknown-guest-operation",
		"unknown-type",
		"unsupported-operation",
		"websocket-credits",
		"websocket-route-direction",
	}

	if len(fixtures) != len(wantNames) {
		t.Fatalf("fixture count = %d, want %d", len(fixtures), len(wantNames))
	}

	for index, fixture := range fixtures {
		if fixture.Name != wantNames[index] {
			t.Errorf("fixture %d is %q, want %q", index, fixture.Name, wantNames[index])
		}

		t.Run(fixture.Name, func(t *testing.T) {
			for frameIndex, frame := range fixture.Frames {
				t.Run(fmt.Sprintf("frame-%d", frameIndex+1), func(t *testing.T) {
					if frame.from != "host" && frame.from != "guest" {
						t.Fatalf("frame sender = %q, want host or guest", frame.from)
					}

					reader := bytes.NewReader(frame.wire)
					decoded, err := DecodeFrame(reader)
					if err != nil {
						t.Fatal(err)
					}

					if reader.Len() != 0 {
						t.Fatalf("decoder left %d bytes in a single-frame fixture", reader.Len())
					}

					encoded, err := EncodeFrame(decoded)
					if err != nil {
						t.Fatal(err)
					}

					if !bytes.Equal(encoded, frame.wire) {
						t.Fatalf("encoded frame differs from fixture bytes\n got: %x\nwant: %x", encoded, frame.wire)
					}
				})
			}
		})
	}
}

func TestSizeCheckedBeforeAllocation(t *testing.T) {
	var prefix [4]byte

	binary.BigEndian.PutUint32(prefix[:], maxFrameSize+1)

	reader := &prefixOnlyReader{prefix: prefix}

	runtime.GC()

	var before, after runtime.MemStats

	runtime.ReadMemStats(&before)

	if _, err := DecodeFrame(reader); err == nil {
		t.Fatal("DecodeFrame accepted a frame larger than the protocol limit")
	}

	runtime.ReadMemStats(&after)

	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > uint64(maxFrameSize/2) {
		t.Fatalf("oversized frame allocated %d bytes before rejection", allocated)
	}

	if reader.reads != 1 {
		t.Fatalf("reader calls = %d, want only the 4-byte length prefix", reader.reads)
	}
}

func TestOversizedPayloadIsSkippedAndNextFrameDecodes(t *testing.T) {
	oversized := testWire([]byte(`{"sid":1,"t":"data"}`), bytes.Repeat([]byte("p"), MaxPayloadBytes+1))
	next, err := EncodeFrame(Frame{Header: map[string]json.RawMessage{"t": json.RawMessage(`"ping"`)}})
	if err != nil {
		t.Fatal(err)
	}

	reader := bytes.NewReader(append(oversized, next...))

	runtime.GC()

	var before, after runtime.MemStats

	runtime.ReadMemStats(&before)

	if _, err := DecodeFrame(reader); err == nil {
		t.Fatal("DecodeFrame accepted a payload larger than its limit")
	}

	runtime.ReadMemStats(&after)

	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > uint64(MaxPayloadBytes/2) {
		t.Fatalf("oversized payload allocated %d bytes before rejection", allocated)
	}

	if reader.Len() != len(next) {
		t.Fatalf("oversized frame left %d bytes unread, want next frame's %d bytes", reader.Len()-len(next), len(next))
	}

	decoded, err := DecodeFrame(reader)
	if err != nil {
		t.Fatalf("decode frame after oversized payload: %v", err)
	}

	if string(decoded.Header["t"]) != `"ping"` || reader.Len() != 0 {
		t.Fatalf("frame after oversized payload = %s with %d bytes left, want ping and no bytes", decoded.Header["t"], reader.Len())
	}
}

func TestDecodeFrameRules(t *testing.T) {
	tests := []struct {
		name       string
		wire       []byte
		wantErr    error
		wantErrAny bool
	}{
		{name: "header at limit", wire: testWire(headerAtSize(MaxHeaderBytes), nil)},
		{name: "header over limit", wire: testWire(headerAtSize(MaxHeaderBytes+1), nil), wantErrAny: true},
		{name: "payload at limit", wire: testWire([]byte("{\"t\":\"ok\"}"), bytes.Repeat([]byte("p"), MaxPayloadBytes))},
		{name: "payload over limit", wire: testWire([]byte("{\"t\":\"ok\"}"), bytes.Repeat([]byte("p"), MaxPayloadBytes+1)), wantErrAny: true},
		{name: "unknown header field", wire: testWire([]byte("{\"futureField\":\"ignored\",\"t\":\"ok\"}"), nil)},
		{name: "valid JSON whitespace", wire: testWire([]byte("{ \"t\" : \"ok\" }"), nil)},
		{name: "missing separator", wire: testWireWithoutSeparator([]byte("{\"t\":\"ok\"}")), wantErrAny: true},
		{name: "incomplete body", wire: func() []byte {
			prefix := make([]byte, 4)

			binary.BigEndian.PutUint32(prefix, 3)

			return prefix
		}(), wantErr: io.ErrUnexpectedEOF},
		{name: "invalid JSON", wire: testWire([]byte("{"), nil), wantErrAny: true},
		{name: "non-object header", wire: testWire([]byte("[]"), nil), wantErrAny: true},
		{name: "empty message type", wire: testWire([]byte("{\"t\":\"\"}"), nil), wantErrAny: true},
		{name: "non-string message type", wire: testWire([]byte("{\"t\":1}"), nil), wantErrAny: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			decoded, err := DecodeFrame(bytes.NewReader(test.wire))

			if test.wantErr != nil {
				if !errors.Is(err, test.wantErr) {
					t.Fatalf("DecodeFrame error = %v, want %v", err, test.wantErr)
				}

				return
			}

			if test.wantErrAny {
				if err == nil {
					t.Fatal("DecodeFrame unexpectedly succeeded")
				}

				return
			}

			if err != nil {
				t.Fatal(err)
			}

			if string(decoded.Header["t"]) != "\"ok\"" {
				t.Fatalf("decoded type = %s, want %q", decoded.Header["t"], "ok")
			}

			if test.name == "payload at limit" && len(decoded.Payload) != MaxPayloadBytes {
				t.Fatalf("payload size = %d, want %d", len(decoded.Payload), MaxPayloadBytes)
			}
		})
	}

	encoded, err := EncodeFrame(Frame{Header: map[string]json.RawMessage{"t": json.RawMessage("\"ok\"")}, Payload: bytes.Repeat([]byte("p"), MaxPayloadBytes+1)})
	if err == nil {
		t.Fatalf("EncodeFrame accepted payload size %d", MaxPayloadBytes+1)
	}

	if encoded != nil {
		t.Fatal("EncodeFrame returned bytes for an oversized payload")
	}
}

func TestEncodeFrameRequiresMessageType(t *testing.T) {
	tests := []struct {
		name   string
		header map[string]json.RawMessage
	}{
		{name: "missing", header: map[string]json.RawMessage{}},
		{name: "empty", header: map[string]json.RawMessage{"t": json.RawMessage("\"\"")}},
		{name: "non-string", header: map[string]json.RawMessage{"t": json.RawMessage("1")}},
		{name: "invalid JSON", header: map[string]json.RawMessage{"t": json.RawMessage("{")}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := EncodeFrame(Frame{Header: test.header})
			if err == nil {
				t.Fatal("EncodeFrame accepted a header without a nonempty string message type")
			}

			if !strings.Contains(err.Error(), "message type") {
				t.Fatalf("EncodeFrame error = %v, want message type validation error", err)
			}
		})
	}
}

func readProtocolFixtures() ([]protocolFixture, error) {
	fixtureDir := filepath.Join("..", "..", "..", "..", "..", "contracts", "hostproto", "fixtures")
	entries, err := os.ReadDir(fixtureDir)
	if err != nil {
		return nil, fmt.Errorf("read protocol fixtures: %w", err)
	}

	fixtures := make([]protocolFixture, 0, len(entries))

	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" {
			continue
		}

		data, err := os.ReadFile(filepath.Join(fixtureDir, entry.Name()))
		if err != nil {
			return nil, fmt.Errorf("read protocol fixture %s: %w", entry.Name(), err)
		}

		var fixture protocolFixtureJSON

		if err := json.Unmarshal(data, &fixture); err != nil {
			return nil, fmt.Errorf("decode protocol fixture %s: %w", entry.Name(), err)
		}

		if fixture.Name != entry.Name()[:len(entry.Name())-len(filepath.Ext(entry.Name()))] {
			return nil, fmt.Errorf("protocol fixture %s has name %q", entry.Name(), fixture.Name)
		}

		loaded := protocolFixture{Name: fixture.Name}

		for _, frame := range fixture.Frames {
			var wire []byte
			var err error

			if frame.PayloadRepeat != nil {
				if frame.Hex != "" || frame.Payload != nil || frame.PayloadHex != "" || frame.HexPrefix == "" {
					return nil, fmt.Errorf("repeated payload metadata is mixed or incomplete in %s", entry.Name())
				}

				if len(frame.PayloadRepeat.Byte) != 1 || frame.PayloadRepeat.Count < 0 {
					return nil, fmt.Errorf("invalid repeated payload metadata in %s", entry.Name())
				}

				wire, err = hex.DecodeString(frame.HexPrefix)
				if err != nil {
					return nil, fmt.Errorf("decode frame hexPrefix in %s: %w", entry.Name(), err)
				}

				wire = append(wire, bytes.Repeat([]byte(frame.PayloadRepeat.Byte), frame.PayloadRepeat.Count)...)
			} else {
				if frame.HexPrefix != "" {
					return nil, fmt.Errorf("frame in %s has hexPrefix without payloadRepeat", entry.Name())
				}

				wire, err = hex.DecodeString(frame.Hex)
				if err != nil {
					return nil, fmt.Errorf("decode frame hex in %s: %w", entry.Name(), err)
				}
			}

			if len(wire) < 5 {
				return nil, fmt.Errorf("frame in %s is shorter than its length prefix and separator", entry.Name())
			}

			separator := bytes.IndexByte(wire[4:], '\n')

			if separator < 0 {
				return nil, fmt.Errorf("frame in %s has no header separator", entry.Name())
			}

			headerBytes := wire[4 : 4+separator]
			payloadBytes := wire[5+separator:]

			if string(headerBytes) != frame.Header {
				return nil, fmt.Errorf("frame header metadata does not match wire prefix in %s", entry.Name())
			}

			payloadKinds := 0

			if frame.Payload != nil {
				payloadKinds++
			}

			if frame.PayloadHex != "" {
				payloadKinds++
			}

			if frame.PayloadRepeat != nil {
				payloadKinds++
			}

			if payloadKinds != 1 {
				return nil, fmt.Errorf("frame in %s must have exactly one payload metadata field", entry.Name())
			}

			switch {
			case frame.Payload != nil && !bytes.Equal(payloadBytes, []byte(*frame.Payload)):
				return nil, fmt.Errorf("frame payload metadata does not match wire in %s", entry.Name())
			case frame.PayloadHex != "":
				var payload []byte
				payload, err = hex.DecodeString(frame.PayloadHex)
				if err != nil {
					return nil, fmt.Errorf("decode payload hex in %s: %w", entry.Name(), err)
				}

				if !bytes.Equal(payloadBytes, payload) {
					return nil, fmt.Errorf("frame payloadHex metadata does not match wire in %s", entry.Name())
				}
			case frame.PayloadRepeat != nil:
				payload := bytes.Repeat([]byte(frame.PayloadRepeat.Byte), frame.PayloadRepeat.Count)

				if !bytes.Equal(payloadBytes, payload) {
					return nil, fmt.Errorf("frame payloadRepeat metadata does not match wire in %s", entry.Name())
				}
			}

			loaded.Frames = append(loaded.Frames, fixtureFrame{from: frame.From, wire: wire})
		}

		fixtures = append(fixtures, loaded)
	}

	return fixtures, nil
}

func headerAtSize(size int) []byte {
	const emptyHeader = "{\"padding\":\"\",\"t\":\"ok\"}"

	return []byte("{\"padding\":\"" + strings.Repeat("x", size-len(emptyHeader)) + "\",\"t\":\"ok\"}")
}

func testWireWithoutSeparator(header []byte) []byte {
	wire := make([]byte, 4+len(header))

	binary.BigEndian.PutUint32(wire[:4], uint32(len(header)))
	copy(wire[4:], header)

	return wire
}

func testWire(header, payload []byte) []byte {
	body := make([]byte, len(header)+1+len(payload))

	copy(body, header)

	body[len(header)] = '\n'

	copy(body[len(header)+1:], payload)

	wire := make([]byte, 4+len(body))

	binary.BigEndian.PutUint32(wire[:4], uint32(len(body)))
	copy(wire[4:], body)

	return wire
}

type prefixOnlyReader struct {
	prefix [4]byte
	reads  int
}

func (r *prefixOnlyReader) Read(p []byte) (int, error) {
	r.reads++

	if r.reads != 1 {
		return 0, io.EOF
	}

	return copy(p, r.prefix[:]), nil
}
