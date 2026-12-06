import std/[asyncdispatch, json, options, os, sequtils, strutils, unittest]
import mndw/private/[frame, scopes, streams]

type RecordingWriter = ref object
  frames: seq[Frame]

proc recordingWriter(recorder: RecordingWriter): FrameWriter =
  result = proc(frame: Frame): Future[void] {.async.} =
    recorder.frames.add(frame)

proc decodeHex(value: string): string =
  var index = 0
  while index < value.len:
    result.add char(parseHexInt(value[index .. index + 1]))
    index += 2

proc fixture(name: string): JsonNode =
  let directory = getEnv("MNDW_FIXTURE_DIR", "contracts/hostproto/fixtures")
  parseJson(readFile(directory / (name & ".json")))

proc fixtureWire(transcript: JsonNode, direction, tag: string): string =
  for item in transcript["frames"]:
    if item["from"].getStr == direction and item["header"].getStr.contains("\"t\":\"" & tag & "\""):
      if item.hasKey("hex"):
        return decodeHex(item["hex"].getStr)
      let prefix = decodeHex(item["hexPrefix"].getStr)
      let repeated = item["payloadRepeat"]
      let byte = repeated["byte"].getStr
      if byte.len != 1 or repeated["count"].getInt < 0:
        raise newException(ValueError, "invalid repeated fixture payload")
      return prefix & repeat(byte[0], repeated["count"].getInt)

suite "backend streams":
  test "credit-flush fixture returns credit as soon as the last unread message is taken":
    let transcript = fixture("credit-flush")
    let recorder = RecordingWriter()
    let stream = newStream(7, recordingWriter(recorder), newScope(), 16)
    let data = Frame(header: %*{"kind": "text", "sid": 7, "t": "data"}, payload: "0123456789")

    waitFor stream.receiveFrame(data)
    let message = waitFor stream.receive()

    check message.isSome
    check message.get.payload == "0123456789"
    check recorder.frames.mapIt(encodeFrame(it)) == @[fixtureWire(transcript, "guest", "credit")]

  test "a burst taken from the queue is acknowledged with one credit frame":
    let recorder = RecordingWriter()
    let stream = newStream(4, recordingWriter(recorder), newScope(), 64)
    for payload in ["one", "two", "three"]:
      waitFor stream.receiveFrame(Frame(
        header: %*{"kind": "text", "sid": 4, "t": "data"}, payload: payload))

    check (waitFor stream.receive()).get.payload == "one"
    check (waitFor stream.receive()).get.payload == "two"
    check (waitFor stream.receive()).get.payload == "three"

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "credit"
      check recorder.frames[0].header["bytes"].getInt == 11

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
      check recorder.frames[0].header["bytes"].getInt == 6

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
    let stream = newStream(7, recordingWriter(recorder), newScope(), maxMessageBytes = 64 * 1024)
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
      check recorder.frames[0].header["bytes"].getInt == payload.len

