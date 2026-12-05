import std/[asyncdispatch, deques, json, options]
import ./[frame, reassembly, scopes]

const
  DefaultStreamWindow* = 65_536
  MaxWebSocketMessageBytes* = 4_194_304

type
  StreamMessage* = object
    kind*: string
    payload*: string
    reservedBytes: int
  StreamWriter* = FrameWriter
  StreamAssembly = object
    kind: string
    size: int
    payload: string
    reservedBytes: int
    dropping: bool
  Stream* = ref object
    id*: int64
    scope*: Scope
    writer: StreamWriter
    reassemblyBudget: ReassemblyBudget
    window: int
    maxMessageBytes: int
    pendingCredit: int
    messages: Deque[StreamMessage]
    waiters: Deque[Future[Option[StreamMessage]]]
    assembly: Option[StreamAssembly]
    closed*: bool
    closeHeader*: JsonNode
    closePayload*: string
    droppedLines*: int
    closeCallbacks: seq[ScopeCallback]
    defaultKind: string

proc newStream*(id: int64, writer: StreamWriter, scope: Scope,
    reassemblyBudget = DefaultReassemblyBudget,
    window = DefaultStreamWindow, defaultKind = "",
    maxMessageBytes = MaxWebSocketMessageBytes,
    sharedBudget: ReassemblyBudget = nil): Stream =
  if id <= 0 or writer.isNil or reassemblyBudget < 0 or window <= 0 or
      maxMessageBytes < 0 or maxMessageBytes > MaxWebSocketMessageBytes:
    raise newException(ValueError, "invalid stream configuration")
  Stream(
    id: id,
    scope: scope,
    writer: writer,
    reassemblyBudget: if sharedBudget.isNil: newReassemblyBudget(reassemblyBudget) else: sharedBudget,
    window: window,
    maxMessageBytes: maxMessageBytes,
    messages: initDeque[StreamMessage](),
    waiters: initDeque[Future[Option[StreamMessage]]](),
    assembly: none(StreamAssembly),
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

proc releaseHeld(stream: Stream) =
  if stream.assembly.isSome:
    stream.reassemblyBudget.release(stream.assembly.get.reservedBytes)
    stream.assembly = none(StreamAssembly)
  var remaining = initDeque[StreamMessage]()
  while stream.messages.len > 0:
    var message = stream.messages.popFirst()
    stream.reassemblyBudget.release(message.reservedBytes)
    message.reservedBytes = 0
    remaining.addLast(message)
  stream.messages = move(remaining)

proc writeCredit(stream: Stream, amount: int): Future[void] {.async.} =
  if amount <= 0:
    return
  await stream.writer(Frame(header: %*{
    "bytes": amount,
    "sid": stream.id,
    "t": "credit",
  }))

proc flushCredit(stream: Stream): Future[void] {.async.} =
  if stream.pendingCredit == 0:
    return
  let amount = stream.pendingCredit
  stream.pendingCredit = 0
  await stream.writeCredit(amount)

proc sendClose(stream: Stream, code: int, reason: string): Future[void] {.async.} =
  if stream.closed:
    return
  stream.closed = true
  stream.closeHeader = %*{"code": code, "reason": reason, "sid": stream.id, "t": "close"}
  stream.releaseHeld()
  stream.notifyClosed()
  await stream.writer(Frame(header: stream.closeHeader))
  while stream.waiters.len > 0 and stream.messages.len == 0:
    let waiter = stream.waiters.popFirst()
    if not waiter.finished:
      waiter.complete(none(StreamMessage))

proc queueMessage(stream: Stream, message: StreamMessage,
    creditBytes: int): Future[void] {.async.} =
  if stream.waiters.len > 0 and stream.messages.len == 0:
    let waiter = stream.waiters.popFirst()
    if not waiter.finished:
      waiter.complete(some(message))
    stream.reassemblyBudget.release(message.reservedBytes)
    stream.pendingCredit += creditBytes
    await stream.flushCredit()
    return
  stream.messages.addLast(message)
  stream.pendingCredit += creditBytes

proc validateSid(stream: Stream, frame: Frame) =
  if not frame.header.hasKey("sid") or frame.header["sid"].kind != JInt or
      frame.header["sid"].getBiggestInt != stream.id:
    raise newException(ProtocolError, "stream frame has the wrong sid")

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
    stream.releaseHeld()
    stream.notifyClosed()
    while stream.waiters.len > 0 and stream.messages.len == 0:
      let waiter = stream.waiters.popFirst()
      if not waiter.finished:
        waiter.complete(none(StreamMessage))
    return
  if messageType != "data":
    raise newException(ProtocolError, "expected data or close on stream")

  if stream.assembly.isSome:
    var assembly = stream.assembly.get
    if frame.header.hasKey("size"):
      raise newException(ProtocolError, "continuation stream piece repeats size")
    await stream.writeCredit(frame.payload.len)
    if not assembly.dropping:
      if frame.payload.len > assembly.size - assembly.payload.len:
        raise newException(ProtocolError, "stream message exceeds announced size")
      assembly.payload.add(frame.payload)
    let more = frame.header.hasKey("more") and frame.header["more"].kind == JBool and
      frame.header["more"].getBool
    if more:
      if not assembly.dropping and assembly.payload.len >= assembly.size:
        raise newException(ProtocolError, "stream piece sequence exceeds announced size")
      stream.assembly = some(assembly)
      return
    stream.assembly = none(StreamAssembly)
    if assembly.dropping:
      return
    if assembly.payload.len != assembly.size:
      raise newException(ProtocolError, "stream pieces do not match announced size")
    await stream.queueMessage(StreamMessage(
      kind: assembly.kind,
      payload: assembly.payload,
      reservedBytes: assembly.reservedBytes,
    ), 0)
    return

  let more = frame.header.hasKey("more")
  if more:
    if frame.header["more"].kind != JBool or not frame.header["more"].getBool:
      raise newException(ProtocolError, "first stream piece must continue")
    if not frame.header.hasKey("size") or frame.header["size"].kind != JInt:
      raise newException(ProtocolError, "first stream piece has no size")
    if not frame.header.hasKey("kind") and stream.defaultKind.len == 0:
      raise newException(ProtocolError, "first stream piece has no kind")
    if frame.header.hasKey("kind") and frame.header["kind"].kind != JString:
      raise newException(ProtocolError, "first stream piece has invalid kind")
    let size64 = frame.header["size"].getBiggestInt
    if size64 < int64(frame.payload.len) or size64 > int64(high(int)):
      raise newException(ProtocolError, "stream piece size is invalid")
    let size = int(size64)
    let kind = if frame.header.hasKey("kind"): frame.header["kind"].getStr else: stream.defaultKind
    await stream.writeCredit(frame.payload.len)
    let isProcessStream = stream.defaultKind.len > 0
    if size > MaxWebSocketMessageBytes or (not isProcessStream and size > stream.maxMessageBytes):
      if isProcessStream:
        inc stream.droppedLines
        stream.assembly = some(StreamAssembly(kind: kind, size: size, dropping: true))
      else:
        stream.assembly = some(StreamAssembly(kind: kind, size: size, dropping: true))
        await stream.sendClose(1009, "message exceeds route limit")
      return
    if not stream.reassemblyBudget.reserve(size):
      stream.assembly = some(StreamAssembly(kind: kind, size: size, dropping: true))
      if isProcessStream:
        inc stream.droppedLines
      else:
        await stream.sendClose(1013, "reassembly budget exceeded")
      return
    if frame.payload.len >= size:
      raise newException(ProtocolError, "piece sequence exceeds announced size")
    stream.assembly = some(StreamAssembly(kind: kind, size: size, payload: frame.payload,
      reservedBytes: size))
    return

  if not frame.header.hasKey("kind") and stream.defaultKind.len == 0:
    raise newException(ProtocolError, "stream message has no kind")
  if frame.header.hasKey("kind") and frame.header["kind"].kind != JString:
    raise newException(ProtocolError, "stream message has invalid kind")
  if stream.defaultKind.len == 0 and frame.payload.len > stream.maxMessageBytes:
    await stream.writeCredit(frame.payload.len)
    await stream.sendClose(1009, "message exceeds route limit")
    return
  await stream.queueMessage(StreamMessage(
    kind: if frame.header.hasKey("kind"): frame.header["kind"].getStr else: stream.defaultKind,
    payload: frame.payload,
  ), frame.payload.len)

proc receive*(stream: Stream): Future[Option[StreamMessage]] {.async.} =
  if stream.isNil:
    return none(StreamMessage)
  if stream.messages.len > 0:
    let message = stream.messages.popFirst()
    stream.reassemblyBudget.release(message.reservedBytes)
    if stream.messages.len == 0:
      await stream.flushCredit()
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
    await stream.sendClose(1009, "message exceeds guest limit")
    if not stream.scope.isNil:
      stream.scope.close()
    return
  if payload.len == 0:
    await stream.writer(Frame(header: %*{"kind": kind, "sid": stream.id, "t": "data"}))
    return
  var offset = 0
  while offset < payload.len:
    let finish = min(offset + MaxPayloadBytes, payload.len)
    var header = %*{"sid": stream.id, "t": "data"}
    if offset == 0:
      header["kind"] = %kind
    if finish < payload.len:
      header["more"] = %true
      if offset == 0:
        header["size"] = %payload.len
    elif offset > 0:
      header["more"] = %false
    await stream.writer(Frame(header: header, payload: payload[offset ..< finish]))
    offset = finish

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
