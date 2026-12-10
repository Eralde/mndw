import std/[asyncdispatch, asyncnet, deques, json, nativesockets, options, tables]
from std/posix import SIGINT, SIGTERM, SIG_IGN, signal
import mndw/private/[calls, core, frame, scopes, streams, timers]
import mndw/process
import mndw/rci
import mndw/storage

export calls, frame, process, rci, scopes, storage, streams, timers

type
  WireWriter = proc(wire: string): Future[void] {.closure.}
  Backend* = ref object
    reader: FrameReader
    writer: WireWriter
    calls: CallTable
    core: Core
    hello: JsonNode
    httpRoutes: Table[string, HttpRoute]
    websocketRoutes: Table[string, WebSocketRoute]
    streams: Table[int64, Stream]
    processStreamIds: Table[int64, bool]
    websocketTags: Table[int64, uint64]
    nextTag: uint64
    requestScopes: Table[int64, Scope]
    httpCallEvents: Table[int64, CoreEvent]
    httpCallIds: Table[int64, bool]
    scope*: Scope
    timers*: TimerManager
    timerRegistry: TimerRegistry
    canceledRequests: Table[int64, bool]
    runningCalls: Table[int64, Future[void]]
    responseHandlers: Table[int64, ProcessStartResponseHandler]
    transport: AsyncSocket
    coreFailure: ref CoreError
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
    route*: string
    query*: string
    protocol*: string
    headers*: JsonNode
  HttpRoute = object
    handler: HttpHandler
  WebSocketRoute = object
    handler: WebSocketHandler
    window: int
  QueuedFrame = object
    wire: string
    completion: Future[void]

proc newBackendWithWriter(reader: FrameReader, writer: WireWriter): Backend =
  Backend(
    reader: reader,
    writer: writer,
    calls: newCallTable(),
    core: newCore(),
    httpRoutes: initTable[string, HttpRoute](),
    websocketRoutes: initTable[string, WebSocketRoute](),
    streams: initTable[int64, Stream](),
    processStreamIds: initTable[int64, bool](),
    websocketTags: initTable[int64, uint64](),
    nextTag: 1'u64,
    requestScopes: initTable[int64, Scope](),
    httpCallEvents: initTable[int64, CoreEvent](),
    httpCallIds: initTable[int64, bool](),
    scope: newScope(%"plugin"),
    timerRegistry: newTimerRegistry(),
    canceledRequests: initTable[int64, bool](),
    runningCalls: initTable[int64, Future[void]](),
    responseHandlers: initTable[int64, ProcessStartResponseHandler](),
    dataQueues: initTable[int64, Deque[QueuedFrame]](),
  )

proc framePayloadLimit(backend: Backend, header: JsonNode): int

proc newBackend*(reader: FrameReader, writer: FrameWriter): Backend =
  let adaptedWriter: WireWriter = proc(wire: string): Future[void] {.async.} =
    await writer(decodeFrame(wire))
  result = newBackendWithWriter(reader, adaptedWriter)

proc newBackend*(socket: AsyncSocket): Backend =
  var backend: Backend
  let payloadLimit: PayloadLimit = proc(header: JsonNode): int =
    if backend.isNil:
      return MaxPayloadBytes
    backend.framePayloadLimit(header)
  let reader = socketReader(socket, payloadLimit)
  let writer: WireWriter = proc(wire: string): Future[void] {.async.} =
    await socket.send(wire)
  backend = newBackendWithWriter(reader, writer)
  backend.transport = socket
  result = backend

proc openBackend*(): Backend =
  let socket = newAsyncSocket(AsyncFD(3), AF_UNIX, SOCK_STREAM, IPPROTO_IP,
    buffered = true, inheritable = false)
  register(socket.getFd.AsyncFD)
  result = newBackend(socket)

proc newBackend*(): Backend =
  openBackend()

proc scopedCall(backend: Backend, scope: Scope): ScopedCall
proc unscopedCall(backend: Backend): ScopedCall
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

proc sendWire(backend: Backend, wire: string): Future[void] =
  result = newFuture[void]("mndw core frame write")
  if backend.writeFailure != nil:
    result.fail(backend.writeFailure)
    return
  backend.controlQueue.addLast(QueuedFrame(wire: wire, completion: result))
  if not backend.writerBusy:
    backend.writerBusy = true
    asyncCheck backend.drainWriter()

proc failCore(backend: Backend, error: ref CoreError)

proc flushCoreOutput(backend: Backend): Future[void] {.async.} =
  try:
    for wire in backend.core.takeOutput():
      await backend.sendWire(wire)
  except CoreError as error:
    if error.final:
      backend.failCore(error)
    raise

proc closeCore(backend: Backend) =
  if not backend.core.isNil:
    backend.core.destroy()

proc failCore(backend: Backend, error: ref CoreError) =
  if not backend.coreFailure.isNil:
    return
  backend.coreFailure = error
  backend.closed = true
  backend.writeFailure = error
  backend.closeCore()
  backend.scope.close()
  for callId, scope in backend.requestScopes:
    backend.canceledRequests[callId] = true
    scope.close()
  backend.calls.closeCalls()
  backend.failQueued(error)
  if not backend.transport.isNil:
    backend.transport.close()

proc send*(backend: Backend, frame: Frame): Future[void] =
  result = newFuture[void]("mndw frame write")
  if backend.writeFailure != nil:
    result.fail(backend.writeFailure)
    return

  try:
    let wire = encodeFrame(frame)
    backend.queueWire(frame, wire, result)
    if not backend.writerBusy:
      backend.writerBusy = true
      asyncCheck backend.drainWriter()
  except CatchableError as error:
    if not result.finished:
      result.fail(error)

proc http*(backend: Backend, route: string, handler: HttpHandler) =
  ## The route's body limit is `maxBodyBytes` on the route in the manifest; the host refuses a larger body.
  if route.len == 0 or handler == nil:
    raise newException(ValueError, "HTTP route and handler are required")
  if backend.httpRoutes.hasKey(route):
    raise newException(ValueError, "duplicate HTTP route: " & route)
  if backend.websocketRoutes.hasKey(route):
    raise newException(ValueError, "duplicate route: " & route)
  backend.httpRoutes[route] = HttpRoute(handler: handler)

proc websocket*(backend: Backend, route: string, handler: WebSocketHandler,
    window = DefaultStreamWindow) =
  ## The limit on browser-to-plugin messages is `maxMessageBytes` on the route in the manifest (at most
  ## `MaxRouteMessageBytes`, 4 MiB less the 64-byte cost of one message); the host closes a connection that
  ## sends more. Guest sends use the 4 MiB frame ceiling.
  if route.len == 0 or handler == nil:
    raise newException(ValueError, "WebSocket route and handler are required")
  if window < 1 or window > MaxPayloadBytes:
    raise newException(ValueError, "WebSocket stream window must be between 1 byte and 4 MiB")
  if backend.websocketRoutes.hasKey(route):
    raise newException(ValueError, "duplicate WebSocket route: " & route)
  if backend.httpRoutes.hasKey(route):
    raise newException(ValueError, "duplicate route: " & route)
  backend.websocketRoutes[route] = WebSocketRoute(
    handler: handler,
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

proc receiveCoreWire(backend: Backend, wire: string) =
  try:
    backend.core.receive(wire)
  except CoreError as error:
    if error.final:
      backend.failCore(error)
    raise
  except CatchableError as error:
    raise newException(ProtocolError, error.msg)

proc nextCoreEvent(backend: Backend): Option[CoreEvent] =
  try:
    return backend.core.nextEventDeferred()
  except CoreError as error:
    if error.final:
      backend.failCore(error)
    raise
  except CatchableError as error:
    raise newException(ProtocolError, error.msg)

proc markCoreReady(backend: Backend) =
  try:
    backend.core.ready()
  except CoreError as error:
    if error.final:
      backend.failCore(error)
    raise
  except CatchableError as error:
    raise newException(ProtocolError, error.msg)

proc respondCoreHttp(backend: Backend, callId: uint64, status: uint32,
    headers: openArray[CoreHeader], body: string) =
  try:
    backend.core.httpRespond(callId, status, headers, body)
  except CoreError as error:
    if error.final:
      backend.failCore(error)
    raise

proc allocateCoreTag(backend: Backend): uint64 =
  if backend.nextTag == 0:
    raise newException(ValueError, "core work tag space is exhausted")
  result = backend.nextTag
  if backend.nextTag == high(uint64):
    backend.nextTag = 0
  else:
    inc backend.nextTag

proc receiveCoreHttp(backend: Backend, frame: Frame) =
  backend.receiveCoreWire(encodeFrame(frame))
  var foundRequest = false
  while true:
    let next = backend.nextCoreEvent()
    if next.isNone:
      break
    let event = next.get
    if event.kind == CoreEventHttpRequest:
      if event.id > uint64(high(int64)):
        raise newException(ProtocolError, "HTTP request id is out of range")
      let callId = int64(event.id)
      if backend.httpCallEvents.hasKey(callId):
        raise newException(ProtocolError, "HTTP request id is already active")
      backend.httpCallIds[callId] = true
      backend.httpCallEvents[callId] = event
      foundRequest = true
    else:
      raise newException(ProtocolError, "mndw core dispatched an unexpected event while receiving an HTTP request")
  if not foundRequest:
    raise newException(ProtocolError, "mndw core did not dispatch the HTTP request")

proc coreResponseHeaders(headers: JsonNode): seq[CoreHeader] =
  if headers.isNil or headers.kind != JObject:
    return @[]
  for name, values in headers:
    if values.kind == JArray:
      for value in values:
        if value.kind != JString:
          raise newException(ProtocolError, "HTTP response header values must be strings")
        result.add(CoreHeader(name: name, value: value.getStr))
    elif values.kind == JString:
      result.add(CoreHeader(name: name, value: values.getStr))
    else:
      raise newException(ProtocolError, "HTTP response header values must be strings")

proc dispatchHttp(backend: Backend, frame: Frame): Future[void] {.async.} =
  let callId = requiredCallId(frame.header)
  if not backend.httpCallEvents.hasKey(callId):
    raise newException(ProtocolError, "HTTP request was not received by mndw core")
  let event = backend.httpCallEvents[callId]
  backend.httpCallEvents.del(callId)
  var response = Response(status: 404, headers: newJObject())
  try:
    if backend.httpRoutes.hasKey(event.route):
      let scope = newScope(%*{"call": callId})
      discard scope.retain()
      backend.requestScopes[callId] = scope
      let header = parseJson(event.header)
      let request = Request(
        backend: backend,
        scope: scope,
        callId: callId,
        timers: newTimerManager(backend.scopedCall(scope), backend.timerRegistry, backend.unscopedCall()),
        route: event.route,
        `method`: event.httpMethod,
        query: event.query,
        headers: if header.hasKey("headers") and header["headers"].kind == JObject:
          header["headers"]
        else:
          newJObject(),
        body: event.payload,
      )
      try:
        response = await backend.httpRoutes[event.route].handler(request)
      except CatchableError:
        response = Response(status: 500, headers: newJObject())
      finally:
        scope.close()
        scope.release()

    if backend.canceledRequests.hasKey(callId):
      backend.canceledRequests.del(callId)
      return
    let responseStatus = if response.status >= 100 and response.status <= 999: uint32(response.status) else: 500'u32
    backend.respondCoreHttp(uint64(callId), responseStatus, coreResponseHeaders(response.headers), response.body)
    await backend.flushCoreOutput()
  finally:
    backend.requestScopes.del(callId)
    backend.httpCallIds.del(callId)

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
  backend.websocketTags.del(connection.stream.id)

proc sendWebSocketCore(backend: Backend, streamId: int64, payload, kind: string): Future[void] {.async.} =
  try:
    let dataKind = if kind == "text": CoreDataText else: CoreDataBinary
    backend.core.wsSend(uint64(streamId), dataKind, payload)
  except CoreError as error:
    if error.final:
      backend.failCore(error)
    raise
  await backend.flushCoreOutput()

proc closeWebSocketCore(backend: Backend, streamId: int64, code: int, reason: string): Future[void] {.async.} =
  try:
    backend.core.wsClose(uint64(streamId), uint32(code), reason)
  except CoreError as error:
    if error.final:
      backend.failCore(error)
    raise
  await backend.flushCoreOutput()

proc consumeWebSocketCore(backend: Backend, streamId: int64, payloadBytes: int): Future[void] {.async.} =
  discard payloadBytes
  try:
    backend.core.streamConsumed(uint64(streamId))
  except CoreError as error:
    if error.final:
      backend.failCore(error)
    raise
  await backend.flushCoreOutput()

proc coreStreamFrame(event: CoreEvent): Frame =
  if event.header.len > 0:
    return Frame(header: parseJson(event.header), payload: event.payload)
  if event.kind != CoreEventStreamClosed:
    raise newException(ProtocolError, "mndw core stream event has no header")
  Frame(header: %*{"code": event.closeCode, "sid": event.sid, "t": "close"}, payload: event.payload)

proc dispatchCoreStreamEvent(backend: Backend, event: CoreEvent): Future[void] {.async.} =
  if event.streamKind != CoreStreamWebSocket or event.sid > uint64(high(int64)):
    return
  let streamId = int64(event.sid)
  if event.kind == CoreEventStreamData:
    if not backend.streams.hasKey(streamId) or not backend.websocketTags.hasKey(streamId) or
        backend.websocketTags[streamId] != event.tag:
      try:
        backend.core.streamConsumed(event.sid)
        await backend.flushCoreOutput()
      except CoreError as error:
        if error.final:
          backend.failCore(error)
        raise
      return
    await backend.streams[streamId].receiveFrame(event.coreStreamFrame())
  elif event.kind == CoreEventStreamClosed and backend.streams.hasKey(streamId) and
      backend.websocketTags.hasKey(streamId) and backend.websocketTags[streamId] == event.tag:
    await backend.streams[streamId].receiveFrame(event.coreStreamFrame())

proc drainCoreEvents(backend: Backend): Future[void] {.async.} =
  while true:
    let next = backend.nextCoreEvent()
    if next.isNone:
      return
    let event = next.get
    if event.kind in [CoreEventStreamData, CoreEventStreamClosed]:
      await backend.dispatchCoreStreamEvent(event)

proc dispatchWebSocket(backend: Backend, event: CoreEvent): Future[void] {.async.} =
  if event.id > uint64(high(int64)) or event.sid == 0 or event.sid > uint64(high(int64)):
    raise newException(ProtocolError, "WebSocket open id or stream id is out of range")
  let streamId = int64(event.sid)
  if backend.streams.hasKey(streamId):
    raise newException(ProtocolError, "WebSocket stream id is already open")
  let openHeader = parseJson(event.header)
  let route = event.route
  if not backend.websocketRoutes.hasKey(route):
    try:
      backend.core.wsRefuse(event.id, 404, "WebSocket route not found")
    except CoreError as error:
      if error.final:
        backend.failCore(error)
      raise
    await backend.flushCoreOutput()
    return

  let scope = newScope(%*{"sid": streamId})
  let sendAction: StreamSendAction = proc(payload, kind: string): Future[void] {.closure.} =
    backend.sendWebSocketCore(streamId, payload, kind)
  let closeAction: StreamCloseAction = proc(code: int, reason: string): Future[void] {.closure.} =
    backend.closeWebSocketCore(streamId, code, reason)
  let consumedAction: StreamConsumedAction = proc(payloadBytes: int): Future[void] {.closure.} =
    backend.consumeWebSocketCore(streamId, payloadBytes)
  let routeWindow = backend.websocketRoutes[route].window
  let stream = newStream(streamId, nil, scope,
    window = routeWindow,
    maxMessageBytes = MaxRouteMessageBytes,
    sendAction = sendAction,
    closeAction = closeAction,
    consumedAction = consumedAction)
  let headers = if openHeader.hasKey("headers") and openHeader["headers"].kind == JObject:
    openHeader["headers"].copy()
  else:
    newJObject()
  let connection = Connection(
    backend: backend,
    scope: scope,
    stream: stream,
    timers: newTimerManager(backend.scopedCall(scope), backend.timerRegistry, backend.unscopedCall()),
    route: route,
    query: event.query,
    protocol: event.protocol,
    headers: headers,
  )
  backend.streams[streamId] = stream
  let tag = backend.allocateCoreTag()
  backend.websocketTags[streamId] = tag
  stream.onClose(proc() = scope.close())
  if not scope.retain():
    raise backendError("canceled", "connection scope is closed")
  try:
    backend.core.wsAccept(event.id, uint32(routeWindow), tag)
  except CoreError as error:
    backend.streams.del(streamId)
    backend.websocketTags.del(streamId)
    scope.close()
    scope.release()
    if error.final:
      backend.failCore(error)
      raise
    try:
      backend.core.wsRefuse(event.id, 503, "WebSocket acceptance failed")
    except CoreError as refusal:
      if refusal.final:
        backend.failCore(refusal)
      raise
    await backend.flushCoreOutput()
    return
  await backend.flushCoreOutput()
  await backend.drainCoreEvents()
  let work = backend.websocketRoutes[route].handler(connection)
  asyncCheck backend.finishWebSocketHandler(connection, work)

proc sendHttpFailure(backend: Backend, id: int64): Future[void] {.async.} =
  backend.respondCoreHttp(uint64(id), 500'u32, [], "")
  await backend.flushCoreOutput()

proc sendCallError(backend: Backend, id: int64, code, message: string): Future[void] {.async.} =
  await backend.send(Frame(header: %*{
    "code": code,
    "id": id,
    "message": message,
    "t": "err",
  }))

proc runIncomingCall(backend: Backend, frame: Frame, handler: FrameHandler,
    callId: int64, operation: string, websocketEvent: Option[CoreEvent]): Future[void] {.async.} =
  try:
    if operation == "ping":
      await backend.send(Frame(header: %*{"id": callId, "t": "ok"}))
    elif operation == "http.request":
      await backend.dispatchHttp(frame)
    elif operation == "ws.open":
      if websocketEvent.isNone:
        raise newException(ProtocolError, "WebSocket open was not received by mndw core")
      await backend.dispatchWebSocket(websocketEvent.get)
    elif handler != nil:
      await handler(frame)
    else:
      await backend.sendCallError(callId, "unsupported", "unsupported operation")
  except CoreError as error:
    if error.final:
      backend.failCore(error)
      return
    try:
      if operation == "http.request":
        await backend.sendHttpFailure(callId)
      elif operation != "ws.open":
        await backend.sendCallError(callId, "internal", "handler failed")
    except CatchableError:
      discard
  except CatchableError:
    try:
      if operation == "http.request":
        await backend.sendHttpFailure(callId)
      elif operation != "ws.open":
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
  var websocketEvent = none(CoreEvent)
  if operation == "http.request":
    backend.receiveCoreHttp(frame)
  elif operation == "ws.open":
    backend.receiveCoreWire(encodeFrame(frame))
    websocketEvent = backend.nextCoreEvent()
    if websocketEvent.isNone or websocketEvent.get.kind != CoreEventWsOpen:
      raise newException(ProtocolError, "mndw core did not dispatch the WebSocket open")
  let work = backend.runIncomingCall(frame, handler, callId, operation, websocketEvent)
  backend.runningCalls[callId] = work
  asyncCheck finishCallWork(backend, callId, work)

proc framePayloadLimit(backend: Backend, header: JsonNode): int =
  let messageType = header["t"].getStr
  if messageType in ["call", "ok", "err"]:
    return MaxCallPayloadBytes
  if messageType == "data" and header.hasKey("sid") and header["sid"].kind == JInt:
    let streamId = header["sid"].getBiggestInt
    if backend.processStreamIds.hasKey(streamId) and backend.streams.hasKey(streamId):
      return backend.streams[streamId].incomingPayloadLimit()
  MaxPayloadBytes

proc handleOversizedFrame(backend: Backend, oversized: ref PayloadTooLargeError): Future[void] {.async.} =
  let header = oversized.header
  let messageType = header["t"].getStr
  case messageType
  of "call":
    let callId = requiredCallId(header)
    await backend.sendCallError(callId, "limit", "call payload exceeds limit")
  of "ok", "err":
    let callId = requiredCallId(header)
    backend.calls.failCall(callId, "limit", "response payload exceeds limit")
  of "data":
    if not header.hasKey("sid") or header["sid"].kind != JInt:
      raise newException(ProtocolError, "oversized stream frame has no integer sid")
    let streamId = header["sid"].getBiggestInt
    if backend.streams.hasKey(streamId):
      if backend.processStreamIds.hasKey(streamId):
        await backend.streams[streamId].receiveOversized(oversized.payloadBytes)
      else:
        let payload = newString(oversized.payloadBytes)
        backend.receiveCoreWire(encodeFrame(Frame(header: header.copy(), payload: payload)))
        let event = backend.nextCoreEvent()
        if event.isNone or event.get.kind != CoreEventStreamData:
          raise newException(ProtocolError, "mndw core did not dispatch the oversized WebSocket message")
        await backend.streams[streamId].receiveOversized(oversized.payloadBytes)
  else:
    raise newException(ProtocolError, "unsupported oversized frame type: " & messageType)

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
  backend.receiveCoreWire(encodeFrame(frame))
  let event = backend.nextCoreEvent()
  if event.isNone or event.get.kind != CoreEventHello:
    raise newException(ProtocolError, "first host message is not hello")
  backend.hello = parseJson(event.get.header)
  backend.configureTimerManager()
  if beforeReady != nil:
    await beforeReady(backend)
  backend.markCoreReady()
  await backend.flushCoreOutput()

proc sendCanceledCall(backend: Backend, callId: int64): Future[void]

proc call*(backend: Backend, operation: string, fields: JsonNode,
    payload = "", scope: Scope = nil,
    responseHandler: ProcessStartResponseHandler = nil): Future[Frame] {.async.} =
  if backend.closed:
    raise backendError("closed", "host connection closed")
  if operation.len == 0 or fields.isNil or fields.kind != JObject:
    raise newException(ProtocolError, "call requires an operation and object fields")
  if not scope.isNil and not scope.retain():
    raise backendError("canceled", "resource scope is closing")

  let pending = backend.calls.startCall()
  if not responseHandler.isNil:
    backend.responseHandlers[pending.id] = responseHandler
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
    let response = await pending.future
    return response
  except CatchableError:
    backend.responseHandlers.del(pending.id)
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

proc unscopedCall(backend: Backend): ScopedCall =
  result = proc(operation: string, fields: JsonNode, payload: string): Future[Frame] {.closure.} =
    backend.call(operation, fields, payload)

proc processService(backend: Backend, scope: Scope): ProcessService =
  let writer: FrameWriter = proc(frame: Frame): Future[void] {.closure.} =
    backend.send(frame)
  let startCall: ProcessStartCall = proc(fields: JsonNode,
      onResponse: ProcessStartResponseHandler): Future[Frame] {.closure.} =
    backend.call("process.start", fields, "", scope, onResponse)
  let register: StreamRegistrar = proc(stream: Stream) =
    if backend.streams.hasKey(stream.id):
      raise newException(ProtocolError, "stream id is already registered")
    backend.streams[stream.id] = stream
    backend.processStreamIds[stream.id] = true
    stream.onClose(proc() =
      if backend.streams.hasKey(stream.id) and backend.streams[stream.id] == stream:
        backend.streams.del(stream.id)
      backend.processStreamIds.del(stream.id)
    )
  newProcessService(backend.scopedCall(scope), writer, register, scope, startCall)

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
  backend.timers = newTimerManager(backend.scopedCall(backend.scope), backend.timerRegistry, backend.unscopedCall())

proc readLoop*(backend: Backend, handler: FrameHandler = nil): Future[void] {.async.} =
  ## Call `handshake` first; this loop runs only after the core is ready.
  try:
    while true:
      if not backend.coreFailure.isNil:
        raise backend.coreFailure
      var incoming: Option[Frame]
      try:
        incoming = await backend.reader()
      except PayloadTooLargeError as oversized:
        await backend.handleOversizedFrame(oversized)
        continue
      except CatchableError:
        if not backend.coreFailure.isNil:
          raise backend.coreFailure
        raise
      if incoming.isNone:
        return

      let frame = incoming.get
      let messageType = validateMessageType(frame)
      case messageType
      of "ok", "err":
        let callId = requiredCallId(frame.header)
        let pending = backend.calls.hasPending(callId)
        if backend.responseHandlers.hasKey(callId):
          let responseHandler = backend.responseHandlers[callId]
          backend.responseHandlers.del(callId)
          if pending and messageType == "ok":
            responseHandler(frame)
        backend.calls.completeCall(frame)
      of "call":
        backend.startCallWork(frame, handler)
      of "shutdown":
        backend.receiveCoreWire(encodeFrame(frame))
        await backend.drainCoreEvents()
        await backend.flushCoreOutput()
        backend.scope.close()
        backend.calls.closeCalls()
        return
      of "cancel":
        backend.receiveCoreWire(encodeFrame(frame))
        await backend.drainCoreEvents()
        await backend.flushCoreOutput()
        if frame.header.hasKey("id") and frame.header["id"].kind == JInt:
          let canceledId = frame.header["id"].getBiggestInt
          if backend.requestScopes.hasKey(canceledId):
            backend.canceledRequests[canceledId] = true
            backend.requestScopes[canceledId].close()
      of "credit":
        discard
      of "timer":
        await backend.timers.handleFrame(frame)
      of "hello", "ready":
        raise newException(ProtocolError, "unexpected message type after handshake: " & messageType)
      else:
        if messageType in ["data", "close"]:
          if not frame.header.hasKey("sid") or frame.header["sid"].kind != JInt:
            raise newException(ProtocolError, "stream frame has no integer sid")
          let sid = frame.header["sid"].getBiggestInt
          if backend.processStreamIds.hasKey(sid) and backend.streams.hasKey(sid):
            await backend.streams[sid].receiveFrame(frame)
          elif backend.streams.hasKey(sid):
            backend.receiveCoreWire(encodeFrame(frame))
            await backend.drainCoreEvents()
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

proc run*(backend: Backend, beforeReady: BeforeReadyHandler = nil) =
  defer: backend.closeCore()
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
