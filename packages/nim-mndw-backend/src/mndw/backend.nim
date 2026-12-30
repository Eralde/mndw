import std/[asyncdispatch, asyncnet, json, nativesockets, options, tables]
from std/posix import SIGINT, SIGTERM, SIG_IGN, signal
import mndw/private/[core, errors, scopes, streams, timers]
import mndw/process
import mndw/history
import mndw/events
import mndw/rci
import mndw/storage

export HostError, HostErrorCode, hostErrorCodeName, ProtocolError
export process except StreamRegistrar, ProcessStartResponseHandler, ProcessStartCall,
  ProcessStreamConsumedAction, newProcessService
export rci except newRciService
export history except newHistoryService
export events except newEventsService, EventsResponseHandler, EventsSubscribeCall, EventsUnsubscribeCall,
  EventsPublishCall, EventsRegistrar, EventsConsumeAction, receiveData, receiveClosed
export storage except newStorageService
export streams except Stream, StreamSendAction, StreamCloseAction, StreamConsumedAction, newStream,
  closeHeaderValue, closePayloadValue, onClose, receiveData, receiveClosed, receive
export timers except TimerRegistry, newTimerRegistry, newTimerManager

type
  TransportReader = proc(): Future[string] {.closure.}
  TransportWriter = proc(bytes: string): Future[int] {.closure.}
  CoreCallOwner = enum
    coreStorageCall, coreRciCall, coreHistoryCall, coreTimerSetCall, coreTimerCancelCall,
    coreProcessStartCall, coreProcessCaptureCall, coreProcessStopCall, coreProcessSignalCall,
    coreEventsSubscribeCall, coreEventsPublishCall, coreEventsUnsubscribeCall
  CoreCallEntry = ref object
    callId: uint64
    owner: CoreCallOwner
    future: Future[CoreEvent]
    processStartResponseHandler: ProcessStartResponseHandler
    eventsSubscribeResponseHandler: EventsResponseHandler
  CoreCallScopeState = ref object
    canceled: bool
  ReadLoopWake = ref object
    current: Future[void]
    readyWorkObserved: bool
    loopEnded: bool
  Backend* = ref object
    reader: TransportReader
    writer: TransportWriter
    core: Core
    coreCalls: Table[uint64, CoreCallEntry]
    coreCallIds: Table[uint64, uint64]
    nextCoreTag: uint64
    hello: JsonNode
    httpRoutes: Table[string, HttpRoute]
    websocketRoutes: Table[string, WebSocketRoute]
    streams: Table[int64, Stream]
    eventSubscriptions: Table[int64, EventsSubscription]
    processTags: Table[int64, uint64]
    websocketTags: Table[int64, uint64]
    eventTags: Table[int64, uint64]
    nextTag: uint64
    shutdownReasonValue: string
    requestScopes: Table[int64, Scope]
    scope*: Scope
    timers*: TimerManager
    timerRegistry: TimerRegistry
    canceledRequests: Table[int64, bool]
    runningCalls: Table[int64, Future[void]]
    readyHandler: ReadyHandler
    shutdownHandler: ShutdownHandler
    readyWork: Future[void]
    shutdownWork: Future[void]
    shutdownDeadline: Future[void]
    shutdownDeadlineMsValue: int64
    readLoopWake: ReadLoopWake
    handshakeStarted: bool
    readyHookStarted: bool
    shutdownHookStarted: bool
    transport: AsyncSocket
    coreFailure: ref CoreError
    writerBusy: bool
    outputDrain: Future[void]
    writeFailure: ref Exception
    closed: bool
    shutdownSeen: bool
    shutdownHookFailed: bool
    inputEnded: bool
  BeforeReadyHandler* = proc(backend: Backend): Future[void] {.closure.}
  ReadyHandler* = proc(backend: Backend): Future[void] {.closure.}
  ShutdownHandler* = proc(backend: Backend, deadlineMs: int64, reason: string): Future[void] {.closure.}
  Request* = object
    backend*: Backend
    scope*: Scope
    callId: int64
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
proc newBackendWithTransport(reader: TransportReader, writer: TransportWriter): Backend =
  Backend(
    reader: reader,
    writer: writer,
    core: newCore(),
    coreCalls: initTable[uint64, CoreCallEntry](),
    coreCallIds: initTable[uint64, uint64](),
    nextCoreTag: 1,
    httpRoutes: initTable[string, HttpRoute](),
    websocketRoutes: initTable[string, WebSocketRoute](),
    streams: initTable[int64, Stream](),
    eventSubscriptions: initTable[int64, EventsSubscription](),
    processTags: initTable[int64, uint64](),
    websocketTags: initTable[int64, uint64](),
    eventTags: initTable[int64, uint64](),
    nextTag: 1'u64,
    shutdownReasonValue: "stop",
    requestScopes: initTable[int64, Scope](),
    scope: newScope(%"plugin"),
    timerRegistry: newTimerRegistry(),
    canceledRequests: initTable[int64, bool](),
    runningCalls: initTable[int64, Future[void]](),
    readLoopWake: ReadLoopWake(),
  )

proc newSocketBackend(socket: AsyncSocket): Backend =
  let reader: TransportReader = proc(): Future[string] {.async.} =
    return await socket.recv(64 * 1024)
  let writer: TransportWriter = proc(bytes: string): Future[int] {.async.} =
    await socket.send(bytes)
    return bytes.len
  result = newBackendWithTransport(reader, writer)
  result.transport = socket

proc openBackend(): Backend =
  let socket = newAsyncSocket(AsyncFD(3), AF_UNIX, SOCK_STREAM, IPPROTO_IP,
    buffered = false, inheritable = false)
  register(socket.getFd.AsyncFD)
  result = newSocketBackend(socket)

proc newBackend*(): Backend =
  openBackend()

proc onReady*(backend: Backend, handler: ReadyHandler) =
  if backend.isNil or handler.isNil:
    raise newException(ValueError, "ready handler is required")
  if backend.handshakeStarted or not backend.readyHandler.isNil:
    raise newException(ValueError, "ready handler must be registered once before run")
  backend.readyHandler = handler

proc onShutdown*(backend: Backend, handler: ShutdownHandler) =
  if backend.isNil or handler.isNil:
    raise newException(ValueError, "shutdown handler is required")
  if backend.handshakeStarted or not backend.shutdownHandler.isNil:
    raise newException(ValueError, "shutdown handler must be registered once before run")
  backend.shutdownHandler = handler

proc scopedCoreCall(backend: Backend, scope: Scope): CoreCall
proc unscopedCoreCall(backend: Backend): CoreCall
proc configureTimerManager(backend: Backend)
proc cancelCoreCall(backend: Backend, callId: uint64): Future[void]
proc closeCoreCalls(backend: Backend, error: ref Exception)
proc startShutdownHook(backend: Backend)

proc watchReadLoop[T](backend: Backend, future: Future[T]) =
  if future.isNil or future.finished:
    return
  let wakeState = backend.readLoopWake
  future.addCallback(proc() {.gcsafe.} =
    let wake = wakeState.current
    if not wake.isNil and not wake.finished:
      wake.complete()
  )

proc watchReadyWork(backend: Backend, future: Future[void]) =
  if future.isNil or future.finished:
    return
  let wakeState = backend.readLoopWake
  future.addCallback(proc() {.gcsafe.} =
    let wake = wakeState.current
    if not wake.isNil and not wake.finished:
      wake.complete()
    if wakeState.loopEnded and not wakeState.readyWorkObserved:
      wakeState.readyWorkObserved = true
      if future.failed:
        stderr.writeLine("mndw: exception in ready hook: " & future.readError().msg)
  )

proc hostInfo*(backend: Backend): JsonNode =
  if backend.hello.isNil:
    return newJObject()
  result = backend.hello.copy()

proc shutdownReason*(backend: Backend): string =
  backend.shutdownReasonValue

proc backendError(code, message: string): ref HostError =
  result = newException(HostError, message)
  result.code = parseHostErrorCode(code)

proc failCore(backend: Backend, error: ref CoreError)

proc flushCoreOutput(backend: Backend): Future[void] {.async.} =
  if backend.writeFailure != nil:
    raise backend.writeFailure
  if backend.writerBusy:
    await backend.outputDrain
    return
  backend.writerBusy = true
  backend.outputDrain = newFuture[void]("mndw core output drain")
  try:
    while true:
      let bytes = backend.core.pendingOutput(16 * 1024)
      if bytes.len == 0:
        break
      let written = await backend.writer(bytes)
      if written <= 0 or written > bytes.len:
        raise newException(IOError, "backend transport returned an invalid write length")
      backend.core.written(written)
    backend.outputDrain.complete()
  except CoreError as error:
    backend.writeFailure = error
    if not backend.outputDrain.finished:
      backend.outputDrain.fail(error)
    if error.final:
      backend.failCore(error)
    raise
  except CatchableError as error:
    backend.writeFailure = error
    if not backend.outputDrain.finished:
      backend.outputDrain.fail(error)
    raise
  finally:
    backend.writerBusy = false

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
  backend.closeCoreCalls(error)
  backend.scope.close()
  for callId, scope in backend.requestScopes:
    backend.canceledRequests[callId] = true
    scope.close()
  if not backend.transport.isNil:
    backend.transport.close()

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
  if window < 1 or window > MaxWebSocketMessageBytes:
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

proc requiredString(header: JsonNode, key: string): string =
  if not header.hasKey(key) or header[key].kind != JString:
    raise newException(ProtocolError, "core call has no string " & key)
  header[key].getStr

proc receiveCoreBytes(backend: Backend, bytes: string) =
  try:
    backend.core.receive(bytes)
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

proc requiredCoreInteger(fields: JsonNode, key: string): int64 =
  if not fields.hasKey(key) or fields[key].kind != JInt:
    raise newException(ProtocolError, "core call has no integer " & key)
  return fields[key].getBiggestInt

proc optionalCoreInteger(fields: JsonNode, key: string, defaultValue: int64, maximum: int64): int64 =
  if not fields.hasKey(key):
    return defaultValue
  if fields[key].kind != JInt:
    raise newException(ProtocolError, "core call has invalid integer " & key)
  result = fields[key].getBiggestInt
  if result < 0 or result > maximum:
    raise backendError("bad_request", "process " & key & " is out of range")

proc coreStringArray(fields: JsonNode, key: string): seq[string] =
  if not fields.hasKey(key):
    return @[]
  if fields[key].kind != JArray:
    raise newException(ProtocolError, "core process call has invalid " & key)
  for value in fields[key]:
    if value.kind != JString:
      raise newException(ProtocolError, "core process call has invalid " & key)
    result.add(value.getStr)

proc coreProcessScope(scope: Scope): tuple[kind: uint32, id: uint64] =
  if scope.isNil:
    return (CoreScopePlugin, 0'u64)
  let value = scope.scopeWireValue()
  if value.kind == JString and value.getStr == "plugin":
    return (CoreScopePlugin, 0'u64)
  if value.kind != JObject or value.len != 1:
    raise newException(ProtocolError, "process scope must be plugin, call or sid")
  for key, id in value:
    if key notin ["call", "sid"] or id.kind != JInt or id.getBiggestInt <= 0:
      raise newException(ProtocolError, "process scope must be plugin, call or sid")
    result.kind = if key == "call": CoreScopeCall else: CoreScopeStream
    result.id = uint64(id.getBiggestInt)
    return

proc coreProcessSpec(fields: JsonNode, scope: Scope): CoreProcessSpec =
  let path = requiredString(fields, "path")
  let scopeValue = coreProcessScope(scope)
  var stdoutMode = CoreStdoutLines
  if fields.hasKey("stdout"):
    if fields["stdout"].kind != JString:
      raise newException(ProtocolError, "core process call has invalid stdout")
    case fields["stdout"].getStr
    of "lines": stdoutMode = CoreStdoutLines
    of "bytes": stdoutMode = CoreStdoutBytes
    of "discard": stdoutMode = CoreStdoutDiscard
    else: raise backendError("bad_request", "process stdout mode is invalid")
  result = CoreProcessSpec(
    path: path,
    args: coreStringArray(fields, "args"),
    env: coreStringArray(fields, "env"),
    scope: scopeValue.kind,
    scopeId: scopeValue.id,
    stdoutMode: stdoutMode,
    timeoutMs: uint64(optionalCoreInteger(fields, "timeoutMs", 0, high(int64))),
    maxLineBytes: uint32(optionalCoreInteger(fields, "maxLineBytes", 0, high(uint32).int64)),
    window: uint32(optionalCoreInteger(fields, "window", 0, high(uint32).int64)),
    maxStdoutBytes: uint32(optionalCoreInteger(fields, "maxStdoutBytes", 0, high(uint32).int64)),
    maxStderrBytes: uint32(optionalCoreInteger(fields, "maxStderrBytes", 0, high(uint32).int64)),
  )

proc coreCallOwner(operation: string): CoreCallOwner =
  case operation
  of "storage.get", "storage.put", "storage.remove", "storage.list":
    return coreStorageCall
  of "rci.targets", "rci.request":
    return coreRciCall
  of "history.samples", "history.event", "history.query", "history.events", "history.status":
    return coreHistoryCall
  of "timer.set":
    return coreTimerSetCall
  of "timer.cancel":
    return coreTimerCancelCall
  of "process.start":
    return coreProcessStartCall
  of "process.capture":
    return coreProcessCaptureCall
  of "process.stop":
    return coreProcessStopCall
  of "process.signal":
    return coreProcessSignalCall
  of "events.subscribe":
    return coreEventsSubscribeCall
  of "events.publish":
    return coreEventsPublishCall
  of "events.unsubscribe":
    return coreEventsUnsubscribeCall
  else:
    raise newException(ProtocolError, "unsupported core call operation: " & operation)

proc issueCoreCall(backend: Backend, operation: string, fields: JsonNode, payload: string,
    tag: uint64, scope: Scope): uint64 =
  case operation
  of "storage.get":
    return backend.core.storageGet(requiredString(fields, "name"), tag)
  of "storage.put":
    return backend.core.storagePut(requiredString(fields, "name"), payload, tag)
  of "storage.remove":
    return backend.core.storageRemove(requiredString(fields, "name"), tag)
  of "storage.list":
    return backend.core.storageList(tag)
  of "rci.targets":
    return backend.core.rciTargets(tag)
  of "rci.request":
    var timeoutMs = 0'u32
    if fields.hasKey("timeoutMs"):
      let timeoutValue = requiredCoreInteger(fields, "timeoutMs")
      if timeoutValue < 0 or timeoutValue > int64(high(uint32)):
        raise backendError("bad_request", "RCI timeoutMs is out of range")
      timeoutMs = uint32(timeoutValue)
    return backend.core.rciRequest(requiredString(fields, "target"), requiredString(fields, "method"),
      requiredString(fields, "path"), timeoutMs, payload, tag)
  of "history.samples":
    return backend.core.historyWriteSamples(requiredString(fields, "series"), payload, tag)
  of "history.event":
    return backend.core.historyWriteEvent(requiredString(fields, "series"), payload, tag)
  of "history.query":
    return backend.core.historyQuery(requiredString(fields, "series"), payload, tag)
  of "history.events":
    return backend.core.historyEvents(requiredString(fields, "series"), payload, tag)
  of "history.status":
    return backend.core.historyStatus(tag)
  of "timer.set":
    let timerId = requiredCoreInteger(fields, "timerId")
    let afterMs = requiredCoreInteger(fields, "afterMs")
    let everyMs = requiredCoreInteger(fields, "everyMs")
    if timerId <= 0 or afterMs < 0 or everyMs < 0:
      raise newException(ProtocolError, "core timer call has an invalid value")
    return backend.core.timerSet(uint64(timerId), uint64(afterMs), uint64(everyMs), tag)
  of "timer.cancel":
    let timerId = requiredCoreInteger(fields, "timerId")
    if timerId <= 0:
      raise newException(ProtocolError, "core timer call has an invalid timerId")
    return backend.core.timerCancel(uint64(timerId), tag)
  of "process.start":
    return backend.core.processStart(coreProcessSpec(fields, scope), tag)
  of "process.capture":
    return backend.core.processCapture(coreProcessSpec(fields, scope), tag)
  of "process.stop":
    let sid = requiredCoreInteger(fields, "sid")
    let graceMs = if fields.hasKey("graceMs"):
      requiredCoreInteger(fields, "graceMs")
    else:
      -1'i64
    if sid <= 0 or graceMs < -1 or graceMs > high(int32).int64:
      raise backendError("bad_request", "process.stop fields are out of range")
    return backend.core.processStop(uint64(sid), int32(graceMs), tag)
  of "process.signal":
    let sid = requiredCoreInteger(fields, "sid")
    let name = requiredString(fields, "name")
    if sid <= 0:
      raise backendError("bad_request", "process.signal sid is out of range")
    case name
    of "TERM": return backend.core.processSignal(uint64(sid), CoreSignalTerm, tag)
    of "KILL": return backend.core.processSignal(uint64(sid), CoreSignalKill, tag)
    else: raise backendError("bad_request", "process signal must be TERM or KILL")
  of "events.subscribe":
    let topics = coreStringArray(fields, "topics")
    let after = if fields.hasKey("after"):
      some(requiredString(fields, "after"))
    else:
      none(string)
    let window = optionalCoreInteger(fields, "window", 0, high(uint32).int64)
    return backend.core.eventsSubscribe(topics, after, uint32(window), tag)
  of "events.unsubscribe":
    let sid = requiredCoreInteger(fields, "sid")
    if sid <= 0:
      raise backendError("bad_request", "events.unsubscribe sid is out of range")
    return backend.core.eventsUnsubscribe(uint64(sid), tag)
  of "events.publish":
    var texts: seq[(string, string)]
    if fields.hasKey("texts"):
      let translations = fields["texts"]
      if translations.kind != JObject:
        raise backendError("bad_request", "events.publish texts must be an object")
      for language, translatedText in translations:
        if translatedText.kind != JString:
          raise backendError("bad_request", "events.publish texts must contain strings")
        texts.add((language, translatedText.getStr))
    return backend.core.eventsPublish(requiredString(fields, "key"), requiredString(fields, "level"),
      requiredString(fields, "text"), texts, tag)
  else:
    raise newException(ProtocolError, "unsupported core call operation: " & operation)

proc coreStatusName(code: int32): string =
  case code
  of CoreStatusBadRequest: "bad_request"
  of CoreStatusUnsupported: "unsupported"
  of CoreStatusNotPermitted: "not_permitted"
  of CoreStatusNotFound: "not_found"
  of CoreStatusPermission: "permission"
  of CoreStatusLimit: "limit"
  of CoreStatusOutputLimit: "output_limit"
  of CoreStatusTimeout: "timeout"
  of CoreStatusCanceled: "canceled"
  of CoreStatusClosed: "closed"
  of CoreStatusBusy: "busy"
  of CoreStatusTargetUnreachable: "target_unreachable"
  of CoreStatusInternal: "internal"
  else: "internal"

proc registerCoreCallScopeClose(backend: Backend, scope: Scope, tag: uint64,
    state: CoreCallScopeState): uint64 =
  result = scope.addOnClose(proc() =
    state.canceled = true
    if backend.coreCalls.hasKey(tag):
      let entry = backend.coreCalls[tag]
      if entry.callId != 0:
        asyncCheck backend.cancelCoreCall(entry.callId)
      if not entry.future.finished:
        entry.future.fail(backendError("canceled", "resource scope ended"))
  )

proc startCoreCall(backend: Backend, operation: string, fields: JsonNode, payload: string,
    scope: Scope, processStartResponseHandler: ProcessStartResponseHandler = nil,
    eventsSubscribeResponseHandler: EventsResponseHandler = nil): Future[CoreEvent] {.async.} =
  if backend.closed:
    raise backendError("closed", "host connection closed")
  if fields.isNil or fields.kind != JObject:
    raise newException(ProtocolError, "core call requires object fields")
  let owner = coreCallOwner(operation)
  if not scope.isNil and not scope.retain():
    raise backendError("canceled", "resource scope is closing")

  if backend.nextCoreTag == 0:
    if not scope.isNil:
      scope.release()
    raise newException(ProtocolError, "core call tag space is exhausted")
  let tag = backend.nextCoreTag
  if tag == high(uint64):
    backend.nextCoreTag = 0
  else:
    inc backend.nextCoreTag

  let entry = CoreCallEntry(
    owner: owner,
    future: newFuture[CoreEvent]("mndw core call " & $tag),
    processStartResponseHandler: processStartResponseHandler,
    eventsSubscribeResponseHandler: eventsSubscribeResponseHandler,
  )
  let scopeState = CoreCallScopeState()
  var scopeCallbackId = 0'u64
  if not scope.isNil:
    scopeCallbackId = backend.registerCoreCallScopeClose(scope, tag, scopeState)

  try:
    if backend.closed:
      raise backendError("closed", "host connection closed")
    if scopeState.canceled:
      raise backendError("canceled", "resource scope ended")
    let callId = backend.issueCoreCall(operation, fields, payload, tag, scope)
    if callId == 0:
      raise newException(ProtocolError, "mndw core returned an invalid call id")
    entry.callId = callId
    backend.coreCallIds[callId] = tag
    backend.coreCalls[tag] = entry

    await backend.flushCoreOutput()
    return await entry.future
  except CoreError as error:
    case error.status
    of CoreStatusArgument:
      raise backendError("bad_request", error.msg)
    of CoreStatusState:
      raise backendError("closed", error.msg)
    else:
      discard
    if error.status >= CoreStatusBadRequest and error.status <= CoreStatusInternal:
      raise backendError(coreStatusName(error.status), error.msg)
    raise
  finally:
    if not scope.isNil:
      scope.removeOnClose(scopeCallbackId)
      scope.release()

proc cancelCoreCall(backend: Backend, callId: uint64): Future[void] {.async.} =
  try:
    backend.core.cancel(callId)
    await backend.flushCoreOutput()
  except CatchableError:
    discard

proc closeCoreCalls(backend: Backend, error: ref Exception) =
  for _, entry in backend.coreCalls:
    if not entry.future.finished:
      entry.future.fail(error)
  backend.coreCalls.clear()
  backend.coreCallIds.clear()

proc dropEventsSubscription(backend: Backend, sid: uint64): Future[void] {.async.} =
  try:
    discard await backend.startCoreCall("events.unsubscribe", %*{"sid": sid}, "", nil)
  except CatchableError:
    discard

proc handleCoreEvent(backend: Backend, event: sink CoreEvent) =
  case event.kind
  of CoreEventCallResult:
    if not backend.coreCallIds.hasKey(event.id):
      raise newException(ProtocolError, "mndw core returned an unowned call result")
    let tag = backend.coreCallIds[event.id]
    backend.coreCallIds.del(event.id)
    if tag != event.tag or not backend.coreCalls.hasKey(tag):
      raise newException(ProtocolError, "mndw core returned a mismatched call tag")
    let entry = backend.coreCalls[tag]
    backend.coreCalls.del(tag)
    if entry.future.finished:
      if entry.owner == coreEventsSubscribeCall and event.code == CoreStatusOk and event.sid != 0:
        asyncCheck backend.dropEventsSubscription(event.sid)
      return
    case entry.owner
    of coreProcessStartCall:
      if event.code != CoreStatusOk:
        let code = coreStatusName(event.code)
        entry.future.fail(backendError(code, if event.message.len == 0: code else: event.message))
        return
      if not entry.processStartResponseHandler.isNil:
        try:
          entry.processStartResponseHandler(event)
        except CatchableError as error:
          entry.future.fail(error)
          raise
      entry.future.complete(move(event))
    of coreEventsSubscribeCall:
      if event.code != CoreStatusOk:
        let code = coreStatusName(event.code)
        entry.future.fail(backendError(code, if event.message.len == 0: code else: event.message))
        return
      if not entry.eventsSubscribeResponseHandler.isNil:
        try:
          entry.eventsSubscribeResponseHandler(event)
        except CatchableError as error:
          entry.future.fail(error)
          raise
      entry.future.complete(move(event))
    of coreStorageCall, coreRciCall, coreHistoryCall, coreTimerSetCall, coreTimerCancelCall,
        coreProcessCaptureCall, coreProcessStopCall, coreProcessSignalCall, coreEventsPublishCall,
        coreEventsUnsubscribeCall:
      if event.code == CoreStatusOk:
        entry.future.complete(move(event))
      else:
        let code = coreStatusName(event.code)
        entry.future.fail(backendError(code, if event.message.len == 0: code else: event.message))
  of CoreEventTimer:
    if backend.timers.isNil:
      raise newException(ProtocolError, "mndw core dispatched a timer before timer setup")
    backend.timers.handleEvent(event)
  else:
    raise newException(ProtocolError, "mndw core dispatched an unsupported call event")

proc finishCallWork(backend: Backend, callId: int64, work: Future[void]): Future[void]

proc scopedCoreCall(backend: Backend, scope: Scope): CoreCall =
  result = proc(operation: string, fields: JsonNode, payload: string): Future[CoreEvent] {.closure.} =
    backend.startCoreCall(operation, fields, payload, scope)

proc unscopedCoreCall(backend: Backend): CoreCall =
  result = proc(operation: string, fields: JsonNode, payload: string): Future[CoreEvent] {.closure.} =
    backend.startCoreCall(operation, fields, payload, nil)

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

proc dispatchHttp(backend: Backend, callId: int64, route: string, request: sink Request): Future[void] {.async.} =
  var scope: Scope
  var response = Response(status: 404, headers: newJObject())
  try:
    if backend.httpRoutes.hasKey(route):
      scope = request.scope
      try:
        response = await backend.httpRoutes[route].handler(move(request))
      except CatchableError:
        response = Response(status: 500, headers: newJObject())
      finally:
        scope.close()
        scope.release()

    if backend.canceledRequests.hasKey(callId):
      backend.canceledRequests.del(callId)
      return
    let responseStatus = if response.status >= 100 and response.status <= 999: uint32(response.status) else: 500'u32
    try:
      backend.respondCoreHttp(uint64(callId), responseStatus, coreResponseHeaders(response.headers), response.body)
    except CoreError as error:
      if error.final:
        raise
      backend.respondCoreHttp(uint64(callId), 500, @[], "")
    except ProtocolError:
      backend.respondCoreHttp(uint64(callId), 500, @[], "")
    await backend.flushCoreOutput()
  finally:
    backend.requestScopes.del(callId)

proc startHttpWork(backend: Backend, event: sink CoreEvent) =
  if event.id == 0 or event.id > uint64(high(int64)):
    raise newException(ProtocolError, "HTTP request id is out of range")
  let callId = int64(event.id)
  if backend.runningCalls.hasKey(callId):
    raise newException(ProtocolError, "duplicate active HTTP request id")
  let route = event.route
  var request: Request
  if backend.httpRoutes.hasKey(route):
    let scope = newScope(%*{"call": callId})
    discard scope.retain()
    backend.requestScopes[callId] = scope
    let header = if event.header.len > 0: parseJson(event.header) else: newJObject()
    request = Request(
      backend: backend,
      scope: scope,
      callId: callId,
      timers: newTimerManager(backend.unscopedCoreCall(), backend.timerRegistry),
      route: route,
      `method`: event.httpMethod,
      query: event.query,
      headers: if header.hasKey("headers") and header["headers"].kind == JObject:
        header["headers"]
      else:
        newJObject(),
      body: move(event.payload),
    )
  let work = backend.dispatchHttp(callId, route, move(request))
  backend.runningCalls[callId] = work
  asyncCheck backend.finishCallWork(callId, work)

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

proc consumeStreamCore(backend: Backend, streamId: uint64): Future[void] {.async.} =
  try:
    backend.core.streamConsumed(streamId)
  except CoreError as error:
    if error.final:
      backend.failCore(error)
    raise
  await backend.flushCoreOutput()

proc streamTag(backend: Backend, streamKind: uint32, streamId: int64): Option[uint64] =
  case streamKind
  of CoreStreamWebSocket:
    if backend.websocketTags.hasKey(streamId):
      return some(backend.websocketTags[streamId])
  of CoreStreamProcess:
    if backend.processTags.hasKey(streamId):
      return some(backend.processTags[streamId])
  of CoreStreamEvents:
    if backend.eventTags.hasKey(streamId):
      return some(backend.eventTags[streamId])
  else:
    discard
  return none(uint64)

proc dispatchCoreStreamEvent(backend: Backend, event: sink CoreEvent): Future[void] {.async.} =
  if event.sid > uint64(high(int64)):
    if event.kind == CoreEventStreamData:
      await backend.consumeStreamCore(event.sid)
    return
  let streamId = int64(event.sid)
  let tag = backend.streamTag(event.streamKind, streamId)
  if event.streamKind == CoreStreamEvents:
    if not backend.eventSubscriptions.hasKey(streamId) or tag.isNone or tag.get != event.tag:
      if event.kind == CoreEventStreamData:
        await backend.consumeStreamCore(event.sid)
      return
    let subscription = backend.eventSubscriptions[streamId]
    if event.kind == CoreEventStreamData:
      await subscription.receiveData(event)
    elif event.kind == CoreEventStreamClosed:
      subscription.receiveClosed(event)
      backend.eventSubscriptions.del(streamId)
      backend.eventTags.del(streamId)
    return
  if event.kind == CoreEventStreamData:
    # Core events are FIFO; queued events for a closed sid precede a later registration that reuses it.
    if not backend.streams.hasKey(streamId) or tag.isNone or tag.get != event.tag:
      await backend.consumeStreamCore(event.sid)
      return
    await backend.streams[streamId].receiveData(event.dataKind, move(event.payload))
  elif event.kind == CoreEventStreamClosed and backend.streams.hasKey(streamId) and tag.isSome and tag.get == event.tag:
    backend.streams[streamId].receiveClosed(
      if event.header.len > 0:
        parseJson(event.header)
      elif event.streamKind == CoreStreamProcess and event.code == CoreStatusClosed:
        %*{"reason": "closed", "sid": streamId}
      else:
        %*{"code": event.closeCode, "sid": streamId},
      event.payload)

proc dispatchWebSocket(backend: Backend, event: CoreEvent): Future[void]

proc drainCoreEvents(backend: Backend): Future[void] {.async.} =
  while true:
    var next = backend.nextCoreEvent()
    if next.isNone:
      return
    var event = move(next.get)
    case event.kind
    of CoreEventHttpRequest:
      backend.startHttpWork(move(event))
    of CoreEventWsOpen:
      await backend.dispatchWebSocket(event)
    of CoreEventStreamData, CoreEventStreamClosed:
      await backend.dispatchCoreStreamEvent(move(event))
    of CoreEventCallResult, CoreEventTimer:
      backend.handleCoreEvent(move(event))
    of CoreEventCanceled:
      if event.id <= uint64(high(int64)):
        let callId = int64(event.id)
        if backend.requestScopes.hasKey(callId):
          backend.canceledRequests[callId] = true
          backend.requestScopes[callId].close()
    of CoreEventShutdown:
      backend.shutdownReasonValue = event.shutdownReason
      backend.shutdownSeen = true
      backend.shutdownDeadlineMsValue = event.deadlineMs
      let timeoutMs = if event.deadlineMs <= 0:
        0
      elif event.deadlineMs > int64(high(int)):
        high(int)
      else:
        int(event.deadlineMs)
      backend.shutdownDeadline = sleepAsync(timeoutMs)
      backend.watchReadLoop(backend.shutdownDeadline)
      backend.startShutdownHook()
    of CoreEventEnd:
      backend.inputEnded = true
      backend.closed = true
      backend.closeCoreCalls(backendError("closed", "host connection closed"))
      backend.scope.close()
    of CoreEventHello, CoreEventNone:
      raise newException(ProtocolError, "mndw core dispatched an unexpected event")
    else:
      raise newException(ProtocolError, "mndw core dispatched an unknown event kind")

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
  let consumedAction: StreamConsumedAction = proc(): Future[void] {.closure.} =
    backend.consumeStreamCore(uint64(streamId))
  let routeWindow = backend.websocketRoutes[route].window
  let stream = newStream(streamId, scope,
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
    timers: newTimerManager(backend.unscopedCoreCall(), backend.timerRegistry),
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

proc finishCallWork(backend: Backend, callId: int64, work: Future[void]): Future[void] {.async.} =
  try:
    await work
  except CatchableError:
    discard
  if backend.runningCalls.hasKey(callId) and backend.runningCalls[callId] == work:
    backend.runningCalls.del(callId)
  backend.canceledRequests.del(callId)

proc handshake(backend: Backend, beforeReady: BeforeReadyHandler = nil): Future[void] {.async.} =
  backend.handshakeStarted = true
  var helloEvent = none(CoreEvent)
  while helloEvent.isNone:
    let next = backend.nextCoreEvent()
    if next.isSome:
      helloEvent = next
      break
    let bytes = await backend.reader()
    if bytes.len == 0:
      raise newException(ProtocolError, "host closed before hello")
    backend.receiveCoreBytes(bytes)
  if helloEvent.get.kind != CoreEventHello:
    raise newException(ProtocolError, "first host message is not hello")
  backend.hello = parseJson(helloEvent.get.header)
  backend.configureTimerManager()
  if beforeReady != nil:
    await beforeReady(backend)
  backend.markCoreReady()
  await backend.flushCoreOutput()

proc processService(backend: Backend, scope: Scope): ProcessService =
  let startCall: ProcessStartCall = proc(fields: JsonNode,
      onResponse: ProcessStartResponseHandler): Future[CoreEvent] {.closure.} =
    backend.startCoreCall("process.start", fields, "", scope, onResponse)
  let register: StreamRegistrar = proc(stream: Stream, tag: uint64) =
    if backend.streams.hasKey(stream.id):
      raise newException(ProtocolError, "stream id is already registered")
    backend.streams[stream.id] = stream
    backend.processTags[stream.id] = tag
    stream.onClose(proc() =
      if backend.streams.hasKey(stream.id) and backend.streams[stream.id] == stream:
        backend.streams.del(stream.id)
      backend.processTags.del(stream.id)
    )
  let consumedAction: ProcessStreamConsumedAction = proc(streamId: int64): Future[void] {.closure.} =
    backend.consumeStreamCore(uint64(streamId))
  newProcessService(backend.scopedCoreCall(scope), register, scope, startCall, consumedAction)

proc process*(backend: Backend): ProcessService =
  backend.processService(backend.scope)

proc process*(request: Request): ProcessService =
  request.backend.processService(request.scope)

proc process*(connection: Connection): ProcessService =
  connection.backend.processService(connection.scope)

proc eventsService(backend: Backend, scope: Scope): EventsService =
  let startCall: EventsSubscribeCall = proc(fields: JsonNode,
      onResponse: EventsResponseHandler): Future[CoreEvent] {.closure.} =
    backend.startCoreCall("events.subscribe", fields, "", scope,
      eventsSubscribeResponseHandler = onResponse)
  let publishCall: EventsPublishCall = proc(fields: JsonNode): Future[CoreEvent] {.closure.} =
    backend.startCoreCall("events.publish", fields, "", scope)
  let unsubscribeCall: EventsUnsubscribeCall = proc(sid: uint64): Future[CoreEvent] {.closure.} =
    backend.startCoreCall("events.unsubscribe", %*{"sid": sid}, "", nil)
  let register: EventsRegistrar = proc(subscription: EventsSubscription, tag: uint64) =
    let streamId = int64(subscription.sid)
    if backend.eventSubscriptions.hasKey(streamId):
      raise newException(ProtocolError, "events stream id is already registered")
    backend.eventSubscriptions[streamId] = subscription
    backend.eventTags[streamId] = tag
  let consumedAction: EventsConsumeAction = proc(streamId: uint64): Future[void] {.closure.} =
    backend.consumeStreamCore(streamId)
  newEventsService(startCall, publishCall, unsubscribeCall, register, consumedAction, scope)

when defined(mndwBackendTests):
  proc eventSubscriptionCountForTest*(backend: Backend): int =
    backend.eventSubscriptions.len

proc events*(backend: Backend): EventsService =
  backend.eventsService(backend.scope)

proc events*(request: Request): EventsService =
  request.backend.eventsService(request.scope)

proc events*(connection: Connection): EventsService =
  connection.backend.eventsService(connection.scope)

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
  newStorageService(backend.scopedCoreCall(backend.scope))

proc storage*(request: Request): StorageService =
  newStorageService(request.backend.scopedCoreCall(request.scope))

proc storage*(connection: Connection): StorageService =
  newStorageService(connection.backend.scopedCoreCall(connection.scope))

proc rci*(backend: Backend): RciService =
  newRciService(backend.scopedCoreCall(backend.scope))

proc rci*(request: Request): RciService =
  newRciService(request.backend.scopedCoreCall(request.scope))

proc rci*(connection: Connection): RciService =
  newRciService(connection.backend.scopedCoreCall(connection.scope))

proc history*(backend: Backend): HistoryService =
  newHistoryService(backend.scopedCoreCall(backend.scope))

proc history*(request: Request): HistoryService =
  newHistoryService(request.backend.scopedCoreCall(request.scope))

proc history*(connection: Connection): HistoryService =
  newHistoryService(connection.backend.scopedCoreCall(connection.scope))

proc configureTimerManager(backend: Backend) =
  backend.timers = newTimerManager(backend.unscopedCoreCall(), backend.timerRegistry)

proc runReadyHook(backend: Backend): Future[void] {.async.} =
  await backend.readyHandler(backend)

proc runShutdownHook(backend: Backend): Future[void] {.async.} =
  try:
    await backend.shutdownHandler(backend, backend.shutdownDeadlineMsValue, backend.shutdownReasonValue)
  except CatchableError as error:
    if backend.shutdownReasonValue == "remove":
      backend.shutdownHookFailed = true
    stderr.writeLine("mndw: exception in shutdown hook: " & error.msg)

proc startShutdownHook(backend: Backend) =
  if backend.shutdownHookStarted or not backend.shutdownSeen:
    return
  backend.shutdownHookStarted = true
  if backend.shutdownHandler.isNil:
    backend.shutdownWork = newFuture[void]("mndw empty shutdown hook")
    backend.shutdownWork.complete()
  else:
    backend.shutdownWork = backend.runShutdownHook()
  backend.watchReadLoop(backend.shutdownWork)

proc awaitReadOrLifecycle(backend: Backend, input: Future[string]): Future[bool] {.async.} =
  if backend.shutdownSeen:
    if backend.shutdownDeadline.isNil or backend.shutdownDeadline.finished:
      return false
  if input.finished:
    return true

  let wake = newFuture[void]("mndw read or lifecycle hook")
  backend.readLoopWake.current = wake
  if input.finished or
      (not backend.readLoopWake.readyWorkObserved and not backend.readyWork.isNil and backend.readyWork.finished) or
      (backend.shutdownSeen and not backend.shutdownWork.isNil and backend.shutdownWork.finished and
        (backend.readyWork.isNil or backend.readyWork.finished) and backend.coreCalls.len == 0) or
      (backend.shutdownSeen and not backend.shutdownDeadline.isNil and backend.shutdownDeadline.finished):
    wake.complete()
  await wake
  if backend.readLoopWake.current == wake:
    backend.readLoopWake.current = nil
  if backend.shutdownSeen and (backend.shutdownDeadline.isNil or backend.shutdownDeadline.finished):
    return false
  return true

proc observeReadyWork(backend: Backend, afterLoop = false) =
  if backend.readyWork.isNil or backend.readLoopWake.readyWorkObserved or not backend.readyWork.finished:
    return
  backend.readLoopWake.readyWorkObserved = true
  try:
    backend.readyWork.read()
  except CatchableError as error:
    if afterLoop or backend.shutdownSeen:
      stderr.writeLine("mndw: exception in ready hook: " & error.msg)
    else:
      raise

proc logShutdownDeadline(backend: Backend) =
  if not backend.shutdownWork.isNil and not backend.shutdownWork.finished:
    stderr.writeLine("mndw: shutdown deadline passed before shutdown hook finished")
  elif (not backend.readyWork.isNil and not backend.readyWork.finished) or backend.coreCalls.len > 0:
    stderr.writeLine("mndw: shutdown deadline passed with backend work still pending")

proc endInput(backend: Backend, flushOutput = true): Future[void] {.async.} =
  try:
    backend.core.endInput()
  except CoreError as error:
    backend.failCore(error)
    raise
  await backend.drainCoreEvents()
  if flushOutput:
    await backend.flushCoreOutput()

proc readLoop(backend: Backend): Future[void] {.async.} =
  var input: Future[string]
  if not backend.readyHookStarted:
    backend.readyHookStarted = true
    if not backend.readyHandler.isNil:
      backend.readyWork = backend.runReadyHook()
      backend.watchReadyWork(backend.readyWork)
  try:
    while not backend.inputEnded:
      if not backend.coreFailure.isNil:
        raise backend.coreFailure
      await backend.drainCoreEvents()
      await backend.flushCoreOutput()
      if backend.shutdownSeen:
        backend.startShutdownHook()
      backend.observeReadyWork()
      if backend.shutdownSeen:
        let readyWorkDone = backend.readyWork.isNil or backend.readyWork.finished
        if not backend.shutdownWork.isNil and backend.shutdownWork.finished and readyWorkDone and
            backend.coreCalls.len == 0:
          backend.shutdownWork.read()
          break
        if backend.shutdownDeadline.isNil or backend.shutdownDeadline.finished:
          backend.logShutdownDeadline()
          await backend.endInput(false)
          break
      if backend.inputEnded:
        break
      if input.isNil:
        input = backend.reader()
        backend.watchReadLoop(input)
      if not await backend.awaitReadOrLifecycle(input):
        backend.logShutdownDeadline()
        break
      if not input.finished:
        continue
      var bytes = ""
      try:
        bytes = await input
      except CatchableError:
        if not backend.coreFailure.isNil:
          raise backend.coreFailure
      input = nil
      if bytes.len == 0:
        await backend.endInput()
        break
      backend.receiveCoreBytes(bytes)
      await backend.drainCoreEvents()
      await backend.flushCoreOutput()
  finally:
    if not backend.inputEnded and backend.coreFailure.isNil:
      try:
        await backend.endInput(false)
      except CatchableError:
        discard
    backend.closed = true
    backend.closeCoreCalls(backendError("closed", "host connection closed"))
    backend.scope.close()
    for callId, scope in backend.requestScopes:
      backend.canceledRequests[callId] = true
      scope.close()
    backend.requestScopes.clear()
    var activeStreams: seq[Stream]
    for _, stream in backend.streams:
      activeStreams.add(stream)
    for stream in activeStreams:
      if not stream.closed:
        stream.receiveClosed(%*{"reason": "closed", "sid": stream.id}, "")
      stream.scope.close()
    if not backend.transport.isNil:
      backend.transport.close()
  backend.readLoopWake.loopEnded = true
  backend.observeReadyWork(afterLoop = true)

when defined(mndwBackendTests):
  type
    BackendTestReader* = TransportReader
    BackendTestWriter* = TransportWriter

  proc newBackendForTest*(reader: BackendTestReader, writer: BackendTestWriter): Backend =
    newBackendWithTransport(reader, writer)

  proc handshakeForTest*(backend: Backend, beforeReady: BeforeReadyHandler = nil): Future[void] =
    backend.handshake(beforeReady)

  proc readLoopForTest*(backend: Backend): Future[void] =
    backend.readLoop()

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
  if backend.shutdownReasonValue == "remove" and backend.shutdownHookFailed:
    raise newException(IOError, "shutdown hook failed during remove")
