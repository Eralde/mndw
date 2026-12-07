import std/[asyncdispatch, json, tables]
import ./frame

type
  HostErrorCode* = enum
    hcBadRequest, hcUnsupported, hcNotPermitted, hcNotFound, hcPermission, hcLimit,
    hcOutputLimit, hcTimeout, hcCanceled, hcClosed, hcBusy, hcTargetUnreachable, hcInternal
  HostError* = object of CatchableError
    code*: HostErrorCode
  ScopedCall* = proc(operation: string, fields: JsonNode, payload: string): Future[Frame] {.closure.}
  PendingCall* = ref object
    id*: int64
    future*: Future[Frame]
  CallTable* = ref object
    nextId: int64
    pending: Table[int64, Future[Frame]]

proc hostErrorCodeName*(code: HostErrorCode): string =
  case code
  of hcBadRequest: "bad_request"
  of hcUnsupported: "unsupported"
  of hcNotPermitted: "not_permitted"
  of hcNotFound: "not_found"
  of hcPermission: "permission"
  of hcLimit: "limit"
  of hcOutputLimit: "output_limit"
  of hcTimeout: "timeout"
  of hcCanceled: "canceled"
  of hcClosed: "closed"
  of hcBusy: "busy"
  of hcTargetUnreachable: "target_unreachable"
  of hcInternal: "internal"

proc parseHostErrorCode*(value: string): HostErrorCode =
  for code in HostErrorCode:
    if hostErrorCodeName(code) == value:
      return code
  hcInternal

proc newHostError(code, message: string): ref HostError =
  result = newException(HostError, message)
  result.code = parseHostErrorCode(code)

proc newCallTable*(): CallTable =
  CallTable(nextId: 1, pending: initTable[int64, Future[Frame]]())

proc startCall*(calls: CallTable): PendingCall =
  while calls.pending.hasKey(calls.nextId):
    if calls.nextId == high(int64):
      calls.nextId = 1
    else:
      calls.nextId += 1

  result = PendingCall(
    id: calls.nextId,
    future: newFuture[Frame]("mndw backend call " & $calls.nextId),
  )
  calls.pending[calls.nextId] = result.future
  if calls.nextId == high(int64):
    calls.nextId = 1
  else:
    calls.nextId += 1

proc pendingCount*(calls: CallTable): int =
  calls.pending.len

proc hasPending*(calls: CallTable, id: int64): bool =
  calls.pending.hasKey(id)

proc forgetCall*(calls: CallTable, id: int64) =
  calls.pending.del(id)

proc failCall*(calls: CallTable, id: int64, code, message: string) =
  if not calls.pending.hasKey(id):
    return
  let future = calls.pending[id]
  calls.pending.del(id)
  if not future.finished:
    future.fail(newHostError(code, message))

proc completeCall*(calls: CallTable, frame: Frame) =
  let header = frame.header
  if not header.hasKey("id") or header["id"].kind != JInt:
    raise newException(ProtocolError, "call response has no integer id")
  let id = header["id"].getBiggestInt
  if not calls.pending.hasKey(id):
    return

  let future = calls.pending[id]
  calls.pending.del(id)
  if header["t"].getStr == "ok":
    future.complete(frame)
    return

  if not header.hasKey("code") or header["code"].kind != JString:
    future.fail(newHostError("internal", "error response has no code"))
    raise newException(ProtocolError, "error response has no code")
  let code = header["code"].getStr
  let message = if header.hasKey("message") and header["message"].kind == JString:
    header["message"].getStr
  else:
    code
  future.fail(newHostError(code, message))

proc closeCalls*(calls: CallTable) =
  var pending: seq[Future[Frame]]
  for _, future in calls.pending:
    pending.add(future)
  calls.pending.clear()
  for future in pending:
    if not future.finished:
      future.fail(newHostError("closed", "host connection closed"))
