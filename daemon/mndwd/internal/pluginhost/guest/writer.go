package guest

import (
	"errors"
	"io"
	"net"
	"sync"
	"time"

	"mndwd/internal/pluginhost/frame"
)

var errWriterClosed = errors.New("guest writer is closed")

type writeBatch struct {
	frames []frame.Frame
	done   chan error
	// taken, when set, runs on the writer goroutine as it takes the batch from its lane, before any byte is written.
	taken func()
}

type laneWriterOptions struct {
	writeTimeout time.Duration
	beforeWrite  func(frame.Frame)
	onFailure    func(error)
}

// laneWriter serializes all protocol writes, with control frames ahead of stream data.
type laneWriter struct {
	connection  net.Conn
	control     chan writeBatch
	data        chan writeBatch
	closing     chan struct{}
	done        chan struct{}
	closeOnce   sync.Once
	failureOnce sync.Once
	options     laneWriterOptions
}

func newLaneWriter(connection net.Conn, options ...laneWriterOptions) *laneWriter {
	writer := &laneWriter{
		connection: connection,
		control:    make(chan writeBatch, 64),
		data:       make(chan writeBatch, 256),
		closing:    make(chan struct{}),
		done:       make(chan struct{}),
	}

	if len(options) != 0 {
		writer.options = options[0]
	}

	go writer.run()

	return writer
}

func (writer *laneWriter) writeControl(frames ...frame.Frame) error {
	done, err := writer.queueControl(frames...)
	if err != nil {
		return err
	}

	return writer.wait(done)
}

func (writer *laneWriter) writeData(value frame.Frame) error {
	done, err := writer.queueData(value)
	if err != nil {
		return err
	}

	return writer.wait(done)
}

func (writer *laneWriter) queueControl(frames ...frame.Frame) (<-chan error, error) {
	return writer.enqueueBatch(writer.control, nil, frames...)
}

// queueControlTaken queues control frames and runs taken when the writer takes them from the lane. taken must not
// block or take a lock a queueing caller may hold.
func (writer *laneWriter) queueControlTaken(taken func(), frames ...frame.Frame) (<-chan error, error) {
	return writer.enqueueBatch(writer.control, taken, frames...)
}

func (writer *laneWriter) queueData(value frame.Frame) (<-chan error, error) {
	return writer.enqueueBatch(writer.data, nil, value)
}

func (writer *laneWriter) enqueueBatch(lane chan writeBatch, taken func(), frames ...frame.Frame) (<-chan error, error) {
	if len(frames) == 0 {
		done := make(chan error, 1)
		done <- nil

		return done, nil
	}

	batch := writeBatch{frames: frames, done: make(chan error, 1), taken: taken}

	select {
	case lane <- batch:
	case <-writer.done:
		return nil, errWriterClosed
	case <-writer.closing:
		return nil, errWriterClosed
	}

	return batch.done, nil
}

func (writer *laneWriter) wait(done <-chan error) error {
	select {
	case err := <-done:
		return err
	case <-writer.done:
		return errWriterClosed
	}
}

func (writer *laneWriter) close() {
	writer.abort()
	<-writer.done
}

func (writer *laneWriter) abort() {
	writer.closeOnce.Do(func() {
		close(writer.closing)

		_ = writer.connection.Close()
	})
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

	if batch.taken != nil {
		batch.taken()
	}

	for _, value := range batch.frames {
		wire, err := frame.EncodeFrame(value)
		if err != nil {
			writeErr = err

			break
		}

		if writer.options.beforeWrite != nil {
			writer.options.beforeWrite(value)
		}

		if writer.options.writeTimeout > 0 {
			if err := writer.connection.SetWriteDeadline(time.Now().Add(writer.options.writeTimeout)); err != nil {
				writeErr = err

				break
			}
		}

		if err := writeAll(writer.connection, wire); err != nil {
			writeErr = err

			break
		}
	}

	batch.done <- writeErr

	if writeErr != nil {
		writer.abort()

		if writer.options.onFailure != nil {
			writer.failureOnce.Do(func() { writer.options.onFailure(writeErr) })
		}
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
