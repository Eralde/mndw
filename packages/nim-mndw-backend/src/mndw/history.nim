import std/[asyncdispatch, json, options, strutils]
import ./private/[core, errors]

type
  HistoryService* = ref object
    call: CoreCall
  HistoryQuery* = object
    fromMs*: Option[int64]
    toMs*: Option[int64]
    step*: Option[string]
    keys*: seq[string]
    fields*: seq[string]
  HistoryEventsQuery* = object
    fromMs*: Option[int64]
    toMs*: Option[int64]
    limit*: Option[int64]
    keys*: seq[string]
    types*: seq[string]

proc newHistoryService*(call: CoreCall): HistoryService =
  if call.isNil:
    raise newException(ValueError, "history service requires a core call")
  HistoryService(call: call)

proc encodeQueryComponent(value: string): string =
  const hexDigits = "0123456789ABCDEF"
  for character in value:
    let byte = uint8(character)
    if character in {'A'..'Z', 'a'..'z', '0'..'9', '-', '_', '.', '~'}:
      result.add(character)
    elif character == ' ':
      result.add('+')
    else:
      result.add('%')
      result.add(hexDigits[int(byte shr 4)])
      result.add(hexDigits[int(byte and 0x0F)])

proc queryPayload(fields: openArray[(string, string)]): string =
  for (name, value) in fields:
    if result.len > 0:
      result.add('&')
    result.add(encodeQueryComponent(name))
    result.add('=')
    result.add(encodeQueryComponent(value))

proc queryPayload(options: HistoryQuery): string =
  var fields: seq[(string, string)]
  if options.fromMs.isSome:
    fields.add(("from", $options.fromMs.get))
  if options.toMs.isSome:
    fields.add(("to", $options.toMs.get))
  if options.step.isSome:
    fields.add(("step", options.step.get))
  if options.keys.len > 0:
    fields.add(("keys", options.keys.join(",")))
  if options.fields.len > 0:
    fields.add(("fields", options.fields.join(",")))
  return queryPayload(fields)

proc queryPayload(options: HistoryEventsQuery): string =
  var fields: seq[(string, string)]
  if options.fromMs.isSome:
    fields.add(("from", $options.fromMs.get))
  if options.toMs.isSome:
    fields.add(("to", $options.toMs.get))
  if options.types.len > 0:
    fields.add(("types", options.types.join(",")))
  if options.keys.len > 0:
    fields.add(("keys", options.keys.join(",")))
  if options.limit.isSome:
    fields.add(("limit", $options.limit.get))
  return queryPayload(fields)

proc jsonPayload(value: JsonNode): string =
  if value.isNil:
    return ""
  return $value

proc decodeAnswer(operation: string, payload: string): JsonNode =
  try:
    return parseJson(payload)
  except CatchableError as error:
    raise newException(ProtocolError, operation & " response is invalid JSON: " & error.msg)

proc writeSamples*(history: HistoryService, series: string, samples: JsonNode): Future[void] {.async.} =
  discard await history.call("history.samples", %*{"series": series}, jsonPayload(samples))

proc writeEvent*(history: HistoryService, series: string, event: JsonNode): Future[void] {.async.} =
  discard await history.call("history.event", %*{"series": series}, jsonPayload(event))

proc query*(history: HistoryService, series: string, options: HistoryQuery): Future[JsonNode] {.async.} =
  let response = await history.call("history.query", %*{"series": series}, queryPayload(options))
  return decodeAnswer("history.query", response.payload)

proc events*(history: HistoryService, series: string,
    options: HistoryEventsQuery): Future[JsonNode] {.async.} =
  let response = await history.call("history.events", %*{"series": series}, queryPayload(options))
  return decodeAnswer("history.events", response.payload)

proc status*(history: HistoryService): Future[JsonNode] {.async.} =
  let response = await history.call("history.status", newJObject(), "")
  return decodeAnswer("history.status", response.payload)
