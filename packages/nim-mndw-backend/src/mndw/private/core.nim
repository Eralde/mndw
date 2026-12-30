import std/[asyncdispatch, json, options]
import ./errors

type
  MndwCoreHandle {.importc: "mndw_core", header: "mndw_core.h", incompleteStruct.} = object
  CoreString {.importc: "mndw_str", header: "mndw_core.h", bycopy.} = object
    data {.importc: "ptr".}: pointer
    len: csize_t
  CoreRawHeader {.importc: "mndw_header", header: "mndw_core.h", bycopy.} = object
    name: CoreString
    value: CoreString
  CoreRawTranslation {.importc: "mndw_translation", header: "mndw_core.h", bycopy.} = object
    language: CoreString
    text: CoreString
  CoreRawEvent {.importc: "mndw_event", header: "mndw_core.h", bycopy.} = object
    kind: uint32
    code: int32
    id: uint64
    sid: uint64
    tag: uint64
    header: CoreString
    payload: CoreString
    route: CoreString
    httpMethod {.importc: "method".}: CoreString
    query: CoreString
    protocol: CoreString
    message: CoreString
    streamKind {.importc: "stream_kind".}: uint32
    dataKind {.importc: "data_kind".}: uint32
    reason: uint32
    closeCode {.importc: "close_code".}: uint32
    status: int64
    pid: int64
    exitCode {.importc: "exit_code".}: int64
    signal: int64
    stdoutBytes {.importc: "stdout_bytes".}: int64
    dropped: int64
    atMs {.importc: "at_ms".}: int64
    deadlineMs {.importc: "deadline_ms".}: int64
    shutdownReason {.importc: "shutdown_reason".}: CoreString
    timerCanceled {.importc: "timer_canceled".}: uint32
  CoreRawProcess {.importc: "mndw_process", header: "mndw_core.h", bycopy.} = object
    path: CoreString
    args: ptr CoreString
    argCount {.importc: "arg_count".}: csize_t
    env: ptr CoreString
    envCount {.importc: "env_count".}: csize_t
    scope: uint32
    scopeId {.importc: "scope_id".}: uint64
    stdoutMode {.importc: "stdout_mode".}: uint32
    timeoutMs {.importc: "timeout_ms".}: uint64
    maxLineBytes {.importc: "max_line_bytes".}: uint32
    window: uint32
    maxStdoutBytes {.importc: "max_stdout_bytes".}: uint32
    maxStderrBytes {.importc: "max_stderr_bytes".}: uint32
  CoreObject = object
    handle: ptr MndwCoreHandle
  Core* = ref CoreObject
  CoreError* = object of ProtocolError
    status*: int32
    final*: bool
  CoreEvent* = object
    kind*: uint32
    code*: int32
    id*: uint64
    sid*: uint64
    tag*: uint64
    header*: string
    payload*: string
    route*: string
    httpMethod*: string
    query*: string
    protocol*: string
    message*: string
    streamKind*: uint32
    dataKind*: uint32
    reason*: uint32
    closeCode*: uint32
    status*: int64
    pid*: int64
    exitCode*: int64
    signal*: int64
    stdoutBytes*: int64
    dropped*: int64
    atMs*: int64
    deadlineMs*: int64
    shutdownReason*: string
    timerCanceled*: bool
  CoreHeader* = object
    name*: string
    value*: string
  CoreCall* = proc(operation: string, fields: JsonNode, payload: string): Future[CoreEvent] {.closure.}
  CoreProcessSpec* = object
    path*: string
    args*: seq[string]
    env*: seq[string]
    scope*: uint32
    scopeId*: uint64
    stdoutMode*: uint32
    timeoutMs*: uint64
    maxLineBytes*: uint32
    window*: uint32
    maxStdoutBytes*: uint32
    maxStderrBytes*: uint32

const
  CoreAbi = 2'u32
  CoreStatusOk* = 0'i32
  CoreStatusBadRequest* = 1'i32
  CoreStatusUnsupported* = 2'i32
  CoreStatusNotPermitted* = 3'i32
  CoreStatusNotFound* = 4'i32
  CoreStatusPermission* = 5'i32
  CoreStatusLimit* = 6'i32
  CoreStatusOutputLimit* = 7'i32
  CoreStatusTimeout* = 8'i32
  CoreStatusCanceled* = 9'i32
  CoreStatusClosed* = 10'i32
  CoreStatusBusy* = 11'i32
  CoreStatusTargetUnreachable* = 12'i32
  CoreStatusInternal* = 13'i32
  CoreStatusArgument* = 100'i32
  CoreStatusState* = 101'i32
  CoreEventNone* = 0'u32
  CoreEventHello* = 1'u32
  CoreEventHttpRequest* = 2'u32
  CoreEventWsOpen* = 3'u32
  CoreEventCanceled* = 4'u32
  CoreEventCallResult* = 5'u32
  CoreEventStreamData* = 6'u32
  CoreEventStreamClosed* = 7'u32
  CoreEventTimer* = 8'u32
  CoreEventShutdown* = 9'u32
  CoreEventEnd* = 10'u32
  CoreStreamWebSocket* = 1'u32
  CoreStreamProcess* = 2'u32
  CoreStreamEvents* = 3'u32
  CoreDataText* = 1'u32
  CoreDataBinary* = 2'u32
  CoreDataOutput* = 3'u32
  CoreDataEvent* = 4'u32
  CoreDataResync* = 5'u32
  CoreResyncStarted* = 1'u32
  CoreResyncCursorExpired* = 2'u32
  CoreCloseEventsUnsubscribed* = 4'u32
  CoreCloseEventsClosed* = 5'u32
  CoreStatusProtocol = 103'i32
  CoreStatusMemory = 104'i32
  CoreStatusFailed = 105'i32
  CoreScopePlugin* = 0'u32
  CoreScopeCall* = 1'u32
  CoreScopeStream* = 2'u32
  CoreStdoutLines* = 0'u32
  CoreStdoutBytes* = 1'u32
  CoreStdoutDiscard* = 2'u32
  CoreSignalTerm* = 1'u32
  CoreSignalKill* = 2'u32

proc cCoreCreate(abi: uint32, outCore: ptr (ptr MndwCoreHandle)): int32 {.importc: "mndw_core_create", header: "mndw_core.h".}
proc cCoreDestroy(core: ptr MndwCoreHandle) {.importc: "mndw_core_destroy", header: "mndw_core.h".}
proc cCoreErrorText(core: ptr MndwCoreHandle): cstring {.importc: "mndw_core_error_text", header: "mndw_core.h".}
proc cCoreReceived(core: ptr MndwCoreHandle, bytes: pointer, len: csize_t): int32 {.importc: "mndw_core_received", header: "mndw_core.h".}
proc cCoreEnd(core: ptr MndwCoreHandle): int32 {.importc: "mndw_core_end", header: "mndw_core.h".}
proc cCorePendingOutput(core: ptr MndwCoreHandle, bytes: ptr pointer, len: ptr csize_t): int32 {.importc: "mndw_core_pending_output", header: "mndw_core.h".}
proc cCoreWritten(core: ptr MndwCoreHandle, len: csize_t): int32 {.importc: "mndw_core_written", header: "mndw_core.h".}
proc cCoreNextEvent(core: ptr MndwCoreHandle, event: ptr CoreRawEvent): int32 {.importc: "mndw_core_next_event", header: "mndw_core.h".}
proc cCoreNextEventDeferred(core: ptr MndwCoreHandle, event: ptr CoreRawEvent): int32 {.importc: "mndw_core_next_event_deferred", header: "mndw_core.h".}
proc cCoreReady(core: ptr MndwCoreHandle): int32 {.importc: "mndw_core_ready", header: "mndw_core.h".}
proc cCoreHttpRespond(core: ptr MndwCoreHandle, id: uint64, status: uint32, headers: ptr CoreRawHeader,
    headerCount: csize_t, body: pointer, bodyLen: csize_t): int32 {.importc: "mndw_core_http_respond", header: "mndw_core.h".}
proc cCoreWsAccept(core: ptr MndwCoreHandle, id: uint64, window: uint32, tag: uint64): int32 {.importc: "mndw_core_ws_accept", header: "mndw_core.h".}
proc cCoreWsRefuse(core: ptr MndwCoreHandle, id: uint64, httpStatus: uint32, message: cstring,
    messageLen: csize_t): int32 {.importc: "mndw_core_ws_refuse", header: "mndw_core.h".}
proc cCoreWsSend(core: ptr MndwCoreHandle, sid: uint64, dataKind: uint32, bytes: pointer,
    len: csize_t): int32 {.importc: "mndw_core_ws_send", header: "mndw_core.h".}
proc cCoreWsClose(core: ptr MndwCoreHandle, sid: uint64, closeCode: uint32, reason: cstring,
    reasonLen: csize_t): int32 {.importc: "mndw_core_ws_close", header: "mndw_core.h".}
proc cCoreStreamConsumed(core: ptr MndwCoreHandle, sid: uint64): int32 {.importc: "mndw_core_stream_consumed", header: "mndw_core.h".}
proc cCoreEventsSubscribe(core: ptr MndwCoreHandle, topics: ptr CoreString, topicCount: csize_t, after: cstring,
    afterLen: csize_t, window: uint32, tag: uint64, callId: ptr uint64): int32
    {.importc: "mndw_core_events_subscribe", header: "mndw_core.h".}
proc cCoreEventsUnsubscribe(core: ptr MndwCoreHandle, sid: uint64, tag: uint64, callId: ptr uint64): int32
    {.importc: "mndw_core_events_unsubscribe", header: "mndw_core.h".}
proc cCoreEventsPublish(core: ptr MndwCoreHandle, key: cstring, keyLen: csize_t, level: cstring,
    levelLen: csize_t, text: cstring, textLen: csize_t, texts: ptr CoreRawTranslation, textCount: csize_t,
    tag: uint64, callId: ptr uint64): int32 {.importc: "mndw_core_events_publish", header: "mndw_core.h".}
proc cCoreCancel(core: ptr MndwCoreHandle, callId: uint64): int32 {.importc: "mndw_core_cancel", header: "mndw_core.h".}
proc cCoreStorageGet(core: ptr MndwCoreHandle, name: cstring, nameLen: csize_t, tag: uint64,
    callId: ptr uint64): int32 {.importc: "mndw_core_storage_get", header: "mndw_core.h".}
proc cCoreStoragePut(core: ptr MndwCoreHandle, name: cstring, nameLen: csize_t, document: pointer,
    documentLen: csize_t, tag: uint64, callId: ptr uint64): int32 {.importc: "mndw_core_storage_put", header: "mndw_core.h".}
proc cCoreStorageRemove(core: ptr MndwCoreHandle, name: cstring, nameLen: csize_t, tag: uint64,
    callId: ptr uint64): int32 {.importc: "mndw_core_storage_remove", header: "mndw_core.h".}
proc cCoreStorageList(core: ptr MndwCoreHandle, tag: uint64, callId: ptr uint64): int32 {.importc: "mndw_core_storage_list", header: "mndw_core.h".}
proc cCoreRciTargets(core: ptr MndwCoreHandle, tag: uint64, callId: ptr uint64): int32 {.importc: "mndw_core_rci_targets", header: "mndw_core.h".}
proc cCoreRciRequest(core: ptr MndwCoreHandle, target: cstring, targetLen: csize_t, httpMethod: cstring,
    methodLen: csize_t, path: cstring, pathLen: csize_t, timeoutMs: uint32, bodyJson: cstring,
    bodyLen: csize_t, tag: uint64, callId: ptr uint64): int32 {.importc: "mndw_core_rci_request", header: "mndw_core.h".}
proc cCoreHistoryWriteSamples(core: ptr MndwCoreHandle, series: cstring, seriesLen: csize_t,
    samplesJson: cstring, samplesLen: csize_t, tag: uint64, callId: ptr uint64): int32
    {.importc: "mndw_core_history_write_samples", header: "mndw_core.h".}
proc cCoreHistoryWriteEvent(core: ptr MndwCoreHandle, series: cstring, seriesLen: csize_t,
    eventJson: cstring, eventLen: csize_t, tag: uint64, callId: ptr uint64): int32
    {.importc: "mndw_core_history_write_event", header: "mndw_core.h".}
proc cCoreHistoryQuery(core: ptr MndwCoreHandle, series: cstring, seriesLen: csize_t,
    query: cstring, queryLen: csize_t, tag: uint64, callId: ptr uint64): int32
    {.importc: "mndw_core_history_query", header: "mndw_core.h".}
proc cCoreHistoryEvents(core: ptr MndwCoreHandle, series: cstring, seriesLen: csize_t,
    query: cstring, queryLen: csize_t, tag: uint64, callId: ptr uint64): int32
    {.importc: "mndw_core_history_events", header: "mndw_core.h".}
proc cCoreHistoryStatus(core: ptr MndwCoreHandle, tag: uint64, callId: ptr uint64): int32
    {.importc: "mndw_core_history_status", header: "mndw_core.h".}
proc cCoreTimerSet(core: ptr MndwCoreHandle, timerId: uint64, afterMs: uint64, everyMs: uint64, tag: uint64,
    callId: ptr uint64): int32 {.importc: "mndw_core_timer_set", header: "mndw_core.h".}
proc cCoreTimerCancel(core: ptr MndwCoreHandle, timerId: uint64, tag: uint64,
    callId: ptr uint64): int32 {.importc: "mndw_core_timer_cancel", header: "mndw_core.h".}
proc cCoreProcessStart(core: ptr MndwCoreHandle, spec: ptr CoreRawProcess, tag: uint64,
    callId: ptr uint64): int32 {.importc: "mndw_core_process_start", header: "mndw_core.h".}
proc cCoreProcessCapture(core: ptr MndwCoreHandle, spec: ptr CoreRawProcess, tag: uint64,
    callId: ptr uint64): int32 {.importc: "mndw_core_process_capture", header: "mndw_core.h".}
proc cCoreProcessStop(core: ptr MndwCoreHandle, sid: uint64, graceMs: int32, tag: uint64,
    callId: ptr uint64): int32 {.importc: "mndw_core_process_stop", header: "mndw_core.h".}
proc cCoreProcessSignal(core: ptr MndwCoreHandle, sid: uint64, signal: uint32, tag: uint64,
    callId: ptr uint64): int32 {.importc: "mndw_core_process_signal", header: "mndw_core.h".}

proc `=destroy`(core: var CoreObject) =
  if not core.handle.isNil:
    cCoreDestroy(core.handle)
    core.handle = nil

proc coreError(core: Core, operation: string, status: int32): ref CoreError =
  let detail = if core.isNil or core.handle.isNil: "" else: $cCoreErrorText(core.handle)
  result = newException(CoreError, operation & " failed with core status " & $status &
    (if detail.len == 0: "" else: ": " & detail))
  result.status = status
  result.final = status in [CoreStatusProtocol, CoreStatusMemory, CoreStatusFailed]

proc checkStatus(core: Core, operation: string, status: int32) =
  if status != CoreStatusOk:
    raise coreError(core, operation, status)

proc copyString(value: CoreString): string =
  let length = int(value.len)
  if length == 0:
    return ""
  if value.data.isNil:
    raise newException(IOError, "core returned a null string with a nonzero length")
  result = newString(length)
  copyMem(addr result[0], value.data, length)

proc stringValue(value: string): CoreString =
  result.len = csize_t(value.len)
  if value.len > 0:
    result.data = cast[pointer](unsafeAddr value[0])

proc coreStrings(values: seq[string]): seq[CoreString] =
  for value in values:
    result.add(stringValue(value))

proc rawProcess(spec: CoreProcessSpec, raw: var CoreRawProcess, args, env: var seq[CoreString]) =
  raw.path = stringValue(spec.path)
  args = coreStrings(spec.args)
  env = coreStrings(spec.env)
  raw.args = if args.len == 0: nil else: addr args[0]
  raw.argCount = csize_t(args.len)
  raw.env = if env.len == 0: nil else: addr env[0]
  raw.envCount = csize_t(env.len)
  raw.scope = spec.scope
  raw.scopeId = spec.scopeId
  raw.stdoutMode = spec.stdoutMode
  raw.timeoutMs = spec.timeoutMs
  raw.maxLineBytes = spec.maxLineBytes
  raw.window = spec.window
  raw.maxStdoutBytes = spec.maxStdoutBytes
  raw.maxStderrBytes = spec.maxStderrBytes

proc newCore*(): Core =
  var handle: ptr MndwCoreHandle
  let status = cCoreCreate(CoreAbi, addr handle)
  if status != CoreStatusOk or handle.isNil:
    raise newException(IOError, "mndw core initialization failed with status " & $status)
  result = Core(handle: handle)

proc destroy*(core: Core) =
  if not core.isNil and not core.handle.isNil:
    cCoreDestroy(core.handle)
    core.handle = nil

proc receive*(core: Core, wire: string) =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  if wire.len == 0:
    raise newException(IOError, "cannot feed an empty frame to mndw core")
  core.checkStatus("mndw_core_received", cCoreReceived(core.handle, unsafeAddr wire[0], csize_t(wire.len)))

proc endInput*(core: Core) =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  core.checkStatus("mndw_core_end", cCoreEnd(core.handle))

proc pendingOutput*(core: Core, maxBytes: int): string =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  if maxBytes <= 0:
    raise newException(ValueError, "pending output chunk size must be positive")
  var bytes: pointer
  var length: csize_t
  core.checkStatus("mndw_core_pending_output", cCorePendingOutput(core.handle, addr bytes, addr length))
  if length == 0:
    return ""
  if bytes.isNil:
    raise newException(IOError, "mndw core returned null output with a nonzero length")
  let chunkLength = min(int(length), maxBytes)
  result = newString(chunkLength)
  copyMem(addr result[0], bytes, chunkLength)

proc written*(core: Core, byteCount: int) =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  if byteCount <= 0:
    raise newException(ValueError, "written byte count must be positive")
  core.checkStatus("mndw_core_written", cCoreWritten(core.handle, csize_t(byteCount)))

proc copiedEvent(raw: CoreRawEvent): CoreEvent =
  CoreEvent(
    kind: raw.kind,
    code: raw.code,
    id: raw.id,
    sid: raw.sid,
    tag: raw.tag,
    header: copyString(raw.header),
    payload: copyString(raw.payload),
    route: copyString(raw.route),
    httpMethod: copyString(raw.httpMethod),
    query: copyString(raw.query),
    protocol: copyString(raw.protocol),
    message: copyString(raw.message),
    streamKind: raw.streamKind,
    dataKind: raw.dataKind,
    reason: raw.reason,
    closeCode: raw.closeCode,
    status: raw.status,
    pid: raw.pid,
    exitCode: raw.exitCode,
    signal: raw.signal,
    stdoutBytes: raw.stdoutBytes,
    dropped: raw.dropped,
    atMs: raw.atMs,
    deadlineMs: raw.deadlineMs,
    shutdownReason: copyString(raw.shutdownReason),
    timerCanceled: raw.timerCanceled != 0,
  )

proc pullEvent(core: Core, operation: string, pull: proc(handle: ptr MndwCoreHandle,
    event: ptr CoreRawEvent): int32 {.nimcall.}): Option[CoreEvent] =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var raw: CoreRawEvent
  core.checkStatus(operation, pull(core.handle, addr raw))
  if raw.kind == CoreEventNone:
    return none(CoreEvent)
  result = some(copiedEvent(raw))

proc nextEvent*(core: Core): Option[CoreEvent] =
  core.pullEvent("mndw_core_next_event", cCoreNextEvent)

proc nextEventDeferred*(core: Core): Option[CoreEvent] =
  core.pullEvent("mndw_core_next_event_deferred", cCoreNextEventDeferred)

proc callPointer(value: string): cstring =
  if value.len == 0:
    return nil
  return cast[cstring](unsafeAddr value[0])

proc cancel*(core: Core, callId: uint64) =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  core.checkStatus("mndw_core_cancel", cCoreCancel(core.handle, callId))

proc storageGet*(core: Core, name: string, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_storage_get", cCoreStorageGet(core.handle, callPointer(name), csize_t(name.len),
    tag, addr callId))
  return callId

proc storagePut*(core: Core, name, document: string, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  let documentPointer = if document.len == 0: nil else: cast[pointer](unsafeAddr document[0])
  core.checkStatus("mndw_core_storage_put", cCoreStoragePut(core.handle, callPointer(name), csize_t(name.len),
    documentPointer, csize_t(document.len), tag, addr callId))
  return callId

proc storageRemove*(core: Core, name: string, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_storage_remove", cCoreStorageRemove(core.handle, callPointer(name), csize_t(name.len),
    tag, addr callId))
  return callId

proc storageList*(core: Core, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_storage_list", cCoreStorageList(core.handle, tag, addr callId))
  return callId

proc rciTargets*(core: Core, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_rci_targets", cCoreRciTargets(core.handle, tag, addr callId))
  return callId

proc rciRequest*(core: Core, target, httpMethod, path: string, timeoutMs: uint32, bodyJson: string,
    tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_rci_request", cCoreRciRequest(core.handle, callPointer(target), csize_t(target.len),
    callPointer(httpMethod), csize_t(httpMethod.len), callPointer(path), csize_t(path.len), timeoutMs,
    callPointer(bodyJson), csize_t(bodyJson.len), tag, addr callId))
  return callId

proc historyWriteSamples*(core: Core, series, samplesJson: string, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_history_write_samples", cCoreHistoryWriteSamples(core.handle,
    callPointer(series), csize_t(series.len), callPointer(samplesJson), csize_t(samplesJson.len), tag, addr callId))
  return callId

proc historyWriteEvent*(core: Core, series, eventJson: string, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_history_write_event", cCoreHistoryWriteEvent(core.handle,
    callPointer(series), csize_t(series.len), callPointer(eventJson), csize_t(eventJson.len), tag, addr callId))
  return callId

proc historyQuery*(core: Core, series, query: string, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_history_query", cCoreHistoryQuery(core.handle, callPointer(series), csize_t(series.len),
    callPointer(query), csize_t(query.len), tag, addr callId))
  return callId

proc historyEvents*(core: Core, series, query: string, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_history_events", cCoreHistoryEvents(core.handle, callPointer(series), csize_t(series.len),
    callPointer(query), csize_t(query.len), tag, addr callId))
  return callId

proc historyStatus*(core: Core, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_history_status", cCoreHistoryStatus(core.handle, tag, addr callId))
  return callId

proc timerSet*(core: Core, timerId, afterMs, everyMs, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_timer_set", cCoreTimerSet(core.handle, timerId, afterMs, everyMs, tag, addr callId))
  return callId

proc timerCancel*(core: Core, timerId, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_timer_cancel", cCoreTimerCancel(core.handle, timerId, tag, addr callId))
  return callId

proc processStart*(core: Core, spec: CoreProcessSpec, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  var raw: CoreRawProcess
  var args: seq[CoreString]
  var env: seq[CoreString]
  rawProcess(spec, raw, args, env)
  core.checkStatus("mndw_core_process_start", cCoreProcessStart(core.handle, addr raw, tag, addr callId))
  return callId

proc processCapture*(core: Core, spec: CoreProcessSpec, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  var raw: CoreRawProcess
  var args: seq[CoreString]
  var env: seq[CoreString]
  rawProcess(spec, raw, args, env)
  core.checkStatus("mndw_core_process_capture", cCoreProcessCapture(core.handle, addr raw, tag, addr callId))
  return callId

proc processStop*(core: Core, sid: uint64, graceMs: int32, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_process_stop", cCoreProcessStop(core.handle, sid, graceMs, tag, addr callId))
  return callId

proc processSignal*(core: Core, sid: uint64, signal: uint32, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_process_signal", cCoreProcessSignal(core.handle, sid, signal, tag, addr callId))
  return callId

proc eventsSubscribe*(core: Core, topics: seq[string], after: Option[string], window: uint32, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  let rawTopics = coreStrings(topics)
  let rawAfter = if after.isSome: stringValue(after.get) else: CoreString()
  let topicsPointer = if rawTopics.len == 0: nil else: addr rawTopics[0]
  core.checkStatus("mndw_core_events_subscribe", cCoreEventsSubscribe(core.handle,
    topicsPointer, csize_t(rawTopics.len),
    cast[cstring](rawAfter.data), rawAfter.len, window, tag, addr callId))
  return callId

proc eventsUnsubscribe*(core: Core, sid: uint64, tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  core.checkStatus("mndw_core_events_unsubscribe", cCoreEventsUnsubscribe(core.handle, sid, tag, addr callId))
  return callId

proc eventsPublish*(core: Core, key, level, text: string, texts: seq[(string, string)], tag: uint64): uint64 =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var callId: uint64
  var rawTexts: seq[CoreRawTranslation]
  for (language, translatedText) in texts:
    rawTexts.add(CoreRawTranslation(language: stringValue(language), text: stringValue(translatedText)))
  let textsPointer = if rawTexts.len == 0: nil else: addr rawTexts[0]
  core.checkStatus("mndw_core_events_publish", cCoreEventsPublish(core.handle, callPointer(key), csize_t(key.len),
    callPointer(level), csize_t(level.len), callPointer(text), csize_t(text.len), textsPointer,
    csize_t(rawTexts.len), tag, addr callId))
  return callId

proc ready*(core: Core) =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  core.checkStatus("mndw_core_ready", cCoreReady(core.handle))

proc httpRespond*(core: Core, id: uint64, status: uint32, headers: openArray[CoreHeader], body: string) =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  var rawHeaders = newSeq[CoreRawHeader](headers.len)
  for index in 0 ..< headers.len:
    rawHeaders[index].name = stringValue(headers[index].name)
    rawHeaders[index].value = stringValue(headers[index].value)
  let headerPtr = if rawHeaders.len == 0: nil else: addr rawHeaders[0]
  let bodyPtr = if body.len == 0: nil else: cast[pointer](unsafeAddr body[0])
  core.checkStatus("mndw_core_http_respond", cCoreHttpRespond(core.handle, id, status,
    headerPtr, csize_t(rawHeaders.len), bodyPtr, csize_t(body.len)))

proc wsAccept*(core: Core, id: uint64, window: uint32, tag: uint64) =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  core.checkStatus("mndw_core_ws_accept", cCoreWsAccept(core.handle, id, window, tag))

proc wsRefuse*(core: Core, id: uint64, httpStatus: uint32, message: string) =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  let rawMessage = stringValue(message)
  core.checkStatus("mndw_core_ws_refuse", cCoreWsRefuse(core.handle, id, httpStatus,
    cast[cstring](rawMessage.data), rawMessage.len))

proc wsSend*(core: Core, sid: uint64, dataKind: uint32, payload: string) =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  let rawPayload = stringValue(payload)
  core.checkStatus("mndw_core_ws_send", cCoreWsSend(core.handle, sid, dataKind, rawPayload.data, rawPayload.len))

proc wsClose*(core: Core, sid: uint64, closeCode: uint32, reason: string) =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  let rawReason = stringValue(reason)
  core.checkStatus("mndw_core_ws_close", cCoreWsClose(core.handle, sid, closeCode,
    cast[cstring](rawReason.data), rawReason.len))

proc streamConsumed*(core: Core, sid: uint64) =
  if core.isNil or core.handle.isNil:
    raise newException(IOError, "mndw core is closed")
  core.checkStatus("mndw_core_stream_consumed", cCoreStreamConsumed(core.handle, sid))

when defined(mndwBackendTests):
  proc takeOutput*(core: Core): seq[string] =
    if core.isNil or core.handle.isNil:
      raise newException(IOError, "mndw core is closed")
    while true:
      var bytes: pointer
      var length: csize_t
      core.checkStatus("mndw_core_pending_output", cCorePendingOutput(core.handle, addr bytes, addr length))
      if length == 0:
        return
      if bytes.isNil:
        raise newException(IOError, "mndw core returned null output with a nonzero length")
      var wire = newString(int(length))
      copyMem(addr wire[0], bytes, int(length))
      core.checkStatus("mndw_core_written", cCoreWritten(core.handle, length))
      result.add wire
