import std/[asyncdispatch, json, options, os, sequtils, strutils, unittest]
import mndw/backend
import mndw/private/frame

const TestTimeoutMs = 50

type RecordingWriter = ref object
  frames: seq[Frame]

type WriterProbe = ref object
  frames: seq[Frame]
  started: Future[void]
  release: Future[void]
  completed: Future[void]
  blockNext: bool

proc queuedReader(frames: seq[Frame]): FrameReader =
  var index = 0
  result = proc(): Future[Option[Frame]] {.async.} =
    if index >= frames.len:
      return none(Frame)
    let frame = frames[index]
    index += 1
    return some(frame)

proc recordingWriter(recorder: RecordingWriter): FrameWriter =
  result = proc(frame: Frame): Future[void] {.async.} =
    recorder.frames.add(frame)

proc probingWriter(probe: WriterProbe): FrameWriter =
  result = proc(frame: Frame): Future[void] {.async.} =
    probe.frames.add(frame)
    if probe.blockNext:
      probe.blockNext = false
      probe.started.complete()
      await probe.release
      probe.completed.complete()

proc frameTag(frame: Frame): string =
  result = frame.header["t"].getStr
  if frame.header.hasKey("sid"):
    result.add ":" & $frame.header["sid"].getBiggestInt

proc decodeHex(value: string): string =
  var index = 0
  while index < value.len:
    result.add char(parseHexInt(value[index .. index + 1]))
    index += 2

proc fixtureFrames(name, direction: string): seq[Frame] =
  let fixtureDir = getEnv("MNDW_FIXTURE_DIR", "contracts/hostproto/fixtures")
  let transcript = parseJson(readFile(fixtureDir / (name & ".json")))
  for item in transcript["frames"]:
    if item["from"].getStr == direction:
      result.add decodeFrame(decodeHex(item["hex"].getStr))

proc fixtureWires(name, direction: string): seq[string] =
  let fixtureDir = getEnv("MNDW_FIXTURE_DIR", "contracts/hostproto/fixtures")
  let transcript = parseJson(readFile(fixtureDir / (name & ".json")))
  for item in transcript["frames"]:
    if item["from"].getStr == direction:
      result.add decodeHex(item["hex"].getStr)

proc checkGuestFixtures(recorder: RecordingWriter, name: string) =
  let expected = fixtureWires(name, "guest")
  check recorder.frames.mapIt(encodeFrame(it)) == expected

proc hello(proto: int): Frame =
  Frame(header: %*{"t": "hello", "proto": proto})

suite "host protocol calls":
  test "handshake rejects an unsupported protocol version":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[hello(2)]), recordingWriter(recorder))

    expect ProtocolError:
      waitFor backend.handshake()

    check recorder.frames.len == 0

  test "handshake retains host information behind a read-only accessor":
    let handshake = Frame(header: %*{
      "args": @["--test", "one"],
      "clock": "local",
      "limits": {"calls": 16, "frame": 65_536, "reassembly": 4_194_304},
      "plugin": {"dataDir": "/data", "dir": "/plugins/test", "id": "test"},
      "proto": 1,
      "t": "hello",
    })
    let backend = newBackend(queuedReader(@[handshake]), recordingWriter(RecordingWriter()))
    waitFor backend.handshake()

    when compiles(backend.hostInfo()):
      let info = backend.hostInfo()
      check info["clock"].getStr == "local"
      check info["plugin"]["dataDir"].getStr == "/data"
      check info["args"][1].getStr == "one"
      info["plugin"]["dataDir"] = %"/changed"
      check backend.hostInfo()["plugin"]["dataDir"].getStr == "/data"
    else:
      check false

  test "reader rejects an unknown message type":
    let recorder = RecordingWriter()
    let unknown = Frame(header: %*{"t": "trace.debug"})
    let backend = newBackend(queuedReader(@[hello(1), unknown]), recordingWriter(recorder))
    waitFor backend.handshake()

    expect ProtocolError:
      waitFor backend.readLoop()

  test "end of file completes pending calls with closed":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[hello(1)]), recordingWriter(recorder))
    waitFor backend.handshake()
    let pending = backend.call("ping", newJObject())
    waitFor backend.readLoop()

    var closed = false
    try:
      discard waitFor pending
    except HostError as error:
      closed = error.code == "closed"
    check closed

  test "writer prioritizes control and preserves stream order":
    let probe = WriterProbe(
      started: newFuture[void]("writer started"),
      release: newFuture[void]("writer release"),
      completed: newFuture[void]("writer completed"),
      blockNext: true,
    )
    let backend = newBackend(queuedReader(@[]), probingWriter(probe))
    let first = backend.send(Frame(header: %*{"sid": 1, "t": "data"}, payload: "a"))
    waitFor probe.started

    let queued = @[
      backend.send(Frame(header: %*{"sid": 1, "t": "data"}, payload: "b")),
      backend.send(Frame(header: %*{"sid": 2, "t": "data"}, payload: "c")),
      backend.send(Frame(header: %*{"id": 9, "t": "cancel"})),
      backend.send(Frame(header: %*{"sid": 1, "t": "data"}, payload: "d")),
    ]
    probe.release.complete()
    waitFor first
    for pending in queued:
      waitFor pending

    check probe.frames.mapIt(frameTag(it)) == @[
      "data:1", "cancel", "data:1", "data:2", "data:1",
    ]

  test "HTTP calls reach their route and return the handler response":
    let recorder = RecordingWriter()
    let request = Frame(header: %*{
      "headers": {"x-request": ["test"]},
      "id": 5,
      "method": "GET",
      "op": "http.request",
      "query": "mode=full",
      "route": "state",
      "t": "call",
    }, payload: "request body")
    let backend = newBackend(queuedReader(@[hello(1), request]), recordingWriter(recorder))
    backend.http("state", proc(request: Request): Future[Response] {.async.} =
      check request.method == "GET"
      check request.query == "mode=full"
      check request.headers["x-request"][0].getStr == "test"
      check request.body == "request body"
      return Response(
        status: 201,
        headers: %*{"content-type": ["application/json"]},
        body: "{\"ok\":true}",
      )
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()

    check recorder.frames.len == 2
    let response = recorder.frames[1]
    check response.header["t"].getStr == "ok"
    check response.header["id"].getInt == 5
    check response.header["status"].getInt == 201
    check response.header["headers"]["content-type"][0].getStr == "application/json"
    check response.payload == "{\"ok\":true}"

  test "HTTP handler can await a host call while the reader receives its answer":
    let recorder = RecordingWriter()
    let request = Frame(header: %*{
      "id": 7,
      "method": "GET",
      "op": "http.request",
      "query": "",
      "route": "state",
      "t": "call",
    })
    let answer = Frame(header: %*{"id": 1, "t": "ok"}, payload: "value")
    var backend: Backend
    backend = newBackend(queuedReader(@[hello(1), request, answer]), recordingWriter(recorder))
    backend.http("state", proc(request: Request): Future[Response] {.async.} =
      let response = await backend.call("storage.get", %*{"key": "probe"})
      return Response(status: 200, headers: newJObject(), body: response.payload)
    )
    waitFor backend.handshake()
    let read = backend.readLoop()

    check waitFor withTimeout(read, TestTimeoutMs)
    check recorder.frames.len == 3
    if recorder.frames.len >= 3:
      check recorder.frames[1].header["op"].getStr == "storage.get"
      check recorder.frames[2].header["status"].getInt == 200
      check recorder.frames[2].payload == "value"

  test "ping is answered while an HTTP handler is waiting":
    let recorder = RecordingWriter()
    let release = newFuture[void]("release HTTP handler")
    let handlerFinished = newFuture[void]("HTTP handler finished")
    let request = Frame(header: %*{
      "id": 5,
      "method": "GET",
      "op": "http.request",
      "query": "",
      "route": "slow",
      "t": "call",
    })
    let ping = Frame(header: %*{"id": 6, "op": "ping", "t": "call"})
    let backend = newBackend(queuedReader(@[hello(1), request, ping]), recordingWriter(recorder))
    backend.http("slow", proc(request: Request): Future[Response] {.async.} =
      await release
      handlerFinished.complete()
      return Response(status: 200, headers: newJObject())
    )
    waitFor backend.handshake()
    let read = backend.readLoop()

    check waitFor withTimeout(read, TestTimeoutMs)
    check recorder.frames.anyIt(it.header.hasKey("id") and it.header["id"].getInt == 6 and
      it.header["t"].getStr == "ok")
    release.complete()
    waitFor handlerFinished

  test "outgoing call and response payloads are split into bounded pieces":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[]), recordingWriter(recorder))
    let largePayload = repeat('x', 70_000)
    waitFor backend.send(Frame(header: %*{"id": 4, "op": "storage.put", "t": "call"}, payload: largePayload))
    check recorder.frames.len == 2
    if recorder.frames.len == 2:
      check recorder.frames[0].header["more"].getBool
      check recorder.frames[0].header["size"].getInt == largePayload.len
      check recorder.frames[0].payload.len == MaxPayloadBytes
      check recorder.frames[1].header["more"].getBool == false
      check recorder.frames[0].payload & recorder.frames[1].payload == largePayload

    recorder.frames.setLen(0)
    waitFor backend.send(Frame(header: %*{"id": 9, "status": 200, "t": "ok"}, payload: largePayload))
    check recorder.frames.len == 2
    if recorder.frames.len == 2:
      check recorder.frames[0].header["more"].getBool
      check recorder.frames[0].header["size"].getInt == largePayload.len
      check recorder.frames[0].payload.len == MaxPayloadBytes
      check recorder.frames[1].header["more"].getBool == false
      check recorder.frames[1].payload.len == largePayload.len - MaxPayloadBytes
      check recorder.frames[0].payload & recorder.frames[1].payload == largePayload

  test "HTTP response over 64 KiB leaves as two frames":
    let recorder = RecordingWriter()
    let responseWritten = newFuture[void]("HTTP response pieces written")
    let request = Frame(header: %*{
      "id": 5,
      "method": "GET",
      "op": "http.request",
      "query": "",
      "route": "large",
      "t": "call",
    })
    let backend = newBackend(queuedReader(@[request]), proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if recorder.frames.len == 2:
        responseWritten.complete()
    )
    let largeBody = repeat('x', 70_000)
    backend.http("large", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 200, headers: newJObject(), body: largeBody)
    )
    waitFor backend.readLoop()
    waitFor responseWritten

    check recorder.frames.len == 2
    check recorder.frames[0].header["more"].getBool
    check recorder.frames[0].header["size"].getInt == largeBody.len
    check recorder.frames[0].payload.len == MaxPayloadBytes
    check recorder.frames[1].header["more"].getBool == false
    check recorder.frames[0].payload & recorder.frames[1].payload == largeBody

  test "call API accepts an optional raw payload":
    let recorder = RecordingWriter()
    let requestBody = repeat('r', 70_000)
    let backend = newBackend(queuedReader(@[
      Frame(header: %*{"id": 1, "more": true, "size": 6, "t": "ok"}, payload: "res"),
      Frame(header: %*{"id": 1, "more": false, "t": "ok"}, payload: "ult"),
    ]), recordingWriter(recorder))

    when compiles(backend.call("storage.put", newJObject(), requestBody)):
      let pending = backend.call("storage.put", newJObject(), requestBody)
      check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
      check (waitFor pending).payload == "result"
      check recorder.frames.len == 2
      if recorder.frames.len == 2:
        check recorder.frames[0].header["more"].getBool
        check recorder.frames[0].header["size"].getInt == requestBody.len
        check recorder.frames[0].payload & recorder.frames[1].payload == requestBody
    else:
      check false

  test "incoming call pieces reach the handler as one payload":
    let recorder = RecordingWriter()
    let frames = fixtureFrames("call-pieces", "guest")
    let backend = newBackend(queuedReader(@[hello(1)] & frames), recordingWriter(recorder))
    let received = newFuture[Frame]("reassembled call")
    waitFor backend.handshake()

    let read = backend.readLoop(proc(frame: Frame): Future[void] {.async.} =
      received.complete(frame)
    )
    var readSucceeded = true
    try:
      readSucceeded = waitFor withTimeout(read, TestTimeoutMs)
    except ProtocolError:
      readSucceeded = false
    check readSucceeded
    check received.finished
    check received.read.payload == "request-body"
    check received.read.header["op"].getStr == "storage.put"

  test "incoming response pieces complete a pending call with their joined payload":
    let recorder = RecordingWriter()
    var answerFrames = fixtureFrames("call-pieces", "host")
    for frame in answerFrames.mitems:
      frame.header["id"] = %1
    let backend = newBackend(queuedReader(answerFrames), recordingWriter(recorder))
    let pending = backend.call("storage.get", newJObject())
    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    let answer = waitFor pending
    check answer.payload == "stored-document"

  test "malformed piece sequences are protocol errors":
    let malformedSequences = @[
      ("last piece is short", @[
        Frame(header: %*{"id": 4, "more": true, "op": "storage.put", "size": 12, "t": "call"},
          payload: "12345678"),
        Frame(header: %*{"id": 4, "more": false, "t": "call"}, payload: "90"),
      ]),
      ("pieces pass the announced size", @[
        Frame(header: %*{"id": 4, "more": true, "op": "storage.put", "size": 8, "t": "call"},
          payload: "12345678"),
        Frame(header: %*{"id": 4, "more": false, "t": "call"}, payload: "9"),
      ]),
      ("final piece has no open message", @[
        Frame(header: %*{"id": 4, "more": false, "op": "storage.put", "t": "call"}, payload: "body"),
      ]),
      ("first piece has no size", @[
        Frame(header: %*{"id": 4, "more": true, "op": "storage.put", "t": "call"}, payload: "first"),
      ]),
      ("first piece exceeds its size", @[
        Frame(header: %*{"id": 4, "more": true, "op": "storage.put", "size": 1, "t": "call"},
          payload: "12"),
      ]),
    ]
    for malformed in malformedSequences:
      checkpoint malformed[0]
      let pieces = malformed[1]
      let backend = newBackend(queuedReader(@[hello(1)] & pieces),
        recordingWriter(RecordingWriter()))
      waitFor backend.handshake()

      expect ProtocolError:
        waitFor backend.readLoop()

  test "err frames cannot be split or received with more":
    let oversizedError = Frame(
      header: %*{"code": "internal", "id": 9, "t": "err"},
      payload: repeat('x', MaxPayloadBytes + 1),
    )
    let backend = newBackend(queuedReader(@[]), recordingWriter(RecordingWriter()))
    var pending: Future[void]
    var raisedAtCall = false
    try:
      pending = backend.send(oversizedError)
    except FrameError:
      raisedAtCall = true
    check not raisedAtCall

    var sendFailed = false
    if not pending.isNil:
      try:
        waitFor pending
      except FrameError:
        sendFailed = true
    check sendFailed

    let pieceError = Frame(header: %*{
      "code": "internal",
      "id": 1,
      "more": true,
      "size": 2,
      "t": "err",
    }, payload: "a")
    let receivingBackend = newBackend(queuedReader(@[pieceError]),
      recordingWriter(RecordingWriter()))
    expect ProtocolError:
      waitFor receivingBackend.readLoop()

  test "send reports encoding failures through its future":
    let backend = newBackend(queuedReader(@[]), recordingWriter(RecordingWriter()))
    let largeHeaders = newJObject()
    largeHeaders["x-large"] = %repeat('x', 17 * 1024)
    var pending: Future[void]
    var raisedAtCall = false
    try:
      pending = backend.send(Frame(header: largeHeaders))
    except FrameError:
      raisedAtCall = true
    check not raisedAtCall

    var sendFailed = false
    if not pending.isNil:
      try:
        waitFor pending
      except FrameError:
        sendFailed = true
    check sendFailed

  test "reader continues after queueing an over-limit call error":
    let probe = WriterProbe(
      started: newFuture[void]("writer started"),
      release: newFuture[void]("writer release"),
      completed: newFuture[void]("writer completed"),
    )
    let limitedHello = Frame(header: %*{"limits": {"reassembly": 8}, "proto": 1, "t": "hello"})
    let oversizedCall = Frame(header: %*{
      "id": 4,
      "more": true,
      "op": "storage.put",
      "size": 9,
      "t": "call",
    }, payload: "first")
    let followingCall = Frame(header: %*{"id": 5, "op": "test.work", "t": "call"})
    let backend = newBackend(queuedReader(@[limitedHello, oversizedCall, followingCall]), probingWriter(probe))
    waitFor backend.handshake()
    probe.blockNext = true

    let handlerRan = newFuture[void]("reader reached following call")
    let read = backend.readLoop(proc(frame: Frame): Future[void] {.async.} =
      handlerRan.complete()
    )
    waitFor probe.started
    let continued = waitFor withTimeout(handlerRan, TestTimeoutMs)
    probe.release.complete()
    check continued
    check waitFor withTimeout(read, TestTimeoutMs)
    check waitFor withTimeout(probe.completed, TestTimeoutMs)

  test "failed busy reply does not bypass read loop cleanup":
    let allowNextFrame = newFuture[void]("allow over-limit call")
    let limitedHello = Frame(header: %*{"limits": {"reassembly": 8}, "proto": 1, "t": "hello"})
    let ping = Frame(header: %*{"id": 1, "op": "ping", "t": "call"})
    let oversizedCall = Frame(header: %*{
      "id": 2,
      "more": true,
      "op": "storage.put",
      "size": 9,
      "t": "call",
    }, payload: "first")
    let frames = @[limitedHello, ping, oversizedCall]
    var frameIndex = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      if frameIndex == 2:
        await allowNextFrame
      if frameIndex >= frames.len:
        return none(Frame)
      let frame = frames[frameIndex]
      frameIndex += 1
      return some(frame)

    let secondWriteStarted = newFuture[void]("second write started")
    var writeCount = 0
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      inc writeCount
      if writeCount == 2:
        secondWriteStarted.complete()
        raise newException(IOError, "socket gone")

    let backend = newBackend(reader, writer)
    waitFor backend.handshake()
    let read = backend.readLoop()
    waitFor secondWriteStarted

    var writeFailed = false
    try:
      waitFor backend.send(Frame(header: %*{"id": 99, "t": "cancel"}))
    except IOError:
      writeFailed = true
    check writeFailed

    allowNextFrame.complete()
    var readSucceeded = true
    try:
      waitFor read
    except CatchableError:
      readSucceeded = false
    check readSucceeded

    var closed = false
    try:
      discard waitFor backend.call("after-close", newJObject())
    except HostError as error:
      closed = error.code == "closed"
    except CatchableError:
      discard
    check closed

  test "response larger than the negotiated reassembly limit fails with busy and discards tail":
    let recorder = RecordingWriter()
    let pendingResponse = Frame(header: %*{"id": 1, "more": true, "size": 9, "t": "ok"}, payload: "first")
    let tail = Frame(header: %*{"id": 1, "more": false, "t": "ok"}, payload: "last")
    # This synthetic hello retains the small limit through the handshake accessor.
    let limitedHello = Frame(header: %*{"limits": {"reassembly": 8}, "proto": 1, "t": "hello"})
    let limitedBackend = newBackend(queuedReader(@[limitedHello, pendingResponse, tail]), recordingWriter(recorder))
    waitFor limitedBackend.handshake()
    let pending = limitedBackend.call("storage.get", newJObject())
    check waitFor withTimeout(limitedBackend.readLoop(), TestTimeoutMs)

    var busy = false
    try:
      discard waitFor pending
    except HostError as error:
      busy = error.code == "busy"
    check busy

  test "oversized incoming call is rejected with busy and its remaining pieces are discarded":
    let recorder = RecordingWriter()
    let limitedHello = Frame(header: %*{"limits": {"reassembly": 8}, "proto": 1, "t": "hello"})
    let first = Frame(header: %*{
      "id": 4,
      "more": true,
      "op": "storage.put",
      "size": 9,
      "t": "call",
    }, payload: "first")
    let tail = Frame(header: %*{"id": 4, "more": false, "t": "call"}, payload: "last")
    let backend = newBackend(queuedReader(@[limitedHello, first, tail]), recordingWriter(recorder))
    waitFor backend.handshake()
    var readSucceeded = true
    try:
      waitFor backend.readLoop()
    except ProtocolError:
      readSucceeded = false
    check readSucceeded
    check recorder.frames.anyIt(it.header.hasKey("code") and it.header["code"].getStr == "busy")

  test "late control frames are ignored and shutdown closes pending calls":
    let recorder = RecordingWriter()
    let controlFrames = @[
      Frame(header: %*{"id": 6, "t": "cancel"}),
      Frame(header: %*{"bytes": 12, "sid": 2, "t": "credit"}),
      Frame(header: %*{"deadlineMs": 5, "t": "shutdown"}),
    ]
    let backend = newBackend(queuedReader(@[hello(1)] & controlFrames), recordingWriter(recorder))
    waitFor backend.handshake()
    let pending = backend.call("storage.get", newJObject())
    var readSucceeded = true
    try:
      waitFor backend.readLoop()
    except ProtocolError:
      readSucceeded = false
    check readSucceeded

    var finished = false
    var closed = false
    try:
      finished = waitFor withTimeout(pending, TestTimeoutMs)
      if finished:
        discard waitFor pending
    except HostError as error:
      finished = true
      closed = error.code == "closed"
    check finished
    check closed

  test "hello after the handshake remains a protocol error":
    let backend = newBackend(queuedReader(@[hello(1), hello(1)]), recordingWriter(RecordingWriter()))
    waitFor backend.handshake()
    expect ProtocolError:
      waitFor backend.readLoop()

  test "calls after end of file fail immediately with closed":
    let backend = newBackend(queuedReader(@[]), recordingWriter(RecordingWriter()))
    waitFor backend.readLoop()
    let pending = backend.call("storage.get", newJObject())
    let finished = pending.finished
    check finished

    var closed = false
    if finished:
      try:
        discard waitFor pending
      except HostError as error:
        closed = error.code == "closed"
    check closed

    let erroredBackend = newBackend(queuedReader(@[Frame(header: %*{"t": "unknown"})]),
      recordingWriter(RecordingWriter()))
    try:
      waitFor erroredBackend.readLoop()
    except ProtocolError:
      discard
    let afterError = erroredBackend.call("storage.get", newJObject())
    let erroredCallFinished = afterError.finished
    check erroredCallFinished
    var erroredClosed = false
    if erroredCallFinished:
      try:
        discard waitFor afterError
      except HostError as error:
        erroredClosed = error.code == "closed"
    check erroredClosed

  test "malformed error responses fail their pending call before the loop closes":
    let malformedError = Frame(header: %*{"id": 1, "t": "err"})
    let backend = newBackend(queuedReader(@[malformedError]), recordingWriter(RecordingWriter()))
    let pending = backend.call("storage.get", newJObject())
    var protocolError = false
    try:
      waitFor backend.readLoop()
    except ProtocolError:
      protocolError = true
    check protocolError

    var finished = false
    var internalError = false
    try:
      finished = waitFor withTimeout(pending, TestTimeoutMs)
      if finished:
        discard waitFor pending
    except HostError as error:
      finished = true
      internalError = error.code == "internal"
    check finished
    check internalError

  test "outbound fixture frames match the shared handshake, ping, HTTP, and piece transcripts":
    let handshakeRecorder = RecordingWriter()
    let handshakeBackend = newBackend(queuedReader(fixtureFrames("handshake", "host")),
      recordingWriter(handshakeRecorder))
    waitFor handshakeBackend.handshake()
    waitFor handshakeBackend.readLoop()
    checkGuestFixtures(handshakeRecorder, "handshake")

    let pingRecorder = RecordingWriter()
    let pingBackend = newBackend(queuedReader(fixtureFrames("ping", "host")), recordingWriter(pingRecorder))
    waitFor pingBackend.readLoop()
    checkGuestFixtures(pingRecorder, "ping")

    let httpRecorder = RecordingWriter()
    let httpBackend = newBackend(queuedReader(fixtureFrames("http-call", "host")), recordingWriter(httpRecorder))
    httpBackend.http("state", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 200, headers: %*{"content-type": @["application/json"]},
        body: "{\"activeRuns\":0}")
    )
    waitFor httpBackend.readLoop()
    checkGuestFixtures(httpRecorder, "http-call")

    let pieceRecorder = RecordingWriter()
    let pieceFrames = fixtureFrames("call-pieces", "guest")
    let pieceBackend = newBackend(
      queuedReader(fixtureFrames("call-pieces", "host")),
      recordingWriter(pieceRecorder),
    )
    for frame in pieceFrames:
      waitFor pieceBackend.send(frame)
    waitFor pieceBackend.readLoop()
    checkGuestFixtures(pieceRecorder, "call-pieces")

  test "oversized response headers do not poison later ping traffic":
    let recorder = RecordingWriter()
    let largeHeaders = newJObject()
    largeHeaders["x-large"] = %repeat('x', 17 * 1024)
    let request = Frame(header: %*{
      "id": 5,
      "method": "GET",
      "op": "http.request",
      "query": "",
      "route": "large",
      "t": "call",
    })
    let ping = Frame(header: %*{"id": 6, "op": "ping", "t": "call"})
    let backend = newBackend(queuedReader(@[request, ping]), recordingWriter(recorder))
    backend.http("large", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 200, headers: largeHeaders)
    )
    try:
      waitFor backend.readLoop()
    except FrameError:
      discard

    check recorder.frames.anyIt(it.header.hasKey("status") and it.header["status"].getInt == 500)
    check recorder.frames.anyIt(it.header.hasKey("id") and it.header["id"].getInt == 6 and
      it.header["t"].getStr == "ok")
