package control

import (
	"fmt"
	"io"
	"sync"

	"mndwd/internal/pluginhost/frame"
)

// Conn is one end of the control connection. Send may be called from several
// goroutines; Receive belongs to one reader.
//
// The handshake is sequential, so it needs no buffering in the transport: the
// host sends Hello and the daemon reads it with ExpectHello, then the daemon
// sends its own Hello and the host reads that.
type Conn struct {
	stream io.ReadWriter

	writeMu sync.Mutex
}

// NewConn wraps a stream, normally the socket pair's descriptor.
func NewConn(stream io.ReadWriter) *Conn {
	return &Conn{stream: stream}
}

// Send writes one message as one frame.
func (c *Conn) Send(message Message) error {
	out, err := message.encode()
	if err != nil {
		return err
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
	in, err := frame.DecodeFrame(c.stream)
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
