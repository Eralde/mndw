package guest

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"unicode/utf8"
)

// protoFixture is one contracts/hostproto/fixtures/*.json file. The field order is the file's key order, so
// rewriting an unchanged transcript changes no byte.
type protoFixture struct {
	Name string `json:"name"`
	Note string `json:"note,omitempty"`
	// HandMade names why the Go host cannot produce this transcript; the replay skips it with that reason.
	HandMade string       `json:"handMade,omitempty"`
	Frames   []protoFrame `json:"frames"`
}

type protoFrame struct {
	From          string       `json:"from"`
	Header        string       `json:"header"`
	Payload       *string      `json:"payload,omitempty"`
	PayloadHex    *string      `json:"payloadHex,omitempty"`
	PayloadRepeat *protoRepeat `json:"payloadRepeat,omitempty"`
	Hex           string       `json:"hex,omitempty"`
	HexPrefix     string       `json:"hexPrefix,omitempty"`
}

type protoRepeat struct {
	Byte  string `json:"byte"`
	Count int    `json:"count"`
}

func hostprotoFixtureDirectory(t *testing.T) string {
	t.Helper()

	_, source, _, ok := runtime.Caller(0)

	if !ok {
		t.Fatal("resolve hostproto fixture test source path")
	}

	return filepath.Clean(filepath.Join(filepath.Dir(source), "../../../../../contracts/hostproto/fixtures"))
}

func readProtoFixture(t *testing.T, path string) *protoFixture {
	t.Helper()

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}

	fixture := &protoFixture{}

	if err := json.Unmarshal(data, fixture); err != nil {
		t.Fatalf("decode %s: %v", path, err)
	}

	return fixture
}

func writeProtoFixture(t *testing.T, path string, fixture *protoFixture) {
	t.Helper()

	var buffer bytes.Buffer

	encoder := json.NewEncoder(&buffer)

	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")

	if err := encoder.Encode(fixture); err != nil {
		t.Fatalf("encode %s: %v", path, err)
	}

	if err := os.WriteFile(path, buffer.Bytes(), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func (value protoFrame) payloadBytes() ([]byte, error) {
	switch {
	case value.Payload != nil:
		return []byte(*value.Payload), nil
	case value.PayloadHex != nil:
		return hex.DecodeString(*value.PayloadHex)
	case value.PayloadRepeat != nil && len(value.PayloadRepeat.Byte) == 1 && value.PayloadRepeat.Count >= 0:
		return bytes.Repeat([]byte(value.PayloadRepeat.Byte), value.PayloadRepeat.Count), nil
	}

	return nil, fmt.Errorf("frame %s has no valid payload field", value.Header)
}

// wire is the whole frame as it travels, length prefix included.
func (value protoFrame) wire() ([]byte, error) {
	payload, err := value.payloadBytes()
	if err != nil {
		return nil, err
	}

	return protoWire(value.Header, payload), nil
}

func protoWire(header string, payload []byte) []byte {
	wire := make([]byte, 4, 4+len(header)+1+len(payload))

	binary.BigEndian.PutUint32(wire, uint32(len(header)+1+len(payload)))

	wire = append(wire, header...)
	wire = append(wire, '\n')

	return append(wire, payload...)
}

// protoFrameOf describes one frame in the fixture's own terms, keeping the payload form of like when it still
// holds: a repeated byte stays a repeat, text stays text, everything else is hex.
func protoFrameOf(from, header string, payload []byte, like protoFrame) protoFrame {
	value := protoFrame{From: from, Header: header}

	if repeat := like.PayloadRepeat; repeat != nil && len(repeat.Byte) == 1 && bytes.Equal(payload, bytes.Repeat([]byte(repeat.Byte), len(payload))) && len(payload) > 0 {
		value.PayloadRepeat = &protoRepeat{Byte: repeat.Byte, Count: len(payload)}
		value.HexPrefix = hex.EncodeToString(protoWire(header, payload)[:4+len(header)+1])

		return value
	}

	if utf8.Valid(payload) {
		text := string(payload)
		value.Payload = &text
	} else {
		encoded := hex.EncodeToString(payload)
		value.PayloadHex = &encoded
	}

	value.Hex = hex.EncodeToString(protoWire(header, payload))

	return value
}
