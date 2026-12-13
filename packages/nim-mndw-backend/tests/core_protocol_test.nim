import std/[json, options, os, strutils, unittest]
import mndw/private/core
import ./wire_test_client

proc decodeHex(value: string): string =
  var index = 0
  while index < value.len:
    result.add char(parseHexInt(value[index .. index + 1]))
    index += 2

proc fixtureFrames(name, direction: string): seq[string] =
  let fixtureDir = getEnv("MNDW_FIXTURE_DIR", "contracts/hostproto/fixtures")
  let transcript = parseJson(readFile(fixtureDir / (name & ".json")))
  for item in transcript["frames"]:
    if item["from"].getStr == direction:
      result.add decodeHex(item["hex"].getStr)

proc fixtureWires(name, direction: string): seq[string] =
  result = fixtureFrames(name, direction)

proc shutdownReason(header: JsonNode): string =
  let core = newCore()
  defer: core.destroy()

  core.receive(fixtureFrames("handshake", "host")[0])
  discard core.nextEvent()
  core.ready()
  discard core.takeOutput()
  core.receive(encodeFrame(Frame(header: header)))
  let event = core.nextEvent()
  if event.isSome and event.get.kind == CoreEventShutdown:
    return event.get.shutdownReason

suite "Nim SDK shared-core protocol probe":
  test "core handles the shared handshake transcript and emits its ready frame":
    let core = newCore()
    defer: core.destroy()

    let hostFrames = fixtureFrames("handshake", "host")
    core.receive(hostFrames[0])
    let event = core.nextEvent()

    check event.isSome
    if event.isSome:
      check event.get.kind == CoreEventHello
      check parseJson(event.get.header)["plugin"]["id"].getStr == "traceroute-nim"

    core.ready()
    check core.takeOutput() == fixtureFrames("handshake", "guest")
    core.receive(hostFrames[1])
    let shutdown = core.nextEvent()
    check shutdown.isSome
    if shutdown.isSome:
      check shutdown.get.kind == CoreEventShutdown
      check shutdown.get.shutdownReason == "stop"

  test "core preserves known shutdown reasons and normalizes missing or unknown values":
    check shutdownReason(%*{"deadlineMs": 1000, "reason": "remove", "t": "shutdown"}) == "remove"
    check shutdownReason(%*{"deadlineMs": 1000, "reason": "future-value", "t": "shutdown"}) == "stop"
    check shutdownReason(%*{"deadlineMs": 1000, "t": "shutdown"}) == "stop"

  test "core dispatches the shared HTTP transcript and emits the same response":
    let core = newCore()
    defer: core.destroy()

    core.receive(fixtureFrames("handshake", "host")[0])
    discard core.nextEvent()
    core.ready()
    discard core.takeOutput()

    let hostFrames = fixtureFrames("http-call", "host")
    core.receive(hostFrames[0])
    let event = core.nextEvent()

    check event.isSome
    if event.isSome:
      check event.get.kind == CoreEventHttpRequest
      check event.get.id == 1
      check event.get.route == "state"
      check event.get.httpMethod == "POST"
      check event.get.query == "limit=5&debug=1"
      check event.get.payload == "{\"limit\":5}"

    core.httpRespond(1, 200, @[
      CoreHeader(name: "content-type", value: "application/json"),
      CoreHeader(name: "x-reply", value: "1"),
      CoreHeader(name: "x-reply", value: "2"),
    ], "{\"activeRuns\":0}")
    check core.takeOutput() == fixtureFrames("http-call", "guest")

  test "deferred WebSocket events copy metadata and credit messages on consumption":
    let core = newCore()
    defer: core.destroy()

    core.receive(fixtureFrames("handshake", "host")[0])
    discard core.nextEventDeferred()
    core.ready()
    discard core.takeOutput()

    let hostFrames = fixtureFrames("websocket-credits", "host")
    let guestFrames = fixtureWires("websocket-credits", "guest")
    core.receive(hostFrames[0])
    let opened = core.nextEventDeferred()
    check opened.isSome
    if opened.isSome:
      check opened.get.kind == CoreEventWsOpen
      check opened.get.id == 1
      check opened.get.sid == 1
      check opened.get.tag == 0
      check opened.get.route == "trace"
      check opened.get.query == ""
      check opened.get.protocol == ""
      check parseJson(opened.get.header)["headers"].kind == JObject

    core.wsAccept(1, 100, 33)
    check core.takeOutput() == @[guestFrames[0]]

    core.receive(hostFrames[1])
    let binary = core.nextEventDeferred()
    check binary.isSome
    if binary.isSome:
      check binary.get.kind == CoreEventStreamData
      check binary.get.sid == 1
      check binary.get.tag == 33
      check binary.get.streamKind == CoreStreamWebSocket
      check binary.get.dataKind == CoreDataBinary
      check binary.get.payload == "\x00\xffA"
      check binary.get.header == "{\"kind\":\"binary\",\"sid\":1,\"t\":\"data\"}"
    check core.takeOutput().len == 0

    core.streamConsumed(1)
    check core.takeOutput() == @[guestFrames[1]]

    core.receive(hostFrames[2])
    let text = core.nextEventDeferred()
    check text.isSome
    if text.isSome:
      check text.get.dataKind == CoreDataText
      check text.get.payload == "hi"
    core.streamConsumed(1)
    check core.takeOutput() == @[guestFrames[2]]

    core.receive(hostFrames[3])
    let empty = core.nextEventDeferred()
    check empty.isSome
    if empty.isSome:
      check empty.get.dataKind == CoreDataText
      check empty.get.payload.len == 0
    core.streamConsumed(1)
    check core.takeOutput() == @[guestFrames[3]]

    core.wsSend(1, CoreDataText, "ok")
    check core.takeOutput() == @[guestFrames[4]]
    core.wsClose(1, 1000, "done")
    check core.takeOutput() == @[guestFrames[5]]
    core.streamConsumed(1)
    check core.takeOutput().len == 0

  test "deferred WebSocket close events preserve close code and reason fields":
    let core = newCore()
    defer: core.destroy()

    let hostFrames = fixtureFrames("route-limits", "host")
    core.receive(hostFrames[0])
    discard core.nextEventDeferred()
    core.ready()
    discard core.takeOutput()
    core.receive(hostFrames[1])
    let opened = core.nextEventDeferred()
    check opened.isSome
    if opened.isSome:
      core.wsAccept(opened.get.id, 65_536, 44)
    discard core.takeOutput()

    core.receive(hostFrames[2])
    let closed = core.nextEventDeferred()
    check closed.isSome
    if closed.isSome:
      check closed.get.kind == CoreEventStreamClosed
      check closed.get.sid == 1
      check closed.get.tag == 44
      check closed.get.streamKind == CoreStreamWebSocket
      check closed.get.closeCode == 1009
      check closed.get.reason == 0

  test "core storage calls preserve fixture bytes and return tagged results":
    let core = newCore()
    defer: core.destroy()

    core.receive(fixtureFrames("handshake", "host")[0])
    discard core.nextEvent()
    core.ready()
    discard core.takeOutput()

    let callIds = @[
      core.storagePut("state", "document", 11),
      core.storageGet("state", 12),
      core.storageList(13),
      core.storageRemove("state", 14),
      core.storageGet("state", 15),
    ]
    check callIds == @[1'u64, 2'u64, 3'u64, 4'u64, 5'u64]
    check core.takeOutput() == fixtureFrames("storage-calls", "guest")

    let responses = fixtureFrames("storage-calls", "host")
    let firstTag = 11'u64
    for index, wire in responses:
      core.receive(wire)
      let next = core.nextEvent()
      check next.isSome
      if next.isSome:
        let event = next.get
        check event.kind == CoreEventCallResult
        check event.id == uint64(index + 1)
        check event.tag == firstTag + uint64(index)
        if index == 1:
          check event.payload == "document"
        if index == 4:
          check event.code == CoreStatusNotFound
          check event.message == "not_found: no document " & '"' & "state" & '"'

  test "core RCI calls preserve fixture bytes and typed results":
    let core = newCore()
    defer: core.destroy()

    core.receive(fixtureFrames("handshake", "host")[0])
    discard core.nextEvent()
    core.ready()
    discard core.takeOutput()

    let callIds = @[
      core.rciTargets(21),
      core.rciRequest("node-1", "POST", "rci/show/version", 0, """{"enabled":true}""", 22),
      core.rciRequest("offline", "GET", "rci/show/version", 0, "", 23),
    ]
    check callIds == @[1'u64, 2'u64, 3'u64]
    check core.takeOutput() == fixtureFrames("rci-calls", "guest")

    let responses = fixtureFrames("rci-calls", "host")
    var targetResult: CoreEvent
    for index, wire in responses:
      core.receive(wire)
      let next = core.nextEvent()
      check next.isSome
      if next.isSome:
        let event = next.get
        check event.kind == CoreEventCallResult
        check event.id == uint64(index + 1)
        check event.tag == 21'u64 + uint64(index)
        if index == 0:
          targetResult = event
        if index == 1:
          check event.status == 200
          check event.payload == """{"ok":true}"""
        if index == 2:
          check event.code == CoreStatusTargetUnreachable
    check targetResult.payload == """[{"identity":"node-1","name":"Node 1","mac":"aa:bb:cc:dd:ee:ff"}]"""

  test "core timer calls tag acknowledgements and firings":
    let core = newCore()
    defer: core.destroy()

    let hostFrames = fixtureFrames("host-timers", "host")
    let guestFrames = fixtureFrames("host-timers", "guest")
    core.receive(hostFrames[0])
    discard core.nextEvent()
    core.ready()
    discard core.takeOutput()

    check core.timerSet(1, 1000, 1000, 31) == 1
    check core.takeOutput() == @[guestFrames[1]]
    core.receive(hostFrames[1])
    let setResult = core.nextEvent()
    check setResult.isSome
    if setResult.isSome:
      check setResult.get.kind == CoreEventCallResult
      check setResult.get.tag == 31

    core.receive(hostFrames[2])
    let tick = core.nextEvent()
    check tick.isSome
    if tick.isSome:
      check tick.get.kind == CoreEventTimer
      check tick.get.id == 1
      check tick.get.tag == 31
      check tick.get.atMs == 1000

    check core.timerCancel(1, 32) == 2
    check core.takeOutput() == @[guestFrames[2]]
    core.receive(hostFrames[3])
    let cancelResult = core.nextEvent()
    check cancelResult.isSome
    if cancelResult.isSome:
      check cancelResult.get.kind == CoreEventCallResult
      check cancelResult.get.tag == 32
      check cancelResult.get.timerCanceled

  test "core process calls preserve fields, tags and deferred stream credit":
    let core = newCore()
    defer: core.destroy()

    core.receive(fixtureFrames("handshake", "host")[0])
    discard core.nextEventDeferred()
    core.ready()
    discard core.takeOutput()

    let spec = CoreProcessSpec(
      path: "probe",
      args: @["-n", "example.org"],
      scope: CoreScopeCall,
      scopeId: 7,
      stdoutMode: CoreStdoutBytes,
      timeoutMs: 5000,
      maxLineBytes: 120,
      window: 128,
      maxStdoutBytes: 64,
      maxStderrBytes: 32,
    )
    check core.processStart(spec, 41) == 1
    let startCall = decodeFrame(core.takeOutput()[0])
    check startCall.header == %*{
      "args": @["-n", "example.org"], "id": 1, "maxLineBytes": 120,
      "op": "process.start", "path": "probe", "scope": {"call": 7},
      "stdout": "bytes", "t": "call", "timeoutMs": 5000, "window": 128,
    }

    core.receive(encodeFrame(Frame(header: %*{"id": 1, "pid": 42, "sid": 9, "t": "ok"})))
    let started = core.nextEventDeferred()
    check started.isSome
    if started.isSome:
      check started.get.kind == CoreEventCallResult
      check started.get.tag == 41
      check started.get.pid == 42
      check started.get.sid == 9

    core.receive(encodeFrame(Frame(header: %*{"kind": "text", "sid": 9, "t": "data"}, payload: "hop 1\n")))
    let line = core.nextEventDeferred()
    check line.isSome
    if line.isSome:
      check line.get.kind == CoreEventStreamData
      check line.get.streamKind == CoreStreamProcess
      check line.get.tag == 41
      check line.get.sid == 9
      check line.get.payload == "hop 1\n"
    check core.takeOutput().len == 0

    core.streamConsumed(9)
    let credit = core.takeOutput()
    check credit.len == 1
    if credit.len == 1:
      check decodeFrame(credit[0]).header == %*{"bytes": 70, "sid": 9, "t": "credit"}

    core.receive(encodeFrame(Frame(
      header: %*{"dropped": 2, "exitCode": 0, "reason": "exit", "sid": 9, "t": "close"},
      payload: "stderr tail")))
    let closed = core.nextEventDeferred()
    check closed.isSome
    if closed.isSome:
      check closed.get.kind == CoreEventStreamClosed
      check closed.get.streamKind == CoreStreamProcess
      check closed.get.tag == 41
      check closed.get.payload == "stderr tail"
      check parseJson(closed.get.header) == %*{
        "dropped": 2, "exitCode": 0, "reason": "exit", "sid": 9, "t": "close",
      }

    let captureSpec = CoreProcessSpec(path: "probe", scope: CoreScopePlugin)
    check core.processCapture(captureSpec, 42) == 2
    check decodeFrame(core.takeOutput()[0]).header == %*{
      "args": [], "id": 2, "op": "process.capture", "path": "probe", "scope": "plugin", "t": "call",
    }
    core.receive(encodeFrame(Frame(header: %*{"exitCode": 3, "id": 2, "stdoutBytes": 3, "t": "ok"},
      payload: "outERR")))
    let captured = core.nextEventDeferred()
    check captured.isSome
    if captured.isSome:
      check captured.get.tag == 42
      check captured.get.exitCode == 3
      check captured.get.stdoutBytes == 3
      check captured.get.payload == "outERR"

    check core.processStop(9, -1, 43) == 3
    check decodeFrame(core.takeOutput()[0]).header == %*{"id": 3, "op": "process.stop", "sid": 9, "t": "call"}
    check core.processSignal(9, CoreSignalTerm, 44) == 4
    check decodeFrame(core.takeOutput()[0]).header == %*{
      "id": 4, "name": "TERM", "op": "process.signal", "sid": 9, "t": "call",
    }
