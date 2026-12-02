package frame

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"unicode/utf8"
)

const (
	// MaxHeaderBytes is the largest JSON header accepted in one frame.
	MaxHeaderBytes = 16 << 10
	// MaxPayloadBytes is the largest raw payload accepted in one frame.
	MaxPayloadBytes = 64 << 10
	maxFrameSize    = MaxHeaderBytes + 1 + MaxPayloadBytes
)

// Frame is one protocol header and its raw payload.
type Frame struct {
	// Header contains the JSON fields from the protocol header.
	Header map[string]json.RawMessage
	// Payload contains raw bytes following the header separator.
	Payload []byte
}

// DecodeFrame reads one length-prefixed protocol frame from reader.
func DecodeFrame(reader io.Reader) (Frame, error) {
	var lengthBytes [4]byte

	if _, err := io.ReadFull(reader, lengthBytes[:]); err != nil {
		return Frame{}, err
	}

	length := binary.BigEndian.Uint32(lengthBytes[:])

	if length < 3 || length > maxFrameSize {
		return Frame{}, fmt.Errorf("invalid frame length %d", length)
	}

	body := make([]byte, int(length))

	if _, err := io.ReadFull(reader, body); err != nil {
		if err == io.EOF {
			return Frame{}, io.ErrUnexpectedEOF
		}

		return Frame{}, err
	}

	separator := bytes.IndexByte(body, '\n')

	if separator < 0 || separator > MaxHeaderBytes {
		return Frame{}, fmt.Errorf("invalid frame header separator")
	}

	if len(body)-separator-1 > MaxPayloadBytes {
		return Frame{}, fmt.Errorf("frame payload exceeds %d bytes", MaxPayloadBytes)
	}

	header, err := decodeHeader(body[:separator])
	if err != nil {
		return Frame{}, err
	}

	return Frame{Header: header, Payload: body[separator+1:]}, nil
}

// EncodeFrame returns the wire representation of frame.
func EncodeFrame(frame Frame) ([]byte, error) {
	if len(frame.Payload) > MaxPayloadBytes {
		return nil, fmt.Errorf("frame payload exceeds %d bytes", MaxPayloadBytes)
	}

	var messageType string

	if value, ok := frame.Header["t"]; !ok || json.Unmarshal(value, &messageType) != nil || messageType == "" {
		return nil, fmt.Errorf("frame header has no message type")
	}

	var headerBuffer bytes.Buffer
	encoder := json.NewEncoder(&headerBuffer)

	encoder.SetEscapeHTML(false)

	if err := encoder.Encode(frame.Header); err != nil {
		return nil, fmt.Errorf("encode frame header: %w", err)
	}

	headerBytes := bytes.TrimSuffix(headerBuffer.Bytes(), []byte("\n"))

	if len(headerBytes) > MaxHeaderBytes {
		return nil, fmt.Errorf("frame header exceeds %d bytes", MaxHeaderBytes)
	}

	bodyLength := len(headerBytes) + 1 + len(frame.Payload)
	wire := make([]byte, 4+bodyLength)

	binary.BigEndian.PutUint32(wire[:4], uint32(bodyLength))
	copy(wire[4:], headerBytes)

	wire[4+len(headerBytes)] = '\n'

	copy(wire[5+len(headerBytes):], frame.Payload)

	return wire, nil
}

func decodeHeader(headerBytes []byte) (map[string]json.RawMessage, error) {
	if len(headerBytes) == 0 || len(headerBytes) > MaxHeaderBytes {
		return nil, fmt.Errorf("invalid frame header size %d", len(headerBytes))
	}

	if !utf8.Valid(headerBytes) {
		return nil, fmt.Errorf("frame header is not UTF-8")
	}

	var header map[string]json.RawMessage

	if err := json.Unmarshal(headerBytes, &header); err != nil {
		return nil, fmt.Errorf("decode frame header: %w", err)
	}

	if header == nil {
		return nil, fmt.Errorf("frame header must be a JSON object")
	}

	var messageType string

	if value, ok := header["t"]; !ok || json.Unmarshal(value, &messageType) != nil || messageType == "" {
		return nil, fmt.Errorf("frame header has no message type")
	}

	return header, nil
}
