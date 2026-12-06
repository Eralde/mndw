package control

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"sync"

	"mndwd/internal/pluginhost/frame"
)

// Conn is one end of the control connection. Send may be called from several
// goroutines; Receive belongs to one reader.
//
// Keep one buffered reader for the full connection lifetime. Frame headers are
// decoded byte by byte, and buffering also preserves any bytes read ahead during
// the handshake for subsequent messages.
type Conn struct {
	stream io.ReadWriter
	reader *bufio.Reader

	writeMu sync.Mutex
}

// NewConn wraps a stream, normally the socket pair's descriptor.
func NewConn(stream io.ReadWriter) *Conn {
	return &Conn{stream: stream, reader: bufio.NewReaderSize(stream, 64<<10)}
}

// Send writes one message as one frame.
func (c *Conn) Send(message Message) error {
	out, err := message.encode()
	if err != nil {
		return err
	}
	if len(out.Payload) > MaxControlPayloadBytes {
		return fmt.Errorf("control payload exceeds %d bytes (got %d)", MaxControlPayloadBytes, len(out.Payload))
	}

	wire, err := frame.EncodeFrame(out)
	if err != nil {
		return err
	}

	c.writeMu.Lock()

	defer c.writeMu.Unlock()

	_, err = c.stream.Write(wire)

	return err
}

// Receive reads the next message. After an error other than io.EOF the stream
// is out of step and must be closed.
func (c *Conn) Receive() (Message, error) {
	in, err := frame.DecodeFrameWithPayloadLimit(c.reader, func(map[string]json.RawMessage) int64 {
		return MaxControlPayloadBytes
	})
	if err != nil {
		return nil, err
	}

	return decode(in)
}

// ExpectHello reads the next message, which must be a Hello with this build's
// version.
func (c *Conn) ExpectHello() error {
	message, err := c.Receive()
	if err != nil {
		return err
	}

	hello, ok := message.(Hello)

	if !ok {
		return fmt.Errorf("expected hello, got %s", message.messageType())
	}

	if hello.Version != Version {
		return fmt.Errorf("%w: peer speaks %d, this build %d", ErrVersionMismatch, hello.Version, Version)
	}

	return nil
}
