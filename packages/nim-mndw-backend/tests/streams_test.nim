import std/[asyncdispatch, json, options, sequtils, strutils, unittest]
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

suite "backend streams":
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

  test "an outbound message above the guest ceiling closes with 1013":
    let recorder = RecordingWriter()
    let stream = newStream(5, recordingWriter(recorder), newScope(), maxMessageBytes = 4)
    waitFor stream.send(repeat('x', MaxWebSocketMessageBytes + 1))

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "close"
      check recorder.frames[0].header["code"].getInt == 1013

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

