package core

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
)

const (
	websocketQueueByteLimit = 256 << 10
	// websocketFirstReadSize is the first buffer of a message read; most messages fit in it.
	websocketFirstReadSize = 512
	// websocketReadChunkSize caps how much a message buffer grows at a time.
	websocketReadChunkSize          = 32 << 10
	websocketWriteLimit             = 2 * time.Second
	maxWebSocketRefusalMessageBytes = 512
	// websocketIdleProbeInterval is how often a socket that nobody reads pings its peer to find out if it has gone.
	websocketIdleProbeInterval = 10 * time.Second
)

type outgoingMessage struct {
	kind      websocket.MessageType
	data      []byte
	queueCost int64
	next      *outgoingMessage
}

type socketDecision struct {
	accept  bool
	status  int
	message string
}

type socketConn struct {
	host             *Host
	handle           Handle
	request          Request
	connectionMu     sync.RWMutex
	connection       *websocket.Conn
	receiveRequests  chan struct{}
	writeWake        chan struct{}
	done             chan struct{}
	closeOnce        sync.Once
	closeEvent       sync.Once
	closed           atomic.Bool
	closeRequested   atomic.Bool
	closeCode        atomic.Int32
	receivePending   atomic.Bool
	idle             atomic.Bool
	probing          atomic.Bool
	acceptDecision   chan socketDecision
	decisionMade     atomic.Bool
	descriptorPermit func()
	descriptorOnce   sync.Once
	queueMu          sync.Mutex
	writeHead        *outgoingMessage
	writeTail        *outgoingMessage
	queuedBytes      int64
	closePending     bool
	closeReason      string
	readMu           sync.Mutex
	readBytes        int64
	readAcks         chan struct{}
}

var errWebSocketBudgetExceeded = errors.New("WebSocket read budget exceeded")

func (host *Host) serveWebSocket(writer http.ResponseWriter, request *http.Request, route routeMatch) {
	descriptorPermit, err := host.config.Limiter.AcquireDescriptors(1)
	if err != nil {
		http.Error(writer, "WebSocket descriptor limit reached", http.StatusServiceUnavailable)

		return
	}

	socket := &socketConn{
		host:   host,
		handle: host.newHandle(),
		request: Request{
			Method:   request.Method,
			Path:     request.URL.Path,
			RawQuery: request.URL.RawQuery,
			Headers:  request.Header.Clone(),
			Protocol: request.Header.Get("Sec-WebSocket-Protocol"),
		},
		receiveRequests:  make(chan struct{}, 1),
		writeWake:        make(chan struct{}, 1),
		done:             make(chan struct{}),
		acceptDecision:   make(chan socketDecision, 1),
		descriptorPermit: descriptorPermit,
		readAcks:         make(chan struct{}, 1),
	}

	host.socketMu.Lock()

	if host.stopping.Load() {
		host.socketMu.Unlock()
		socket.releaseDescriptor()
		http.Error(writer, "host is stopping", http.StatusServiceUnavailable)

		return
	}

	host.sockets[socket.handle] = socket

	host.socketMu.Unlock()

	if !route.acceptHook {
		connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{Subprotocols: websocketSubprotocols(request.Header.Get("Sec-WebSocket-Protocol"))})
		if err != nil {
			socket.abortPending()
			host.removeSocket(socket.handle)

			return
		}

		connection.SetReadLimit(route.maxBytes)
		socket.connectionMu.Lock()

		socket.connection = connection

		socket.connectionMu.Unlock()

		if socket.closed.Load() {
			_ = connection.CloseNow()

			return
		}

		go socket.readLoop()

		go socket.writeLoop()

		openContext, cancel := context.WithTimeout(request.Context(), host.config.RequestTimeout)
		opened := host.send(internalEvent{kind: internalSocketOpened, handle: socket.handle, route: route.id}, openContext)

		cancel()

		if !opened {
			socket.closeNow()
		}

		<-socket.done

		return
	}

	acceptContext, cancel := context.WithTimeout(request.Context(), host.config.AcceptTimeout)

	defer cancel()

	opened := host.send(internalEvent{kind: internalSocketOpened, handle: socket.handle, route: route.id}, acceptContext)

	if !opened {
		socket.endDecision(socketDecision{status: http.StatusServiceUnavailable})
		socket.abortPending()
		host.removeSocket(socket.handle)

		if request.Context().Err() == nil && host.ctx.Err() == nil {
			writeWebSocketRefusal(writer, http.StatusServiceUnavailable, "")
		}

		return
	}

	var decision socketDecision

	select {
	case decision = <-socket.acceptDecision:
	case <-acceptContext.Done():
		if request.Context().Err() != nil {
			socket.endDecision(socketDecision{status: http.StatusServiceUnavailable})
			socket.abortPendingAndNotify()
			host.removeSocket(socket.handle)

			return
		}

		if host.ctx.Err() != nil {
			socket.endDecision(socketDecision{status: http.StatusServiceUnavailable})
			socket.abortPending()
			host.removeSocket(socket.handle)

			return
		}

		var usedFallback bool
		decision, usedFallback = socket.endDecision(socketDecision{status: http.StatusServiceUnavailable})

		if usedFallback && !decision.accept {
			socket.abortPendingAndNotify()
		}
	case <-host.ctx.Done():
		socket.endDecision(socketDecision{status: http.StatusServiceUnavailable})
		socket.abortPending()
		host.removeSocket(socket.handle)

		return
	}

	if !decision.accept {
		socket.abortPending()
		host.removeSocket(socket.handle)
		writeWebSocketRefusal(writer, decision.status, decision.message)

		return
	}

	connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{Subprotocols: websocketSubprotocols(request.Header.Get("Sec-WebSocket-Protocol"))})
	if err != nil {
		socket.abortPendingAndNotify()
		host.removeSocket(socket.handle)

		return
	}

	connection.SetReadLimit(route.maxBytes)
	socket.connectionMu.Lock()

	socket.connection = connection

	socket.connectionMu.Unlock()

	if socket.closed.Load() {
		_ = connection.CloseNow()

		return
	}

	go socket.readLoop()

	go socket.writeLoop()

	<-socket.done
}

func writeWebSocketRefusal(writer http.ResponseWriter, status int, message string) {
	if message == "" {
		message = "websocket refused"
	}

	message = strings.ToValidUTF8(message, "\uFFFD")

	if len(message) > maxWebSocketRefusalMessageBytes {
		message = message[:maxWebSocketRefusalMessageBytes]

		for !utf8.ValidString(message) {
			message = message[:len(message)-1]
		}
	}

	body, _ := json.Marshal(struct {
		Error string `json:"error"`
	}{Error: message})
	body = append(body, '\n')

	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(status)

	_, _ = writer.Write(body)
}

func websocketSubprotocols(header string) []string {
	if header == "" {
		return nil
	}

	values := strings.Split(header, ",")
	protocols := make([]string, 0, len(values))

	for _, value := range values {
		if protocol := strings.TrimSpace(value); protocol != "" {
			protocols = append(protocols, protocol)
		}
	}

	return protocols
}

// AcceptSocket completes an opening socket. It returns false if the opening has ended or a decision was already made.
func (host *Host) AcceptSocket(handle Handle) bool {
	socket, ok := host.socket(handle)

	if !ok || !socket.decisionMade.CompareAndSwap(false, true) {
		return false
	}

	socket.acceptDecision <- socketDecision{accept: true}

	return true
}

func (socket *socketConn) endDecision(fallback socketDecision) (socketDecision, bool) {
	if socket.decisionMade.CompareAndSwap(false, true) {
		return fallback, true
	}

	return <-socket.acceptDecision, false
}

// SocketRequest returns the opening upgrade request for a live WebSocket handle.
func (host *Host) SocketRequest(handle Handle) (Request, bool) {
	socket, ok := host.socket(handle)

	if !ok {
		return Request{}, false
	}

	request := socket.request
	request.Headers = request.Headers.Clone()

	return request, true
}

// RefuseSocket rejects an opening WebSocket before the HTTP upgrade.
func (host *Host) RefuseSocket(handle Handle, status int, message string) bool {
	socket, ok := host.socket(handle)

	if !ok || !socket.decisionMade.CompareAndSwap(false, true) {
		return false
	}

	if !allowedWebSocketRefusal(status) {
		status = http.StatusServiceUnavailable
	}

	socket.acceptDecision <- socketDecision{status: status, message: message}

	return true
}

func allowedWebSocketRefusal(status int) bool {
	switch status {
	case http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusConflict, http.StatusTooManyRequests, http.StatusServiceUnavailable:
		return true
	default:
		return false
	}
}

func (socket *socketConn) readLoop() {
	for {
		if !socket.waitForReceive() {
			return
		}

		kind, reader, err := socket.connection.Reader(socket.host.ctx)
		if err != nil {
			code := int(websocket.CloseStatus(err))

			if errors.Is(err, websocket.ErrMessageTooBig) {
				code = int(websocket.StatusMessageTooBig)
			}

			socket.finishClose(code, err)

			return
		}

		data, charged, err := socket.readMessage(reader)
		if err != nil {
			if errors.Is(err, errWebSocketBudgetExceeded) {
				socket.requestClose(int(websocket.StatusTryAgainLater), "message budget exceeded", websocket1013Budget)

				return
			}

			code := int(websocket.CloseStatus(err))

			if errors.Is(err, websocket.ErrMessageTooBig) {
				code = int(websocket.StatusMessageTooBig)
			}

			socket.finishClose(code, err)

			return
		}

		socket.setReadCharge(charged)

		if !socket.host.send(internalEvent{kind: internalSocketMessage, handle: socket.handle, messageType: kind, data: data}) {
			socket.completeRead()

			return
		}

		select {
		case <-socket.readAcks:
		case <-socket.done:
			return
		}
	}
}

// waitForReceive waits until the guest asks for the next message, and returns false when the socket ends first.
// While it waits nothing reads the connection, so a close from the peer is not seen: a guest whose credit window is
// used up, or a handler that never receives, would keep the stream and its read charge after the peer has gone. A
// ping every interval finds that out, because the write to a departed peer fails.
func (socket *socketConn) waitForReceive() bool {
	interval := socket.host.config.idleProbeInterval

	if interval <= 0 {
		interval = websocketIdleProbeInterval
	}

	ticker := time.NewTicker(interval)

	defer ticker.Stop()

	socket.idle.Store(true)

	defer socket.idle.Store(false)

	for {
		select {
		case <-socket.done:
			return false
		case <-socket.receiveRequests:
			return true
		case <-ticker.C:
			socket.probeIdle(min(interval, websocketWriteLimit))
		}
	}
}

// probeIdle pings the peer of a socket that nobody reads; at most one probe runs at a time. The pong is never
// read here, so the wait for it always runs out: only an error before the probe's own limit means the write failed,
// and the stream ends as a peer that went away (1006). A write slower than the limit makes the connection close
// itself, and the next probe then fails at once. If the guest asked for a message while the probe ran, the read now
// running sees the end itself and learns the peer's close code, which the probe can not know.
func (socket *socketConn) probeIdle(limit time.Duration) {
	if socket.closed.Load() || socket.closeRequested.Load() || !socket.probing.CompareAndSwap(false, true) {
		return
	}

	go func() {
		defer socket.probing.Store(false)

		ctx, cancel := context.WithTimeout(socket.host.ctx, limit)
		err := socket.connection.Ping(ctx)
		expired := ctx.Err() != nil

		cancel()

		// A close the host asked for, or one already under way, ends the socket through its own path and code.
		if err == nil || expired || !socket.idle.Load() || socket.closed.Load() || socket.closeRequested.Load() {
			return
		}

		socket.finishClose(int(websocket.StatusAbnormalClosure), err)
	}()
}

// readMessage reads straight into the message, which starts small and grows as the reads fill it. A buffer of the
// read chunk's size for every message made the garbage collector run every few dozen messages, and on a slow router
// that cost more CPU than the message itself.
func (socket *socketConn) readMessage(reader io.Reader) ([]byte, int64, error) {
	message := make([]byte, 0, websocketFirstReadSize)
	var charged int64

	for {
		if len(message) == cap(message) {
			message = slices.Grow(message, min(cap(message), websocketReadChunkSize))
		}

		count, err := reader.Read(message[len(message):cap(message)])

		if count > 0 {
			if !socket.host.budget.Reserve(int64(count)) {
				socket.host.budget.Release(charged)

				return nil, 0, errWebSocketBudgetExceeded
			}

			charged += int64(count)
			message = message[:len(message)+count]
		}

		if err != nil {
			if errors.Is(err, io.EOF) {
				return message, charged, nil
			}

			socket.host.budget.Release(charged)

			return nil, 0, err
		}
	}
}

func (socket *socketConn) setReadCharge(size int64) {
	socket.readMu.Lock()

	socket.readBytes = size

	socket.readMu.Unlock()
}

func (socket *socketConn) takeReadCharge() int64 {
	socket.readMu.Lock()

	defer socket.readMu.Unlock()

	charged := socket.readBytes
	socket.readBytes = 0

	return charged
}

func (socket *socketConn) completeRead() {
	socket.readMu.Lock()

	charged := socket.readBytes
	socket.readBytes = 0

	socket.readMu.Unlock()

	if charged > 0 {
		socket.host.budget.Release(charged)
	}

	select {
	case socket.readAcks <- struct{}{}:
	default:
	}
}

func (socket *socketConn) writeLoop() {
	for {
		message, closeCode, closeReason, isClose, ok := socket.dequeueMessage()

		if !ok {
			select {
			case <-socket.done:
				return
			case <-socket.writeWake:
				continue
			}
		}

		if isClose {
			if delay := socket.host.config.beforeSocketCloseWrite; delay != nil {
				delay()
			}

			_ = socket.connection.Close(websocket.StatusCode(closeCode), closeReason)

			socket.finishClose(closeCode, nil)

			return
		}

		if socket.closed.Load() {
			socket.releaseReserved(message.queueCost)

			return
		}

		ctx, cancel := context.WithTimeout(socket.host.ctx, websocketWriteLimit)
		err := socket.connection.Write(ctx, message.kind, message.data)

		cancel()
		socket.releaseReserved(message.queueCost)

		if err != nil {
			socket.finishClose(int(websocket.StatusAbnormalClosure), err)

			return
		}
	}
}

func (socket *socketConn) closeNow() {
	socket.connectionMu.RLock()

	connection := socket.connection

	socket.connectionMu.RUnlock()

	var closeConnection *websocket.Conn

	socket.closeOnce.Do(func() {
		socket.closeCode.Store(int32(websocket.StatusAbnormalClosure))
		socket.closed.Store(true)
		close(socket.done)

		closeConnection = connection
	})
	socket.releaseDescriptor()
	socket.completeRead()
	socket.discardQueued()
	socket.notifyClosed(int(socket.closeCode.Load()), nil)

	if closeConnection != nil {
		go func() {
			_ = closeConnection.CloseNow()
		}()
	}
}

func (socket *socketConn) finishClose(code int, err error) {
	// A close the host asked for keeps its code. The read loop can see the connection die first, with no code
	// of its own, and the guest would learn 1006 for a close that was 1012 (the host is stopping).
	if socket.closeRequested.Load() {
		if requested := int(socket.closeCode.Load()); requested > 0 {
			code = requested
		}
	}

	socket.connectionMu.RLock()

	connection := socket.connection

	socket.connectionMu.RUnlock()

	socket.closeOnce.Do(func() {
		socket.closeCode.Store(int32(code))
		socket.closed.Store(true)
		close(socket.done)

		if connection != nil {
			_ = connection.CloseNow()
		}
	})
	socket.releaseDescriptor()
	socket.completeRead()
	socket.discardQueued()
	socket.notifyClosed(int(socket.closeCode.Load()), err)
}

func (socket *socketConn) abortPending() {
	socket.closeOnce.Do(func() {
		socket.closeCode.Store(int32(websocket.StatusAbnormalClosure))
		socket.closed.Store(true)
		close(socket.done)
	})
	socket.releaseDescriptor()
	socket.completeRead()
	socket.discardQueued()
}

func (socket *socketConn) abortPendingAndNotify() {
	socket.abortPending()
	socket.notifyClosed(int(socket.closeCode.Load()), nil)
}

func (socket *socketConn) releaseDescriptor() {
	socket.descriptorOnce.Do(func() {
		if socket.descriptorPermit != nil {
			socket.descriptorPermit()
		}
	})
}

func (socket *socketConn) dequeueMessage() (*outgoingMessage, int, string, bool, bool) {
	socket.queueMu.Lock()

	defer socket.queueMu.Unlock()

	if message := socket.writeHead; message != nil {
		socket.writeHead = message.next

		if socket.writeHead == nil {
			socket.writeTail = nil
		}

		message.next = nil
		socket.queuedBytes -= message.queueCost

		if socket.queuedBytes < 0 {
			socket.queuedBytes = 0
		}

		return message, 0, "", false, true
	}

	if socket.closePending {
		code := int(socket.closeCode.Load())
		reason := socket.closeReason
		socket.closePending = false
		socket.closeReason = ""

		return nil, code, reason, true, true
	}

	return nil, 0, "", false, false
}

func (socket *socketConn) releaseReserved(size int64) {
	if size > 0 {
		socket.host.budget.Release(size)
	}
}

func (socket *socketConn) discardQueued() {
	socket.queueMu.Lock()
	socket.discardQueuedLocked()
	socket.queueMu.Unlock()
}

func (socket *socketConn) discardQueuedLocked() {
	for message := socket.writeHead; message != nil; {
		next := message.next

		socket.queuedBytes -= message.queueCost

		socket.releaseReserved(message.queueCost)

		message.next = nil
		message = next
	}

	socket.writeHead = nil
	socket.writeTail = nil
	socket.queuedBytes = 0
	socket.closePending = false
	socket.closeReason = ""
}

func (socket *socketConn) requestClose(code int, reason string, cause websocket1013Cause) bool {
	socket.queueMu.Lock()

	if socket.closed.Load() || socket.closeRequested.Load() {
		socket.queueMu.Unlock()

		return false
	}

	socket.closeRequested.Store(true)
	socket.closeCode.Store(int32(code))

	socket.host.counters.recordWebSocketClose1013(cause)

	socket.discardQueuedLocked()
	socket.enqueueCloseLocked(reason)

	socket.queueMu.Unlock()

	return true
}

func (socket *socketConn) enqueueCloseLocked(reason string) {
	socket.closePending = true
	socket.closeReason = reason

	socket.wakeWriterLocked()
}

func (socket *socketConn) wakeWriterLocked() {
	select {
	case socket.writeWake <- struct{}{}:
	default:
		// A pending wake means the writer will inspect every queued item before sleeping again.
	}
}

func (socket *socketConn) notifyClosed(code int, err error) {
	socket.closeEvent.Do(func() {
		go socket.host.send(internalEvent{kind: internalSocketClosed, handle: socket.handle, closeCode: code, err: err})
	})
}

func (host *Host) socket(handle Handle) (*socketConn, bool) {
	host.socketMu.Lock()

	defer host.socketMu.Unlock()

	socket, ok := host.sockets[handle]

	return socket, ok && !socket.closed.Load()
}

func (host *Host) socketExists(handle Handle) bool {
	_, ok := host.socket(handle)

	return ok
}

func (host *Host) removeSocket(handle Handle) {
	host.socketMu.Lock()
	delete(host.sockets, handle)
	host.socketMu.Unlock()
}

func (host *Host) completeSocketRead(handle Handle) {
	host.socketMu.Lock()

	socket := host.sockets[handle]

	host.socketMu.Unlock()

	if socket != nil {
		socket.completeRead()
	}
}

func (host *Host) closeSocket(handle Handle) {
	if socket, ok := host.socket(handle); ok {
		socket.closeNow()
	}
}

// Receive asks the reader for one WebSocket message. It never reads ahead.
func (host *Host) Receive(handle Handle) bool {
	socket, ok := host.socket(handle)

	if !ok || !socket.receivePending.CompareAndSwap(false, true) {
		return false
	}

	select {
	case socket.receiveRequests <- struct{}{}:
		return true
	default:
		socket.receivePending.Store(false)

		return false
	}
}

// Send queues one WebSocket message without blocking the event loop.
func (host *Host) Send(handle Handle, kind websocket.MessageType, data []byte) bool {
	socket, ok := host.socket(handle)

	if !ok || (kind != websocket.MessageText && kind != websocket.MessageBinary) {
		return false
	}

	socket.queueMu.Lock()

	if socket.closed.Load() || socket.closeRequested.Load() {
		socket.queueMu.Unlock()

		return false
	}

	if socket.queuedBytes >= int64(websocketQueueByteLimit) {
		socket.queueMu.Unlock()
		socket.requestClose(int(websocket.StatusTryAgainLater), "message queue full", websocket1013Queue)

		return false
	}

	queueCost := int64(len(data)) + MessageOverheadBytes

	if !host.budget.Reserve(queueCost) {
		socket.queueMu.Unlock()
		socket.requestClose(int(websocket.StatusTryAgainLater), "message budget exceeded", websocket1013Budget)

		return false
	}

	message := &outgoingMessage{kind: kind, data: append([]byte(nil), data...), queueCost: queueCost}

	if socket.writeTail == nil {
		socket.writeHead = message
	} else {
		socket.writeTail.next = message
	}

	socket.writeTail = message
	socket.queuedBytes += queueCost

	socket.wakeWriterLocked()

	socket.queueMu.Unlock()

	return true
}

// CloseSocket asks the socket to close with a WebSocket code and reason.
func (host *Host) CloseSocket(handle Handle, code int, reason string) bool {
	return host.closeSocketWithCause(handle, code, reason, 0)
}

// CloseSocketForBudget closes the socket with 1013 and records the budget refusal.
func (host *Host) CloseSocketForBudget(handle Handle, reason string) bool {
	return host.closeSocketWithCause(handle, int(websocket.StatusTryAgainLater), reason, websocket1013Budget)
}

func (host *Host) closeSocketWithCause(handle Handle, code int, reason string, cause websocket1013Cause) bool {
	socket, ok := host.socket(handle)

	if !ok {
		return false
	}

	socket.queueMu.Lock()

	if socket.closed.Load() || socket.closeRequested.Load() {
		socket.queueMu.Unlock()

		return false
	}

	socket.closeRequested.Store(true)
	socket.closeCode.Store(int32(code))

	if cause != 0 {
		host.counters.recordWebSocketClose1013(cause)
	}

	socket.enqueueCloseLocked(reason)

	socket.queueMu.Unlock()

	return true
}

func (host *Host) finishReceive(handle Handle) {
	if socket, ok := host.socket(handle); ok {
		socket.receivePending.Store(false)
	}
}
