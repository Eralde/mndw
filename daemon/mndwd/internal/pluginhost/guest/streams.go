package guest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"unicode/utf8"

	"github.com/coder/websocket"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
)

type streamKind uint8

const (
	streamWebSocket streamKind = iota + 1
	streamProcess
)

type streamMessage struct {
	data        []byte
	kind        websocket.MessageType
	releaseRead bool
}

type guestStream struct {
	id      uint64
	kind    streamKind
	handle  core.Handle
	scope   *core.Scope
	stdout  string
	credits creditWindow

	mu            sync.Mutex
	sendMu        sync.Mutex
	closing       bool
	reading       bool
	sending       bool
	done          chan struct{}
	closeSent     chan struct{}
	wake          chan struct{}
	messages      chan streamMessage
	ended         bool
	accepted      bool
	pendingClose  *frame.Frame
	startOnce     sync.Once
	finishOnce    sync.Once
	closeSentOnce sync.Once
}

func newGuestStream(id uint64, kind streamKind, handle core.Handle, scope *core.Scope, stdout string, requestedWindow *uint64) *guestStream {
	credits, _ := newCreditWindow(requestedWindow)

	return newGuestStreamWithCredits(id, kind, handle, scope, stdout, credits)
}

func newGuestStreamWithCredits(id uint64, kind streamKind, handle core.Handle, scope *core.Scope, stdout string, credits creditWindow) *guestStream {
	return &guestStream{
		id:        id,
		kind:      kind,
		handle:    handle,
		scope:     scope,
		stdout:    stdout,
		credits:   credits,
		done:      make(chan struct{}),
		closeSent: make(chan struct{}),
		wake:      make(chan struct{}, 1),
		messages:  make(chan streamMessage, 1),
	}
}

func (guest *Guest) addStream(stream *guestStream) {
	guest.streamMu.Lock()

	guest.streams[stream.id] = stream
	guest.streamsByHandle[stream.handle] = stream

	guest.streamMu.Unlock()
}

func (guest *Guest) stream(id uint64) (*guestStream, bool) {
	guest.streamMu.Lock()

	defer guest.streamMu.Unlock()

	stream, ok := guest.streams[id]

	return stream, ok
}

func (guest *Guest) streamForHandle(handle core.Handle) (*guestStream, bool) {
	guest.streamMu.Lock()

	defer guest.streamMu.Unlock()

	stream, ok := guest.streamsByHandle[handle]

	return stream, ok
}

func (guest *Guest) removeStream(stream *guestStream) {
	guest.streamMu.Lock()
	delete(guest.streams, stream.id)
	delete(guest.streamsByHandle, stream.handle)
	guest.streamMu.Unlock()
	stream.finish()
}

func (stream *guestStream) finish() bool {
	finished := false

	stream.finishOnce.Do(func() {
		stream.mu.Lock()

		stream.closing = true

		close(stream.done)
		stream.mu.Unlock()

		finished = true
	})

	return finished
}

func (stream *guestStream) signal() {
	select {
	case stream.wake <- struct{}{}:
	default:
	}
}

func (stream *guestStream) reserve(maximum uint64) uint64 {
	stream.mu.Lock()

	defer stream.mu.Unlock()

	if stream.closing {
		return 0
	}

	return stream.credits.reserve(maximum)
}

func (stream *guestStream) reserveAll(size uint64) bool {
	stream.mu.Lock()

	defer stream.mu.Unlock()

	return !stream.closing && stream.credits.reserveAll(size)
}

func (stream *guestStream) enqueue(message streamMessage) bool {
	stream.mu.Lock()

	if stream.closing {
		stream.reading = false

		stream.mu.Unlock()

		return false
	}

	select {
	case stream.messages <- message:
		stream.reading = false

		stream.mu.Unlock()
		stream.signal()

		return true
	default:
		stream.reading = false

		stream.mu.Unlock()

		return false
	}
}

func (stream *guestStream) setWindow(requested *uint64) error {
	credits, err := newCreditWindow(requested)
	if err != nil {
		return err
	}

	stream.mu.Lock()

	stream.credits = credits

	stream.mu.Unlock()

	return nil
}

func (guest *Guest) handleEvent(event core.Event) {
	if event.Kind == core.EventTimer {
		guest.handleTimerEvent(event)

		return
	}

	stream, ok := guest.streamForHandle(event.Handle)

	if !ok && isProcessEvent(event.Kind) {
		if guest.processEventWaiting != nil {
			guest.processEventWaiting()
		}

		guest.processStartMu.Lock()

		stream, ok = guest.streamForHandle(event.Handle)

		guest.processStartMu.Unlock()
	}

	if !ok {
		return
	}

	switch event.Kind {
	case core.EventSocketMessage:
		guest.queueSocketMessage(stream, event, false)
	case core.EventSocketClosed:
		guest.cancelPendingOpen(event.Handle)

		code := event.CloseCode

		if code <= 0 {
			code = 1006
		}

		fields := map[string]any{"sid": stream.id, "code": code}

		guest.endStream(stream, makeFrame("close", fields, nil), true)
	case core.EventProcessLine:
		if !stream.enqueue(streamMessage{data: []byte(event.Line)}) {
			guest.fail(fmt.Errorf("guest protocol: process stream %d has an unconsumed line", stream.id))

			return
		}

		stream.start(guest)
	case core.EventProcessBytes:
		if !stream.enqueue(streamMessage{data: event.Data}) {
			guest.fail(fmt.Errorf("guest protocol: process stream %d has unconsumed bytes", stream.id))

			return
		}

		stream.start(guest)
	case core.EventProcessEnd:
		stream.mu.Lock()

		stream.ended = true
		stream.reading = false

		stream.mu.Unlock()

		_ = guest.host.Wait(stream.handle)
	case core.EventProcessExited:
		fields := map[string]any{"sid": stream.id, "reason": event.Reason, "dropped": event.Dropped}

		if event.Reason == core.ProcessReasonExit {
			fields["exitCode"] = event.ExitCode
		}

		if event.Signal != 0 {
			fields["signal"] = event.Signal
		}

		closeFrame := makeFrame("close", fields, event.Stderr)

		if event.Reason == core.ProcessReasonExit {
			guest.endStreamAfterDrain(stream, closeFrame)
		} else {
			guest.endStream(stream, closeFrame, false)
		}
	}
}

func (guest *Guest) handleTimerEvent(event core.Event) {
	guest.timerMu.Lock()

	timerID, exists := guest.timerIDs[event.Handle]

	if exists {
		timer := guest.timers[timerID]

		if !timer.repeating {
			delete(guest.timerIDs, event.Handle)
			delete(guest.timers, timerID)
		}
	}

	guest.timerMu.Unlock()

	if !exists {
		return
	}

	_, err := guest.writer.queueControl(makeFrame("timer", map[string]any{
		"timerId": timerID,
		"atMs":    event.At.UnixMilli(),
	}, nil))
	if err != nil {
		guest.fail(fmt.Errorf("send timer event: %w", err))
	}
}

var _ core.SocketMessageHandler = (*Guest)(nil)

// SocketMessage queues a browser message and keeps it charged until its last
// frame is written to the guest. It returns true when the guest takes over read
// completion; otherwise the host completes the read after dispatch.
func (guest *Guest) SocketMessage(event core.Event) bool {
	stream, ok := guest.streamForHandle(event.Handle)

	if !ok {
		return false
	}

	return guest.queueSocketMessage(stream, event, true)
}

func (guest *Guest) queueSocketMessage(stream *guestStream, event core.Event, deferReadCompletion bool) bool {
	if !stream.enqueue(streamMessage{
		data: event.Data, kind: event.MessageType, releaseRead: deferReadCompletion,
	}) {
		guest.fail(fmt.Errorf("guest protocol: WebSocket stream %d has an unconsumed message", stream.id))

		return false
	}

	stream.start(guest)

	return deferReadCompletion
}

func (guest *Guest) cancelPendingOpen(handle core.Handle) {
	guest.mu.Lock()

	var id uint64

	for callID, pending := range guest.pending {
		if pending.op == "ws.open" && pending.handle == handle {
			id = callID

			break
		}
	}

	guest.mu.Unlock()

	if id == 0 {
		return
	}

	if _, ok := guest.cancelPending(id); !ok {
		return
	}

	if guest.writer != nil {
		if _, err := guest.writer.queueControl(makeFrame("cancel", map[string]any{"id": id}, nil)); err != nil {
			guest.fail(fmt.Errorf("cancel abandoned WebSocket open: %w", err))
		}
	}
}

func isProcessEvent(kind core.EventKind) bool {
	switch kind {
	case core.EventProcessLine, core.EventProcessBytes, core.EventProcessEnd, core.EventProcessExited:
		return true
	default:
		return false
	}
}

func (stream *guestStream) start(guest *Guest) {
	stream.startOnce.Do(func() {
		stream.mu.Lock()

		if stream.closing {
			stream.mu.Unlock()

			return
		}

		stream.mu.Unlock()

		go guest.runStream(stream)
	})
}

func (guest *Guest) runStream(stream *guestStream) {
	for {
		if message, ok := stream.takeMessage(); ok {
			err := guest.sendStreamMessage(stream, message)

			stream.messageSent(guest, message)

			if err != nil {
				if !errors.Is(err, errStreamClosing) {
					guest.fail(fmt.Errorf("send stream %d: %w", stream.id, err))
				}

				return
			}

			continue
		}

		if closeFrame, ok := stream.takePendingClose(); ok {
			guest.writeFinalStreamClose(stream, closeFrame)

			return
		}

		if stream.beginRead() {
			guest.readStreamSource(stream)
		}

		select {
		case <-stream.done:
			return
		case <-stream.wake:
		}
	}
}

func (stream *guestStream) takeMessage() (streamMessage, bool) {
	stream.mu.Lock()

	defer stream.mu.Unlock()

	if stream.closing {
		return streamMessage{}, false
	}

	select {
	case message := <-stream.messages:
		stream.sending = true

		return message, true
	default:
		return streamMessage{}, false
	}
}

func (stream *guestStream) messageSent(guest *Guest, message streamMessage) {
	stream.mu.Lock()

	stream.sending = false

	stream.mu.Unlock()

	if message.releaseRead {
		guest.host.CompleteSocketRead(stream.handle)
	}
}

func (stream *guestStream) takePendingClose() (frame.Frame, bool) {
	stream.mu.Lock()

	defer stream.mu.Unlock()

	if stream.closing || stream.sending || len(stream.messages) != 0 || stream.pendingClose == nil {
		return frame.Frame{}, false
	}

	value := *stream.pendingClose
	stream.pendingClose = nil

	return value, true
}

func (stream *guestStream) queueCloseAfterDrain(value frame.Frame) bool {
	stream.mu.Lock()

	if stream.closing || stream.pendingClose != nil {
		stream.mu.Unlock()

		return false
	}

	stream.ended = true
	stream.reading = false
	stream.pendingClose = &value

	stream.mu.Unlock()
	stream.signal()

	return true
}

func (stream *guestStream) isEnded() bool {
	stream.mu.Lock()

	defer stream.mu.Unlock()

	return stream.closing || stream.ended || stream.pendingClose != nil
}

func (stream *guestStream) beginRead() bool {
	stream.mu.Lock()

	defer stream.mu.Unlock()

	if stream.closing || stream.ended || stream.reading || stream.credits.available == 0 || len(stream.messages) != 0 {
		return false
	}

	stream.reading = true

	return true
}

func (stream *guestStream) readComplete() {
	stream.mu.Lock()

	stream.reading = false

	stream.mu.Unlock()
}

func (guest *Guest) readStreamSource(stream *guestStream) {
	select {
	case <-stream.done:
		return
	default:
	}

	switch stream.kind {
	case streamWebSocket:
		if !guest.host.Receive(stream.handle) {
			stream.readComplete()
		}
	case streamProcess:
		switch stream.stdout {
		case "bytes":
			if !guest.host.ReadBytes(stream.handle) {
				stream.readComplete()
			}
		case "discard":
		default:
			if !guest.host.ReadLine(stream.handle) {
				stream.readComplete()
			}
		}
	}
}

var errStreamClosing = errors.New("stream is closing")

func (guest *Guest) sendStreamMessage(stream *guestStream, message streamMessage) error {
	data := message.data

	stream.mu.Lock()

	window := stream.credits.window

	stream.mu.Unlock()

	fragmented := uint64(len(data)) > window || len(data) > frame.MaxPayloadBytes

	if !fragmented {
		if len(data) > 0 {
			for !stream.reserveAll(uint64(len(data))) {
				select {
				case <-stream.done:
					return errStreamClosing
				case <-stream.wake:
				}
			}
		}

		fields := map[string]any{"sid": stream.id}

		if stream.kind == streamWebSocket {
			fields["kind"] = websocketKind(message.kind)
		}

		value := makeFrame("data", fields, data)
		written, err := guest.queueStreamFrame(stream, value)
		if err != nil {
			return err
		}

		select {
		case err := <-written:
			return err
		case <-stream.done:
			return errStreamClosing
		}
	}

	offset := 0

	for offset < len(data) {
		select {
		case <-stream.done:
			return errStreamClosing
		default:
		}

		maximum := uint64(len(data) - offset)

		if maximum > frame.MaxPayloadBytes {
			maximum = frame.MaxPayloadBytes
		}

		pieceSize := stream.reserve(maximum)

		if pieceSize == 0 {
			select {
			case <-stream.done:
				return errStreamClosing
			case <-stream.wake:
				continue
			}
		}

		end := offset + int(pieceSize)

		more := end < len(data)
		fields := map[string]any{"sid": stream.id}

		if stream.kind == streamWebSocket {
			fields["kind"] = websocketKind(message.kind)
		}

		if fragmented {
			if offset == 0 {
				fields["size"] = len(data)
			}

			fields["more"] = more
		}

		value := makeFrame("data", fields, data[offset:end])
		written, err := guest.queueStreamFrame(stream, value)
		if err != nil {
			return err
		}

		select {
		case err := <-written:
			if err != nil {
				return err
			}
		case <-stream.done:
			return errStreamClosing
		}

		offset = end
	}

	return nil
}

func websocketKind(kind websocket.MessageType) string {
	if kind == websocket.MessageBinary {
		return "binary"
	}

	return "text"
}

func (guest *Guest) queueStreamFrame(stream *guestStream, value frame.Frame) (<-chan error, error) {
	stream.sendMu.Lock()

	defer stream.sendMu.Unlock()

	stream.mu.Lock()

	closing := stream.closing

	stream.mu.Unlock()

	if closing {
		return nil, errStreamClosing
	}

	return guest.writer.queueData(value)
}

func (guest *Guest) endStream(stream *guestStream, value frame.Frame, endScope bool) {
	if !stream.finish() {
		return
	}

	go func() {
		defer stream.closeSentOnce.Do(func() { close(stream.closeSent) })

		guest.discardInboundStream(stream.id)

		stream.sendMu.Lock()

		done, err := guest.writer.queueData(value)

		stream.sendMu.Unlock()

		if endScope && stream.scope != nil {
			stream.scope.End()
		}

		if err != nil {
			guest.removeStream(stream)

			return
		}

		select {
		case <-done:
		case <-guest.writer.done:
		}

		guest.removeStream(stream)
	}()
}

func (guest *Guest) endStreamAfterDrain(stream *guestStream, value frame.Frame) {
	if !stream.queueCloseAfterDrain(value) {
		return
	}

	stream.start(guest)
}

func (guest *Guest) writeFinalStreamClose(stream *guestStream, value frame.Frame) {
	stream.sendMu.Lock()

	done, err := guest.writer.queueData(value)

	stream.sendMu.Unlock()

	if err != nil {
		guest.removeStream(stream)

		return
	}

	select {
	case <-done:
	case <-guest.writer.done:
	}

	guest.removeStream(stream)
}

func (guest *Guest) closeStreams() {
	guest.streamMu.Lock()

	streams := make([]*guestStream, 0, len(guest.streams))

	for _, stream := range guest.streams {
		streams = append(streams, stream)
	}

	guest.streams = make(map[uint64]*guestStream)
	guest.streamsByHandle = make(map[core.Handle]*guestStream)

	guest.streamMu.Unlock()

	for _, stream := range streams {
		stream.finish()

		if stream.scope != nil {
			stream.scope.End()
		}
	}
}

func (guest *Guest) cancelHostCalls() {
	guest.hostCallMu.Lock()

	cancels := make([]context.CancelFunc, 0, len(guest.hostCalls))

	for id, cancel := range guest.hostCalls {
		cancels = append(cancels, cancel)

		delete(guest.hostCalls, id)
	}

	guest.hostCallMu.Unlock()

	for _, cancel := range cancels {
		cancel()
	}
}

func (guest *Guest) handleDataPiece(value frame.Frame) error {
	guest.inboundMu.Lock()

	defer guest.inboundMu.Unlock()

	var header struct {
		SID  uint64  `json:"sid"`
		Kind string  `json:"kind"`
		More bool    `json:"more"`
		Size *uint64 `json:"size"`
	}

	if err := decodeHeader(value.Header, &header); err != nil {
		return fmt.Errorf("guest protocol: invalid data header: %w", err)
	}

	if header.SID == 0 {
		return errors.New("guest protocol: data has no positive stream id")
	}

	key := callKey{typeName: "data", id: header.SID}
	partial := guest.inbound[key]

	if partial != nil {
		if _, ok := value.Header["more"]; !ok || !isStreamPieceHeader(value.Header) {
			return fmt.Errorf("guest protocol: continuation of data stream %d has invalid fields", header.SID)
		}

		if partial.discard {
			return guest.finishDataPiece(header.SID, nil, value, partial, header.More)
		}
	}

	stream, ok := guest.stream(header.SID)

	if !ok {
		if !guest.streamIDIssued(header.SID) {
			return fmt.Errorf("guest protocol: data for unknown WebSocket stream %d", header.SID)
		}

		return guest.discardEndedDataPiece(header.SID, key, value, header.Kind, header.More, header.Size, partial)
	}

	if stream.kind != streamWebSocket {
		if !stream.isEnded() {
			return fmt.Errorf("guest protocol: data for unknown WebSocket stream %d", header.SID)
		}

		return guest.discardEndedDataPiece(header.SID, key, value, header.Kind, header.More, header.Size, partial)
	}

	if stream.isEnded() {
		return guest.discardEndedDataPiece(header.SID, key, value, header.Kind, header.More, header.Size, partial)
	}

	stream.mu.Lock()

	accepted := stream.accepted

	stream.mu.Unlock()

	if !accepted {
		return fmt.Errorf("guest protocol: data for pending WebSocket stream %d", header.SID)
	}

	if partial != nil {
		return guest.finishDataPiece(header.SID, stream, value, partial, header.More)
	}

	if header.Kind != "text" && header.Kind != "binary" {
		return fmt.Errorf("guest protocol: WebSocket data stream %d has invalid kind %q", header.SID, header.Kind)
	}

	if !header.More {
		if header.Size != nil {
			return errors.New("guest protocol: unfragmented data has a size field")
		}

		guest.host.Send(stream.handle, websocketMessageType(header.Kind), value.Payload)

		return nil
	}

	if header.Size == nil || *header.Size <= uint64(len(value.Payload)) || *header.Size > uint64(maxHeldBytes) {
		return fmt.Errorf("guest protocol: first data piece on stream %d has an invalid size", header.SID)
	}

	partial = &partialCall{size: int64(*header.Size), fields: value.Header}
	release, accepted := guest.host.HoldOutboundBytes(int64(*header.Size))
	partial.release = release

	if !accepted {
		partial.discard = true

		guest.host.CloseSocketForBudget(stream.handle, "message budget exceeded")
	}

	guest.inbound[key] = partial

	return guest.finishDataPiece(header.SID, stream, value, partial, header.More)
}

func (guest *Guest) discardEndedDataPiece(sid uint64, key callKey, value frame.Frame, kind string, more bool, size *uint64, partial *partialCall) error {
	if partial != nil {
		partial.discard = true
		partial.buffer = nil

		if partial.release != nil {
			partial.release()

			partial.release = nil
		}

		return guest.finishDataPiece(sid, nil, value, partial, more)
	}

	if kind != "text" && kind != "binary" {
		return fmt.Errorf("guest protocol: WebSocket data stream %d has invalid kind %q", sid, kind)
	}

	if !more {
		if size != nil {
			return errors.New("guest protocol: unfragmented data has a size field")
		}

		return nil
	}

	if size == nil || *size <= uint64(len(value.Payload)) || *size > uint64(maxHeldBytes) {
		return fmt.Errorf("guest protocol: first data piece on ended stream %d has an invalid size", sid)
	}

	partial = &partialCall{size: int64(*size), fields: value.Header, discard: true}
	guest.inbound[key] = partial

	return guest.finishDataPiece(sid, nil, value, partial, more)
}

func (guest *Guest) finishDataPiece(sid uint64, stream *guestStream, value frame.Frame, partial *partialCall, more bool) error {
	key := callKey{typeName: "data", id: sid}

	if partial.discard {
		received := partial.size - partial.received

		if received < 0 || int64(len(value.Payload)) > received {
			delete(guest.inbound, key)

			return fmt.Errorf("guest protocol: discarded data stream %d exceeds its declared size", sid)
		}

		partial.received += int64(len(value.Payload))

		if !more {
			delete(guest.inbound, key)

			if partial.received != partial.size {
				return fmt.Errorf("guest protocol: discarded data stream %d ended before its declared size", sid)
			}

			if partial.release != nil {
				partial.release()
			}
		}

		return nil
	}

	if partial.received+int64(len(value.Payload)) > partial.size {
		if partial.release != nil {
			partial.release()
		}

		delete(guest.inbound, key)

		return fmt.Errorf("guest protocol: data stream %d exceeds its declared size", sid)
	}

	partial.received += int64(len(value.Payload))
	partial.buffer = append(partial.buffer, value.Payload...)

	if more {
		return nil
	}

	delete(guest.inbound, key)

	if partial.received != partial.size {
		if partial.release != nil {
			partial.release()
		}

		return fmt.Errorf("guest protocol: data stream %d ended before its declared size", sid)
	}

	if partial.release != nil {
		partial.release()
	}

	var header struct {
		Kind string `json:"kind"`
	}

	if err := decodeHeader(partial.fields, &header); err != nil {
		return err
	}

	if stream == nil {
		return fmt.Errorf("guest protocol: data stream %d outlived its WebSocket", sid)
	}

	guest.host.Send(stream.handle, websocketMessageType(header.Kind), partial.buffer)

	return nil
}

func (guest *Guest) discardInboundStream(sid uint64) {
	guest.inboundMu.Lock()

	defer guest.inboundMu.Unlock()

	partial := guest.inbound[callKey{typeName: "data", id: sid}]

	if partial == nil {
		return
	}

	if !partial.discard {
		partial.received = int64(len(partial.buffer))
	}

	partial.discard = true
	partial.buffer = nil

	if partial.release != nil {
		partial.release()

		partial.release = nil
	}
}

func isStreamPieceHeader(header map[string]json.RawMessage) bool {
	for name := range header {
		switch name {
		case "t", "sid", "more":
			continue
		case "kind", "size", "id", "op", "scope", "code", "reason", "window", "bytes":
			return false
		}
	}

	return messageType(frame.Frame{Header: header}) == "data"
}

func websocketMessageType(kind string) websocket.MessageType {
	if kind == "binary" {
		return websocket.MessageBinary
	}

	return websocket.MessageText
}

func (guest *Guest) handleClose(value frame.Frame) error {
	guest.inboundMu.Lock()

	defer guest.inboundMu.Unlock()

	var header struct {
		SID    uint64 `json:"sid"`
		Code   int    `json:"code"`
		Reason string `json:"reason"`
	}

	if err := decodeHeader(value.Header, &header); err != nil {
		return fmt.Errorf("guest protocol: invalid close header: %w", err)
	}

	if header.SID == 0 {
		return errors.New("guest protocol: close has no positive stream id")
	}

	stream, ok := guest.stream(header.SID)

	if !ok {
		if guest.streamIDIssued(header.SID) {
			guest.releaseInboundStream(header.SID)

			return nil
		}

		return fmt.Errorf("guest protocol: close for unknown WebSocket stream %d", header.SID)
	}

	if stream.isEnded() {
		guest.releaseInboundStream(header.SID)

		return nil
	}

	if stream.kind != streamWebSocket {
		return fmt.Errorf("guest protocol: close for unknown WebSocket stream %d", header.SID)
	}

	if !allowedGuestCloseCode(header.Code) || len(header.Reason) > 123 || !utf8.ValidString(header.Reason) {
		return fmt.Errorf("guest protocol: invalid WebSocket close on stream %d", header.SID)
	}

	guest.releaseInboundStream(header.SID)
	guest.host.CloseSocket(stream.handle, header.Code, header.Reason)
	guest.removeStream(stream)

	if stream.scope != nil {
		stream.scope.End()
	}

	return nil
}

func (guest *Guest) releaseInboundStream(sid uint64) {
	key := callKey{typeName: "data", id: sid}

	if partial := guest.inbound[key]; partial != nil {
		if partial.release != nil {
			partial.release()
		}

		delete(guest.inbound, key)
	}
}

func allowedGuestCloseCode(code int) bool {
	switch code {
	case 1000, 1001, 1003, 1007, 1008, 1009, 1011, 1012, 1013:
		return true
	default:
		return code >= 4000 && code <= 4999
	}
}
