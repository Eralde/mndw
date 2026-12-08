import std/[asyncdispatch, json, options, os, strutils, unittest]
import mndw/private/[calls, frame, scopes, streams]
import mndw/process

type
  CallLog = ref object
    operations: seq[string]
    fields: seq[JsonNode]
  StreamLog = ref object
    streams: seq[Stream]
  FrameLog = ref object
    frames: seq[Frame]

proc fakeCall(log: CallLog): ScopedCall =
  result = proc(operation: string, fields: JsonNode, payload: string): Future[Frame] {.async.} =
    log.operations.add(operation)
    log.fields.add(fields.copy())
    if operation == "process.start":
      return Frame(header: %*{"id": 1, "pid": 42, "sid": 11, "t": "ok"})
    if operation == "process.capture":
      return Frame(header: %*{"exitCode": 3, "stdoutBytes": 3, "t": "ok"}, payload: "outERR")
    return Frame(header: %*{"id": 2, "t": "ok"})

proc recordingWriter(log: FrameLog): FrameWriter =
  result = proc(frame: Frame): Future[void] {.async.} =
    log.frames.add(frame)

proc registerStream(log: StreamLog): StreamRegistrar =
  result = proc(stream: Stream) = log.streams.add(stream)

proc fixtureFields(name, operation: string): JsonNode =
  ## The fields of a guest call in a shared transcript: its header without what the call layer adds.
  let directory = getEnv("MNDW_FIXTURE_DIR", "contracts/hostproto/fixtures")
  let transcript = parseJson(readFile(directory / (name & ".json")))
  for item in transcript["frames"]:
    let header = parseJson(item["header"].getStr)
    if item["from"].getStr == "guest" and header{"op"}.getStr == operation:
      for key in ["id", "op", "scope", "t"]:
        header.delete(key)
      return header
  raise newException(ValueError, "no " & operation & " call in " & name)

suite "backend processes":
  test "start, capture and stop write only the fields the transcripts show":
    let calls = CallLog()
    let service = newProcessService(fakeCall(calls), recordingWriter(FrameLog()),
      registerStream(StreamLog()), newScope(%"plugin"))
    let process = waitFor service.start(ProcessSpec(path: "traceroute", args: @["-n", "example.org"]))
    discard waitFor service.capture(ProcessSpec(path: "traceroute", args: @["--version"]))
    waitFor process.stop()
    waitFor process.stop(graceMs = 0)

    check calls.fields[0] == fixtureFields("process-stream", "process.start")
    check calls.fields[1] == fixtureFields("capture-outputs", "process.capture")
    check not calls.fields[2].hasKey("graceMs")
    check calls.fields[3]["graceMs"].getInt == 0

  test "connection process remains readable through scope close and reports its exit":
    let calls = CallLog()
    let registered = StreamLog()
    let writer = FrameLog()
    let scope = newScope(%*{"sid": 7})
    check scope.retain()
    var state = "valid"
    let service = newProcessService(fakeCall(calls), recordingWriter(writer),
      registerStream(registered), scope)
    let process = waitFor service.start(ProcessSpec(path: "traceroute", stdout: "lines"))
    check process.pid == 42
    check process.sid == 11
    check calls.operations == @["process.start"]
    check calls.fields[0]["path"].getStr == "traceroute"
    check registered.streams.len == 1

    scope.close()
    check scope.state == scopeClosing
    waitFor process.stream.receiveFrame(Frame(header: %*{"sid": 11, "t": "data"}, payload: "hop 1"))
    let line = waitFor process.readLine()
    check line.isSome
    if line.isSome:
      check line.get == "hop 1"
    waitFor process.stream.receiveFrame(Frame(
      header: %*{"dropped": 2, "exitCode": 0, "reason": "exit", "sid": 11, "t": "close"},
      payload: "stderr tail"))
    let exit = waitFor process.wait()
    state = state & ":" & exit.reason
    check state == "valid:exit"
    check exit.code.isSome
    if exit.code.isSome:
      check exit.code.get == 0
    check exit.dropped == 2
    check exit.stderr == "stderr tail"
    check scope.state == scopeClosing
    scope.release()
    check scope.state == scopeClosed

  test "capture returns stdout and stderr split at the host byte count":
    let calls = CallLog()
    let service = newProcessService(fakeCall(calls), recordingWriter(FrameLog()),
      registerStream(StreamLog()), newScope(%"plugin"))
    let captured = waitFor service.capture(ProcessSpec(path: "probe"))

    check calls.operations == @["process.capture"]
    check captured.exitCode.isSome
    if captured.exitCode.isSome:
      check captured.exitCode.get == 3
    check captured.stdout == "out"
    check captured.stderr == "ERR"

  test "bytes-mode chunk ignores maxLineBytes":
    let calls = CallLog()
    let writer = FrameLog()
    let service = newProcessService(fakeCall(calls), recordingWriter(writer),
      registerStream(StreamLog()), newScope(%"plugin"))
    let process = waitFor service.start(ProcessSpec(
      path: "probe", stdout: "bytes", maxLineBytes: 4096))
    let chunk = repeat('b', 5000)
    waitFor process.stream.receiveFrame(Frame(
      header: %*{"sid": process.sid, "t": "data"}, payload: chunk))

    let received = waitFor process.readBytes()
    check received.isSome
    if received.isSome:
      check received.get == chunk
    check process.stream.droppedLines == 0
    check writer.frames.len == 1
    if writer.frames.len == 1:
      check writer.frames[0].header["t"].getStr == "credit"
      check writer.frames[0].header["bytes"].getInt == chunk.len + 64

  test "process line above its configured limit is dropped and counted":
    let calls = CallLog()
    let writer = FrameLog()
    let service = newProcessService(fakeCall(calls), recordingWriter(writer),
      registerStream(StreamLog()), newScope(%"plugin"))
    let process = waitFor service.start(ProcessSpec(path: "probe", maxLineBytes: 3))
    waitFor process.stream.receiveFrame(Frame(
      header: %*{"sid": process.sid, "t": "data"}, payload: "long"))

    check process.stream.droppedLines == 1
    check writer.frames.len == 1
    if writer.frames.len == 1:
      check writer.frames[0].header["t"].getStr == "credit"
      check writer.frames[0].header["bytes"].getInt == 4 + 64

  test "the SDK drops no process line of its own: the host's dropped count is the only one":
    let calls = CallLog()
    let writer = FrameLog()
    let service = newProcessService(fakeCall(calls), recordingWriter(writer),
      registerStream(StreamLog()), newScope(%"plugin"))
    let process = waitFor service.start(ProcessSpec(path: "probe", stdout: "lines"))
    waitFor process.stream.receiveFrame(Frame(
      header: %*{"sid": process.sid, "t": "data"}, payload: "123456789"))
    waitFor process.stream.receiveFrame(Frame(header: %*{
      "dropped": 2, "exitCode": 0, "reason": "exit", "sid": process.sid, "t": "close",
    }))

    check (waitFor process.stream.receive()).get.payload == "123456789"
    let exit = waitFor process.wait()
    check exit.dropped == 2
    check writer.frames.len == 1
    if writer.frames.len == 1:
      check writer.frames[0].header["t"].getStr == "credit"
      check writer.frames[0].header["bytes"].getInt == 9 + 64
