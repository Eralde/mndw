import std/[asyncdispatch, json, options, strutils]
import ./private/[calls, frame, reassembly, scopes, streams]

type
  ProcessSpec* = object
    path*: string
    args*: seq[string]
    env*: seq[string]
    timeoutMs*: int64
    stdout*: string
    ## Applies only when stdout is "lines"; bytes mode uses its own chunk limit.
    maxLineBytes*: int
    window*: int
    maxStdoutBytes*: int
    maxStderrBytes*: int
  ProcessExit* = object
    reason*: string
    code*: Option[int]
    signal*: Option[int]
    dropped*: int
    stderr*: string
  ProcessCapture* = object
    exitCode*: Option[int]
    signal*: Option[int]
    stdout*: string
    stderr*: string
  Process* = ref object
    pid*: int64
    sid*: int64
    stream*: Stream
    stdoutMode: string
    service: ProcessService
    exit: ProcessExit
    hasExit: bool
  StreamRegistrar* = proc(stream: Stream) {.closure.}
  ProcessStartResponseHandler* = proc(frame: Frame) {.closure.}
  ProcessStartCall* = proc(fields: JsonNode,
      onResponse: ProcessStartResponseHandler): Future[Frame] {.closure.}
  ProcessService* = ref object
    call: ScopedCall
    startCall: ProcessStartCall
    writer: FrameWriter
    registerStream: StreamRegistrar
    scope: Scope
    reassemblyBudget: ReassemblyBudget

const
  DefaultProcessTimeoutMs* = 30_000'i64
  DefaultProcessStopGraceMs* = 2_000'i64
  MaxProcessLineBytes* = 1_048_576

proc newProcessService*(call: ScopedCall, writer: FrameWriter,
    registerStream: StreamRegistrar, scope: Scope,
    reassemblyBudget: ReassemblyBudget = nil,
    startCall: ProcessStartCall = nil): ProcessService =
  if call.isNil or writer.isNil or registerStream.isNil or scope.isNil:
    raise newException(ValueError, "process service requires calls, streams and a scope")
  ProcessService(
    call: call,
    startCall: startCall,
    writer: writer,
    registerStream: registerStream,
    scope: scope,
    reassemblyBudget: if reassemblyBudget.isNil: newReassemblyBudget() else: reassemblyBudget,
  )

proc requiredPositiveInt(header: JsonNode, key: string): int64 =
  if not header.hasKey(key) or header[key].kind != JInt:
    raise newException(ProtocolError, "process.start response has no integer " & key)
  result = header[key].getBiggestInt
  if result <= 0:
    raise newException(ProtocolError, "process.start response has invalid " & key)

proc optionalInt(header: JsonNode, key: string): Option[int] =
  if not header.hasKey(key):
    return none(int)
  if header[key].kind != JInt or header[key].getBiggestInt < int64(low(int)) or
      header[key].getBiggestInt > int64(high(int)):
    raise newException(ProtocolError, "process response has invalid " & key)
  some(header[key].getInt)

proc intField(header: JsonNode, key: string): int =
  let value = optionalInt(header, key)
  if value.isSome: value.get else: 0

proc processFields(spec: ProcessSpec, stdoutMode: string): JsonNode =
  if spec.path.len == 0:
    raise newException(ValueError, "process path is required")
  if spec.timeoutMs < 0 or spec.maxLineBytes < 0 or spec.maxLineBytes > MaxProcessLineBytes:
    raise newException(ValueError, "process limits are invalid")
  result = %*{
    "args": spec.args,
    "env": spec.env,
    "path": spec.path,
    "stdout": stdoutMode,
    "window": if spec.window > 0: spec.window else: DefaultStreamWindow,
  }
  if spec.timeoutMs > 0:
    result["timeoutMs"] = %spec.timeoutMs
  if stdoutMode == "lines" and spec.maxLineBytes > 0:
    result["maxLineBytes"] = %spec.maxLineBytes

proc start*(service: ProcessService, spec: ProcessSpec): Future[Process] {.async.} =
  let stdoutMode = if spec.stdout.len == 0: "lines" else: spec.stdout
  if stdoutMode notin ["lines", "bytes", "discard"]:
    raise newException(ValueError, "process stdout mode must be lines, bytes or discard")
  if spec.window < 0:
    raise newException(ValueError, "process stream window cannot be negative")
  if not service.scope.retain():
    var error = newException(HostError, "resource scope is closing")
    error.code = hcCanceled
    raise error
  var keepScope = false
  try:
    var process: Process
    let registerResponse: ProcessStartResponseHandler = proc(response: Frame) =
      let sid = requiredPositiveInt(response.header, "sid")
      let pid = requiredPositiveInt(response.header, "pid")
      let stream = newStream(sid, service.writer, service.scope,
        reassemblyBudget = service.reassemblyBudget.limit,
        window = if spec.window > 0: spec.window else: DefaultStreamWindow,
        defaultKind = stdoutMode,
        maxMessageBytes = if stdoutMode == "lines" and spec.maxLineBytes > 0:
          spec.maxLineBytes else: MaxProcessLineBytes,
        sharedBudget = service.reassemblyBudget)
      process = Process(pid: pid, sid: sid, stream: stream, stdoutMode: stdoutMode,
        service: service)
      stream.onClose(proc() =
        let header = stream.closeHeader
        process.exit = ProcessExit(
          reason: if header.hasKey("reason") and header["reason"].kind == JString:
            header["reason"].getStr
          else:
            "exit",
          code: optionalInt(header, "exitCode"),
          signal: optionalInt(header, "signal"),
          dropped: if stream.droppedLines > high(int) - max(0, intField(header, "dropped")):
            high(int)
          else:
            max(0, intField(header, "dropped")) + stream.droppedLines,
          stderr: stream.closePayload,
        )
        process.hasExit = true
        service.scope.release()
      )
      service.registerStream(stream)

    let fields = processFields(spec, stdoutMode)
    let response = if service.startCall.isNil:
      await service.call("process.start", fields, "")
    else:
      await service.startCall(fields, registerResponse)
    if process.isNil:
      registerResponse(response)
    keepScope = true
    return process
  finally:
    if not keepScope:
      service.scope.release()

proc capture*(service: ProcessService, spec: ProcessSpec): Future[ProcessCapture] {.async.} =
  if spec.path.len == 0 or spec.timeoutMs < 0 or spec.maxStdoutBytes < 0 or spec.maxStderrBytes < 0:
    raise newException(ValueError, "process capture fields are invalid")
  var fields = %*{"args": spec.args, "env": spec.env, "path": spec.path}
  if spec.timeoutMs > 0:
    fields["timeoutMs"] = %spec.timeoutMs
  if spec.maxStdoutBytes > 0:
    fields["maxStdoutBytes"] = %spec.maxStdoutBytes
  if spec.maxStderrBytes > 0:
    fields["maxStderrBytes"] = %spec.maxStderrBytes

  let response = await service.call("process.capture", fields, "")
  let stdoutBytes = optionalInt(response.header, "stdoutBytes")
  if stdoutBytes.isNone or stdoutBytes.get < 0 or stdoutBytes.get > response.payload.len:
    raise newException(ProtocolError, "process.capture response has invalid stdoutBytes")
  result.exitCode = optionalInt(response.header, "exitCode")
  result.signal = optionalInt(response.header, "signal")
  result.stdout = response.payload[0 ..< stdoutBytes.get]
  if stdoutBytes.get < response.payload.len:
    result.stderr = response.payload[stdoutBytes.get .. ^1]

proc readLine*(process: Process): Future[Option[string]] {.async.} =
  if process.isNil or process.stdoutMode != "lines":
    raise newException(ValueError, "process was not started in lines mode")
  let message = await process.stream.receive()
  if message.isNone:
    return none(string)
  return some(message.get.payload)

proc readBytes*(process: Process): Future[Option[string]] {.async.} =
  if process.isNil or process.stdoutMode != "bytes":
    raise newException(ValueError, "process was not started in bytes mode")
  let message = await process.stream.receive()
  if message.isNone:
    return none(string)
  return some(message.get.payload)

proc wait*(process: Process): Future[ProcessExit] {.async.} =
  if process.isNil:
    raise newException(ValueError, "process is required")
  while true:
    let message = await process.stream.receive()
    if message.isNone:
      break
  if not process.hasExit:
    raise newException(ProtocolError, "process stream ended without exit metadata")
  return process.exit

proc stop*(process: Process, graceMs = DefaultProcessStopGraceMs): Future[void] {.async.} =
  if process.isNil or graceMs < 0:
    raise newException(ValueError, "process stop grace is invalid")
  discard await process.service.call("process.stop", %*{
    "graceMs": graceMs,
    "sid": process.sid,
  }, "")

proc signal*(process: Process, name: string): Future[void] {.async.} =
  if process.isNil:
    raise newException(ValueError, "process is required")
  var normalized = name.toUpperAscii()
  if normalized.startsWith("SIG"):
    normalized = normalized[3 .. ^1]
  if normalized notin ["TERM", "KILL"]:
    raise newException(ValueError, "process signal must be TERM or KILL")
  discard await process.service.call("process.signal", %*{
    "name": normalized,
    "sid": process.sid,
  }, "")

proc kill*(process: Process): Future[void] =
  process.signal("KILL")

