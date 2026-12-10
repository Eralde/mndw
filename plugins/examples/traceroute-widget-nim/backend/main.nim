## Traceroute over the framed SDK. The host owns process cleanup: each process belongs to its connection scope.
import std/[asyncdispatch, json, math, monotimes, options, os, strutils, times]
from std/unicode import validateUtf8
import mndw/backend
import traceroute_logic

const
  maxRuns = 2
  defaultRunTimeoutMs = 90_000'i64
  maxHops = 30

type
  RequestKind = enum
    requestInvalid, requestStop, requestStart
  TraceRequest = object
    kind: RequestKind
    host: string
    hops: int
  Run = ref object
    host: string
    started: MonoTime
    hops: seq[Hop]
    process: Process
    stopping: bool
    finished: bool
    slotHeld: bool

var
  program = "traceroute"
  runTimeoutMs = defaultRunTimeoutMs
  startedAt = getMonoTime()
  activeRuns = 0
  totalRuns = 0
  last = newJNull()

proc elapsedMs(since: MonoTime): int64 =
  max(0'i64, int64((getMonoTime() - since).inMilliseconds))

proc isDecimal(value: string): bool =
  if value.len == 0:
    return false
  for character in value:
    if character < '0' or character > '9':
      return false
  true

proc parseArguments(arguments: seq[string], pluginDirectory: string): tuple[path: string,
    timeoutMs: int64] =
  result = (path: "traceroute", timeoutMs: defaultRunTimeoutMs)
  var index = 0
  while index < arguments.len:
    var name = arguments[index]
    var value = ""
    let equals = name.find('=')
    if equals >= 0:
      value = name[equals + 1 .. ^1]
      name = name[0 ..< equals]
    elif name in ["--traceroute", "--run-timeout"]:
      inc index
      if index >= arguments.len:
        raise newException(ValueError, name & " requires a value")
      value = arguments[index]

    case name
    of "--traceroute":
      if value.len == 0:
        raise newException(ValueError, "--traceroute requires a non-empty path")
      result.path = value
    of "--run-timeout":
      if not isDecimal(value):
        raise newException(ValueError, "--run-timeout requires whole seconds above zero")
      var seconds: int64
      try:
        seconds = parseBiggestInt(value)
      except ValueError:
        raise newException(ValueError, "--run-timeout requires whole seconds above zero")
      if seconds <= 0 or seconds >= 9_223_372_037'i64:
        raise newException(ValueError, "--run-timeout requires whole seconds above zero")
      result.timeoutMs = seconds * 1000
    else:
      raise newException(ValueError, "unknown argument: " & arguments[index])

    inc index

  if result.path.contains('/') and not result.path.isAbsolute and pluginDirectory.len > 0:
    result.path = pluginDirectory / result.path

proc stringArguments(info: JsonNode): seq[string] =
  if not info.hasKey("args") or info["args"].kind != JArray:
    return @[]
  for value in info["args"]:
    if value.kind != JString:
      raise newException(ValueError, "hello args must contain only strings")
    result.add(value.getStr)

proc ensureArguments(backend: Backend) =
  let info = backend.hostInfo()
  var pluginDirectory = ""
  if info.hasKey("plugin") and info["plugin"].kind == JObject and
      info["plugin"].hasKey("dir") and info["plugin"]["dir"].kind == JString:
    pluginDirectory = info["plugin"]["dir"].getStr
  let parsed = parseArguments(stringArguments(info), pluginDirectory)
  program = parsed.path
  runTimeoutMs = parsed.timeoutMs

proc readRequest(message: StreamMessage): TraceRequest =
  if message.kind != "text":
    return TraceRequest(kind: requestInvalid)
  var value: JsonNode
  try:
    value = parseJson(message.payload)
  except CatchableError:
    return TraceRequest(kind: requestInvalid)
  if value.kind != JObject or not value.hasKey("type") or value["type"].kind != JString:
    return TraceRequest(kind: requestInvalid)
  case value["type"].getStr
  of "stop":
    return TraceRequest(kind: requestStop)
  of "start":
    discard
  else:
    return TraceRequest(kind: requestInvalid)

  if not value.hasKey("host") or value["host"].kind != JString:
    return TraceRequest(kind: requestInvalid)
  let host = value["host"].getStr
  if not validHost(host):
    return TraceRequest(kind: requestInvalid)

  var hops = maxHops
  if value.hasKey("maxHops") and value["maxHops"].kind != JNull:
    let number = value["maxHops"]
    if number.kind == JInt:
      hops = number.getInt
    elif number.kind == JFloat and floor(number.getFloat) == number.getFloat:
      if number.getFloat < 1 or number.getFloat > float(maxHops):
        return TraceRequest(kind: requestInvalid)
      hops = int(number.getFloat)
    else:
      return TraceRequest(kind: requestInvalid)
    if hops < 1 or hops > maxHops:
      return TraceRequest(kind: requestInvalid)
  TraceRequest(kind: requestStart, host: host, hops: hops)

proc sendJson(connection: Connection, value: JsonNode): Future[void] {.async.} =
  try:
    await connection.send($value)
  except CatchableError:
    discard

proc sendError(connection: Connection, code, message: string): Future[void] {.async.} =
  await sendJson(connection, %*{"type": "error", "code": code, "message": message})

proc hopJson(hop: Hop): JsonNode =
  var probes = newJArray()
  for probe in hop.probes:
    if probe.timeout:
      probes.add(%*{"timeout": true})
    elif probe.rttMs.isSome:
      probes.add(%*{"address": probe.address, "rttMs": probe.rttMs.get})
  result = %*{"type": "hop", "ttl": hop.ttl, "probes": probes}

proc hopsJson(run: Run): JsonNode =
  result = newJArray()
  for hop in run.hops:
    var value = hopJson(hop)
    value.delete("type")
    result.add(value)

proc releaseSlot(run: Run) =
  if run.slotHeld:
    run.slotHeld = false
    activeRuns = max(0, activeRuns - 1)

proc boundedMessage(text: string): string =
  var index = 0
  while index < text.len:
    let bad = validateUtf8(text.toOpenArray(index, text.high))
    if bad < 0:
      result.add(text[index .. ^1])
      break
    result.add(text[index ..< index + bad])
    result.add("�")
    index += bad + 1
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

proc completedValues(run: Run, exit: ProcessExit, hasExit: bool): tuple[state: JsonNode, done: JsonNode] =
  var status = "stopped"
  var message = ""
  # The test host's clock steps do not advance a native guest's monotonic clock; a timeout reports its process deadline.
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
    "host": run.host,
    "status": status,
    "durationMs": duration,
    "hops": hopsJson(run),
  }
  result.done = %*{
    "type": "done",
    "status": status,
    "hops": run.hops.len,
    "durationMs": duration,
  }
  if message.len > 0:
    result.state["message"] = %message
    result.done["message"] = %message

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

proc follow(connection: Connection, run: Run) {.async.} =
  var ticker: Timer
  var exit: ProcessExit
  var hasExit = false
  # Create the ticker inside this try so a closing connection still releases the run slot in finally.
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
      # stop may leave buffered lines; they do not belong in the completed run.
      if not run.stopping:
        let hop = parseLine(line.get)
        if hop.isSome:
          run.hops.add(hop.get)
          await sendJson(connection, hopJson(hop.get))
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
      let values = completedValues(run, exit, hasExit)
      last = values.state
      await sendJson(connection, values.done)

proc state(request: Request): Future[Response] {.async.} =
  let body = %*{
    "uptimeSeconds": elapsedMs(startedAt) div 1000,
    "activeRuns": activeRuns,
    "totalRuns": totalRuns,
    "rssKb": rssKb(),
    "last": last,
  }
  return Response(
    status: 200,
    headers: %*{
      "cache-control": @["no-store"],
      "content-type": @["application/json"],
    },
    body: $body,
  )

proc trace(connection: Connection) {.async.} =
  var run: Run
  while true:
    let message = await connection.receive()
    if message.isNone:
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

      # Reserve before process.start yields so simultaneous connections cannot take the same final slot.
      inc activeRuns
      let reserved = Run(host: request.host, started: getMonoTime(), slotHeld: true)
      try:
        reserved.process = await connection.process().start(ProcessSpec(
          path: program,
          args: @["-n", "-q", "2", "-w", "1", "-m", $request.hops, request.host],
          timeoutMs: runTimeoutMs,
          stdout: "lines",
        ))
        reserved.started = getMonoTime()
        run = reserved
        inc totalRuns
        await sendJson(connection, %*{
          "type": "started",
          "host": request.host,
          "maxHops": request.hops,
        })
        asyncCheck follow(connection, run)
      except HostError as error:
        releaseSlot(reserved)
        case error.code
        of hcBusy, hcLimit:
          await sendError(connection, "BUSY", "A run is already active")
        of hcCanceled, hcClosed:
          discard
        else:
          await sendError(connection, "MISSING_TOOL", "The traceroute program was not found")
      except CatchableError:
        releaseSlot(reserved)
        await sendError(connection, "MISSING_TOOL", "The traceroute program was not found")

proc initialize(backend: Backend): Future[void] {.async.} =
  ensureArguments(backend)

when isMainModule:
  let service = newBackend()
  service.http("state", state)
  service.websocket("trace", trace)
  service.run(initialize)
