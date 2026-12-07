import std/[asyncdispatch, deques, json, options]
import ./[frame, scopes]

const
  DefaultStreamWindow* = 65_536 ## The credit window a stream gets when its author sets none.
  MaxWebSocketMessageBytes* = 4_194_304 ## The frame ceiling, and the most the SDK sends in one WebSocket message.
  MessageOverhead* = 64
    ## A message costs its length plus this in the host's window, an empty one included, and its credit is the same
    ## amount (see contracts/hostproto/PROTOCOL.md#streams). It is a protocol constant, not a hello field. Every credit
    ## goes through `writeCredit`, so a message the SDK refuses is credited at its cost too.
  MaxRouteMessageBytes* = MaxWebSocketMessageBytes - MessageOverhead
    ## The largest message limit a route can set: the frame ceiling, which equals the host's 4 MiB plugin budget,
    ## less the cost of one message, so a message of exactly that size is the largest that fits an empty budget. The
    ## host holds the same number (`core.MaxSocketMessageBytes`, derived from its budget) and refuses a route above it;
    ## the SDK keeps its own copy because the hello carries no such field. Only the route-limit check uses it.

type
  StreamMessage* = object
    kind*: string
    payload*: string
  StreamWriter* = FrameWriter
  Stream* = ref object
    id*: int64
    scope*: Scope
    writer: StreamWriter
    window: int
    maxMessageBytes: int
    messages: Deque[StreamMessage]
    waiters: Deque[Future[Option[StreamMessage]]]
    closed*: bool
    closeHeader*: JsonNode
    closePayload*: string
    droppedLines*: int
    closeCallbacks: seq[ScopeCallback]
    defaultKind: string

proc newStream*(id: int64, writer: StreamWriter, scope: Scope,
    window = DefaultStreamWindow, defaultKind = "",
    maxMessageBytes = MaxWebSocketMessageBytes): Stream =
  if id <= 0 or writer.isNil or window <= 0 or
      maxMessageBytes < 0 or maxMessageBytes > MaxWebSocketMessageBytes:
    raise newException(ValueError, "invalid stream configuration")
  Stream(
    id: id,
    scope: scope,
    writer: writer,
    window: window,
    maxMessageBytes: maxMessageBytes,
    messages: initDeque[StreamMessage](),
    waiters: initDeque[Future[Option[StreamMessage]]](),
    defaultKind: defaultKind,
  )

proc onClose*(stream: Stream, callback: ScopeCallback) =
  if stream.isNil or callback.isNil:
    return
  if stream.closed:
    callback()
  else:
    stream.closeCallbacks.add(callback)

proc notifyClosed(stream: Stream) =
  let callbacks = move(stream.closeCallbacks)
  for callback in callbacks:
    try:
      callback()
    except CatchableError:
      discard

proc writeCredit(stream: Stream, payloadBytes: int): Future[void] {.async.} =
  await stream.writer(Frame(header: %*{
    "bytes": payloadBytes + MessageOverhead,
    "sid": stream.id,
    "t": "credit",
  }))

proc sendClose(stream: Stream, code: int, reason: string): Future[void] {.async.} =
  if stream.closed:
    return
  stream.closed = true
  stream.closeHeader = %*{"code": code, "reason": reason, "sid": stream.id, "t": "close"}
  stream.messages.clear()
  stream.notifyClosed()
  await stream.writer(Frame(header: stream.closeHeader))
  while stream.waiters.len > 0 and stream.messages.len == 0:
    let waiter = stream.waiters.popFirst()
    if not waiter.finished:
      waiter.complete(none(StreamMessage))

# The host sent this message while its window's remainder was above zero. Credit goes back when the
# author's code takes the message, one `credit` per message, so a message that goes straight to a
# waiting reader is credited at once.
proc queueMessage(stream: Stream, message: StreamMessage): Future[void] {.async.} =
  if stream.waiters.len > 0 and stream.messages.len == 0:
    let waiter = stream.waiters.popFirst()
    if not waiter.finished:
      waiter.complete(some(message))
    await stream.writeCredit(message.payload.len)
    return
  stream.messages.addLast(message)

proc validateSid(stream: Stream, frame: Frame) =
  if not frame.header.hasKey("sid") or frame.header["sid"].kind != JInt or
      frame.header["sid"].getBiggestInt != stream.id:
    raise newException(ProtocolError, "stream frame has the wrong sid")

proc incomingPayloadLimit*(stream: Stream): int =
  stream.maxMessageBytes

proc receiveOversized*(stream: Stream, payloadBytes: int): Future[void] {.async.} =
  if stream.defaultKind.len > 0:
    inc stream.droppedLines
    await stream.writeCredit(payloadBytes)
    return
  await stream.writeCredit(payloadBytes)
  await stream.sendClose(1009, "message exceeds route limit")

proc receiveFrame*(stream: Stream, frame: Frame): Future[void] {.async.} =
  if stream.isNil:
    raise newException(ValueError, "stream is required")
  stream.validateSid(frame)
  if not frame.header.hasKey("t") or frame.header["t"].kind != JString:
    raise newException(ProtocolError, "stream frame has no type")

  let messageType = frame.header["t"].getStr
  if messageType == "close":
    stream.closed = true
    stream.closeHeader = frame.header.copy()
    stream.closePayload = frame.payload
    stream.notifyClosed()
    while stream.waiters.len > 0 and stream.messages.len == 0:
      let waiter = stream.waiters.popFirst()
      if not waiter.finished:
        waiter.complete(none(StreamMessage))
    return
  if messageType != "data":
    raise newException(ProtocolError, "expected data or close on stream")
  if not frame.header.hasKey("kind") and stream.defaultKind.len == 0:
    raise newException(ProtocolError, "stream message has no kind")
  if frame.header.hasKey("kind") and frame.header["kind"].kind != JString:
    raise newException(ProtocolError, "stream message has invalid kind")

  let isProcessStream = stream.defaultKind.len > 0
  let kind = if frame.header.hasKey("kind"): frame.header["kind"].getStr else: stream.defaultKind
  if frame.payload.len > stream.maxMessageBytes:
    await stream.writeCredit(frame.payload.len)
    if isProcessStream:
      inc stream.droppedLines
    else:
      await stream.sendClose(1009, "message exceeds route limit")
    return
  await stream.queueMessage(StreamMessage(
    kind: kind,
    payload: frame.payload,
  ))

proc receive*(stream: Stream): Future[Option[StreamMessage]] {.async.} =
  if stream.isNil:
    return none(StreamMessage)
  if stream.messages.len > 0:
    let message = stream.messages.popFirst()
    await stream.writeCredit(message.payload.len)
    return some(message)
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
  await stream.writer(Frame(header: %*{"kind": kind, "sid": stream.id, "t": "data"}, payload: payload))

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
