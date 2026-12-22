package frame

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"unicode/utf8"
)

const (
	// MaxHeaderBytes is the largest JSON header accepted in one frame.
	MaxHeaderBytes = 16 << 10
	// MaxPayloadBytes is the largest raw payload accepted in one frame.
	MaxPayloadBytes = 4 << 20
	maxFrameSize    = MaxHeaderBytes + 1 + MaxPayloadBytes
)

// Frame is one protocol header and its raw payload.
type Frame struct {
	// Header contains the JSON fields from the protocol header.
	Header map[string]json.RawMessage
	// Payload contains raw bytes following the header separator.
	Payload []byte
}

// PayloadTooLargeError reports a frame that was fully drained without retaining its payload.
type PayloadTooLargeError struct {
	Header       map[string]json.RawMessage
	PayloadBytes int64
	Limit        int64
}

func (err *PayloadTooLargeError) Error() string {
	return fmt.Sprintf("frame payload of %d bytes exceeds limit %d", err.PayloadBytes, err.Limit)
}

// DecodeFrame reads one length-prefixed protocol frame from reader.
func DecodeFrame(reader io.Reader) (Frame, error) {
	return DecodeFrameWithPayloadLimit(reader, nil)
}

// DecodeFrameWithPayloadLimit checks the parsed header's payload limit before allocating payload storage.
// A payload over that limit is drained and returned as PayloadTooLargeError so the stream remains aligned.
func DecodeFrameWithPayloadLimit(reader io.Reader, payloadLimit func(map[string]json.RawMessage) int64) (Frame, error) {
	var lengthBytes [4]byte

	if _, err := io.ReadFull(reader, lengthBytes[:]); err != nil {
		return Frame{}, err
	}

	length := binary.BigEndian.Uint32(lengthBytes[:])

	if length < 3 || length > maxFrameSize {
		return Frame{}, fmt.Errorf("invalid frame length %d", length)
	}

	headerBytes := make([]byte, 0, min(int(length), MaxHeaderBytes+1))
	var oneByte [1]byte

	for uint32(len(headerBytes)) < length && len(headerBytes) <= MaxHeaderBytes {
		if _, err := io.ReadFull(reader, oneByte[:]); err != nil {
			if err == io.EOF {
				return Frame{}, io.ErrUnexpectedEOF
			}

			return Frame{}, err
		}

		headerBytes = append(headerBytes, oneByte[0])

		if oneByte[0] == '\n' {
			break
		}
	}

	if len(headerBytes) == 0 || headerBytes[len(headerBytes)-1] != '\n' || len(headerBytes)-1 > MaxHeaderBytes {
		if err := discardFrameBytes(reader, int64(length)-int64(len(headerBytes))); err != nil {
			return Frame{}, err
		}

		return Frame{}, fmt.Errorf("invalid frame header separator")
	}

	header, headerErr := decodeHeader(headerBytes[:len(headerBytes)-1])
	payloadBytes := int64(length) - int64(len(headerBytes))

	if headerErr != nil {
		if err := discardFrameBytes(reader, payloadBytes); err != nil {
			return Frame{}, err
		}

		return Frame{}, headerErr
	}

	limit := int64(MaxPayloadBytes)

	if payloadLimit != nil {
		requestedLimit := payloadLimit(header)

		if requestedLimit < limit {
			limit = requestedLimit
		}
	}

	if payloadBytes > limit {
		if err := discardFrameBytes(reader, payloadBytes); err != nil {
			return Frame{}, err
		}

		return Frame{}, &PayloadTooLargeError{Header: header, PayloadBytes: payloadBytes, Limit: limit}
	}

	payload := make([]byte, int(payloadBytes))

	if _, err := io.ReadFull(reader, payload); err != nil {
		if err == io.EOF {
			return Frame{}, io.ErrUnexpectedEOF
		}

		return Frame{}, err
	}

	return Frame{Header: header, Payload: payload}, nil
}

func discardFrameBytes(reader io.Reader, size int64) error {
	if size == 0 {
		return nil
	}

	if _, err := io.CopyN(io.Discard, reader, size); err != nil {
		if errors.Is(err, io.EOF) {
			return io.ErrUnexpectedEOF
		}

		return err
	}

	return nil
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
