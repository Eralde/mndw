import std/[asyncdispatch, json, monotimes, options, os, strutils, times]
from std/unicode import validateUtf8
import mndw/backend

const
  maxRuns = 2
  maxModeBytes = 32
  defaultRunTimeoutMs = 90_000'i64

type
  RequestKind = enum
    requestInvalid, requestStop, requestStart
  Run = ref object
    mode: string
    started: MonoTime
    lines: seq[string]
    process: Process
    stopping: bool
    finished: bool
    slotHeld: bool

var
  program = "./lines.sh"
  runTimeoutMs = defaultRunTimeoutMs
  startedAt = getMonoTime()
  activeRuns = 0
  totalRuns = 0
  eventCount = 0
  eventResyncs = 0
  eventClosed = false
  eventsError = ""
  noticeStarted = false
  noticeSent = false
  lateSubscribeDone = false
  lateSubscribeCanceled = false
  rootBackend: Backend
  last = newJNull()

proc elapsedMs(since: MonoTime): int64 =
  max(0'i64, int64((getMonoTime() - since).inMilliseconds))

proc decimal(value: string): bool =
  if value.len == 0:
    return false
  for character in value:
    if character < '0' or character > '9':
      return false
  true

proc parseArguments(arguments: seq[string], pluginDirectory: string) =
  var index = 0
  while index < arguments.len:
    var name = arguments[index]
    var value = ""
    let equals = name.find('=')
    if equals >= 0:
      value = name[equals + 1 .. ^1]
      name = name[0 ..< equals]
    elif name in ["--program", "--run-timeout"]:
      inc index
      if index >= arguments.len:
        raise newException(ValueError, name & " requires a value")
      value = arguments[index]

    case name
    of "--program":
      if value.len == 0:
        raise newException(ValueError, "--program requires a non-empty path")
      program = value
    of "--run-timeout":
      if not decimal(value):
        raise newException(ValueError, "--run-timeout requires whole seconds above zero")
      var seconds: int64
      try:
        seconds = parseBiggestInt(value)
      except ValueError:
        raise newException(ValueError, "--run-timeout requires whole seconds above zero")
      if seconds <= 0 or seconds >= 9_223_372_037'i64:
        raise newException(ValueError, "--run-timeout requires whole seconds above zero")
      runTimeoutMs = seconds * 1000
    else:
      raise newException(ValueError, "unknown argument: " & arguments[index])
    inc index

  if program.contains('/') and not program.isAbsolute and pluginDirectory.len > 0:
    program = pluginDirectory / program

proc hostArguments(backend: Backend): seq[string] =
  let info = backend.hostInfo()
  if info.hasKey("args") and info["args"].kind == JArray:
    for argument in info["args"]:
      if argument.kind != JString:
        raise newException(ValueError, "host args must contain only strings")
      result.add(argument.getStr)

proc pluginDirectory(backend: Backend): string =
  let info = backend.hostInfo()
  if info.hasKey("plugin") and info["plugin"].kind == JObject and
      info["plugin"].hasKey("dir") and info["plugin"]["dir"].kind == JString:
    return info["plugin"]["dir"].getStr
  ""

proc validMode(value: string): bool =
  if value.len == 0 or value.len > maxModeBytes or value[0] == '-':
    return false
  for character in value:
    if character notin {'a'..'z', '0'..'9', '-'}:
      return false
  true

proc readRequest(message: StreamMessage): tuple[kind: RequestKind, mode: string] =
  if message.kind != "text":
    return (requestInvalid, "")
  var value: JsonNode
  try:
    value = parseJson(message.payload)
  except CatchableError:
    return (requestInvalid, "")
  if value.kind != JObject or not value.hasKey("type") or value["type"].kind != JString:
    return (requestInvalid, "")
  case value["type"].getStr
  of "stop":
    return (requestStop, "")
  of "start":
    if not value.hasKey("mode") or value["mode"].kind != JString or not validMode(value["mode"].getStr):
      return (requestInvalid, "")
    return (requestStart, value["mode"].getStr)
  else:
    return (requestInvalid, "")

proc sendJson(connection: Connection, value: JsonNode): Future[void] {.async.} =
  try:
    await connection.send($value)
  except CatchableError:
    discard

proc sendError(connection: Connection, code, message: string): Future[void] {.async.} =
  await sendJson(connection, %*{"type": "error", "code": code, "message": message})

proc rssKb(): JsonNode =
  try:
    for line in readFile("/proc/self/status").splitLines():
      if line.startsWith("VmRSS:"):
        let fields = line.splitWhitespace()
        if fields.len >= 2:
          return %parseInt(fields[1])
  except CatchableError:
    discard
  newJNull()

proc boundedMessage(text: string): string =
  var index = 0
  while index < text.len:
    let invalid = validateUtf8(text.toOpenArray(index, text.high))
    if invalid < 0:
      result.add(text[index .. ^1])
      break
    result.add(text[index ..< index + invalid])
    result.add("�")
    index += invalid + 1
  var stop = min(result.len, 200)
  while stop < result.len and (result[stop].uint8 and 0xC0) == 0x80:
    dec stop
  result.setLen(stop)

proc failureMessage(exit: ProcessExit): string =
  for line in exit.stderr.splitLines():
    let candidate = line.strip()
    if candidate.len > 0:
      result = candidate
  if result.len > 0:
    return boundedMessage(result)
  if exit.signal.isSome:
    return "exit code " & $(128 + exit.signal.get)
  return "exit code " & $(if exit.code.isSome: exit.code.get else: 1)

proc lineValues(run: Run): JsonNode =
  result = newJArray()
  for index, value in run.lines:
    result.add(%*{"n": index + 1, "text": value})

proc finishValues(run: Run, exit: ProcessExit, hasExit: bool): tuple[state: JsonNode, done: JsonNode] =
  var status = "stopped"
  var message = ""
  let duration = if hasExit and exit.reason == "timeout": runTimeoutMs else: elapsedMs(run.started)
  if hasExit:
    if exit.reason == "timeout":
      status = "timeout"
    elif exit.reason notin ["canceled", "closed"] and exit.code.isSome and exit.code.get == 0:
      status = "completed"
    elif exit.reason notin ["canceled", "closed"]:
      status = "failed"
      message = failureMessage(exit)
  result.state = %*{
    "mode": run.mode,
    "status": status,
    "durationMs": duration,
    "lines": lineValues(run),
  }
  result.done = %*{
    "type": "done",
    "status": status,
    "lines": run.lines.len,
    "durationMs": duration,
  }
  if message.len > 0:
    result.state["message"] = %message
    result.done["message"] = %message

proc releaseSlot(run: Run) =
  if run.slotHeld:
    run.slotHeld = false
    activeRuns = max(0, activeRuns - 1)

proc follow(connection: Connection, run: Run) {.async.} =
  var ticker: Timer
  var exit: ProcessExit
  var hasExit = false
  try:
    ticker = connection.every(1000, proc() =
      asyncCheck sendJson(connection, %*{"type": "tick", "elapsedMs": elapsedMs(run.started)}))
    try:
      await ticker.ready
    except CatchableError:
      discard

    while true:
      let line = await run.process.readLine()
      if line.isNone:
        break
      if not run.stopping:
        run.lines.add(line.get)
        await sendJson(connection, %*{"type": "line", "n": run.lines.len, "text": line.get})
    exit = await run.process.wait()
    hasExit = true
  except CatchableError:
    discard
  finally:
    if not ticker.isNil:
      ticker.cancel()
    if not run.finished:
      run.finished = true
      releaseSlot(run)
      let values = finishValues(run, exit, hasExit)
      last = values.state
      await sendJson(connection, values.done)

proc state(request: Request): Future[Response] {.async.} =
  let body = %*{
    "uptimeSeconds": elapsedMs(startedAt) div 1000,
    "activeRuns": activeRuns,
    "totalRuns": totalRuns,
    "eventCount": eventCount,
    "eventResyncs": eventResyncs,
    "eventClosed": eventClosed,
    "eventsError": eventsError,
    "noticeSent": noticeSent,
    "lateSubscribeDone": lateSubscribeDone,
    "lateSubscribeCanceled": lateSubscribeCanceled,
    "rssKb": rssKb(),
    "last": last,
  }
  return Response(
    status: 200,
    headers: %*{"cache-control": @ ["no-store"], "content-type": @ ["application/json"]},
    body: $body,
  )

proc stream(connection: Connection) {.async.} =
  var run: Run
  while true:
    let message = await connection.receive()
    if message.isNone:
      if not run.isNil and not run.finished:
        run.stopping = true
        try:
          await run.process.stop(graceMs = 0)
        except CatchableError:
          discard
      return

    let request = readRequest(message.get)
    case request.kind
    of requestInvalid:
      await sendError(connection, "INVALID_INPUT", "Invalid message")
    of requestStop:
      if not run.isNil and not run.finished:
        run.stopping = true
        try:
          await run.process.stop(graceMs = 0)
        except CatchableError:
          discard
    of requestStart:
      if (not run.isNil and not run.finished) or activeRuns >= maxRuns:
        await sendError(connection, "BUSY", "A run is already active")
        continue
      inc activeRuns
      let reserved = Run(mode: request.mode, started: getMonoTime(), slotHeld: true)
      try:
        reserved.process = await connection.process().start(ProcessSpec(
          path: program,
          args: @[request.mode],
          timeoutMs: runTimeoutMs,
          stdout: "lines",
        ))
        reserved.started = getMonoTime()
        run = reserved
        inc totalRuns
        await sendJson(connection, %*{"type": "started", "mode": request.mode})
        asyncCheck follow(connection, run)
      except HostError as error:
        releaseSlot(reserved)
        case error.code
        of hcBusy, hcLimit:
          await sendError(connection, "BUSY", "A run is already active")
        of hcCanceled, hcClosed:
          discard
        else:
          await sendError(connection, "MISSING_TOOL", "The line program was not found")
      except CatchableError:
        releaseSlot(reserved)
        await sendError(connection, "MISSING_TOOL", "The line program was not found")

proc readEvents(backend: Backend): Future[void] {.async.} =
  try:
    let subscription = await backend.events().subscribe(@["wan"], after = some("smoke-before"))
    if not noticeStarted:
      noticeStarted = true
      await backend.events().publish(NoticeSpec(
        key: "smoke.nim",
        level: "error",
        text: "Test notice from the plugin",
        texts: @[ ("ru", "Проверочное сообщение от плагина") ],
      ))
      noticeSent = true
    while true:
      let next = await subscription.next()
      if next.isNone:
        continue

      case next.get.kind
      of eventsItemEvent:
        inc eventCount
        await subscription.close()
        let closed = await subscription.next()
        eventClosed = closed.isSome and closed.get.kind == eventsItemClosed
        return
      of eventsItemResync:
        inc eventResyncs
      of eventsItemClosed, eventsItemCanceled:
        eventClosed = true
        return
  except CatchableError as error:
    eventsError = error.msg

proc observeLateSubscribe(events: EventsService): Future[void] {.async.} =
  try:
    let subscription = await events.subscribe(@["wan"])
    let item = await subscription.next()
    lateSubscribeCanceled = item.isSome and item.get.kind == eventsItemCanceled
  except HostError as error:
    lateSubscribeCanceled = error.code == hcCanceled
  except CatchableError as error:
    eventsError = error.msg
  lateSubscribeDone = true

proc lateSubscribe(request: Request): Future[Response] {.async.} =
  asyncCheck observeLateSubscribe(request.events())
  return Response(
    status: 202,
    headers: %*{"content-type": @["application/json"]},
    body: "{\"started\":true}",
  )

proc probeEvents(request: Request): Future[Response] {.async.} =
  discard request
  try:
    let subscription = await rootBackend.events().subscribe(@["wan"])
    await subscription.close()
    while true:
      let item = await subscription.next()
      if item.isSome and item.get.kind == eventsItemClosed:
        return Response(status: 200, headers: %*{"content-type": @["application/json"]}, body: "{\"ok\":true}")
      if item.isSome and item.get.kind == eventsItemCanceled:
        return Response(status: 500, headers: %*{"content-type": @["application/json"]}, body: "{\"ok\":false}")
  except HostError as error:
    if error.code == hcLimit:
      return Response(status: 409, headers: %*{"content-type": @["application/json"]}, body: "{\"ok\":false}")
    return Response(status: 500, headers: %*{"content-type": @["application/json"]}, body: "{\"ok\":false}")
  except CatchableError:
    return Response(status: 500, headers: %*{"content-type": @["application/json"]}, body: "{\"ok\":false}")
  return Response(status: 500, headers: %*{"content-type": @["application/json"]}, body: "{\"ok\":false}")

proc initialize(backend: Backend): Future[void] {.async.} =
  parseArguments(hostArguments(backend), pluginDirectory(backend))

when isMainModule:
  let service = newBackend()
  rootBackend = service
  service.http("state", state)
  service.http("late", lateSubscribe)
  service.http("probe", probeEvents)
  service.websocket("stream", stream)
  service.onReady(proc(backend: Backend): Future[void] {.async.} =
    asyncCheck readEvents(backend))
  service.run(initialize)
