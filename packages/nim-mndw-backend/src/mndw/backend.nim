import std/[algorithm, asyncdispatch, asyncnet, deques, json, nativesockets, options, tables]
from std/posix import SIGINT, SIGTERM, SIG_IGN, signal
import mndw/private/[calls, frame, reassembly, scopes, streams, timers]
import mndw/process
import mndw/rci
import mndw/storage

export calls, frame, process, rci, scopes, storage, streams, timers

type
  WireWriter = proc(wire: string): Future[void] {.closure.}
  ReassemblyEntry = ref object
    messageType: string
    size: int
    reservedBytes: int
    header: JsonNode
    payload: string
    drop: bool
  Backend* = ref object
    reader: FrameReader
    writer: WireWriter
    calls: CallTable
    hello: JsonNode
    httpRoutes: Table[string, HttpRoute]
    websocketRoutes: Table[string, WebSocketRoute]
    streams: Table[int64, Stream]
    requestScopes: Table[int64, Scope]
    scope*: Scope
    timers*: TimerManager
    timerRegistry: TimerRegistry
    reassemblyBudget: ReassemblyBudget
    canceledRequests: Table[int64, bool]
    clockMode: string
    runningCalls: Table[int64, Future[void]]
    reassembly: Table[string, ReassemblyEntry]
    controlQueue: Deque[QueuedFrame]
    dataQueues: Table[int64, Deque[QueuedFrame]]
    dataOrder: Deque[int64]
    writerBusy: bool
    writeFailure: ref Exception
    closed: bool
  FrameHandler* = proc(frame: Frame): Future[void] {.closure.}
  BeforeReadyHandler* = proc(backend: Backend): Future[void] {.closure.}
  Request* = object
    backend*: Backend
    scope*: Scope
    callId*: int64
    route*: string
    `method`*: string
    query*: string
    headers*: JsonNode
    body*: string
    timers*: TimerManager
  Response* = object
    status*: int
    headers*: JsonNode
    body*: string
  HttpHandler* = proc(request: Request): Future[Response] {.closure.}
  WebSocketHandler* = proc(connection: Connection): Future[void] {.closure.}
  Connection* = ref object
    backend*: Backend
    scope*: Scope
    stream*: Stream
    timers*: TimerManager
  HttpRoute = object
    handler: HttpHandler
    maxBodyBytes: int
  WebSocketRoute = object
    handler: WebSocketHandler
    maxMessageBytes: int
    window: int
  QueuedFrame = object
    wire: string
    completion: Future[void]

proc newBackendWithWriter(reader: FrameReader, writer: WireWriter): Backend =
  Backend(
    reader: reader,
    writer: writer,
    calls: newCallTable(),
    httpRoutes: initTable[string, HttpRoute](),
    websocketRoutes: initTable[string, WebSocketRoute](),
    streams: initTable[int64, Stream](),
    requestScopes: initTable[int64, Scope](),
    scope: newScope(%"plugin"),
    timerRegistry: newTimerRegistry(),
    reassemblyBudget: newReassemblyBudget(),
    canceledRequests: initTable[int64, bool](),
    clockMode: "local",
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

proc newBackend*(): Backend =
  openBackend()

proc scopedCall(backend: Backend, scope: Scope): ScopedCall
proc configureTimerManager(backend: Backend)

proc hostInfo*(backend: Backend): JsonNode =
  if backend.hello.isNil:
    return newJObject()
  result = backend.hello.copy()

proc backendError(code, message: string): ref HostError =
  result = newException(HostError, message)
  result.code = parseHostErrorCode(code)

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

proc http*(backend: Backend, route: string, handler: HttpHandler, maxBodyBytes = 0) =
  if route.len == 0 or handler == nil:
    raise newException(ValueError, "HTTP route and handler are required")
  if maxBodyBytes < 0 or maxBodyBytes > 1_048_576:
    raise newException(ValueError, "HTTP route body limit must be between 1 and 1048576 bytes")
  if backend.httpRoutes.hasKey(route):
    raise newException(ValueError, "duplicate HTTP route: " & route)
  if backend.websocketRoutes.hasKey(route):
    raise newException(ValueError, "duplicate route: " & route)
  backend.httpRoutes[route] = HttpRoute(handler: handler, maxBodyBytes: maxBodyBytes)

proc websocket*(backend: Backend, route: string, handler: WebSocketHandler,
    maxMessageBytes = 0, window = DefaultStreamWindow) =
  if route.len == 0 or handler == nil:
    raise newException(ValueError, "WebSocket route and handler are required")
  if maxMessageBytes < 0 or maxMessageBytes > MaxWebSocketMessageBytes:
    raise newException(ValueError, "WebSocket route message limit must be between 1 and 4194304 bytes")
  if window <= 0:
    raise newException(ValueError, "WebSocket stream window must be positive")
  if backend.websocketRoutes.hasKey(route):
    raise newException(ValueError, "duplicate WebSocket route: " & route)
  if backend.httpRoutes.hasKey(route):
    raise newException(ValueError, "duplicate route: " & route)
  backend.websocketRoutes[route] = WebSocketRoute(
    handler: handler,
    maxMessageBytes: maxMessageBytes,
    window: window,
  )

proc receive*(connection: Connection): Future[Option[StreamMessage]] =
  connection.stream.receive()

proc send*(connection: Connection, payload: string, kind = "text"): Future[void] =
  connection.stream.send(payload, kind)

proc close*(connection: Connection, code = 1000, reason = ""): Future[void] =
  connection.stream.close(code, reason)

proc after*(backend: Backend, delayMs: int64, callback: TimerCallback): Timer =
  if backend.timers.isNil:
    raise newException(ValueError, "backend timers are available after handshake")
  backend.timers.after(backend.scope, delayMs, callback)

proc every*(backend: Backend, intervalMs: int64, callback: TimerCallback): Timer =
  if backend.timers.isNil:
    raise newException(ValueError, "backend timers are available after handshake")
  backend.timers.every(backend.scope, intervalMs, callback)

proc after*(request: Request, delayMs: int64, callback: TimerCallback): Timer =
  request.timers.after(request.scope, delayMs, callback)

proc every*(request: Request, intervalMs: int64, callback: TimerCallback): Timer =
  request.timers.every(request.scope, intervalMs, callback)

proc after*(connection: Connection, delayMs: int64, callback: TimerCallback): Timer =
  connection.timers.after(connection.scope, delayMs, callback)

proc every*(connection: Connection, intervalMs: int64, callback: TimerCallback): Timer =
  connection.timers.every(connection.scope, intervalMs, callback)

proc sendCallError(backend: Backend, id: int64, code, message: string): Future[void]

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
  let callId = requiredCallId(frame.header)
  var response = Response(status: 404, headers: newJObject())
  if backend.httpRoutes.hasKey(route):
    let scope = newScope(%*{"call": callId})
    discard scope.retain()
    backend.requestScopes[callId] = scope
    let request = Request(
      backend: backend,
      scope: scope,
      callId: callId,
      timers: newTimerManager(backend.clockMode, backend.scopedCall(scope), backend.timerRegistry),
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
      response = await backend.httpRoutes[route].handler(request)
    except CatchableError:
      response = Response(status: 500, headers: newJObject())
    finally:
      scope.close()
      scope.release()

  let responseHeaders = if response.headers != nil and response.headers.kind == JObject:
    response.headers
  else:
    newJObject()
  let responseFrame = Frame(
    header: %*{
      "headers": responseHeaders,
      "id": callId,
      "status": response.status,
      "t": "ok",
    },
    payload: response.body,
  )
  try:
    if backend.canceledRequests.hasKey(callId):
      backend.canceledRequests.del(callId)
      await backend.sendCallError(callId, "canceled", "request was canceled")
      return
    await backend.send(responseFrame)
  finally:
    backend.requestScopes.del(callId)

proc finishWebSocketHandler(backend: Backend, connection: Connection,
    handlerWork: Future[void]): Future[void] {.async.} =
  try:
    await handlerWork
  except CatchableError:
    try:
      await connection.stream.close(1011, "handler failed")
    except CatchableError:
      discard
  if not connection.stream.closed:
    try:
      await connection.stream.close()
    except CatchableError:
      discard
  connection.scope.close()
  connection.scope.release()
  backend.streams.del(connection.stream.id)

proc dispatchWebSocket(backend: Backend, frame: Frame): Future[void] {.async.} =
  let callId = requiredCallId(frame.header)
  let route = requiredString(frame.header, "route")
  if not frame.header.hasKey("sid") or frame.header["sid"].kind != JInt:
    raise newException(ProtocolError, "WebSocket open has no stream id")
  let streamId = frame.header["sid"].getBiggestInt
  if streamId <= 0 or backend.streams.hasKey(streamId):
    raise newException(ProtocolError, "WebSocket stream id is invalid or already open")
  if not backend.websocketRoutes.hasKey(route):
    await backend.send(Frame(header: %*{
      "code": "not_found",
      "id": callId,
      "message": "WebSocket route not found",
      "t": "err",
    }))
    return

  let scope = newScope(%*{"sid": streamId})
  let writer: FrameWriter = proc(outgoing: Frame): Future[void] {.closure.} =
    backend.send(outgoing)
  let routeLimit = backend.websocketRoutes[route].maxMessageBytes
  let maxMessageBytes = if routeLimit > 0: routeLimit else: DefaultStreamWindow
  let routeWindow = backend.websocketRoutes[route].window
  let stream = newStream(streamId, writer, scope,
    reassemblyBudget = backend.reassemblyBudget.limit,
    window = routeWindow,
    maxMessageBytes = maxMessageBytes,
    sharedBudget = backend.reassemblyBudget)
  let connection = Connection(
    backend: backend,
    scope: scope,
    stream: stream,
    timers: newTimerManager(backend.clockMode, backend.scopedCall(scope), backend.timerRegistry),
  )
  backend.streams[streamId] = stream
  stream.onClose(proc() = scope.close())
  if not scope.retain():
    raise backendError("canceled", "connection scope is closed")
  await backend.send(Frame(header: %*{
    "id": callId,
    "t": "ok",
    "window": routeWindow,
  }))
  let work = backend.websocketRoutes[route].handler(connection)
  asyncCheck backend.finishWebSocketHandler(connection, work)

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
    elif operation == "ws.open":
      await backend.dispatchWebSocket(frame)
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
  backend.canceledRequests.del(callId)

proc startCallWork(backend: Backend, frame: Frame, handler: FrameHandler) =
  let callId = requiredCallId(frame.header)
  if backend.runningCalls.hasKey(callId):
    raise newException(ProtocolError, "duplicate active call id")
  let operation = requiredString(frame.header, "op")
  let work = backend.runIncomingCall(frame, handler, callId, operation)
  backend.runningCalls[callId] = work
  asyncCheck finishCallWork(backend, callId, work)

proc configureReassemblyBudget(backend: Backend, hello: JsonNode) =
  var limit = DefaultReassemblyBudget
  if hello.hasKey("limits"):
    if hello["limits"].kind != JObject:
      raise newException(ProtocolError, "hello limits must be an object")
    if hello["limits"].hasKey("reassembly"):
      let advertised = hello["limits"]["reassembly"]
      if advertised.kind != JInt or advertised.getBiggestInt < 0 or
          advertised.getBiggestInt > int64(high(int)):
        raise newException(ProtocolError, "hello reassembly limit is invalid")
      limit = int(advertised.getBiggestInt)

  for route, config in backend.httpRoutes:
    if config.maxBodyBytes > limit:
      raise newException(ProtocolError,
        "HTTP route body limit exceeds the host reassembly budget: " & route)
  for route, config in backend.websocketRoutes:
    if config.maxMessageBytes > limit:
      raise newException(ProtocolError,
        "WebSocket route message limit exceeds the host reassembly budget: " & route)

  backend.reassemblyBudget = newReassemblyBudget(limit)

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
    backend.reassemblyBudget.release(entry.reservedBytes)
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

  let canRepresentSize = announcedSize <= int64(high(int))
  let size = if canRepresentSize: int(announcedSize) else: high(int)
  let entry = ReassemblyEntry(
    messageType: messageType,
    size: size,
    header: frame.header.copy(),
  )
  if not canRepresentSize or not backend.reassemblyBudget.reserve(size):
    entry.drop = true
    backend.reassembly[key] = entry
    if messageType == "call":
      asyncCheck backend.sendBusy(callId)
    else:
      backend.calls.failCall(callId, "busy", "payload exceeds reassembly limit")
    return none(Frame)

  entry.payload = frame.payload
  entry.reservedBytes = size
  backend.reassembly[key] = entry
  return none(Frame)

proc validateMessageType(frame: Frame): string =
  if not frame.header.hasKey("t") or frame.header["t"].kind != JString:
    raise newException(ProtocolError, "frame has no message type")
  result = frame.header["t"].getStr
  case result
  of "hello", "ready", "call", "ok", "err", "cancel", "data", "credit", "close", "shutdown", "timer":
    discard
  else:
    raise newException(ProtocolError, "unknown message type: " & result)

proc handshake*(backend: Backend, beforeReady: BeforeReadyHandler = nil): Future[void] {.async.} =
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
  backend.configureReassemblyBudget(frame.header)
  backend.clockMode = if frame.header.hasKey("clock") and frame.header["clock"].kind == JString:
    frame.header["clock"].getStr
  else:
    "local"
  if backend.clockMode notin ["local", "host"]:
    raise newException(ProtocolError, "unsupported host clock mode")
  backend.configureTimerManager()
  if beforeReady != nil:
    await beforeReady(backend)
  var routes = newJObject()
  var routeNames: seq[string]
  for route in backend.httpRoutes.keys:
    routeNames.add(route)
  for route in backend.websocketRoutes.keys:
    routeNames.add(route)
  routeNames.sort()
  for route in routeNames:
    if backend.httpRoutes.hasKey(route) and backend.httpRoutes[route].maxBodyBytes > 0:
      routes[route] = %*{"maxBodyBytes": backend.httpRoutes[route].maxBodyBytes}
    elif backend.websocketRoutes.hasKey(route) and backend.websocketRoutes[route].maxMessageBytes > 0:
      routes[route] = %*{"maxMessageBytes": backend.websocketRoutes[route].maxMessageBytes}
  var ready = %*{"proto": 1, "t": "ready", "types": []}
  if routes.len > 0:
    ready["routes"] = routes
  await backend.send(Frame(header: ready))

proc sendCanceledCall(backend: Backend, callId: int64): Future[void]

proc call*(backend: Backend, operation: string, fields: JsonNode,
    payload = "", scope: Scope = nil): Future[Frame] {.async.} =
  if backend.closed:
    raise backendError("closed", "host connection closed")
  if operation.len == 0 or fields.isNil or fields.kind != JObject:
    raise newException(ProtocolError, "call requires an operation and object fields")
  if not scope.isNil and not scope.retain():
    raise backendError("canceled", "resource scope is closing")

  let pending = backend.calls.startCall()
  var header = newJObject()
  for key, value in fields:
    header[key] = value
  if not scope.isNil:
    header["scope"] = scope.wireValue.copy()
  header["id"] = %pending.id
  header["op"] = %operation
  header["t"] = %"call"

  if not scope.isNil:
    let callId = pending.id
    scope.onClose(proc() =
      asyncCheck backend.sendCanceledCall(callId)
      backend.calls.failCall(callId, "canceled", "resource scope ended")
    )
  try:
    await backend.send(Frame(header: header, payload: payload))
    return await pending.future
  except CatchableError:
    backend.calls.forgetCall(pending.id)
    raise
  finally:
    if not scope.isNil:
      scope.release()

proc sendCanceledCall(backend: Backend, callId: int64): Future[void] {.async.} =
  try:
    await backend.send(Frame(header: %*{"id": callId, "t": "cancel"}))
  except CatchableError:
    discard

proc scopedCall(backend: Backend, scope: Scope): ScopedCall =
  result = proc(operation: string, fields: JsonNode, payload: string): Future[Frame] {.closure.} =
    backend.call(operation, fields, payload, scope)

proc processService(backend: Backend, scope: Scope): ProcessService =
  let writer: FrameWriter = proc(frame: Frame): Future[void] {.closure.} =
    backend.send(frame)
  let register: StreamRegistrar = proc(stream: Stream) =
    if backend.streams.hasKey(stream.id):
      raise newException(ProtocolError, "stream id is already registered")
    backend.streams[stream.id] = stream
    stream.onClose(proc() =
      if backend.streams.hasKey(stream.id) and backend.streams[stream.id] == stream:
        backend.streams.del(stream.id)
    )
  newProcessService(backend.scopedCall(scope), writer, register, scope, backend.reassemblyBudget)

proc process*(backend: Backend): ProcessService =
  backend.processService(backend.scope)

proc process*(request: Request): ProcessService =
  request.backend.processService(request.scope)

proc process*(connection: Connection): ProcessService =
  connection.backend.processService(connection.scope)

proc startProcess*(backend: Backend, spec: ProcessSpec): Future[Process] =
  backend.process().start(spec)

proc startProcess*(request: Request, spec: ProcessSpec): Future[Process] =
  request.process().start(spec)

proc startProcess*(connection: Connection, spec: ProcessSpec): Future[Process] =
  connection.process().start(spec)

proc captureProcess*(backend: Backend, spec: ProcessSpec): Future[ProcessCapture] =
  backend.process().capture(spec)

proc captureProcess*(request: Request, spec: ProcessSpec): Future[ProcessCapture] =
  request.process().capture(spec)

proc captureProcess*(connection: Connection, spec: ProcessSpec): Future[ProcessCapture] =
  connection.process().capture(spec)

proc storage*(backend: Backend): StorageService =
  newStorageService(backend.scopedCall(backend.scope))

proc storage*(request: Request): StorageService =
  newStorageService(request.backend.scopedCall(request.scope))

proc storage*(connection: Connection): StorageService =
  newStorageService(connection.backend.scopedCall(connection.scope))

proc rci*(backend: Backend): RciService =
  newRciService(backend.scopedCall(backend.scope))

proc rci*(request: Request): RciService =
  newRciService(request.backend.scopedCall(request.scope))

proc rci*(connection: Connection): RciService =
  newRciService(connection.backend.scopedCall(connection.scope))

proc configureTimerManager(backend: Backend) =
  backend.timers = newTimerManager(backend.clockMode, backend.scopedCall(backend.scope), backend.timerRegistry)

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
        backend.scope.close()
        backend.calls.closeCalls()
        return
      of "cancel":
        if frame.header.hasKey("id") and frame.header["id"].kind == JInt:
          let canceledId = frame.header["id"].getBiggestInt
          if backend.requestScopes.hasKey(canceledId):
            backend.canceledRequests[canceledId] = true
            backend.requestScopes[canceledId].close()
      of "credit":
        discard
      of "timer":
        if backend.clockMode != "host":
          raise newException(ProtocolError, "host timer fired when the clock is local")
        await backend.timers.handleFrame(frame)
      of "hello", "ready":
        raise newException(ProtocolError, "unexpected message type after handshake: " & messageType)
      else:
        if messageType in ["data", "close"]:
          if not frame.header.hasKey("sid") or frame.header["sid"].kind != JInt:
            raise newException(ProtocolError, "stream frame has no integer sid")
          let sid = frame.header["sid"].getBiggestInt
          if backend.streams.hasKey(sid):
            await backend.streams[sid].receiveFrame(frame)
          continue
        if handler != nil:
          await handler(frame)
        else:
          raise newException(ProtocolError, "no handler for message type: " & messageType)
  finally:
    backend.closed = true
    backend.scope.close()
    for _, scope in backend.requestScopes:
      scope.close()
    backend.requestScopes.clear()
    var activeStreams: seq[Stream]
    for _, stream in backend.streams:
      activeStreams.add(stream)
    for stream in activeStreams:
      if not stream.closed:
        await stream.receiveFrame(Frame(header: %*{"reason": "closed", "sid": stream.id, "t": "close"}))
      stream.scope.close()
    backend.calls.closeCalls()
    for _, entry in backend.reassembly:
      backend.reassemblyBudget.release(entry.reservedBytes)
    backend.reassembly.clear()

proc run*(backend: Backend, beforeReady: BeforeReadyHandler = nil) =
  discard signal(SIGTERM, SIG_IGN)
  discard signal(SIGINT, SIG_IGN)
  let handshake = backend.handshake(beforeReady)
  while not handshake.finished:
    poll(int(high(cint)))
  handshake.read()

  let reader = backend.readLoop()
  while not reader.finished:
    poll(int(high(cint)))
  reader.read()
