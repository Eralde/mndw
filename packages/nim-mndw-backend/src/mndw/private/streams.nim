import std/[asyncdispatch, deques, json, options]
import ./[core, errors, scopes]

const
  DefaultStreamWindow* = 65_536 ## The credit window a stream gets when its author sets none.
  MaxWebSocketMessageBytes* = 4_194_304 ## The frame ceiling, and the most the SDK sends in one WebSocket message.
  MessageOverhead* = 64
    ## A message costs its length plus this in the host's window, an empty one included, and its credit is the same
    ## amount (see contracts/hostproto/PROTOCOL.md#streams). It is a protocol constant, not a hello field. Dropped
    ## process messages return credit in delivery order; a refused WebSocket message ends its stream and owes none.
  MaxRouteMessageBytes* = MaxWebSocketMessageBytes - MessageOverhead
    ## The largest message limit a route can set: the frame ceiling, which equals the host's 4 MiB plugin budget,
    ## less the cost of one message, so a message of exactly that size is the largest that fits an empty budget. The
    ## host holds the same number (`core.MaxSocketMessageBytes`, derived from its budget) and refuses a route above it;
    ## the SDK keeps its own copy because the hello carries no such field. Only the route-limit check uses it.

type
  StreamMessage* = object
    kind*: string
    payload*: string
  StreamSendAction* = proc(payload, kind: string): Future[void] {.closure.}
  StreamCloseAction* = proc(code: int, reason: string): Future[void] {.closure.}
  StreamConsumedAction* = proc(): Future[void] {.closure.}
  PendingCredit = object
    payloadBytes: int
    consumed: bool
  Stream* = ref object
    id*: int64
    scope*: Scope
    window: int
    maxMessageBytes: int
    messages: Deque[StreamMessage]
    pendingCredits: Deque[PendingCredit]
    waiters: Deque[Future[Option[StreamMessage]]]
    closed*: bool
    closeHeader: JsonNode
    closePayload: string
    droppedLines*: int
    closeCallbacks: seq[ScopeCallback]
    defaultKind: string
    sendAction: StreamSendAction
    closeAction: StreamCloseAction
    consumedAction: StreamConsumedAction

proc newStream*(id: int64, scope: Scope,
    window = DefaultStreamWindow, defaultKind = "",
    maxMessageBytes = MaxWebSocketMessageBytes,
    sendAction: StreamSendAction = nil, closeAction: StreamCloseAction = nil,
    consumedAction: StreamConsumedAction = nil): Stream =
  if id <= 0 or sendAction.isNil or closeAction.isNil or consumedAction.isNil or window <= 0 or
      maxMessageBytes < 0 or maxMessageBytes > MaxWebSocketMessageBytes:
    raise newException(ValueError, "invalid stream configuration")
  Stream(
    id: id,
    scope: scope,
    window: window,
    maxMessageBytes: maxMessageBytes,
    messages: initDeque[StreamMessage](),
    pendingCredits: initDeque[PendingCredit](),
    waiters: initDeque[Future[Option[StreamMessage]]](),
    defaultKind: defaultKind,
    sendAction: sendAction,
    closeAction: closeAction,
    consumedAction: consumedAction,
  )

proc onClose*(stream: Stream, callback: ScopeCallback) =
  if stream.isNil or callback.isNil:
    return
  if stream.closed:
    callback()
  else:
    stream.closeCallbacks.add(callback)

proc closeHeaderValue*(stream: Stream): lent JsonNode =
  stream.closeHeader

proc closePayloadValue*(stream: Stream): lent string =
  stream.closePayload

proc notifyClosed(stream: Stream) =
  let callbacks = move(stream.closeCallbacks)
  for callback in callbacks:
    try:
      callback()
    except CatchableError:
      discard

proc writeCredit(stream: Stream): Future[void] {.async.} =
  if stream.closed:
    return
  await stream.consumedAction()

proc flushConsumedCredits(stream: Stream): Future[void] {.async.} =
  while stream.pendingCredits.len > 0:
    let next = stream.pendingCredits.peekFirst()
    if not next.consumed:
      return
    discard stream.pendingCredits.popFirst()
    await stream.writeCredit()

proc consumeOldestCredit(stream: Stream, payloadBytes: int): Future[void] {.async.} =
  if stream.pendingCredits.len == 0:
    raise newException(ProtocolError, "stream message has no pending credit")
  let next = stream.pendingCredits.popFirst()
  if next.consumed or next.payloadBytes != payloadBytes:
    raise newException(ProtocolError, "stream messages were consumed out of delivery order")
  stream.pendingCredits.addFirst(PendingCredit(payloadBytes: next.payloadBytes, consumed: true))
  await stream.flushConsumedCredits()

proc consumeNewestCredit(stream: Stream, payloadBytes: int): Future[void] {.async.} =
  if stream.pendingCredits.len == 0:
    raise newException(ProtocolError, "dropped stream message has no pending credit")
  let next = stream.pendingCredits.popLast()
  if next.consumed or next.payloadBytes != payloadBytes:
    raise newException(ProtocolError, "dropped stream messages are out of delivery order")
  stream.pendingCredits.addLast(PendingCredit(payloadBytes: next.payloadBytes, consumed: true))
  await stream.flushConsumedCredits()

proc sendClose(stream: Stream, code: int, reason: string): Future[void] {.async.} =
  if stream.closed:
    return
  stream.closed = true
  stream.closeHeader = %*{"code": code, "reason": reason, "sid": stream.id, "t": "close"}
  stream.messages.clear()
  stream.pendingCredits.clear()
  stream.notifyClosed()
  await stream.closeAction(code, reason)
  while stream.waiters.len > 0 and stream.messages.len == 0:
    let waiter = stream.waiters.popFirst()
    if not waiter.finished:
      waiter.complete(none(StreamMessage))

# The host sent this message while its window's remainder was above zero. Credit goes back when the
# author's code takes the message, one `credit` per message, so a message that goes straight to a
# waiting reader is credited at once.
proc queueMessage(stream: Stream, message: sink StreamMessage): Future[void] {.async.} =
  let payloadBytes = message.payload.len
  if stream.waiters.len > 0 and stream.messages.len == 0:
    let waiter = stream.waiters.popFirst()
    if not waiter.finished:
      waiter.complete(some(move(message)))
    await stream.consumeOldestCredit(payloadBytes)
    return
  stream.messages.addLast(message)

proc receiveData*(stream: Stream, dataKind: uint32, payload: sink string): Future[void] {.async.} =
  if stream.isNil:
    raise newException(ValueError, "stream is required")
  if stream.closed:
    return
  let isProcessStream = stream.defaultKind.len > 0
  let kind = if isProcessStream:
    stream.defaultKind
  else:
    case dataKind
    of CoreDataText: "text"
    of CoreDataBinary: "binary"
    else: raise newException(ProtocolError, "mndw core stream event has an invalid data kind")
  stream.pendingCredits.addLast(PendingCredit(payloadBytes: payload.len))
  if payload.len > stream.maxMessageBytes:
    if isProcessStream:
      inc stream.droppedLines
      await stream.consumeNewestCredit(payload.len)
    else:
      await stream.sendClose(1009, "message exceeds route limit")
    return
  await stream.queueMessage(StreamMessage(
    kind: kind,
    payload: move(payload),
  ))

proc receiveClosed*(stream: Stream, closeHeader: JsonNode, closePayload: string) =
  if stream.isNil or stream.closed:
    return
  stream.closed = true
  stream.closeHeader = if closeHeader.isNil: newJObject() else: closeHeader.copy()
  stream.closePayload = closePayload
  stream.notifyClosed()
  while stream.waiters.len > 0 and stream.messages.len == 0:
    let waiter = stream.waiters.popFirst()
    if not waiter.finished:
      waiter.complete(none(StreamMessage))

proc receive*(stream: Stream): Future[Option[StreamMessage]] {.async.} =
  if stream.isNil:
    return none(StreamMessage)
  if stream.messages.len > 0:
    var message = stream.messages.popFirst()
    await stream.consumeOldestCredit(message.payload.len)
    return some(move(message))
  if stream.closed:
    return none(StreamMessage)
  let waiter = newFuture[Option[StreamMessage]]("mndw stream receive")
  stream.waiters.addLast(waiter)
  return await waiter

proc send*(stream: Stream, payload: string, kind = "text"): Future[void] {.async.} =
  if stream.isNil or stream.closed:
    return
  if kind notin ["text", "binary"]:
    raise newException(ValueError, "stream message kind must be text or binary")
  if payload.len > MaxWebSocketMessageBytes:
    await stream.sendClose(1013, "message exceeds guest limit")
    if not stream.scope.isNil:
      stream.scope.close()
    return
  await stream.sendAction(payload, kind)

proc close*(stream: Stream, code = 1000, reason = ""): Future[void] {.async.} =
  if stream.isNil or stream.closed:
    return
  if code notin [1000, 1001, 1003, 1007, 1008, 1009, 1011, 1012, 1013] and
      (code < 4000 or code > 4999):
    raise newException(ValueError, "WebSocket close code is not allowed")
  if reason.len > 123:
    raise newException(ValueError, "WebSocket close reason exceeds 123 bytes")
  await stream.sendClose(code, reason)
  if not stream.scope.isNil:
    stream.scope.close()
