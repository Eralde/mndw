import std/[asyncdispatch, json, options, os, sequtils, strutils, unittest]
import mndw/private/core
import mndw/private/[scopes, streams]
import ./[backend_test_support, wire_test_client]

type RecordingWriter = ref object
  frames: seq[Frame]

proc recordingWriter(recorder: RecordingWriter): FrameWriter =
  result = proc(frame: Frame): Future[void] {.async.} =
    recorder.frames.add(frame)

proc newStream(id: int64, writer: FrameWriter, scope: Scope,
    window = DefaultStreamWindow, defaultKind = "",
    maxMessageBytes = MaxWebSocketMessageBytes,
    sendAction: StreamSendAction = nil, closeAction: StreamCloseAction = nil,
    consumedAction: StreamConsumedAction = nil): Stream =
  let actualSend: StreamSendAction = if sendAction.isNil:
    proc(payload, kind: string): Future[void] {.async.} =
      await writer(Frame(header: %*{"kind": kind, "sid": id, "t": "data"}, payload: payload))
  else:
    sendAction
  let actualClose: StreamCloseAction = if closeAction.isNil:
    proc(code: int, reason: string): Future[void] {.async.} =
      await writer(Frame(header: %*{"code": code, "reason": reason, "sid": id, "t": "close"}))
  else:
    closeAction
  let actualConsumed: StreamConsumedAction = if consumedAction.isNil:
    proc(): Future[void] {.async.} =
      await writer(Frame(header: %*{"sid": id, "t": "credit"}))
  else:
    consumedAction
  streams.newStream(id, scope, window, defaultKind, maxMessageBytes, actualSend, actualClose, actualConsumed)

proc decodeHex(value: string): string =
  var index = 0
  while index < value.len:
    result.add char(parseHexInt(value[index .. index + 1]))
    index += 2

proc fixture(name: string): JsonNode =
  let directory = getEnv("MNDW_FIXTURE_DIR", "contracts/hostproto/fixtures")
  parseJson(readFile(directory / (name & ".json")))

proc fixtureWires(transcript: JsonNode, direction, tag: string): seq[string] =
  for item in transcript["frames"]:
    if item["from"].getStr == direction and item["header"].getStr.contains("\"t\":\"" & tag & "\""):
      if item.hasKey("hex"):
        result.add decodeHex(item["hex"].getStr)
        continue
      let prefix = decodeHex(item["hexPrefix"].getStr)
      let repeated = item["payloadRepeat"]
      let byte = repeated["byte"].getStr
      if byte.len != 1 or repeated["count"].getInt < 0:
        raise newException(ValueError, "invalid repeated fixture payload")
      result.add prefix & repeat(byte[0], repeated["count"].getInt)

proc fixtureWire(transcript: JsonNode, direction, tag: string): string =
  fixtureWires(transcript, direction, tag)[0]

proc hostDataFrames(transcript: JsonNode): seq[Frame] =
  for item in transcript["frames"]:
    if item["from"].getStr != "host":
      continue
    let header = parseJson(item["header"].getStr)
    if header["t"].getStr != "data":
      continue
    let payload = if item.hasKey("payloadHex"): decodeHex(item["payloadHex"].getStr) else: item["payload"].getStr
    result.add Frame(header: header, payload: payload)

suite "backend streams":
  test "credit-per-message fixture returns one credit for each message the author takes":
    let transcript = fixture("credit-per-message")
    let recorder = RecordingWriter()
    let sid = hostDataFrames(transcript)[0].header["sid"].getBiggestInt
    let stream = newStream(sid, recordingWriter(recorder), newScope(), 100)
    let first = Frame(header: %*{"kind": "text", "sid": sid, "t": "data"}, payload: "0123456789")
    let second = Frame(header: %*{"kind": "text", "sid": sid, "t": "data"}, payload: "abcdefghijkl")

    # The host sent both before any credit: the remainder of the 100-byte window went below zero.
    waitFor stream.receiveFrame(first)
    waitFor stream.receiveFrame(second)
    check recorder.frames.len == 0

    let expected = fixtureWires(transcript, "guest", "credit")
    check expected.len == 2

    check (waitFor stream.receive()).get.payload == "0123456789"
    check recorder.frames.len == expected.len - 1
    check recorder.frames.mapIt(it.header["t"].getStr) == @["credit"]

    check (waitFor stream.receive()).get.payload == "abcdefghijkl"
    check recorder.frames.len == expected.len
    check recorder.frames.mapIt(it.header["t"].getStr) == @["credit", "credit"]

  test "websocket-credits fixture invokes one credit action for every message, including empty ones":
    let transcript = fixture("websocket-credits")
    let recorder = RecordingWriter()
    let frames = hostDataFrames(transcript)
    check frames.len == 3
    let stream = newStream(frames[0].header["sid"].getBiggestInt, recordingWriter(recorder), newScope(), 100)

    for frame in frames:
      waitFor stream.receiveFrame(frame)

    check recorder.frames.len == 0
    for frame in frames:
      check (waitFor stream.receive()).get.payload == frame.payload

    let expected = fixtureWires(transcript, "guest", "credit")
    check expected.len == 3
    check recorder.frames.len == expected.len
    check recorder.frames.mapIt(it.header["t"].getStr) == @["credit", "credit", "credit"]

  test "process-stream fixture invokes one credit action for every line, including empty ones":
    let transcript = fixture("process-stream")
    let recorder = RecordingWriter()
    let frames = hostDataFrames(transcript)
    check frames.len == 3
    let stream = newStream(frames[0].header["sid"].getBiggestInt, recordingWriter(recorder), newScope(), 65_536,
      "lines")

    for frame in frames:
      waitFor stream.receiveFrame(frame)

    for frame in frames:
      check (waitFor stream.receive()).get.payload == frame.payload

    let expected = fixtureWires(transcript, "guest", "credit")
    check expected.len == 3
    check recorder.frames.len == expected.len
    check recorder.frames.mapIt(it.header["t"].getStr) == @["credit", "credit", "credit"]

  test "a burst read before the author takes it costs one credit per message":
    let recorder = RecordingWriter()
    let stream = newStream(4, recordingWriter(recorder), newScope(), 64)
    for payload in ["one", "two", "three"]:
      waitFor stream.receiveFrame(Frame(
        header: %*{"kind": "text", "sid": 4, "t": "data"}, payload: payload))

    check recorder.frames.len == 0
    check (waitFor stream.receive()).get.payload == "one"
    check recorder.frames.len == 1
    check (waitFor stream.receive()).get.payload == "two"
    check recorder.frames.len == 2
    check (waitFor stream.receive()).get.payload == "three"
    check recorder.frames.len == 3

    check recorder.frames.mapIt(it.header["t"].getStr) == @["credit", "credit", "credit"]

  test "close preserves queued messages":
    let recorder = RecordingWriter()
    let stream = newStream(10, recordingWriter(recorder), newScope())
    for payload in ["one", "two", "three"]:
      waitFor stream.receiveFrame(Frame(
        header: %*{"kind": "text", "sid": 10, "t": "data"}, payload: payload))
    waitFor stream.receiveFrame(Frame(header: %*{"reason": "exit", "sid": 10, "t": "close"}))

    check (waitFor stream.receive()).get.payload == "one"
    check (waitFor stream.receive()).get.payload == "two"
    check (waitFor stream.receive()).get.payload == "three"
    check (waitFor stream.receive()).isNone

  test "core-backed streams delegate send, consume and close actions":
    var sent: seq[StreamMessage]
    var consumed = 0
    var closed: tuple[code: int, reason: string]
    let sendAction: StreamSendAction = proc(payload, kind: string): Future[void] {.async.} =
      sent.add(StreamMessage(kind: kind, payload: payload))
    let consumeAction: StreamConsumedAction = proc(): Future[void] {.async.} =
      inc consumed
    let closeAction: StreamCloseAction = proc(code: int, reason: string): Future[void] {.async.} =
      closed = (code, reason)
    let stream = newStream(31, nil, newScope(), sendAction = sendAction, closeAction = closeAction,
      consumedAction = consumeAction)

    waitFor stream.receiveFrame(Frame(header: %*{"kind": "text", "sid": 31, "t": "data"}, payload: "in"))
    check consumed == 0
    check (waitFor stream.receive()).get.payload == "in"
    check consumed == 1
    waitFor stream.send("out", "binary")
    check sent == @[StreamMessage(kind: "binary", payload: "out")]
    waitFor stream.close(1000, "done")
    check closed == (1000, "done")

  test "one received message returns its credit when taken":
    let recorder = RecordingWriter()
    let stream = newStream(9, recordingWriter(recorder), newScope(), 16)
    waitFor stream.receiveFrame(Frame(
      header: %*{"kind": "binary", "sid": 9, "t": "data"}, payload: "abcdef"))

    check recorder.frames.len == 0
    check (waitFor stream.receive()).get.payload == "abcdef"
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "credit"

  test "a dropped process message returns credit after older queued data":
    let recorder = RecordingWriter()
    var consumed = 0
    let consumedAction: StreamConsumedAction = proc(): Future[void] {.async.} =
      inc consumed
    let stream = newStream(32, recordingWriter(recorder), newScope(), defaultKind = "stdout", maxMessageBytes = 4,
      consumedAction = consumedAction)
    waitFor stream.receiveFrame(Frame(header: %*{"sid": 32, "t": "data"}, payload: "keep"))
    waitFor stream.receiveData(CoreDataOutput, "12345")

    check recorder.frames.len == 0
    check consumed == 0
    check (waitFor stream.receive()).get.payload == "keep"
    check consumed == 2
    check recorder.frames.len == 0

  test "process stream credit action runs only when each line is consumed":
    var consumed = 0
    let consumedAction: StreamConsumedAction = proc(): Future[void] {.async.} =
      inc consumed
    let stream = newStream(33, recordingWriter(RecordingWriter()), newScope(), defaultKind = "stdout",
      consumedAction = consumedAction)
    waitFor stream.receiveFrame(Frame(header: %*{"sid": 33, "t": "data"}, payload: "one"))
    waitFor stream.receiveFrame(Frame(header: %*{"sid": 33, "t": "data"}, payload: "two"))

    check consumed == 0
    check (waitFor stream.receive()).get.payload == "one"
    check consumed == 1
    check (waitFor stream.receive()).get.payload == "two"
    check consumed == 2

  test "closed streams preserve queued data without requesting credit":
    var creditCalls = 0
    let consumedAction: StreamConsumedAction = proc(): Future[void] {.async.} =
      inc creditCalls
      raise newException(ValueError, "credit ran after stream close")
    let stream = newStream(34, recordingWriter(RecordingWriter()), newScope(), consumedAction = consumedAction)
    waitFor stream.receiveFrame(Frame(header: %*{"kind": "text", "sid": 34, "t": "data"}, payload: "last line"))
    waitFor stream.receiveFrame(Frame(header: %*{"reason": "exit", "sid": 34, "t": "close"}))

    var message = none(StreamMessage)
    var actionError = ""
    try:
      message = waitFor stream.receive()
    except ValueError as error:
      actionError = error.msg
    check actionError.len == 0
    check message.isSome
    if message.isSome:
      check message.get.payload == "last line"
    check creditCalls == 0

  test "the SDK keeps no memory budget: a whole message is queued and never refused":
    let recorder = RecordingWriter()
    let stream = newStream(3, recordingWriter(recorder), newScope(), 16)
    waitFor stream.receiveFrame(Frame(
      header: %*{"kind": "binary", "sid": 3, "t": "data"}, payload: "123456789"))

    check not stream.closed
    check recorder.frames.len == 0
    check (waitFor stream.receive()).get.payload == "123456789"

  test "several streams queue messages side by side without any refusal":
    let recorder = RecordingWriter()
    let first = newStream(30, recordingWriter(recorder), newScope())
    let second = newStream(31, recordingWriter(recorder), newScope())
    waitFor first.receiveFrame(Frame(
      header: %*{"kind": "text", "sid": 30, "t": "data"}, payload: "abcdefgh"))
    waitFor second.receiveFrame(Frame(
      header: %*{"kind": "text", "sid": 31, "t": "data"}, payload: "x"))

    check not first.closed
    check not second.closed
    check not recorder.frames.anyIt(it.header["t"].getStr == "close")
    check (waitFor first.receive()).get.payload == "abcdefgh"
    check (waitFor second.receive()).get.payload == "x"

  test "an outbound message may exceed the inbound route limit":
    let recorder = RecordingWriter()
    let transcript = fixture("websocket-route-direction")
    let wire = fixtureWire(transcript, "guest", "data")
    let outgoing = decodeFrame(wire)
    let stream = newStream(outgoing.header["sid"].getBiggestInt, recordingWriter(recorder), newScope(),
      maxMessageBytes = 64 * 1024)
    waitFor stream.send(outgoing.payload, outgoing.header["kind"].getStr)

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "data"
      check recorder.frames[0].payload.len == 200 * 1024
      check encodeFrame(recorder.frames[0]) == wire

  test "an outbound message above the guest ceiling closes with 1013":
    let recorder = RecordingWriter()
    let stream = newStream(5, recordingWriter(recorder), newScope(), maxMessageBytes = 4)
    waitFor stream.send(repeat('x', MaxWebSocketMessageBytes + 1))

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "close"
      check recorder.frames[0].header["code"].getInt == 1013

  test "a one MiB outbound WebSocket message is sent in one frame":
    let recorder = RecordingWriter()
    let payload = repeat('x', 1_048_576)
    let stream = newStream(8, recordingWriter(recorder), newScope())
    waitFor stream.send(payload, "binary")

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "data"
      check recorder.frames[0].header["kind"].getStr == "binary"
      check recorder.frames[0].payload == payload
      check not recorder.frames[0].header.hasKey("more")
      check not recorder.frames[0].header.hasKey("size")

  test "an empty WebSocket message still sends a data frame":
    let recorder = RecordingWriter()
    let stream = newStream(6, recordingWriter(recorder), newScope())
    waitFor stream.send("")

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "data"
      check recorder.frames[0].payload == ""

  test "taking an empty received message still returns one credit":
    let recorder = RecordingWriter()
    let stream = newStream(13, recordingWriter(recorder), newScope())
    waitFor stream.receiveFrame(Frame(
      header: %*{"kind": "text", "sid": 13, "t": "data"}, payload: ""))

    check recorder.frames.len == 0
    check (waitFor stream.receive()).get.payload == ""
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "credit"

  test "an empty message delivered to a waiting reader still returns one credit":
    let recorder = RecordingWriter()
    let stream = newStream(14, recordingWriter(recorder), newScope())
    let waiting = stream.receive()
    waitFor stream.receiveFrame(Frame(
      header: %*{"kind": "text", "sid": 14, "t": "data"}, payload: ""))

    check (waitFor waiting).get.payload == ""
    check recorder.frames.mapIt(it.header["t"].getStr) == @["credit"]

  test "a message refused for the route limit closes without credit":
    let recorder = RecordingWriter()
    let stream = newStream(15, recordingWriter(recorder), newScope(), maxMessageBytes = 4)
    waitFor stream.receiveFrame(Frame(
      header: %*{"kind": "text", "sid": 15, "t": "data"}, payload: "too long"))

    check stream.closed
    check recorder.frames.len == 1
    check recorder.frames[0].header["t"].getStr == "close"
    check recorder.frames[0].header["code"].getInt == 1009

  test "a 1 MiB received message is delivered whole":
    let recorder = RecordingWriter()
    let stream = newStream(12, recordingWriter(recorder), newScope())
    let payload = repeat('x', 1_048_576)
    waitFor stream.receiveFrame(Frame(
      header: %*{"kind": "binary", "sid": 12, "t": "data"}, payload: payload))

    let message = waitFor stream.receive()
    check message.isSome
    check message.get.payload == payload
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "credit"

