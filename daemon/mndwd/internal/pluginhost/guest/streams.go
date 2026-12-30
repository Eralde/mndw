package guest

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"unicode/utf8"

	"github.com/coder/websocket"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
	"mndwd/internal/pluginhost/services"
)

type streamKind uint8

const (
	streamWebSocket streamKind = iota + 1
	streamProcess
	streamEvents
)

type streamMessage struct {
	data        []byte
	kind        websocket.MessageType
	releaseRead bool
}

type streamQueueOutcome uint8

const (
	streamQueueQueued streamQueueOutcome = iota
	streamQueueClosing
	streamQueueFull
)

type guestStream struct {
	id          uint64
	kind        streamKind
	handle      core.Handle
	scope       *core.Scope
	stdout      string
	credits     creditWindow
	budget      *core.Budget
	events      services.EventsSubscription
	closeSource func()

	mu           sync.Mutex
	held         int64
	sendMu       sync.Mutex
	closing      bool
	reading      bool
	sending      bool
	done         chan struct{}
	wake         chan struct{}
	messages     chan streamMessage
	ended        bool
	accepted     bool
	pendingClose *frame.Frame
	startOnce    sync.Once
	finishOnce   sync.Once
}

func newGuestStream(id uint64, kind streamKind, handle core.Handle, scope *core.Scope, stdout string, requestedWindow *uint64) *guestStream {
	credits, _ := newCreditWindow(requestedWindow)

	return newGuestStreamWithCredits(id, kind, handle, scope, stdout, credits)
}

func newGuestStreamWithCredits(id uint64, kind streamKind, handle core.Handle, scope *core.Scope, stdout string, credits creditWindow) *guestStream {
	return &guestStream{
		id:       id,
		kind:     kind,
		handle:   handle,
		scope:    scope,
		stdout:   stdout,
		credits:  credits,
		done:     make(chan struct{}),
		wake:     make(chan struct{}, 1),
		messages: make(chan streamMessage, 1),
	}
}

func (guest *Guest) addStream(stream *guestStream) {
	guest.streamMu.Lock()

	guest.streams[stream.id] = stream

	if stream.kind != streamEvents {
		guest.streamsByHandle[stream.handle] = stream
	}

	stream.budget = guest.budget

	guest.streamMu.Unlock()
}

func (guest *Guest) addEventsStream(stream *guestStream) bool {
	guest.streamMu.Lock()

	defer guest.streamMu.Unlock()

	if guest.closing.Load() {
		return false
	}

	guest.streams[stream.id] = stream
	stream.budget = guest.budget

	return true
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

	if stream.kind != streamEvents {
		delete(guest.streamsByHandle, stream.handle)
	}

	guest.streamMu.Unlock()
	stream.finish()
}

func (stream *guestStream) finish() bool {
	finished := false
	var closeSource func()

	stream.finishOnce.Do(func() {
		stream.mu.Lock()

		stream.closing = true
		held := stream.held
		stream.held = 0
		closeSource = stream.closeSource

		close(stream.done)
		stream.mu.Unlock()

		if closeSource != nil {
			closeSource()
		}

		stream.releaseToBudget(held)

		finished = true
	})

	return finished
}

// hold records size bytes that the stream keeps charged to the plugin budget until the guest returns
// credit for them or the stream ends. It records nothing and reports false once the stream has ended.
func (stream *guestStream) hold(size int64) bool {
	stream.mu.Lock()

	defer stream.mu.Unlock()

	if stream.closing {
		return false
	}

	stream.held += size

	return true
}

// holdAndEnqueue charges a socket message and queues it without allowing stream close to split the operation.
func (stream *guestStream) holdAndEnqueue(size int64, message streamMessage) streamQueueOutcome {
	stream.mu.Lock()

	if stream.closing {
		stream.reading = false

		stream.mu.Unlock()

		return streamQueueClosing
	}

	stream.held += size

	select {
	case stream.messages <- message:
		stream.reading = false

		stream.mu.Unlock()
		stream.signal()

		return streamQueueQueued
	default:
		stream.reading = false

		stream.mu.Unlock()

		return streamQueueFull
	}
}

// creditReturned gives back the held bytes that a credit of size covers. A credit can be larger than what the
// stream holds: bytes-mode output is never charged, and a message may have been refused before it was held.
// So it releases at most what the stream holds. The clamp to the plugin budget only keeps the uint64 to
// int64 conversion safe; a credit is already bounded by the stream's outstanding bytes.
func (stream *guestStream) creditReturned(size uint64) {
	stream.mu.Lock()

	given := min(int64(min(size, uint64(core.PluginBudgetBytes))), stream.held)
	stream.held -= given

	stream.mu.Unlock()

	stream.releaseToBudget(given)
}

func (stream *guestStream) releaseToBudget(size int64) {
	if size > 0 && stream.budget != nil {
		stream.budget.Release(size)
	}
}

func (stream *guestStream) signal() {
	select {
	case stream.wake <- struct{}{}:
	default:
	}
}

// charge counts a message the stream is about to send. It reports false once the stream has ended.
func (stream *guestStream) charge(size uint64) bool {
	stream.mu.Lock()

	defer stream.mu.Unlock()

	if stream.closing {
		return false
	}

	stream.credits.charge(size)

	return true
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
	case core.EventSocketClosed:
		guest.cancelPendingOpen(event.Handle)

		if guest.host.Stopping() {
			// Shutdown ends every WebSocket stream; the guest learns it from `shutdown`, not from a close.
			guest.removeStream(stream)

			if stream.scope != nil {
				stream.scope.End()
			}

			return
		}

		code := event.CloseCode

		if code <= 0 {
			code = 1006
		}

		fields := map[string]any{"sid": stream.id, "code": code}

		guest.endStream(stream, makeFrame("close", fields, nil), true)
	case core.EventProcessLine:
		if !guest.holdProcessOutput(stream, len(event.Line)) {
			return
		}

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

// holdProcessOutput charges a process line, its length plus messageOverhead, to the plugin budget until
// the guest returns its credit. An empty line is charged too. A line that does not fit is dropped and counted in the stream's close, and the next line is read.
func (guest *Guest) holdProcessOutput(stream *guestStream, length int) bool {
	size := int64(messageCost(length))

	if !guest.budget.Reserve(size) {
		guest.host.CountDroppedLine(stream.handle)
		stream.readComplete()
		stream.start(guest)
		stream.signal()

		return false
	}

	if !stream.hold(size) {
		guest.budget.Release(size)

		return false
	}

	return true
}

// handleTimerEvent writes one firing. A repeating timer keeps at most one firing queued: while its last firing waits
// in the control lane, not yet taken for writing, the next ones are dropped. The writer clears the mark as it takes
// the firing, so a firing the guest has received never holds back the next one. The firing is queued under timerMu,
// so a timer.cancel that has not yet taken the lock queues its ok after it, and one that has finds no timer here.
func (guest *Guest) handleTimerEvent(event core.Event) {
	guest.timerMu.Lock()

	timerID, exists := guest.timerIDs[event.Handle]

	if !exists {
		guest.timerMu.Unlock()

		return
	}

	timer := guest.timers[timerID]

	switch {
	case !timer.repeating:
		delete(guest.timerIDs, event.Handle)
		delete(guest.timers, timerID)
	case !timer.queued.CompareAndSwap(false, true):
		guest.timerMu.Unlock()

		return
	}

	if testTimerEventGap != nil {
		testTimerEventGap()
	}

	var taken func()

	if timer.repeating {
		taken = func() { timer.queued.Store(false) }
	}

	_, err := guest.writer.queueControlTaken(taken, makeFrame("timer", map[string]any{
		"timerId": timerID,
		"atMs":    event.At.UnixMilli(),
	}, nil))

	guest.timerMu.Unlock()

	if err != nil {
		guest.fail(fmt.Errorf("send timer event: %w", err))
	}
}

// Test hooks for the order of a firing and a timer.cancel: testTimerEventGap runs between taking a firing and
// queueing it (under timerMu), testTimerCancelEntry when a timer.cancel arrives. Both are nil outside tests.
var (
	testTimerEventGap    func()
	testTimerCancelEntry func()
)

var _ core.SocketMessageHandler = (*Guest)(nil)

// SocketMessage queues a browser message and keeps it charged until its last frame is written to the guest.
func (guest *Guest) SocketMessage(event core.Event) bool {
	stream, ok := guest.streamForHandle(event.Handle)

	if !ok {
		return false
	}

	return guest.queueSocketMessage(stream, event)
}

func (guest *Guest) queueSocketMessage(stream *guestStream, event core.Event) bool {
	// The message stays charged to the plugin budget until the guest returns its credit. The host read charged its
	// length; its messageOverhead is added here, and a message that cannot get it is refused like one that did not fit
	// while it was read.
	charged := guest.host.TakeSocketReadCharge(event.Handle)

	if !guest.budget.Reserve(int64(messageOverhead)) {
		stream.releaseToBudget(charged)
		guest.host.CloseSocketForBudget(event.Handle, "message budget exceeded")

		return false
	}

	charged += int64(messageOverhead)

	switch stream.holdAndEnqueue(charged, streamMessage{
		data: event.Data, kind: event.MessageType, releaseRead: true,
	}) {
	case streamQueueQueued:
		stream.start(guest)

		return true
	case streamQueueClosing:
		stream.releaseToBudget(charged)

		return false
	case streamQueueFull:
		guest.fail(fmt.Errorf("guest protocol: WebSocket stream %d has an unconsumed message", stream.id))

		return false
	}

	return false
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

	if stream.closing || stream.ended || stream.reading || !stream.credits.canRead() || len(stream.messages) != 0 {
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
	case streamEvents:
		payload, err := stream.events.Next(context.Background())
		if err != nil {
			stream.readComplete()

			if !stream.isEnded() {
				guest.endStream(stream, makeFrame("close", map[string]any{"sid": stream.id, "reason": "closed"}, nil), false)
			}

			return
		}

		switch stream.holdAndEnqueue(0, streamMessage{data: payload}) {
		case streamQueueQueued:
		case streamQueueClosing:
			return
		case streamQueueFull:
			guest.fail(fmt.Errorf("guest protocol: event stream %d has an unconsumed event", stream.id))

			return
		}
	}
}

var errStreamClosing = errors.New("stream is closing")

func (guest *Guest) sendStreamMessage(stream *guestStream, message streamMessage) error {
	data := message.data

	if len(data) > frame.MaxPayloadBytes {
		return fmt.Errorf("stream message exceeds %d bytes", frame.MaxPayloadBytes)
	}

	// Nothing waits for credit here: the read that produced this message already found the remainder
	// above zero, and the message goes out whole. Its credit brings the remainder back.
	if !stream.charge(messageCost(len(data))) {
		return errStreamClosing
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

	guest.sendFinishedStreamClose(stream, value, endScope)
}

func (guest *Guest) sendFinishedStreamClose(stream *guestStream, value frame.Frame, endScope bool) {

	go func() {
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
		case writeErr := <-done:
			_ = writeErr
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
	case writeErr := <-done:
		_ = writeErr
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

func (guest *Guest) handleData(value frame.Frame) error {
	var header struct {
		SID  uint64 `json:"sid"`
		Kind string `json:"kind"`
	}

	if err := decodeHeader(value.Header, &header); err != nil {
		return fmt.Errorf("guest protocol: invalid data header: %w", err)
	}

	if header.SID == 0 {
		return errors.New("guest protocol: data has no positive stream id")
	}

	stream, ok := guest.stream(header.SID)

	if !ok {
		if !guest.streamIDIssued(header.SID) {
			return fmt.Errorf("guest protocol: data for unknown WebSocket stream %d", header.SID)
		}

		return nil
	}

	if stream.kind != streamWebSocket {
		if !stream.isEnded() {
			return fmt.Errorf("guest protocol: data for unknown WebSocket stream %d", header.SID)
		}

		return nil
	}

	if stream.isEnded() {
		return nil
	}

	stream.mu.Lock()

	accepted := stream.accepted

	stream.mu.Unlock()

	if !accepted {
		return fmt.Errorf("guest protocol: data for pending WebSocket stream %d", header.SID)
	}

	if header.Kind != "text" && header.Kind != "binary" {
		return fmt.Errorf("guest protocol: WebSocket data stream %d has invalid kind %q", header.SID, header.Kind)
	}

	guest.host.Send(stream.handle, websocketMessageType(header.Kind), value.Payload)

	return nil
}

func websocketMessageType(kind string) websocket.MessageType {
	if kind == "binary" {
		return websocket.MessageBinary
	}

	return websocket.MessageText
}

func (guest *Guest) handleClose(value frame.Frame) error {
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
			return nil
		}

		return fmt.Errorf("guest protocol: close for unknown WebSocket stream %d", header.SID)
	}

	if stream.isEnded() {
		return nil
	}

	if stream.kind != streamWebSocket {
		return fmt.Errorf("guest protocol: close for unknown WebSocket stream %d", header.SID)
	}

	if !allowedGuestCloseCode(header.Code) || len(header.Reason) > 123 || !utf8.ValidString(header.Reason) {
		return fmt.Errorf("guest protocol: invalid WebSocket close on stream %d", header.SID)
	}

	guest.host.CloseSocket(stream.handle, header.Code, header.Reason)
	guest.removeStream(stream)

	if stream.scope != nil {
		stream.scope.End()
	}

	return nil
}

func allowedGuestCloseCode(code int) bool {
	switch code {
	case 1000, 1001, 1003, 1007, 1008, 1009, 1011, 1012, 1013:
		return true
	default:
		return code >= 4000 && code <= 4999
	}
}
