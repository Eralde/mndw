import std/[asyncdispatch, json, options, os, strutils, unittest]
import mndw/private/[core, errors, scopes, streams]
import mndw/process
import ./[backend_test_support, wire_test_client]

type
  CallLog = ref object
    operations: seq[string]
    fields: seq[JsonNode]
  StreamLog = ref object
    streams: seq[Stream]
  CreditLog = ref object
    sids: seq[int64]

proc fakeCall(log: CallLog): CoreCall =
  result = proc(operation: string, fields: JsonNode, payload: string): Future[CoreEvent] {.async.} =
    log.operations.add(operation)
    log.fields.add(fields.copy())
    if operation == "process.start":
      return CoreEvent(header: $(%*{"id": 1, "pid": 42, "sid": 11, "t": "ok"}))
    if operation == "process.capture":
      return CoreEvent(header: $(%*{"exitCode": 3, "stdoutBytes": 3, "t": "ok"}), payload: "outERR")
    return CoreEvent(header: $(%*{"id": 2, "t": "ok"}))

proc consumedAction(log: CreditLog): ProcessStreamConsumedAction =
  result = proc(sid: int64): Future[void] {.async.} =
    log.sids.add(sid)

proc registerStream(log: StreamLog): StreamRegistrar =
  result = proc(stream: Stream, tag: uint64) =
    discard tag
    log.streams.add(stream)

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
    let service = newProcessService(fakeCall(calls), registerStream(StreamLog()), newScope(%"plugin"))
    let process = waitFor service.start(ProcessSpec(path: "traceroute", args: @["-n", "example.org"]))
    discard waitFor service.capture(ProcessSpec(path: "traceroute", args: @["--version"]))
    waitFor process.stop()
    waitFor process.stop(graceMs = 0)
    waitFor process.signal("TERM")

    check calls.fields[0] == fixtureFields("process-stream", "process.start")
    check calls.fields[1] == fixtureFields("capture-outputs", "process.capture")
    check not calls.fields[2].hasKey("graceMs")
    check calls.fields[3]["graceMs"].getInt == 0
    check calls.fields[4]["name"].getStr == "TERM"

  test "connection process remains readable through scope close and reports its exit":
    let calls = CallLog()
    let registered = StreamLog()
    let credits = CreditLog()
    let scope = newScope(%*{"sid": 7})
    check scope.retain()
    var state = "valid"
    let service = newProcessService(fakeCall(calls), registerStream(registered), scope,
      consumedAction = consumedAction(credits))
    let process = waitFor service.start(ProcessSpec(path: "traceroute", stdout: "lines"))
    let stream = registered.streams[0]
    check process.pid == 42
    check process.sid == 11
    check calls.operations == @["process.start"]
    check calls.fields[0]["path"].getStr == "traceroute"
    check registered.streams.len == 1

    scope.close()
    check scopeState(scope) == scopeClosing
    waitFor stream.receiveData(CoreDataOutput, "hop 1")
    let line = waitFor process.readLine()
    check line.isSome
    if line.isSome:
      check line.get == "hop 1"
    stream.receiveClosed(%*{"dropped": 2, "exitCode": 0, "reason": "exit", "sid": 11, "t": "close"},
      "stderr tail")
    let exit = waitFor process.wait()
    state = state & ":" & exit.reason
    check state == "valid:exit"
    check exit.code.isSome
    if exit.code.isSome:
      check exit.code.get == 0
    check exit.dropped == 2
    check exit.stderr == "stderr tail"
    check scopeState(scope) == scopeClosing
    scope.release()
    check scopeState(scope) == scopeClosed

  test "capture returns stdout and stderr split at the host byte count":
    let calls = CallLog()
    let service = newProcessService(fakeCall(calls), registerStream(StreamLog()), newScope(%"plugin"))
    let captured = waitFor service.capture(ProcessSpec(path: "probe"))

    check calls.operations == @["process.capture"]
    check captured.exitCode.isSome
    if captured.exitCode.isSome:
      check captured.exitCode.get == 3
    check captured.stdout == "out"
    check captured.stderr == "ERR"

  test "bytes-mode chunk ignores maxLineBytes":
    let calls = CallLog()
    let registered = StreamLog()
    let credits = CreditLog()
    let service = newProcessService(fakeCall(calls), registerStream(registered), newScope(%"plugin"),
      consumedAction = consumedAction(credits))
    let process = waitFor service.start(ProcessSpec(
      path: "probe", stdout: "bytes", maxLineBytes: 4096))
    let stream = registered.streams[0]
    let chunk = repeat('b', 5000)
    waitFor stream.receiveData(CoreDataOutput, chunk)

    let received = waitFor process.readBytes()
    check received.isSome
    if received.isSome:
      check received.get == chunk
    check credits.sids == @[process.sid]

  test "process line above its configured limit is dropped and counted":
    let calls = CallLog()
    let registered = StreamLog()
    let credits = CreditLog()
    let service = newProcessService(fakeCall(calls), registerStream(registered), newScope(%"plugin"),
      consumedAction = consumedAction(credits))
    let process = waitFor service.start(ProcessSpec(path: "probe", maxLineBytes: 3))
    let stream = registered.streams[0]
    waitFor stream.receiveData(CoreDataOutput, "long")
    stream.receiveClosed(%*{"dropped": 0, "reason": "exit", "sid": process.sid, "t": "close"}, "")
    let exit = waitFor process.wait()

    check exit.dropped == 1
    check credits.sids == @[process.sid]

  test "queued process output survives close without adding local dropped lines":
    let calls = CallLog()
    let registered = StreamLog()
    let credits = CreditLog()
    let service = newProcessService(fakeCall(calls), registerStream(registered), newScope(%"plugin"),
      consumedAction = consumedAction(credits))
    let process = waitFor service.start(ProcessSpec(path: "probe", stdout: "lines"))
    let stream = registered.streams[0]
    waitFor stream.receiveData(CoreDataOutput, "123456789")
    stream.receiveClosed(%*{
      "dropped": 2, "exitCode": 0, "reason": "exit", "sid": process.sid, "t": "close",
    }, "")

    check (waitFor process.readLine()).get == "123456789"
    let exit = waitFor process.wait()
    check exit.dropped == 2
    check credits.sids.len == 0
