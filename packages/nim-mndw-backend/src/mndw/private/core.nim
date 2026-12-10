import std/options
from ./frame import ProtocolError

type
  MndwCoreHandle {.importc: "mndw_core", header: "mndw_core.h", incompleteStruct.} = object
  CoreString {.importc: "mndw_str", header: "mndw_core.h", bycopy.} = object
    data {.importc: "ptr".}: pointer
    len: csize_t
  CoreRawHeader {.importc: "mndw_header", header: "mndw_core.h", bycopy.} = object
    name: CoreString
    value: CoreString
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
    timerCanceled {.importc: "timer_canceled".}: uint32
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
    streamKind*: uint32
    dataKind*: uint32
    reason*: uint32
    closeCode*: uint32
  CoreHeader* = object
    name*: string
    value*: string

const
  CoreAbi = 1'u32
  CoreStatusOk = 0'i32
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
  CoreDataText* = 1'u32
  CoreDataBinary* = 2'u32
  CoreDataOutput* = 3'u32
  CoreStatusProtocol = 103'i32
  CoreStatusMemory = 104'i32
  CoreStatusFailed = 105'i32

proc cCoreCreate(abi: uint32, outCore: ptr (ptr MndwCoreHandle)): int32 {.importc: "mndw_core_create", header: "mndw_core.h".}
proc cCoreDestroy(core: ptr MndwCoreHandle) {.importc: "mndw_core_destroy", header: "mndw_core.h".}
proc cCoreErrorText(core: ptr MndwCoreHandle): cstring {.importc: "mndw_core_error_text", header: "mndw_core.h".}
proc cCoreReceived(core: ptr MndwCoreHandle, bytes: pointer, len: csize_t): int32 {.importc: "mndw_core_received", header: "mndw_core.h".}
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
    streamKind: raw.streamKind,
    dataKind: raw.dataKind,
    reason: raw.reason,
    closeCode: raw.closeCode,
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
