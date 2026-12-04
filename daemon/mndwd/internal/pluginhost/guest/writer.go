package guest

import (
	"errors"
	"io"
	"net"
	"sync"

	"mndwd/internal/pluginhost/frame"
)

var errWriterClosed = errors.New("guest writer is closed")

type writeBatch struct {
	frames []frame.Frame
	done   chan error
}

// laneWriter serializes all protocol writes, with control frames ahead of stream data.
type laneWriter struct {
	connection net.Conn
	control    chan writeBatch
	data       chan writeBatch
	closing    chan struct{}
	done       chan struct{}
	closeOnce  sync.Once
}

func newLaneWriter(connection net.Conn) *laneWriter {
	writer := &laneWriter{
		connection: connection,
		control:    make(chan writeBatch, 64),
		data:       make(chan writeBatch, 64),
		closing:    make(chan struct{}),
		done:       make(chan struct{}),
	}

	go writer.run()

	return writer
}

func (writer *laneWriter) writeControl(frames ...frame.Frame) error {
	return writer.enqueue(writer.control, frames...)
}

func (writer *laneWriter) writeData(value frame.Frame) error {
	return writer.enqueue(writer.data, value)
}

func (writer *laneWriter) enqueue(lane chan writeBatch, frames ...frame.Frame) error {
	if len(frames) == 0 {
		return nil
	}

	batch := writeBatch{frames: frames, done: make(chan error, 1)}

	select {
	case lane <- batch:
	case <-writer.done:
		return errWriterClosed
	case <-writer.closing:
		return errWriterClosed
	}

	select {
	case err := <-batch.done:
		return err
	case <-writer.done:
		return errWriterClosed
	}
}

func (writer *laneWriter) close() {
	writer.closeOnce.Do(func() {
		close(writer.closing)

		_ = writer.connection.Close()
	})

	<-writer.done
}

func (writer *laneWriter) run() {
	defer close(writer.done)

	for {
		select {
		case batch := <-writer.control:
			writer.writeBatch(batch)

			continue
		default:
		}

		select {
		case batch := <-writer.control:
			writer.writeBatch(batch)
		case batch := <-writer.data:
			select {
			case control := <-writer.control:
				writer.writeBatch(control)
				writer.writeBatch(batch)
			default:
				writer.writeBatch(batch)
			}
		case <-writer.closing:
			writer.failQueued()

			return
		}
	}
}

func (writer *laneWriter) writeBatch(batch writeBatch) {
	var writeErr error

	for _, value := range batch.frames {
		wire, err := frame.EncodeFrame(value)
		if err != nil {
			writeErr = err

			break
		}

		if err := writeAll(writer.connection, wire); err != nil {
			writeErr = err

			break
		}
	}

	batch.done <- writeErr

	if writeErr != nil {
		writer.closeOnce.Do(func() { close(writer.closing) })

		_ = writer.connection.Close()
	}
}

func (writer *laneWriter) failQueued() {
	for {
		select {
		case batch := <-writer.control:
			batch.done <- errWriterClosed
		case batch := <-writer.data:
			batch.done <- errWriterClosed
		default:
			return
		}
	}
}

func writeAll(writer io.Writer, value []byte) error {
	for len(value) > 0 {
		written, err := writer.Write(value)
		if err != nil {
			return err
		}

		if written == 0 {
			return io.ErrShortWrite
		}

		value = value[written:]
	}

	return nil
}
