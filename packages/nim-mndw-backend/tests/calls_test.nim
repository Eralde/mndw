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

  test "run performs the handshake and reads until end of file":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[hello(1)]), recordingWriter(recorder))

    backend.run()

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "ready"

  test "run invokes pre-ready setup after hello and before ready":
    let recorder = RecordingWriter()
    let handshake = Frame(header: %*{
      "args": @["--traceroute", "fake"],
      "proto": 1,
      "t": "hello",
    })
    let backend = newBackend(queuedReader(@[handshake]), recordingWriter(recorder))
    var initialized = false

    backend.run(proc(backend: Backend): Future[void] {.async.} =
      initialized = true
      check backend.hostInfo()["args"][0].getStr == "--traceroute"
      check recorder.frames.len == 0
    )

    check initialized
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "ready"

  test "ready includes route limits and omits limits for routes using defaults":
    let recorder = RecordingWriter()
    let handshake = newBackend(queuedReader(@[hello(1)]), recordingWriter(recorder))
    handshake.http("state", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 200, headers: newJObject()), maxBodyBytes = 32_768)
    handshake.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      discard, maxMessageBytes = 2_097_152)
    handshake.http("default", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 204, headers: newJObject()))
    waitFor handshake.handshake()

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      let routes = recorder.frames[0].header["routes"]
      check routes.hasKey("state")
      check routes.hasKey("trace")
      if routes.hasKey("state"):
        check routes["state"]["maxBodyBytes"].getInt == 32_768
      if routes.hasKey("trace"):
        check routes["trace"]["maxMessageBytes"].getInt == 2_097_152
      check not routes.hasKey("default")

  test "handshake refuses a route limit above the advertised reassembly budget":
    let recorder = RecordingWriter()
    let handshake = Frame(header: %*{
      "limits": {"reassembly": 8}, "proto": 1, "t": "hello",
    })
    let backend = newBackend(queuedReader(@[handshake]), recordingWriter(recorder))
    backend.websocket("large", proc(connection: Connection): Future[void] {.async.} =
      discard, maxMessageBytes = 9)

    expect ProtocolError:
      waitFor backend.handshake()

    check recorder.frames.len == 0

  test "host errors expose all protocol error codes":
    let codes = [hcBadRequest, hcUnsupported, hcNotPermitted, hcNotFound, hcPermission,
      hcLimit, hcOutputLimit, hcTimeout, hcCanceled, hcClosed, hcBusy, hcTargetUnreachable,
      hcInternal]
    check codes.mapIt(hostErrorCodeName(it)) == @[
      "bad_request", "unsupported", "not_permitted", "not_found", "permission", "limit",
      "output_limit", "timeout", "canceled", "closed", "busy", "target_unreachable", "internal",
    ]
    check ord(HostErrorCode.high) + 1 == 13
    for code in HostErrorCode:
      check parseHostErrorCode(hostErrorCodeName(code)) == code
    check parseHostErrorCode("future-code") == hcInternal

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
      closed = error.code == hcClosed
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

  test "piece call is busy while an unread stream message holds the backend budget":
    let recorder = RecordingWriter()
    let holdHandler = newFuture[void]("hold WebSocket handler")
    let frames = @[
      Frame(header: %*{"limits": {"reassembly": 8}, "proto": 1, "t": "hello"}),
      Frame(header: %*{
        "id": 4, "op": "ws.open", "route": "trace", "sid": 7, "t": "call",
      }),
      Frame(header: %*{
        "kind": "binary", "more": true, "sid": 7, "size": 8, "t": "data",
      }, payload: "abcd"),
      Frame(header: %*{"more": false, "sid": 7, "t": "data"}, payload: "efgh"),
      Frame(header: %*{
        "id": 9, "more": true, "op": "storage.put", "size": 1, "t": "call",
      }),
    ]
    var backend: Backend
    backend = newBackend(queuedReader(frames), recordingWriter(recorder))
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      await holdHandler
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()

    check recorder.frames.anyIt(it.header["t"].getStr == "err" and
      it.header["id"].getInt == 9 and it.header["code"].getStr == "busy")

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

  test "canceled HTTP handler answers canceled after it finishes":
    let recorder = RecordingWriter()
    let release = newFuture[void]("release canceled HTTP handler")
    let canceledProcessed = newFuture[void]("cancel frame processed")
    let request = Frame(header: %*{
      "id": 15, "method": "GET", "op": "http.request", "query": "",
      "route": "slow", "t": "call",
    })
    let cancel = Frame(header: %*{"id": 15, "t": "cancel"})
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case index
      of 0:
        inc index
        return some(hello(1))
      of 1:
        inc index
        return some(request)
      of 2:
        inc index
        return some(cancel)
      else:
        canceledProcessed.complete()
        await release
        return none(Frame)
    let backend = newBackend(reader, recordingWriter(recorder))
    backend.http("slow", proc(request: Request): Future[Response] {.async.} =
      await release
      return Response(status: 200, headers: newJObject())
    )
    waitFor backend.handshake()
    let read = backend.readLoop()
    waitFor canceledProcessed
    release.complete()
    check waitFor withTimeout(read, TestTimeoutMs)

    check recorder.frames.anyIt(it.header["t"].getStr == "err" and
      it.header["id"].getInt == 15 and it.header["code"].getStr == "canceled")

  test "WebSocket routes receive messages and answer the host open call":
    let recorder = RecordingWriter()
    let handlerFinished = newFuture[void]("WebSocket handler finished")
    let open = Frame(header: %*{
      "headers": newJObject(), "id": 8, "op": "ws.open", "protocol": "",
      "query": "mode=full", "route": "trace", "sid": 7, "t": "call",
    })
    let data = Frame(header: %*{"kind": "text", "sid": 7, "t": "data"}, payload: "hello")
    var index = 0
    let inputFrames = @[hello(1), open, data]
    let input: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      if index < inputFrames.len:
        let frame = inputFrames[index]
        inc index
        return some(frame)
      await handlerFinished
      return none(Frame)
    let backend = newBackend(input, recordingWriter(recorder))
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      let message = await connection.receive()
      check message.isSome
      if message.isSome:
        check message.get.payload == "hello"
        await connection.send("received")
      handlerFinished.complete()
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()
    check waitFor withTimeout(handlerFinished, TestTimeoutMs)

    check recorder.frames.anyIt(it.header.hasKey("id") and it.header["id"].getInt == 8 and
      it.header["t"].getStr == "ok" and it.header["window"].getInt == DefaultStreamWindow)
    check recorder.frames.anyIt(it.header["t"].getStr == "credit" and it.header["bytes"].getInt == 5)
    check recorder.frames.anyIt(it.header["t"].getStr == "data" and it.payload == "received")

  test "credit-flush fixture replays through a configurable WebSocket window":
    let transcript = fixtureFrames("credit-flush", "host")
    let expectedGuest = fixtureWires("credit-flush", "guest")
    let recorder = RecordingWriter()
    let creditSent = newFuture[void]("fixture credit sent")
    let handlerFinished = newFuture[void]("fixture handler finished")
    let holdHandler = newFuture[void]("hold fixture handler")
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case index
      of 0:
        inc index
        return some(hello(1))
      of 1:
        inc index
        return some(transcript[0])
      of 2:
        inc index
        return some(transcript[1])
      of 3:
        await creditSent
        inc index
        return some(transcript[2])
      else:
        await handlerFinished
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("t") and frame.header["t"].getStr == "credit" and
          not creditSent.finished:
        creditSent.complete()
    let backend = newBackend(reader, writer)
    var received = ""
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      let first = await connection.receive()
      let second = await connection.receive()
      if first.isSome and second.isSome:
        received = first.get.payload & second.get.payload
      handlerFinished.complete()
      await holdHandler
    , window = 16)
    waitFor backend.handshake()
    waitFor backend.readLoop()

    var guestStreamWires: seq[string]
    for frame in recorder.frames:
      if frame.header.hasKey("t") and frame.header["t"].getStr in ["ok", "credit"]:
        guestStreamWires.add encodeFrame(frame)
    check guestStreamWires.len >= expectedGuest.len
    if guestStreamWires.len >= expectedGuest.len:
      check guestStreamWires[0 ..< expectedGuest.len] == expectedGuest
    check received == "0123456789abcdefghijkl"

  test "connection scope stays closing until its process exit handler runs":
    let recorder = RecordingWriter()
    let processStartSent = newFuture[void]("process start sent")
    let processStarted = newFuture[void]("process stream registered")
    let handlerFinished = newFuture[void]("connection process exit handler finished")
    let open = Frame(header: %*{
      "headers": newJObject(), "id": 9, "op": "ws.open", "protocol": "",
      "query": "", "route": "trace", "sid": 17, "t": "call",
    })
    let closed = Frame(header: %*{"sid": 17, "t": "close"})
    let processClosed = Frame(header: %*{
      "reason": "canceled", "sid": 30, "t": "close",
    })
    var index = 0
    var connectionScope: Scope
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case index
      of 0:
        inc index
        return some(hello(1))
      of 1:
        inc index
        return some(open)
      of 2:
        await processStartSent
        inc index
        return some(Frame(header: %*{"id": 1, "pid": 42, "sid": 30, "t": "ok"}))
      of 3:
        await processStarted
        inc index
        return some(closed)
      of 4:
        check connectionScope.state == scopeClosing
        inc index
        return some(processClosed)
      of 5:
        await handlerFinished
        inc index
        return none(Frame)
      else:
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "process.start":
        processStartSent.complete()
    let backend = newBackend(reader, writer)
    var exitState = "valid"
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      connectionScope = connection.scope
      let process = await connection.startProcess(ProcessSpec(path: "sleep"))
      processStarted.complete()
      let exit = await process.wait()
      check exit.reason == "canceled"
      check connection.scope.state == scopeClosing
      check exitState == "valid"
      exitState = "process exit ran"
      handlerFinished.complete()
    )

    waitFor backend.handshake()
    waitFor backend.readLoop()
    check waitFor withTimeout(connectionScope.waitClosed(), TestTimeoutMs)
    check connectionScope.state == scopeClosed
    check exitState == "process exit ran"

  test "a 1 MiB WebSocket message arrives whole under a 2 MiB route limit":
    let recorder = RecordingWriter()
    let handlerFinished = newFuture[void]("large WebSocket handler finished")
    let payload = repeat('x', 1_048_576)
    let open = Frame(header: %*{
      "headers": newJObject(), "id": 12, "op": "ws.open", "protocol": "",
      "query": "", "route": "large", "sid": 21, "t": "call",
    })
    var inputFrames = @[hello(1), open]
    var offset = 0
    while offset < payload.len:
      let finish = min(offset + MaxPayloadBytes, payload.len)
      var header = %*{"sid": 21, "t": "data"}
      if offset == 0:
        header["kind"] = %"binary"
        header["more"] = %true
        header["size"] = %payload.len
      else:
        header["more"] = %(finish < payload.len)
      inputFrames.add Frame(header: header, payload: payload[offset ..< finish])
      offset = finish

    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      if index < inputFrames.len:
        let frame = inputFrames[index]
        inc index
        return some(frame)
      await handlerFinished
      return none(Frame)
    let backend = newBackend(reader, recordingWriter(recorder))
    var receivedWholeMessage = false
    backend.websocket("large", proc(connection: Connection): Future[void] {.async.} =
      let message = await connection.receive()
      receivedWholeMessage = message.isSome and message.get.payload == payload
      handlerFinished.complete()
    , maxMessageBytes = 2_097_152)

    waitFor backend.handshake()
    waitFor backend.readLoop()

    check receivedWholeMessage
    check recorder.frames.anyIt(it.header["t"].getStr == "credit" and
      it.header["bytes"].getInt == MaxPayloadBytes)

  test "hello host clock registers timers and dispatches timer frames":
    let recorder = RecordingWriter()
    let hostHello = Frame(header: %*{"clock": "host", "proto": 1, "t": "hello"})
    let setAnswer = Frame(header: %*{"id": 1, "t": "ok"})
    let fired = Frame(header: %*{"atMs": 1000, "timerId": 1, "t": "timer"})
    let setSent = newFuture[void]("timer set sent")
    var timer: Timer
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case index
      of 0:
        inc index
        return some(hostHello)
      of 1:
        await setSent
        inc index
        return some(setAnswer)
      of 2:
        await timer.ready
        inc index
        return some(fired)
      else:
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "timer.set":
        setSent.complete()
    let backend = newBackend(reader, writer)
    var ticks = 0
    waitFor backend.handshake()
    timer = backend.every(1000, proc() = inc ticks)
    waitFor backend.readLoop()

    check timer.id == 1
    check ticks == 1
    check recorder.frames.anyIt(it.header.hasKey("op") and it.header["op"].getStr == "timer.set" and
      it.header["scope"].getStr == "plugin" and it.header["everyMs"].getInt == 1000)

  test "HTTP request timers receive host timer frames":
    let recorder = RecordingWriter()
    let hostHello = Frame(header: %*{"clock": "host", "proto": 1, "t": "hello"})
    let request = Frame(header: %*{
      "id": 5,
      "method": "GET",
      "op": "http.request",
      "query": "",
      "route": "state",
      "t": "call",
    })
    let setAnswer = Frame(header: %*{"id": 1, "t": "ok"})
    let setSent = newFuture[void]("request timer set sent")
    let timerReady = newFuture[void]("request timer ready")
    let timerFired = newFuture[void]("request timer fired")
    let handlerFinished = newFuture[void]("request timer handler finished")
    var timer: Timer
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case index
      of 0:
        inc index
        return some(hostHello)
      of 1:
        inc index
        return some(request)
      of 2:
        await setSent
        inc index
        return some(setAnswer)
      of 3:
        await timerReady
        inc index
        return some(Frame(header: %*{"atMs": 1000, "timerId": timer.id, "t": "timer"}))
      else:
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "timer.set":
        setSent.complete()
    let backend = newBackend(reader, writer)
    var callbackRan = false
    backend.http("state", proc(request: Request): Future[Response] {.async.} =
      timer = request.after(1000, proc() =
        callbackRan = true
        timerFired.complete()
      )
      await timer.ready
      timerReady.complete()
      await timerFired
      handlerFinished.complete()
      return Response(status: 200, headers: newJObject(), body: "fired")
    )

    waitFor backend.handshake()
    waitFor backend.readLoop()
    check waitFor withTimeout(handlerFinished, TestTimeoutMs)
    check callbackRan
    check recorder.frames.anyIt(it.header.hasKey("status") and it.header["status"].getInt == 200 and
      it.payload == "fired")

  test "connection timers fire through the read loop and stop after connection close":
    let recorder = RecordingWriter()
    let hostHello = Frame(header: %*{"clock": "host", "proto": 1, "t": "hello"})
    let open = Frame(header: %*{
      "id": 5, "op": "ws.open", "protocol": "", "query": "",
      "route": "trace", "sid": 17, "t": "call",
    })
    let setSent = newFuture[void]("connection timer set sent")
    let timerReady = newFuture[void]("connection timer ready")
    let firstTick = newFuture[void]("connection timer first tick")
    var timer: Timer
    var connectionScope: Scope
    var ticks = 0
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case index
      of 0:
        inc index
        return some(hostHello)
      of 1:
        inc index
        return some(open)
      of 2:
        await setSent
        inc index
        return some(Frame(header: %*{"id": 1, "t": "ok"}))
      of 3:
        await timerReady
        inc index
        return some(Frame(header: %*{"atMs": 1000, "timerId": timer.id, "t": "timer"}))
      of 4:
        await firstTick
        inc index
        return some(Frame(header: %*{"sid": 17, "t": "close"}))
      of 5:
        await connectionScope.waitClosed()
        inc index
        return some(Frame(header: %*{"atMs": 2000, "timerId": timer.id, "t": "timer"}))
      else:
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "timer.set":
        setSent.complete()
    let backend = newBackend(reader, writer)
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      connectionScope = connection.scope
      timer = connection.every(1000, proc() =
        inc ticks
        firstTick.complete()
      )
      await timer.ready
      timerReady.complete()
      discard await connection.receive()
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()

    check ticks == 1
    check connectionScope.state == scopeClosed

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
      closed = error.code == hcClosed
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
      busy = error.code == hcBusy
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
      closed = error.code == hcClosed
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
        closed = error.code == hcClosed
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
        erroredClosed = error.code == hcClosed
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
      internalError = error.code == hcInternal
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
