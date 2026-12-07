import std/[asyncdispatch, json, options]
import ./private/[calls, frame]

type
  RciService* = ref object
    call: ScopedCall
  RciTarget* = object
    identity*: string
    name*: string
    mac*: string
  RciRequest* = object
    target*: string
    `method`*: string
    path*: string
    timeoutMs*: Option[int64]
    body*: Option[JsonNode]
  RciResponse* = object
    status*: int
    body*: Option[JsonNode]

proc newRciService*(call: ScopedCall): RciService =
  if call.isNil:
    raise newException(ValueError, "RCI service requires a scoped call")
  RciService(call: call)

proc requiredString(value: JsonNode, field: string): string =
  if value.kind != JObject or not value.hasKey(field) or value[field].kind != JString:
    raise newException(ProtocolError, "RCI response has no string " & field)
  value[field].getStr

proc targets*(rci: RciService): Future[seq[RciTarget]] {.async.} =
  let response = await rci.call("rci.targets", newJObject(), "")
  var values: JsonNode
  try:
    values = parseJson(response.payload)
  except CatchableError as error:
    raise newException(ProtocolError, "rci.targets response is invalid JSON: " & error.msg)
  if values.kind != JArray:
    raise newException(ProtocolError, "rci.targets response is not an array")
  for value in values:
    result.add(RciTarget(
      identity: requiredString(value, "identity"),
      name: requiredString(value, "name"),
      mac: requiredString(value, "mac"),
    ))

proc request*(rci: RciService, request: RciRequest): Future[RciResponse] {.async.} =
  var fields = %*{
    "method": request.method,
    "path": request.path,
    "target": request.target,
  }
  # A zero timeout is the host default, so it is left out like any other zero (PROTOCOL.md).
  if request.timeoutMs.isSome and request.timeoutMs.get > 0:
    fields["timeoutMs"] = %request.timeoutMs.get
  let payload = if request.body.isSome: $request.body.get else: ""
  let response = await rci.call("rci.request", fields, payload)
  if not response.header.hasKey("status") or response.header["status"].kind != JInt or
      response.header["status"].getBiggestInt < int64(low(int)) or
      response.header["status"].getBiggestInt > int64(high(int)):
    raise newException(ProtocolError, "rci.request response has no valid integer status")
  result.status = response.header["status"].getInt
  if response.payload.len > 0:
    try:
      result.body = some(parseJson(response.payload))
    except CatchableError as error:
      raise newException(ProtocolError, "rci.request response body is invalid JSON: " & error.msg)
