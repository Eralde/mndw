import std/[asyncdispatch, json, options, os, sequtils, strutils, unittest]
import mndw/private/[frame, reassembly, scopes, streams]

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
      return decodeHex(item["hex"].getStr)

suite "backend streams":
  test "credit-flush fixture returns credit as soon as the last unread message is taken":
    let transcript = fixture("credit-flush")
    let recorder = RecordingWriter()
    let stream = newStream(7, recordingWriter(recorder), newScope(), 4_194_304, 16)
    let data = Frame(header: %*{"kind": "text", "sid": 7, "t": "data"}, payload: "0123456789")

    waitFor stream.receiveFrame(data)
    let message = waitFor stream.receive()

    check message.isSome
    check message.get.payload == "0123456789"
    check recorder.frames.mapIt(encodeFrame(it)) == @[fixtureWire(transcript, "guest", "credit")]

  test "a burst taken from the queue is acknowledged with one credit frame":
    let recorder = RecordingWriter()
    let stream = newStream(4, recordingWriter(recorder), newScope(), 4_194_304, 64)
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

  test "each received piece returns its credit before the message is taken":
    let recorder = RecordingWriter()
    let stream = newStream(9, recordingWriter(recorder), newScope(), 64, 16)
    waitFor stream.receiveFrame(Frame(
      header: %*{"kind": "binary", "more": true, "sid": 9, "size": 6, "t": "data"}, payload: "abc"))
    waitFor stream.receiveFrame(Frame(
      header: %*{"more": false, "sid": 9, "t": "data"}, payload: "def"))

    check recorder.frames.len == 2
    check recorder.frames.mapIt(it.header["bytes"].getInt) == @[3, 3]
    check (waitFor stream.receive()).get.payload == "abcdef"

  test "a message that exceeds the reassembly budget closes only its stream":
    let recorder = RecordingWriter()
    let stream = newStream(3, recordingWriter(recorder), newScope(), 8, 16)
    waitFor stream.receiveFrame(Frame(
      header: %*{"kind": "binary", "more": true, "sid": 3, "size": 9, "t": "data"}, payload: "first"))

    check recorder.frames.len == 2
    if recorder.frames.len == 2:
      check recorder.frames[0].header["t"].getStr == "credit"
      check recorder.frames[1].header["t"].getStr == "close"
      check recorder.frames[1].header["code"].getInt == 1013

  test "streams share reassembly budget and release it when a message is taken":
    let recorder = RecordingWriter()
    let budget = newReassemblyBudget(8)
    let first = newStream(30, recordingWriter(recorder), newScope(), sharedBudget = budget)
    let second = newStream(31, recordingWriter(recorder), newScope(), sharedBudget = budget)
    let third = newStream(32, recordingWriter(recorder), newScope(), sharedBudget = budget)
    waitFor first.receiveFrame(Frame(
      header: %*{"kind": "text", "more": true, "sid": 30, "size": 8, "t": "data"},
      payload: "abcd"))
    waitFor first.receiveFrame(Frame(header: %*{"more": false, "sid": 30, "t": "data"},
      payload: "efgh"))
    waitFor second.receiveFrame(Frame(
      header: %*{"kind": "text", "more": true, "sid": 31, "size": 1, "t": "data"},
      payload: ""))

    check second.closed
    check recorder.frames.anyIt(it.header["t"].getStr == "close" and
      it.header["sid"].getInt == 31 and it.header["code"].getInt == 1013)
    check (waitFor first.receive()).get.payload == "abcdefgh"
    waitFor third.receiveFrame(Frame(
      header: %*{"kind": "text", "more": true, "sid": 32, "size": 1, "t": "data"},
      payload: ""))
    waitFor third.receiveFrame(Frame(header: %*{"more": false, "sid": 32, "t": "data"},
      payload: "x"))
    check (waitFor third.receive()).get.payload == "x"

  test "an outbound message may exceed the inbound route limit":
    let recorder = RecordingWriter()
    let stream = newStream(5, recordingWriter(recorder), newScope(), maxMessageBytes = 4)
    waitFor stream.send("12345")

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "data"
      check recorder.frames[0].payload == "12345"

  test "an outbound message above the guest ceiling closes with 1009":
    let recorder = RecordingWriter()
    let stream = newStream(5, recordingWriter(recorder), newScope(), maxMessageBytes = 4)
    waitFor stream.send(repeat('x', MaxWebSocketMessageBytes + 1))

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "close"
      check recorder.frames[0].header["code"].getInt == 1009

  test "fragmented outbound WebSocket message puts kind only on its first piece":
    let recorder = RecordingWriter()
    let payload = repeat('x', MaxPayloadBytes + 1)
    let stream = newStream(8, recordingWriter(recorder), newScope())
    waitFor stream.send(payload)

    check recorder.frames.len == 2
    if recorder.frames.len == 2:
      check recorder.frames[0].header["kind"].getStr == "text"
      check recorder.frames[0].header["more"].getBool
      check recorder.frames[0].header["size"].getInt == payload.len
      check not recorder.frames[1].header.hasKey("kind")
      check recorder.frames[1].header["more"].getBool == false

  test "an empty WebSocket message still sends a data frame":
    let recorder = RecordingWriter()
    let stream = newStream(6, recordingWriter(recorder), newScope())
    waitFor stream.send("")

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "data"
      check recorder.frames[0].payload == ""

  test "a 1 MiB message reassembles under the route budget":
    let recorder = RecordingWriter()
    let stream = newStream(12, recordingWriter(recorder), newScope(), 4_194_304, 65_536)
    let payload = repeat('x', 1_048_576)
    var offset = 0
    while offset < payload.len:
      let finish = min(offset + MaxPayloadBytes, payload.len)
      var header = %*{"sid": 12, "t": "data"}
      if offset == 0:
        header["kind"] = %"binary"
        header["more"] = %true
        header["size"] = %payload.len
      else:
        header["more"] = %(finish < payload.len)
      waitFor stream.receiveFrame(Frame(header: header, payload: payload[offset ..< finish]))
      offset = finish

    let message = waitFor stream.receive()
    check message.isSome
    check message.get.payload == payload
    check recorder.frames.len == payload.len div MaxPayloadBytes

