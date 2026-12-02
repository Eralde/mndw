package core

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

const (
	websocketQueueSize  = 64
	websocketWriteLimit = 2 * time.Second
)

type outgoingMessage struct {
	kind        websocket.MessageType
	data        []byte
	close       bool
	closeCode   int
	closeReason string
}

type socketConn struct {
	host            *Host
	handle          Handle
	connection      *websocket.Conn
	receiveRequests chan struct{}
	writes          chan outgoingMessage
	done            chan struct{}
	closeOnce       sync.Once
	closeEvent      sync.Once
	closed          atomic.Bool
	closeRequested  atomic.Bool
	closeCode       atomic.Int32
	receivePending  bool
}

func (host *Host) serveWebSocket(writer http.ResponseWriter, request *http.Request, route routeMatch) {
	connection, err := websocket.Accept(writer, request, &websocket.AcceptOptions{})
	if err != nil {
		return
	}

	connection.SetReadLimit(route.maxBytes)

	socket := &socketConn{
		host:            host,
		handle:          host.newHandle(),
		connection:      connection,
		receiveRequests: make(chan struct{}, 1),
		writes:          make(chan outgoingMessage, websocketQueueSize+1),
		done:            make(chan struct{}),
	}

	host.socketMu.Lock()

	if host.stopping.Load() {
		host.socketMu.Unlock()

		_ = connection.CloseNow()

		return
	}

	host.sockets[socket.handle] = socket

	host.socketMu.Unlock()

	go socket.readLoop()

	go socket.writeLoop()

	openContext, cancel := context.WithTimeout(request.Context(), host.config.RequestTimeout)

	opened := host.send(internalEvent{kind: internalSocketOpened, handle: socket.handle, route: route.id}, openContext)

	cancel()

	if !opened {
		socket.closeNow()
	}

	<-socket.done
}

func (socket *socketConn) readLoop() {
	for {
		select {
		case <-socket.done:
			return
		case <-socket.receiveRequests:
		}

		kind, data, err := socket.connection.Read(socket.host.ctx)
		if err != nil {
			code := int(websocket.CloseStatus(err))

			if errors.Is(err, websocket.ErrMessageTooBig) {
				code = int(websocket.StatusMessageTooBig)
			}

			socket.finishClose(code, err)

			return
		}

		if !socket.host.send(internalEvent{kind: internalSocketMessage, handle: socket.handle, messageType: kind, data: data}) {
			return
		}
	}
}

func (socket *socketConn) writeLoop() {
	for {
		select {
		case <-socket.done:
			return
		case message := <-socket.writes:
			if socket.closed.Load() {
				return
			}

			if message.close {
				_ = socket.connection.Close(websocket.StatusCode(message.closeCode), message.closeReason)

				socket.finishClose(message.closeCode, nil)

				return
			}

			ctx, cancel := context.WithTimeout(socket.host.ctx, websocketWriteLimit)
			err := socket.connection.Write(ctx, message.kind, message.data)

			cancel()

			if err != nil {
				socket.finishClose(int(websocket.StatusAbnormalClosure), err)

				return
			}
		}
	}
}

func (socket *socketConn) closeNow() {
	socket.closeOnce.Do(func() {
		socket.closeCode.Store(int32(websocket.StatusAbnormalClosure))
		socket.closed.Store(true)
		close(socket.done)

		_ = socket.connection.CloseNow()
	})
	socket.notifyClosed(int(socket.closeCode.Load()), nil)
}

func (socket *socketConn) finishClose(code int, err error) {
	socket.closeOnce.Do(func() {
		socket.closeCode.Store(int32(code))
		socket.closed.Store(true)
		close(socket.done)

		_ = socket.connection.CloseNow()
	})
	socket.notifyClosed(int(socket.closeCode.Load()), err)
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

func (host *Host) closeSocket(handle Handle) {
	if socket, ok := host.socket(handle); ok {
		socket.closeNow()
	}
}

// Receive asks the reader for one WebSocket message. It never reads ahead.
func (host *Host) Receive(handle Handle) bool {
	socket, ok := host.socket(handle)

	if !ok || socket.receivePending {
		return false
	}

	socket.receivePending = true

	select {
	case socket.receiveRequests <- struct{}{}:
		return true
	default:
		socket.receivePending = false

		return false
	}
}

// Send queues one WebSocket message without blocking the event loop.
func (host *Host) Send(handle Handle, kind websocket.MessageType, data []byte) bool {
	socket, ok := host.socket(handle)

	if !ok || socket.closeRequested.Load() || (kind != websocket.MessageText && kind != websocket.MessageBinary) {
		return false
	}

	if len(socket.writes) >= websocketQueueSize {
		socket.closeNow()

		return false
	}

	message := outgoingMessage{kind: kind, data: append([]byte(nil), data...)}

	select {
	case socket.writes <- message:
		return true
	default:
		socket.closeNow()

		return false
	}
}

// CloseSocket asks the socket to close with a WebSocket code and reason.
func (host *Host) CloseSocket(handle Handle, code int, reason string) bool {
	socket, ok := host.socket(handle)

	if !ok || !socket.closeRequested.CompareAndSwap(false, true) {
		return false
	}

	message := outgoingMessage{close: true, closeCode: code, closeReason: reason}

	select {
	case socket.writes <- message:
		return true
	case <-socket.done:
		return false
	default:
		socket.closeNow()

		return true
	}

}

func (host *Host) finishReceive(handle Handle) {
	if socket, ok := host.socket(handle); ok {
		socket.receivePending = false
	}
}
