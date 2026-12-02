import std/[asyncdispatch, asyncnet, deques, json, nativesockets, options, tables]
import mndw/private/[calls, frame]

export calls, frame

type
  WireWriter = proc(wire: string): Future[void] {.closure.}
  ReassemblyEntry = ref object
    messageType: string
    size: int
    header: JsonNode
    payload: string
    drop: bool
  Backend* = ref object
    reader: FrameReader
    writer: WireWriter
    calls: CallTable
    hello: JsonNode
    httpRoutes: Table[string, HttpHandler]
    runningCalls: Table[int64, Future[void]]
    reassembly: Table[string, ReassemblyEntry]
    controlQueue: Deque[QueuedFrame]
    dataQueues: Table[int64, Deque[QueuedFrame]]
    dataOrder: Deque[int64]
    writerBusy: bool
    writeFailure: ref Exception
    closed: bool
  FrameHandler* = proc(frame: Frame): Future[void] {.closure.}
  Request* = object
    route*: string
    `method`*: string
    query*: string
    headers*: JsonNode
    body*: string
  Response* = object
    status*: int
    headers*: JsonNode
    body*: string
  HttpHandler* = proc(request: Request): Future[Response] {.closure.}
  QueuedFrame = object
    wire: string
    completion: Future[void]

proc newBackendWithWriter(reader: FrameReader, writer: WireWriter): Backend =
  Backend(
    reader: reader,
    writer: writer,
    calls: newCallTable(),
    httpRoutes: initTable[string, HttpHandler](),
    runningCalls: initTable[int64, Future[void]](),
    reassembly: initTable[string, ReassemblyEntry](),
    dataQueues: initTable[int64, Deque[QueuedFrame]](),
  )

proc newBackend*(reader: FrameReader, writer: FrameWriter): Backend =
  let adaptedWriter: WireWriter = proc(wire: string): Future[void] {.async.} =
    await writer(decodeFrame(wire))
  result = newBackendWithWriter(reader, adaptedWriter)

proc openBackend*(): Backend =
  let socket = newAsyncSocket(AsyncFD(3), AF_UNIX, SOCK_STREAM, IPPROTO_IP,
    buffered = false, inheritable = false)
  register(socket.getFd.AsyncFD)
  let writer: WireWriter = proc(wire: string): Future[void] {.async.} =
    await socket.send(wire)
  result = newBackendWithWriter(socketReader(socket), writer)

proc hostInfo*(backend: Backend): JsonNode =
  if backend.hello.isNil:
    return newJObject()
  result = backend.hello.copy()

proc backendError(code, message: string): ref HostError =
  result = newException(HostError, message)
  result.code = code

proc failQueued(backend: Backend, error: ref Exception) =
  while backend.controlQueue.len > 0:
    let pending = backend.controlQueue.popFirst()
    if not pending.completion.finished:
      pending.completion.fail(error)
  for _, queue in backend.dataQueues.mpairs:
    while queue.len > 0:
      let pending = queue.popFirst()
      if not pending.completion.finished:
        pending.completion.fail(error)
  backend.dataQueues.clear()
  backend.dataOrder.clear()

proc drainWriter(backend: Backend): Future[void] {.async.} =
  while true:
    var pending: QueuedFrame
    if backend.controlQueue.len > 0:
      pending = backend.controlQueue.popFirst()
    elif backend.dataOrder.len > 0:
      let streamId = backend.dataOrder.popFirst()
      pending = backend.dataQueues[streamId].popFirst()
      if backend.dataQueues[streamId].len > 0:
        backend.dataOrder.addLast(streamId)
      else:
        backend.dataQueues.del(streamId)
    else:
      backend.writerBusy = false
      return

    try:
      await backend.writer(pending.wire)
      pending.completion.complete()
    except CatchableError as error:
      pending.completion.fail(error)
      backend.writeFailure = error
      backend.failQueued(error)
      backend.writerBusy = false
      return

proc splitPayload(frame: Frame): seq[Frame] =
  if frame.payload.len <= MaxPayloadBytes:
    return @[frame]

  if not frame.header.hasKey("t") or frame.header["t"].kind != JString or
      frame.header["t"].getStr notin ["call", "ok"]:
    raise newException(FrameError, "only call and success payloads can be split")
  if not frame.header.hasKey("id") or frame.header["id"].kind != JInt:
    raise newException(ProtocolError, "piece frame has no integer id")

  let messageType = frame.header["t"].getStr
  let id = frame.header["id"].getBiggestInt
  var offset = 0
  while offset < frame.payload.len:
    let finish = min(offset + MaxPayloadBytes, frame.payload.len)
    var header: JsonNode
    if offset == 0:
      header = frame.header.copy()
      header["more"] = %true
      header["size"] = %frame.payload.len
    else:
      header = %*{
        "id": id,
        "more": finish < frame.payload.len,
        "t": messageType,
      }
    result.add Frame(header: header, payload: frame.payload[offset ..< finish])
    offset = finish

proc finishWrites(completion: Future[void], writes: seq[Future[void]]): Future[void] {.async.} =
  try:
    for write in writes:
      await write
    completion.complete()
  except CatchableError as error:
    if not completion.finished:
      completion.fail(error)

proc queueWire(backend: Backend, frame: Frame, wire: string,
    completion: Future[void]) =
  let pending = QueuedFrame(wire: wire, completion: completion)
  let messageType = if frame.header.hasKey("t") and frame.header["t"].kind == JString:
    frame.header["t"].getStr
  else:
    ""
  if messageType == "data" or messageType == "close":
    if not frame.header.hasKey("sid") or frame.header["sid"].kind != JInt:
      raise newException(ProtocolError, "stream frame has no integer sid")
    let streamId = frame.header["sid"].getBiggestInt
    backend.dataQueues.mgetOrPut(streamId, initDeque[QueuedFrame]()).addLast(pending)
    if backend.dataQueues[streamId].len == 1:
      backend.dataOrder.addLast(streamId)
  else:
    backend.controlQueue.addLast(pending)

proc send*(backend: Backend, frame: Frame): Future[void] =
  result = newFuture[void]("mndw frame write")
  if backend.writeFailure != nil:
    result.fail(backend.writeFailure)
    return

  try:
    let frames = splitPayload(frame)
    var wires = newSeq[string](frames.len)
    for index, outgoing in frames:
      wires[index] = encodeFrame(outgoing)

    if frames.len == 1:
      queueWire(backend, frames[0], wires[0], result)
    else:
      var writes: seq[Future[void]]
      for index, outgoing in frames:
        let completion = newFuture[void]("mndw frame piece write")
        writes.add(completion)
        queueWire(backend, outgoing, wires[index], completion)
      asyncCheck finishWrites(result, writes)

    if not backend.writerBusy:
      backend.writerBusy = true
      asyncCheck drainWriter(backend)
  except CatchableError as error:
    if not result.finished:
      result.fail(error)

proc http*(backend: Backend, route: string, handler: HttpHandler) =
  if route.len == 0 or handler == nil:
    raise newException(ValueError, "HTTP route and handler are required")
  if backend.httpRoutes.hasKey(route):
    raise newException(ValueError, "duplicate HTTP route: " & route)
  backend.httpRoutes[route] = handler

proc requiredString(header: JsonNode, key: string): string =
  if not header.hasKey(key) or header[key].kind != JString:
    raise newException(ProtocolError, "call has no string " & key)
  header[key].getStr

proc requiredCallId(header: JsonNode): int64 =
  if not header.hasKey("id") or header["id"].kind != JInt:
    raise newException(ProtocolError, "call has no integer id")
  header["id"].getBiggestInt

proc dispatchHttp(backend: Backend, frame: Frame): Future[void] {.async.} =
  let route = requiredString(frame.header, "route")
  var response = Response(status: 404, headers: newJObject())
  if backend.httpRoutes.hasKey(route):
    let request = Request(
      route: route,
      `method`: requiredString(frame.header, "method"),
      query: requiredString(frame.header, "query"),
      headers: if frame.header.hasKey("headers") and frame.header["headers"].kind == JObject:
        frame.header["headers"]
      else:
        newJObject(),
      body: frame.payload,
    )
    try:
      response = await backend.httpRoutes[route](request)
    except CatchableError:
      response = Response(status: 500, headers: newJObject())

  let responseHeaders = if response.headers != nil and response.headers.kind == JObject:
    response.headers
  else:
    newJObject()
  let responseFrame = Frame(
    header: %*{
      "headers": responseHeaders,
      "id": requiredCallId(frame.header),
      "status": response.status,
      "t": "ok",
    },
    payload: response.body,
  )
  await backend.send(responseFrame)

proc sendHttpFailure(backend: Backend, id: int64): Future[void] {.async.} =
  await backend.send(Frame(header: %*{
    "headers": newJObject(),
    "id": id,
    "status": 500,
    "t": "ok",
  }))

proc sendCallError(backend: Backend, id: int64, code, message: string): Future[void] {.async.} =
  await backend.send(Frame(header: %*{
    "code": code,
    "id": id,
    "message": message,
    "t": "err",
  }))

# Futures passed to asyncCheck must catch their own write errors.
proc sendBusy(backend: Backend, callId: int64): Future[void] {.async.} =
  try:
    await backend.sendCallError(callId, "busy", "payload exceeds reassembly limit")
  except CatchableError:
    discard

proc runIncomingCall(backend: Backend, frame: Frame, handler: FrameHandler,
    callId: int64, operation: string): Future[void] {.async.} =
  try:
    if operation == "ping":
      await backend.send(Frame(header: %*{"id": callId, "t": "ok"}))
    elif operation == "http.request":
      await backend.dispatchHttp(frame)
    elif handler != nil:
      await handler(frame)
    else:
      await backend.sendCallError(callId, "unsupported", "unsupported operation")
  except CatchableError:
    try:
      if operation == "http.request":
        await backend.sendHttpFailure(callId)
      else:
        await backend.sendCallError(callId, "internal", "handler failed")
    except CatchableError:
      discard

proc finishCallWork(backend: Backend, callId: int64, work: Future[void]): Future[void] {.async.} =
  try:
    await work
  except CatchableError:
    discard
  if backend.runningCalls.hasKey(callId) and backend.runningCalls[callId] == work:
    backend.runningCalls.del(callId)

proc startCallWork(backend: Backend, frame: Frame, handler: FrameHandler) =
  let callId = requiredCallId(frame.header)
  if backend.runningCalls.hasKey(callId):
    raise newException(ProtocolError, "duplicate active call id")
  let operation = requiredString(frame.header, "op")
  let work = backend.runIncomingCall(frame, handler, callId, operation)
  backend.runningCalls[callId] = work
  asyncCheck finishCallWork(backend, callId, work)

proc reassemblyLimit(backend: Backend): int64 =
  if not backend.hello.isNil and backend.hello.hasKey("limits") and
      backend.hello["limits"].kind == JObject and backend.hello["limits"].hasKey("reassembly") and
      backend.hello["limits"]["reassembly"].kind == JInt:
    let advertised = backend.hello["limits"]["reassembly"].getBiggestInt
    if advertised >= 0:
      return min(advertised, int64(high(int)))
  return min(4_194_304'i64, int64(high(int)))

proc receivePiece(backend: Backend, frame: Frame): Future[Option[Frame]] {.async.} =
  let messageType = frame.header["t"].getStr
  if messageType == "err" and frame.header.hasKey("more"):
    raise newException(ProtocolError, "error responses cannot be piece frames")
  if messageType notin ["call", "ok"] or not frame.header.hasKey("more"):
    return some(frame)

  if frame.header["more"].kind != JBool:
    raise newException(ProtocolError, "piece frame has no boolean more")
  let more = frame.header["more"].getBool
  let callId = requiredCallId(frame.header)
  let direction = if messageType == "call": "call:" else: "response:"
  let key = direction & $callId

  if backend.reassembly.hasKey(key):
    let entry = backend.reassembly[key]
    if entry.messageType != messageType:
      raise newException(ProtocolError, "piece message type changed during reassembly")
    if frame.header.hasKey("size"):
      raise newException(ProtocolError, "continuation piece repeats size")
    if entry.drop:
      if not more:
        backend.reassembly.del(key)
      return none(Frame)
    if frame.payload.len > entry.size - entry.payload.len:
      raise newException(ProtocolError, "reassembled payload exceeds announced size")
    entry.payload.add(frame.payload)
    if more:
      if entry.payload.len >= entry.size:
        raise newException(ProtocolError, "piece sequence exceeds announced size")
      return none(Frame)
    if entry.payload.len != entry.size:
      raise newException(ProtocolError, "reassembled payload does not match announced size")

    backend.reassembly.del(key)
    var header = entry.header.copy()
    header.delete("more")
    header.delete("size")
    return some(Frame(header: header, payload: entry.payload))

  if not more:
    raise newException(ProtocolError, "continuation piece has no open reassembly")
  if not frame.header.hasKey("size") or frame.header["size"].kind != JInt:
    raise newException(ProtocolError, "first piece has no integer size")
  let announcedSize = frame.header["size"].getBiggestInt
  if announcedSize < int64(frame.payload.len):
    raise newException(ProtocolError, "piece payload exceeds announced size")

  let entry = ReassemblyEntry(
    messageType: messageType,
    size: if announcedSize <= int64(high(int)): int(announcedSize) else: high(int),
    header: frame.header.copy(),
  )
  if announcedSize > backend.reassemblyLimit():
    entry.drop = true
    backend.reassembly[key] = entry
    if messageType == "call":
      asyncCheck backend.sendBusy(callId)
    else:
      backend.calls.failCall(callId, "busy", "payload exceeds reassembly limit")
    return none(Frame)

  entry.payload = frame.payload
  backend.reassembly[key] = entry
  return none(Frame)

proc validateMessageType(frame: Frame): string =
  if not frame.header.hasKey("t") or frame.header["t"].kind != JString:
    raise newException(ProtocolError, "frame has no message type")
  result = frame.header["t"].getStr
  case result
  of "hello", "ready", "call", "ok", "err", "cancel", "data", "credit", "close", "shutdown":
    discard
  else:
    raise newException(ProtocolError, "unknown message type: " & result)

proc handshake*(backend: Backend): Future[void] {.async.} =
  let incoming = await backend.reader()
  if incoming.isNone:
    raise newException(ProtocolError, "host closed before hello")
  let frame = incoming.get
  if validateMessageType(frame) != "hello":
    raise newException(ProtocolError, "first host message is not hello")
  if not frame.header.hasKey("proto") or frame.header["proto"].kind != JInt or
      frame.header["proto"].getInt != 1:
    raise newException(ProtocolError, "unsupported host protocol version")

  backend.hello = frame.header.copy()
  await backend.send(Frame(header: %*{"proto": 1, "t": "ready", "types": []}))

proc call*(backend: Backend, operation: string, fields: JsonNode,
    payload = ""): Future[Frame] {.async.} =
  if backend.closed:
    raise backendError("closed", "host connection closed")
  if operation.len == 0 or fields.isNil or fields.kind != JObject:
    raise newException(ProtocolError, "call requires an operation and object fields")

  let pending = backend.calls.startCall()
  var header = newJObject()
  for key, value in fields:
    header[key] = value
  header["id"] = %pending.id
  header["op"] = %operation
  header["t"] = %"call"

  try:
    await backend.send(Frame(header: header, payload: payload))
  except CatchableError:
    backend.calls.forgetCall(pending.id)
    raise
  return await pending.future

proc readLoop*(backend: Backend, handler: FrameHandler = nil): Future[void] {.async.} =
  try:
    while true:
      let incoming = await backend.reader()
      if incoming.isNone:
        return

      var frame = incoming.get
      let messageType = validateMessageType(frame)
      if messageType in ["call", "ok", "err"]:
        let assembled = await backend.receivePiece(frame)
        if assembled.isNone:
          continue
        frame = assembled.get

      case messageType
      of "ok", "err":
        backend.calls.completeCall(frame)
      of "call":
        backend.startCallWork(frame, handler)
      of "shutdown":
        backend.calls.closeCalls()
        return
      of "cancel", "credit":
        discard
      of "hello", "ready":
        raise newException(ProtocolError, "unexpected message type after handshake: " & messageType)
      else:
        if handler != nil:
          await handler(frame)
        else:
          raise newException(ProtocolError, "no handler for message type: " & messageType)
  finally:
    backend.closed = true
    backend.calls.closeCalls()
    backend.reassembly.clear()
