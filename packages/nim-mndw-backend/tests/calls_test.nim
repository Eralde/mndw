import std/[asyncdispatch, asyncnet, json, nativesockets, options, os, sequtils, strutils, unittest]
from std/posix import socketpair
import mndw/backend
import mndw/private/frame

const TestTimeoutMs = 50

type RecordingWriter = ref object
  frames: seq[Frame]
  changed: Future[void]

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

proc frameWithinPayloadLimit(frame: Frame, limitFor: PayloadLimit): Frame =
  let limit = limitFor(frame.header)
  if frame.payload.len > limit:
    var oversized = newException(PayloadTooLargeError, "frame payload exceeds limit")
    oversized.header = frame.header.copy()
    oversized.payloadBytes = frame.payload.len
    oversized.limit = limit
    raise oversized
  return frame

proc payloadLimitedReader(frames: seq[Frame], limitFor: PayloadLimit): FrameReader =
  var index = 0
  result = proc(): Future[Option[Frame]] {.async.} =
    if index >= frames.len:
      return none(Frame)
    let frame = frames[index]
    inc index
    return some(frameWithinPayloadLimit(frame, limitFor))

proc socketPair(): tuple[guest, host: AsyncSocket] =
  var descriptors: array[0..1, cint]
  if socketpair(AF_UNIX.cint, SOCK_STREAM.cint, 0, descriptors) != 0:
    raiseOSError(osLastError())
  register(AsyncFD(descriptors[0]))
  register(AsyncFD(descriptors[1]))
  result.guest = newAsyncSocket(AsyncFD(descriptors[0]), AF_UNIX, SOCK_STREAM, IPPROTO_IP, buffered = true)
  result.host = newAsyncSocket(AsyncFD(descriptors[1]), AF_UNIX, SOCK_STREAM, IPPROTO_IP, buffered = true)

proc recordingWriter(recorder: RecordingWriter): FrameWriter =
  result = proc(frame: Frame): Future[void] {.async.} =
    if recorder.changed.isNil:
      recorder.changed = newFuture[void]("recorded frame change")
    let changed = recorder.changed
    recorder.changed = newFuture[void]("recorded frame change")
    recorder.frames.add(frame)
    changed.complete()

proc waitForFrames(recorder: RecordingWriter, count: int): Future[void] {.async.} =
  while recorder.frames.len < count:
    let changed = recorder.changed
    if changed.isNil or not await withTimeout(changed, TestTimeoutMs):
      return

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

proc fixtureWire(item: JsonNode): string =
  if item.hasKey("hex"):
    return decodeHex(item["hex"].getStr)
  let prefix = decodeHex(item["hexPrefix"].getStr)
  let repeated = item["payloadRepeat"]
  let byte = repeated["byte"].getStr
  if byte.len != 1 or repeated["count"].getInt < 0:
    raise newException(ValueError, "invalid repeated fixture payload")
  prefix & repeat(byte[0], repeated["count"].getInt)

proc fixtureFrames(name, direction: string): seq[Frame] =
  let fixtureDir = getEnv("MNDW_FIXTURE_DIR", "contracts/hostproto/fixtures")
  let transcript = parseJson(readFile(fixtureDir / (name & ".json")))
  for item in transcript["frames"]:
    if item["from"].getStr == direction:
      result.add decodeFrame(fixtureWire(item))

proc fixtureWires(name, direction: string): seq[string] =
  let fixtureDir = getEnv("MNDW_FIXTURE_DIR", "contracts/hostproto/fixtures")
  let transcript = parseJson(readFile(fixtureDir / (name & ".json")))
  for item in transcript["frames"]:
    if item["from"].getStr == direction:
      result.add fixtureWire(item)

proc checkGuestFixtures(recorder: RecordingWriter, name: string) =
  let expected = fixtureWires(name, "guest")
  check recorder.frames.mapIt(encodeFrame(it)) == expected

proc hello(proto: int): Frame =
  Frame(header: %*{"t": "hello", "proto": proto})

proc backendWithHostFrames(recorder: RecordingWriter, hostFrames: seq[Frame]): Backend =
  newBackend(queuedReader(@[hello(1)] & hostFrames), recordingWriter(recorder))

suite "host protocol calls":
  test "core argument errors become bad_request host errors":
    let backend = newBackend(queuedReader(@[hello(1)]), recordingWriter(RecordingWriter()))
    waitFor backend.handshake()
    var errorCode = none(HostErrorCode)
    try:
      discard waitFor backend.storage().get("\xFF")
    except HostError as error:
      errorCode = some(error.code)
    check errorCode == some(hcBadRequest)

  test "core state errors before ready become closed host errors":
    let backend = newBackend(queuedReader(@[]), recordingWriter(RecordingWriter()))
    var errorCode = none(HostErrorCode)
    try:
      discard waitFor backend.storage().get("before-ready")
    except HostError as error:
      errorCode = some(error.code)
    check errorCode == some(hcClosed)

  test "backend maps every process spec field and output mode into exact core headers":
    for stdoutMode in ["lines", "bytes", "discard"]:
      let recorder = RecordingWriter()
      let backend = backendWithHostFrames(recorder, @[
        Frame(header: %*{"id": 1, "pid": 1, "sid": 10, "t": "ok"}),
      ])
      waitFor backend.handshake()
      recorder.frames.setLen(0)
      let processFuture = backend.process().start(ProcessSpec(
        path: "probe",
        args: @["--test"],
        env: @["TRACE=1"],
        timeoutMs: 4567,
        stdout: stdoutMode,
        maxLineBytes: 321,
        window: 8192,
      ))
      let readLoop = backend.readLoop()
      check waitFor withTimeout(readLoop, 1_000)
      check processFuture.finished
      if processFuture.finished:
        check processFuture.read.sid == 10

      var expected = %*{
        "args": @["--test"], "env": @["TRACE=1"], "id": 1,
        "op": "process.start", "path": "probe", "scope": "plugin",
        "stdout": stdoutMode, "timeoutMs": 4567, "t": "call", "window": 8192,
      }
      if stdoutMode == "lines":
        expected["maxLineBytes"] = %321
      check recorder.frames.len == 1
      if recorder.frames.len == 1:
        check recorder.frames[0].header == expected

    let recorder = RecordingWriter()
    let backend = backendWithHostFrames(recorder, @[
      Frame(header: %*{"exitCode": 0, "id": 1, "stdoutBytes": 2, "t": "ok"}, payload: "okERR"),
    ])
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    let captureFuture = backend.process().capture(ProcessSpec(
      path: "probe",
      args: @["--capture"],
      env: @["TRACE=1"],
      timeoutMs: 7654,
      maxStdoutBytes: 4096,
      maxStderrBytes: 2048,
    ))
    let readLoop = backend.readLoop()
    check waitFor withTimeout(readLoop, 1_000)
    check captureFuture.finished
    if captureFuture.finished:
      let capture = captureFuture.read
      check capture.stdout == "ok"
      check capture.stderr == "ERR"
    var expected = %*{
      "args": @["--capture"], "env": @["TRACE=1"], "id": 1,
      "maxStderrBytes": 2048, "maxStdoutBytes": 4096, "op": "process.capture",
      "path": "probe", "scope": "plugin", "t": "call", "timeoutMs": 7654,
    }
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header == expected

  test "backend replays process stream and capture guest frames byte-for-byte":
    let processRecorder = RecordingWriter()
    let processHostFrames = fixtureFrames("process-stream", "host")
    let allowClose = newFuture[void]("release process fixture close")
    var processFrameIndex = 0
    let processReader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      let hostFrames = @[hello(1)] & processHostFrames
      if processFrameIndex >= hostFrames.len:
        return none(Frame)
      let frame = hostFrames[processFrameIndex]
      inc processFrameIndex
      if frame.header["t"].getStr == "close":
        await allowClose
      return some(frame)
    let processBackend = newBackend(processReader, recordingWriter(processRecorder))
    waitFor processBackend.handshake()
    processRecorder.frames.setLen(0)
    let processFuture = processBackend.process().start(ProcessSpec(
      path: "traceroute", args: @["-n", "example.org"],
    ))
    let processReadLoop = processBackend.readLoop()
    asyncCheck processReadLoop
    let processStarted = waitFor withTimeout(processFuture, 1_000)
    check processStarted
    if processStarted:
      let process = processFuture.read
      for expectedLine in ["hop 1", "hop 2", ""]:
        let line = waitFor process.readLine()
        check line.isSome
        if line.isSome:
          check line.get == expectedLine
      allowClose.complete()
      check waitFor withTimeout(processReadLoop, 1_000)
      let exit = waitFor process.wait()
      check exit.reason == "exit"
      check exit.dropped == 2
      check exit.stderr == "stderr tail"
      checkGuestFixtures(processRecorder, "process-stream")
    elif not allowClose.finished:
      allowClose.complete()

    let captureRecorder = RecordingWriter()
    let captureBackend = backendWithHostFrames(captureRecorder, fixtureFrames("capture-outputs", "host"))
    waitFor captureBackend.handshake()
    captureRecorder.frames.setLen(0)
    let captureFuture = captureBackend.process().capture(ProcessSpec(
      path: "traceroute", args: @["--version"],
    ))
    let captureReadLoop = captureBackend.readLoop()
    check waitFor withTimeout(captureReadLoop, 1_000)
    check captureFuture.finished
    if captureFuture.finished:
      let capture = captureFuture.read
      check capture.stdout == "version 1\n"
      check capture.stderr == "warning\n"
      check capture.signal == some(0)
    checkGuestFixtures(captureRecorder, "capture-outputs")

  test "process output streams reject writes and closes":
    let recorder = RecordingWriter()
    let releaseReader = newFuture[Option[Frame]]("release read loop after process write checks")
    var reads = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case reads
      of 0:
        inc reads
        return some(hello(1))
      of 1:
        inc reads
        return some(Frame(header: %*{"id": 1, "pid": 42, "sid": 30, "t": "ok"}))
      else:
        return await releaseReader
    let backend = newBackend(reader, recordingWriter(recorder))
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    let processFuture = backend.process().start(ProcessSpec(path: "probe"))
    let readLoop = backend.readLoop()
    asyncCheck readLoop
    check waitFor withTimeout(processFuture, 1_000)
    var sendError = ""
    var closeError = ""
    if processFuture.finished:
      let process = processFuture.read
      try:
        waitFor process.stream.send("guest output")
      except ValueError as error:
        sendError = error.msg
      try:
        waitFor process.stream.close()
      except ValueError as error:
        closeError = error.msg
    check sendError.startsWith("process output streams are read-only")
    check closeError.startsWith("process output streams are read-only")
    releaseReader.complete(some(Frame(header: %*{"t": "shutdown"})))
    check waitFor withTimeout(readLoop, 1_000)

  test "process capture cancellation leaves core call IDs free for the next service call":
    let recorder = RecordingWriter()
    let captureAnswer = newFuture[Option[Frame]]("late process capture answer")
    let storageAnswer = newFuture[Option[Frame]]("process capture follow-up answer")
    var reads = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case reads
      of 0:
        inc reads
        return some(hello(1))
      of 1:
        inc reads
        return await captureAnswer
      of 2:
        inc reads
        return await storageAnswer
      else:
        return none(Frame)
    let backend = newBackend(reader, recordingWriter(recorder))
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    let readLoop = backend.readLoop()
    asyncCheck readLoop

    let captureScope = newScope(%*{"sid": 7})
    let capture = Connection(backend: backend, scope: captureScope).process().capture(ProcessSpec(path: "probe"))
    waitFor waitForFrames(recorder, 1)
    captureScope.close()
    var captureCanceled = false
    try:
      discard waitFor capture
    except HostError as error:
      captureCanceled = error.code == hcCanceled
    check captureCanceled
    waitFor waitForFrames(recorder, 2)

    let storage = backend.storage().get("state")
    waitFor waitForFrames(recorder, 3)
    let storageStartedBeforeLateCaptureAnswer = recorder.frames.len == 3
    check storageStartedBeforeLateCaptureAnswer

    captureAnswer.complete(some(Frame(header: %*{
      "code": "canceled", "id": 1, "message": "resource scope ended", "t": "err",
    })))
    waitFor waitForFrames(recorder, 3)
    check recorder.frames.len == 3
    if recorder.frames.len == 3:
      let storageId = recorder.frames[2].header["id"].getBiggestInt
      check recorder.frames[0].header["op"].getStr == "process.capture"
      check recorder.frames[0].header["id"].getBiggestInt == 1
      check recorder.frames[1].header["t"].getStr == "cancel"
      check recorder.frames[2].header["op"].getStr == "storage.get"
      check storageId == 2
      storageAnswer.complete(some(Frame(header: %*{"id": storageId, "t": "ok"}, payload: "document")))
    else:
      storageAnswer.complete(some(Frame(header: %*{"id": 1, "t": "ok"}, payload: "document")))

    check waitFor withTimeout(readLoop, 1_000)
    if storage.finished:
      check (waitFor storage) == "document"
    else:
      check false

  test "generic calls skip IDs owned by core calls":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[
      hello(1),
      Frame(header: %*{"id": 1, "t": "ok"}, payload: "document"),
      Frame(header: %*{"id": 2, "t": "ok"}),
    ]), recordingWriter(recorder))
    waitFor backend.handshake()
    recorder.frames.setLen(0)

    let storage = backend.storage().get("state")
    waitFor waitForFrames(recorder, 1)
    let legacyScope = newScope(%"plugin")
    let legacy = backend.call("probe", newJObject(), scope = legacyScope)
    waitFor waitForFrames(recorder, 2)

    check recorder.frames[0].header["id"].getBiggestInt == 1
    check recorder.frames[0].header["op"].getStr == "storage.get"
    check recorder.frames[1].header["id"].getBiggestInt == 2
    check recorder.frames[1].header["op"].getStr == "probe"

    check waitFor withTimeout(backend.readLoop(), 1_000)
    check (waitFor storage) == "document"
    var legacySucceeded = false
    try:
      discard waitFor legacy
      legacySucceeded = true
    except HostError:
      discard
    check legacySucceeded

  test "core calls wait for a canceled generic call's late result before reusing its ID":
    let recorder = RecordingWriter()
    let legacyAnswer = newFuture[Option[Frame]]("late generic call cancellation result")
    let storageAnswer = newFuture[Option[Frame]]("storage result after generic call")
    var reads = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case reads
      of 0:
        inc reads
        return some(hello(1))
      of 1:
        inc reads
        return await legacyAnswer
      of 2:
        inc reads
        return await storageAnswer
      else:
        return none(Frame)
    let backend = newBackend(reader, recordingWriter(recorder))
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    let readLoop = backend.readLoop()
    asyncCheck readLoop

    let legacyScope = newScope(%"plugin")
    let legacy = backend.call("probe", newJObject(), scope = legacyScope)
    waitFor waitForFrames(recorder, 1)
    legacyScope.close()
    var legacyCanceled = false
    try:
      discard waitFor legacy
    except HostError as error:
      legacyCanceled = error.code == hcCanceled
    check legacyCanceled
    waitFor waitForFrames(recorder, 2)

    let storage = backend.storage().get("state")
    check recorder.frames.len == 2
    legacyAnswer.complete(some(Frame(header: %*{
      "code": "canceled", "id": 1, "message": "resource scope ended", "t": "err",
    })))
    waitFor waitForFrames(recorder, 3)
    check recorder.frames.len == 3
    if recorder.frames.len == 3:
      check recorder.frames[2].header["id"].getBiggestInt == 1
      check recorder.frames[2].header["op"].getStr == "storage.get"
      storageAnswer.complete(some(Frame(header: %*{"id": 1, "t": "ok"}, payload: "document")))
    else:
      storageAnswer.complete(some(Frame(header: %*{"id": 1, "t": "ok"}, payload: "document")))

    check waitFor withTimeout(readLoop, 1_000)
    if storage.finished:
      check (waitFor storage) == "document"
    else:
      check false

  test "oversized core call answer fails its future with limit":
    let recorder = RecordingWriter()
    let releaseReader = newFuture[Option[Frame]]("release oversized core answer reader")
    var readIndex = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case readIndex
      of 0:
        inc readIndex
        return some(hello(1))
      of 1:
        inc readIndex
        var oversized = newException(PayloadTooLargeError, "frame payload exceeds limit")
        oversized.header = %*{"id": 1, "t": "ok"}
        oversized.payloadBytes = MaxCallPayloadBytes + 1
        oversized.limit = MaxCallPayloadBytes
        raise oversized
      else:
        return await releaseReader
    let backend = newBackend(reader, recordingWriter(recorder))
    waitFor backend.handshake()
    let pending = backend.storage().get("big")
    let readLoop = backend.readLoop()

    var settledBeforeClose = false
    var errorCode = none(HostErrorCode)
    try:
      settledBeforeClose = waitFor withTimeout(pending, TestTimeoutMs)
    except HostError as error:
      settledBeforeClose = true
      errorCode = some(error.code)
    releaseReader.complete(none(Frame))
    check waitFor withTimeout(readLoop, TestTimeoutMs)
    if errorCode.isNone:
      try:
        discard waitFor pending
      except HostError as error:
        errorCode = some(error.code)
    check settledBeforeClose
    check errorCode == some(hcLimit)

  when defined(linux):
    test "finished plugin calls release result payloads before scope close":
      const DocumentBytes = 1_048_576
      let readerWaiting = newFuture[void]("core result reader waiting")
      var nextAnswer = newFuture[Option[Frame]]("next core result")
      var helloRead = false
      let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
        if not helloRead:
          helloRead = true
          return some(hello(1))
        if not readerWaiting.finished:
          readerWaiting.complete()
        return await nextAnswer
      let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
        if frame.header.hasKey("op") and frame.header["op"].getStr == "storage.get":
          let answer = nextAnswer
          nextAnswer = newFuture[Option[Frame]]("next core result")
          answer.complete(some(Frame(
            header: %*{"id": frame.header["id"].getInt, "t": "ok"},
            payload: repeat('1', DocumentBytes),
          )))
      let backend = newBackend(reader, writer)
      waitFor backend.handshake()
      let readLoop = backend.readLoop()
      waitFor readerWaiting
      GC_fullCollect()
      let before = getOccupiedMem()

      for _ in 0 ..< 8:
        let body = waitFor backend.storage().get("large")
        check body.len == DocumentBytes

      GC_fullCollect()
      let after = getOccupiedMem()
      check after - before < 4 * DocumentBytes

      nextAnswer.complete(none(Frame))
      check waitFor withTimeout(readLoop, TestTimeoutMs)

  test "handshake rejects an unsupported protocol version":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[hello(2)]), recordingWriter(recorder))

    try:
      waitFor backend.handshake()
      check false
    except ProtocolError as error:
      check error.msg.contains("core status 103")

    var closed = false
    try:
      discard waitFor backend.call("ping", newJObject())
    except HostError as error:
      closed = error.code == hcClosed
    check closed

    check recorder.frames.len == 0

  test "handshake retains host information behind a read-only accessor":
    let handshake = Frame(header: %*{
      "args": @["--test", "one"],
      "limits": {"calls": 16, "frame": 4_194_304},
      "plugin": {"dataDir": "/data", "dir": "/plugins/test", "id": "test"},
      "proto": 1,
      "t": "hello",
    })
    let backend = newBackend(queuedReader(@[handshake]), recordingWriter(RecordingWriter()))
    waitFor backend.handshake()

    when compiles(backend.hostInfo()):
      let info = backend.hostInfo()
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

  test "ready carries only the protocol version, whatever routes the backend has":
    let recorder = RecordingWriter()
    let handshake = newBackend(queuedReader(@[hello(1)]), recordingWriter(recorder))
    handshake.http("state", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 200, headers: newJObject()))
    handshake.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      discard)
    waitFor handshake.handshake()

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header == %*{"proto": 1, "t": "ready"}

  test "WebSocket route windows stay within protocol bounds":
    let backend = newBackend(queuedReader(@[]), recordingWriter(RecordingWriter()))
    let handler: WebSocketHandler = proc(connection: Connection): Future[void] {.async.} =
      discard connection
    expect ValueError:
      backend.websocket("zero", handler, window = 0)
    expect ValueError:
      backend.websocket("over-limit", handler, window = MaxPayloadBytes + 1)
    expect ValueError:
      backend.websocket("too-large-for-uint32", handler, window = high(int))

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

  test "readLoop requires handshake first":
    let request = Frame(header: %*{
      "id": 5,
      "method": "GET",
      "op": "http.request",
      "query": "",
      "route": "state",
      "t": "call",
    })
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[request]), recordingWriter(recorder))

    var failedWithoutHandshake = false
    try:
      waitFor backend.readLoop()
    except ProtocolError:
      failedWithoutHandshake = true
    check failedWithoutHandshake
    check recorder.frames.len == 0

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

  test "HTTP response copies run-time header strings into the core":
    let recorder = RecordingWriter()
    let request = Frame(header: %*{
      "id": 5,
      "method": "GET",
      "op": "http.request",
      "query": "",
      "route": "dynamic-headers",
      "t": "call",
    })
    let longName = "x-generated-header-" & $123456
    let longValue = "generated-header-value-" & $789012
    let shortName = "x-" & $34
    let shortValue = "v" & $56
    var headers = newJObject()
    headers[longName] = %*[longValue]
    headers[shortName] = %*[shortValue]
    let backend = newBackend(queuedReader(@[hello(1), request]), recordingWriter(recorder))
    backend.http("dynamic-headers", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 200, headers: headers)
    )
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    waitFor backend.readLoop()

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["headers"][longName][0].getStr == longValue
      check recorder.frames[0].header["headers"][shortName][0].getStr == shortValue

  test "invalid HTTP response values become 500 and later calls still run":
    let recorder = RecordingWriter()
    let request = Frame(header: %*{
      "id": 5,
      "method": "GET",
      "op": "http.request",
      "query": "",
      "route": "invalid-header",
      "t": "call",
    })
    let ping = Frame(header: %*{"id": 6, "op": "ping", "t": "call"})
    let backend = newBackend(queuedReader(@[hello(1), request, ping]), recordingWriter(recorder))
    backend.http("invalid-header", proc(request: Request): Future[Response] {.async.} =
      var headers = newJObject()
      headers["x-invalid"] = %*[42]
      return Response(status: 200, headers: headers)
    )
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    waitFor backend.readLoop()

    check recorder.frames.anyIt(it.header.hasKey("status") and it.header["status"].getInt == 500)
    check recorder.frames.anyIt(it.header.hasKey("id") and it.header["id"].getInt == 6 and
      it.header["t"].getStr == "ok")

  test "out-of-range HTTP response status becomes 500":
    let recorder = RecordingWriter()
    let request = Frame(header: %*{
      "id": 5,
      "method": "GET",
      "op": "http.request",
      "query": "",
      "route": "invalid-status",
      "t": "call",
    })
    let backend = newBackend(queuedReader(@[hello(1), request]), recordingWriter(recorder))
    backend.http("invalid-status", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 99, headers: newJObject())
    )
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    waitFor backend.readLoop()

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["status"].getInt == 500

  test "HTTP response over one MiB falls back to 500 and later calls still run":
    let recorder = RecordingWriter()
    let request = Frame(header: %*{
      "id": 5,
      "method": "GET",
      "op": "http.request",
      "query": "",
      "route": "large-response",
      "t": "call",
    })
    let ping = Frame(header: %*{"id": 6, "op": "ping", "t": "call"})
    let backend = newBackend(queuedReader(@[hello(1), request, ping]), recordingWriter(recorder))
    backend.http("large-response", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 200, headers: newJObject(), body: repeat('x', 1_048_577))
    )
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    waitFor backend.readLoop()

    check recorder.frames.anyIt(it.header.hasKey("status") and it.header["status"].getInt == 500)
    check recorder.frames.anyIt(it.header.hasKey("id") and it.header["id"].getInt == 6 and
      it.header["t"].getStr == "ok")

  test "malformed HTTP request ends the connection without dispatching a later call":
    let recorder = RecordingWriter()
    let malformed = Frame(header: %*{
      "id": 5,
      "method": "GET",
      "op": "http.request",
      "query": "",
      "t": "call",
    })
    let ping = Frame(header: %*{"id": 6, "op": "ping", "t": "call"})
    let backend = newBackend(queuedReader(@[hello(1), malformed, ping]), recordingWriter(recorder))
    backend.http("state", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 200, headers: newJObject())
    )
    waitFor backend.handshake()
    recorder.frames.setLen(0)

    expect ProtocolError:
      waitFor backend.readLoop()

    check recorder.frames.len == 0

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

  test "slow whole-call handler does not stop the next call from being handled":
    let recorder = RecordingWriter()
    let payload = repeat('x', 1_048_576)
    let slowStarted = newFuture[void]("slow call started")
    let releaseSlow = newFuture[void]("release slow call")
    let slowFinished = newFuture[void]("slow call finished")
    let smallHandled = newFuture[void]("small call handled")
    let allowEof = newFuture[void]("allow call reader eof")
    let frames = @[
      hello(1),
      Frame(header: %*{"id": 1, "op": "test.work", "t": "call"}, payload: payload),
      Frame(header: %*{"id": 2, "op": "test.work", "t": "call"}, payload: "x"),
    ]
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      if index < frames.len:
        let frame = frames[index]
        inc index
        return some(frame)
      await allowEof
      return none(Frame)
    let backend = newBackend(reader, recordingWriter(recorder))
    waitFor backend.handshake()
    let read = backend.readLoop(proc(frame: Frame): Future[void] {.async.} =
      if frame.header["id"].getInt == 1:
        slowStarted.complete()
        await releaseSlow
        slowFinished.complete()
      else:
        smallHandled.complete()
    )

    waitFor slowStarted
    check waitFor withTimeout(smallHandled, 1_000)
    check not slowFinished.finished
    releaseSlow.complete()
    waitFor slowFinished
    allowEof.complete()
    check waitFor withTimeout(read, TestTimeoutMs)
    check not recorder.frames.anyIt(it.header.hasKey("id") and
      it.header["id"].getInt == 2 and it.header["t"].getStr == "err" and
      it.header["code"].getStr == "busy")

  test "a call is never answered busy for memory, whatever an unread stream message holds":
    let recorder = RecordingWriter()
    let holdHandler = newFuture[void]("hold WebSocket handler")
    let frames = @[
      hello(1),
      Frame(header: %*{
        "headers": newJObject(), "id": 4, "op": "ws.open", "protocol": "", "query": "",
        "route": "trace", "sid": 7, "t": "call",
      }),
      Frame(header: %*{"kind": "binary", "sid": 7, "t": "data"}, payload: "abcdefgh"),
      Frame(header: %*{"id": 9, "op": "storage.put", "t": "call"}, payload: "x"),
    ]
    let backend = newBackend(queuedReader(frames), recordingWriter(recorder))
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      await holdHandler
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()

    check not recorder.frames.anyIt(it.header.hasKey("code") and it.header["code"].getStr == "busy")
    check recorder.frames.anyIt(it.header["t"].getStr == "err" and
      it.header["id"].getInt == 9 and it.header["code"].getStr == "unsupported")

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
      "headers": %*{"x-trace": ["first", "second"]}, "id": 8, "op": "ws.open", "protocol": "trace.v1",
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
      check connection.route == "trace"
      check connection.query == "mode=full"
      check connection.protocol == "trace.v1"
      check connection.headers["x-trace"][0].getStr == "first"
      check connection.headers["x-trace"][1].getStr == "second"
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
    check recorder.frames.anyIt(it.header["t"].getStr == "credit" and it.header["bytes"].getInt == 5 + 64)
    check recorder.frames.anyIt(it.header["t"].getStr == "data" and it.payload == "received")

  test "an unknown WebSocket route is refused by the core":
    let recorder = RecordingWriter()
    let open = Frame(header: %*{
      "headers": newJObject(), "id": 8, "op": "ws.open", "protocol": "",
      "query": "", "route": "missing", "sid": 7, "t": "call",
    })
    let backend = newBackend(queuedReader(@[hello(1), open]), recordingWriter(recorder))
    waitFor backend.handshake()
    waitFor backend.readLoop()

    check recorder.frames.anyIt(it.header["t"].getStr == "err" and it.header["id"].getInt == 8 and
      it.header["code"].getStr == "not_permitted" and it.header["status"].getInt == 404)

  test "a cancel crossing an accepted WebSocket closes its scope once":
    let recorder = RecordingWriter()
    let handlerDone = newFuture[void]("canceled WebSocket handler finished")
    let handlerStarted = newFuture[void]("accepted WebSocket handler started")
    var closeCallbacks = 0
    let open = Frame(header: %*{
      "headers": newJObject(), "id": 8, "op": "ws.open", "protocol": "",
      "query": "", "route": "trace", "sid": 7, "t": "call",
    })
    let cancel = Frame(header: %*{"id": 8, "t": "cancel"})
    let closed = Frame(header: %*{"code": 1006, "sid": 7, "t": "close"})
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case index
      of 0:
        inc index
        return some(hello(1))
      of 1:
        inc index
        return some(open)
      of 2:
        inc index
        await handlerStarted
        return some(cancel)
      of 3:
        inc index
        return some(closed)
      else:
        return none(Frame)
    let backend = newBackend(reader, recordingWriter(recorder))
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      handlerStarted.complete()
      connection.scope.onClose(proc() = inc closeCallbacks)
      check (await connection.receive()).isNone
      handlerDone.complete()
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()

    check waitFor withTimeout(handlerDone, TestTimeoutMs)
    check closeCallbacks == 1

  test "credit-per-message fixture replays through a configurable WebSocket window":
    let transcript = fixtureFrames("credit-per-message", "host")
    let expectedGuest = fixtureWires("credit-per-message", "guest")
    let recorder = RecordingWriter()
    let handlerFinished = newFuture[void]("fixture handler finished")
    let holdHandler = newFuture[void]("hold fixture handler")
    let bothQueued = newFuture[void]("both fixture messages queued")
    var framesWhenBothQueued: seq[string]
    var index = 0
    # The host sends the second message without waiting for the credit of the first, and the author
    # takes neither before both are queued.
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case index
      of 0:
        inc index
        return some(hello(1))
      of 1, 2, 3:
        inc index
        return some(transcript[index - 2])
      else:
        if not bothQueued.finished:
          for frame in recorder.frames:
            framesWhenBothQueued.add(encodeFrame(frame))
          bothQueued.complete()
        await handlerFinished
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
    let backend = newBackend(reader, writer)
    var received = ""
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      await bothQueued
      check framesWhenBothQueued.allIt(decodeFrame(it).header["t"].getStr != "credit")
      let first = await connection.receive()
      let second = await connection.receive()
      if first.isSome and second.isSome:
        received = first.get.payload & second.get.payload
      handlerFinished.complete()
      await holdHandler
    , window = 100)
    waitFor backend.handshake()
    waitFor backend.readLoop()

    var guestStreamWires: seq[string]
    for frame in recorder.frames:
      if frame.header.hasKey("t") and frame.header["t"].getStr in ["ok", "credit"]:
        guestStreamWires.add encodeFrame(frame)
    check guestStreamWires == expectedGuest
    check received == "0123456789abcdefghijkl"

  test "websocket-credits fixture replays byte for byte through Backend and core":
    let hostFrames = fixtureFrames("websocket-credits", "host")
    let handlerFinished = newFuture[void]("websocket credits fixture handler finished")
    let recorder = RecordingWriter()
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      if index == 0:
        inc index
        return some(hello(1))
      let hostIndex = index - 1
      if hostIndex < hostFrames.len:
        inc index
        return some(hostFrames[hostIndex])
      await handlerFinished
      return none(Frame)
    let backend = newBackend(reader, recordingWriter(recorder))
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      let binary = await connection.receive()
      let text = await connection.receive()
      let empty = await connection.receive()
      check binary.isSome and binary.get.kind == "binary" and binary.get.payload == "\x00\xffA"
      check text.isSome and text.get.kind == "text" and text.get.payload == "hi"
      check empty.isSome and empty.get.kind == "text" and empty.get.payload.len == 0
      await connection.send("ok")
      await connection.close(1000, "done")
      handlerFinished.complete()
    , window = 100)
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    waitFor backend.readLoop()

    check waitFor withTimeout(handlerFinished, TestTimeoutMs)
    checkGuestFixtures(recorder, "websocket-credits")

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

  test "process.start err answer skips the response handler":
    for refusal in ["err"]:
      let recorder = RecordingWriter()
      let processStartSent = newFuture[void]("process.start call sent")
      let startFailed = newFuture[void]("process.start failed")
      let hostHello = hello(1)
      let open = Frame(header: %*{
        "headers": newJObject(), "id": 9, "op": "ws.open", "protocol": "",
        "query": "", "route": "trace", "sid": 17, "t": "call",
      })
      let answer = Frame(header: %*{"code": "bad_request", "id": 1, "t": "err"})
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
          await processStartSent
          inc index
          return some(answer)
        of 3:
          inc index
          return some(Frame(header: %*{"t": "shutdown"}))
        else:
          return none(Frame)
      let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
        recorder.frames.add(frame)
        if frame.header.hasKey("op") and frame.header["op"].getStr == "process.start" and
            not processStartSent.finished:
          processStartSent.complete()
      let backend = newBackend(reader, writer)
      var startErrorCode = hcInternal
      backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
        try:
          discard await connection.startProcess(ProcessSpec(path: "probe"))
        except HostError as error:
          startErrorCode = error.code
          startFailed.complete()
      )
      waitFor backend.handshake()
      waitFor backend.readLoop()
      check waitFor withTimeout(startFailed, 1_000)
      check startErrorCode == hcBadRequest

  test "scope close cancels process.start before its late ok answer":
    let recorder = RecordingWriter()
    let processStartSent = newFuture[void]("process.start call sent")
    let startFailed = newFuture[void]("canceled process.start")
    let cancelSent = newFuture[void]("process.start cancel sent")
    let open = Frame(header: %*{
      "headers": newJObject(), "id": 9, "op": "ws.open", "protocol": "",
      "query": "", "route": "trace", "sid": 17, "t": "call",
    })
    var index = 0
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
        return some(Frame(header: %*{"sid": 17, "t": "close"}))
      of 3:
        await startFailed
        inc index
        return some(Frame(header: %*{"id": 1, "pid": 42, "sid": 30, "t": "ok"}))
      of 4:
        inc index
        return some(Frame(header: %*{"kind": "text", "sid": 30, "t": "data"}, payload: "orphan\n"))
      of 5:
        inc index
        return some(Frame(header: %*{"reason": "exit", "sid": 30, "t": "close"}))
      of 6:
        await cancelSent
        inc index
        return some(Frame(header: %*{"t": "shutdown"}))
      else:
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "process.start" and
          not processStartSent.finished:
        processStartSent.complete()
      if frame.header["t"].getStr == "cancel" and not cancelSent.finished:
        cancelSent.complete()
    let backend = newBackend(reader, writer)
    var startErrorCode = hcInternal
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      try:
        discard await connection.startProcess(ProcessSpec(path: "probe"))
      except HostError as error:
        startErrorCode = error.code
        startFailed.complete()
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()

    check startErrorCode == hcCanceled
    check recorder.frames.anyIt(it.header["t"].getStr == "cancel" and it.header["id"].getInt == 1)
    check recorder.frames.anyIt(it.header["t"].getStr == "credit" and it.header["sid"].getInt == 30 and
      it.header["bytes"].getInt == 71)

  test "process.start registers its stream before buffered data following the ok":
    let sockets = socketPair()
    defer:
      sockets.guest.close()
      sockets.host.close()
    let backend = newBackend(socketReader(sockets.guest), socketWriter(sockets.guest))
    let hostReader = socketReader(sockets.host)
    let hostWriter = socketWriter(sockets.host)
    let lineReceived = newFuture[string]("first process line")
    let processFinished = newFuture[ProcessExit]("process exit after core calls")
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      let process = await connection.startProcess(ProcessSpec(path: "sleep"))
      let line = await process.readLine()
      lineReceived.complete(if line.isSome: line.get else: "")
      await process.stop()
      await process.signal("TERM")
      processFinished.complete(await process.wait())
    )

    let handshake = backend.handshake()
    waitFor hostWriter(hello(1))
    waitFor handshake
    let ready = waitFor hostReader()
    check ready.isSome and ready.get.header["t"].getStr == "ready"

    let read = backend.readLoop()
    asyncCheck read
    waitFor hostWriter(Frame(header: %*{
      "headers": newJObject(), "id": 9, "op": "ws.open", "protocol": "",
      "query": "", "route": "trace", "sid": 17, "t": "call",
    }))
    let opened = waitFor hostReader()
    check opened.isSome and opened.get.header["t"].getStr == "ok"
    let start = waitFor hostReader()
    check start.isSome and start.get.header["op"].getStr == "process.start"
    if start.isSome:
      check start.get.header["id"].getBiggestInt == 1
      check start.get.header["scope"] == %*{"sid": 17}

    let startId = start.get.header["id"].getBiggestInt
    let response = Frame(header: %*{"id": startId, "pid": 42, "sid": 30, "t": "ok"})
    let data = Frame(header: %*{"kind": "text", "sid": 30, "t": "data"}, payload: "ready\n")
    waitFor sockets.host.send(encodeFrame(response) & encodeFrame(data))

    check waitFor withTimeout(lineReceived, 1_000)
    check lineReceived.read == "ready\n"
    let credit = waitFor hostReader()
    check credit.isSome and credit.get.header == %*{"bytes": 70, "sid": 30, "t": "credit"}
    let stop = waitFor hostReader()
    check stop.isSome and stop.get.header == %*{"id": 2, "op": "process.stop", "sid": 30, "t": "call"}
    waitFor hostWriter(Frame(header: %*{"id": 2, "t": "ok"}))
    let signalCall = waitFor hostReader()
    check signalCall.isSome and signalCall.get.header == %*{
      "id": 3, "name": "TERM", "op": "process.signal", "sid": 30, "t": "call",
    }
    waitFor hostWriter(Frame(header: %*{"id": 3, "t": "ok"}))
    waitFor hostWriter(Frame(
      header: %*{"dropped": 1, "exitCode": 0, "reason": "exit", "sid": 30, "t": "close"},
      payload: "stderr tail"))
    check waitFor withTimeout(processFinished, 1_000)
    check processFinished.read.reason == "exit"
    check processFinished.read.dropped == 1
    check processFinished.read.stderr == "stderr tail"
    let websocketClose = waitFor hostReader()
    check websocketClose.isSome and websocketClose.get.header["sid"].getBiggestInt == 17
    check websocketClose.isSome and websocketClose.get.header["t"].getStr == "close"
    waitFor hostWriter(Frame(header: %*{"t": "shutdown"}))
    check waitFor withTimeout(read, 1_000)

  test "a 1 MiB WebSocket message arrives whole under a 2 MiB route limit":
    let recorder = RecordingWriter()
    let handlerFinished = newFuture[void]("large WebSocket handler finished")
    let payload = repeat('x', 1_048_576)
    let open = Frame(header: %*{
      "headers": newJObject(), "id": 12, "op": "ws.open", "protocol": "",
      "query": "", "route": "large", "sid": 21, "t": "call",
    })
    let inputFrames = @[
      hello(1),
      open,
      Frame(header: %*{"kind": "binary", "sid": 21, "t": "data"}, payload: payload),
    ]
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
    )

    waitFor backend.handshake()
    waitFor backend.readLoop()

    check receivedWholeMessage
    check recorder.frames.anyIt(it.header["t"].getStr == "credit" and
      it.header["bytes"].getInt == payload.len + 64)

  test "every timer goes through the host, whatever an older hello says about a clock":
    for hello in [%*{"proto": 1, "t": "hello"}, %*{"clock": "local", "proto": 1, "t": "hello"}]:
      let recorder = RecordingWriter()
      let setSent = newFuture[void]("timer set sent")
      let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
        recorder.frames.add(frame)
        if frame.header.hasKey("op") and frame.header["op"].getStr == "timer.set" and not setSent.finished:
          setSent.complete()
      let backend = newBackend(queuedReader(@[Frame(header: hello)]), writer)
      var ticks = 0
      waitFor backend.handshake()
      discard backend.after(0, proc() = inc ticks)
      discard backend.every(100, proc() = inc ticks)

      check waitFor withTimeout(setSent, TestTimeoutMs)
      check recorder.frames.countIt(it.header.hasKey("op") and it.header["op"].getStr == "timer.set") == 2
      check ticks == 0

  test "a repeating timer below 100 ms is refused before it reaches the host":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[hello(1)]), recordingWriter(recorder))
    waitFor backend.handshake()

    expect ValueError:
      discard backend.every(99, proc() = discard)
    check not recorder.frames.anyIt(it.header.hasKey("op"))

  test "timers register with the host and dispatch timer frames":
    let recorder = RecordingWriter()
    let hostHello = Frame(header: %*{"proto": 1, "t": "hello"})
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
      not it.header.hasKey("scope") and it.header["everyMs"].getInt == 1000)

  test "HTTP request timers receive host timer frames":
    let recorder = RecordingWriter()
    let hostHello = Frame(header: %*{"proto": 1, "t": "hello"})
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
    let hostHello = Frame(header: %*{"proto": 1, "t": "hello"})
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

  test "connection close during timer.set sends timer.cancel":
    let recorder = RecordingWriter()
    let hostHello = Frame(header: %*{"proto": 1, "t": "hello"})
    let open = Frame(header: %*{
      "id": 9, "op": "ws.open", "protocol": "", "query": "",
      "route": "trace", "sid": 17, "t": "call",
    })
    let setSent = newFuture[void]("timer.set sent")
    let cancelSent = newFuture[void]("timer.cancel sent")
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
        return some(Frame(header: %*{"sid": 17, "t": "close"}))
      of 3:
        inc index
        return some(Frame(header: %*{"id": 1, "t": "ok"}))
      of 4:
        let sent = await withTimeout(cancelSent, 250)
        inc index
        if not sent:
          return none(Frame)
        return some(Frame(header: %*{"id": 2, "t": "ok"}))
      of 5:
        inc index
        return some(Frame(header: %*{"t": "shutdown"}))
      else:
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "timer.set" and not setSent.finished:
        setSent.complete()
      if frame.header.hasKey("op") and frame.header["op"].getStr == "timer.cancel" and not cancelSent.finished:
        cancelSent.complete()
    let backend = newBackend(reader, writer)
    var timerError = hcInternal
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      let timer = connection.every(1000, proc() = discard)
      try:
        await timer.ready
      except HostError as error:
        timerError = error.code
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()

    check timerError == hcCanceled
    check recorder.frames.anyIt(it.header.hasKey("op") and it.header["op"].getStr == "timer.cancel")

  test "connection scope close cancels an acknowledged host timer":
    let recorder = RecordingWriter()
    let hostHello = Frame(header: %*{"proto": 1, "t": "hello"})
    let open = Frame(header: %*{
      "id": 9, "op": "ws.open", "protocol": "", "query": "",
      "route": "trace", "sid": 17, "t": "call",
    })
    let setSent = newFuture[void]("timer.set sent")
    let timerReady = newFuture[void]("timer acknowledged")
    let scopeClosing = newFuture[void]("connection scope closing")
    let cancelSent = newFuture[void]("timer.cancel sent")
    let handlerFinished = newFuture[void]("timer owner finished")
    var timer: Timer
    var connectionScope: Scope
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
        return some(Frame(header: %*{"sid": 17, "t": "close"}))
      of 4:
        await cancelSent
        inc index
        return some(Frame(header: %*{"id": 2, "t": "ok"}))
      of 5:
        inc index
        return some(Frame(header: %*{"t": "shutdown"}))
      else:
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "timer.set":
        setSent.complete()
      if frame.header.hasKey("op") and frame.header["op"].getStr == "timer.cancel":
        cancelSent.complete()
    let backend = newBackend(reader, writer)
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      connectionScope = connection.scope
      connection.scope.onClose(proc() = scopeClosing.complete())
      timer = connection.after(1000, proc() = discard)
      await timer.ready
      timerReady.complete()
      await scopeClosing
      handlerFinished.complete()
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()

    check waitFor withTimeout(handlerFinished, 1_000)
    check connectionScope.state == scopeClosed
    check recorder.frames.anyIt(it.header.hasKey("op") and it.header["op"].getStr == "timer.cancel")

  test "one MiB call and answer each use one frame":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[]), recordingWriter(recorder))
    let largePayload = repeat('x', 1_048_576)
    waitFor backend.send(Frame(header: %*{"id": 4, "op": "storage.put", "t": "call"}, payload: largePayload))
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "call"
      check recorder.frames[0].payload == largePayload
      check not recorder.frames[0].header.hasKey("more")
      check not recorder.frames[0].header.hasKey("size")

    recorder.frames.setLen(0)
    waitFor backend.send(Frame(header: %*{"id": 9, "status": 200, "t": "ok"}, payload: largePayload))
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "ok"
      check recorder.frames[0].payload == largePayload
      check not recorder.frames[0].header.hasKey("more")
      check not recorder.frames[0].header.hasKey("size")

  test "HTTP response over 64 KiB leaves as one frame":
    let recorder = RecordingWriter()
    let responseWritten = newFuture[void]("HTTP response written")
    let request = Frame(header: %*{
      "id": 5,
      "method": "GET",
      "op": "http.request",
      "query": "",
      "route": "large",
      "t": "call",
    })
    let backend = newBackend(queuedReader(@[hello(1), request]), proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("status"):
        responseWritten.complete()
    )
    let largeBody = repeat('x', 70_000)
    backend.http("large", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 200, headers: newJObject(), body: largeBody)
    )
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    waitFor backend.readLoop()
    waitFor responseWritten

    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "ok"
      check recorder.frames[0].payload == largeBody
      check not recorder.frames[0].header.hasKey("more")
      check not recorder.frames[0].header.hasKey("size")

  test "call API sends and receives a one MiB payload in one frame":
    let recorder = RecordingWriter()
    let requestBody = repeat('r', 1_048_576)
    let responseBody = repeat('s', 1_048_576)
    let answer = Frame(header: %*{"id": 1, "t": "ok"}, payload: responseBody)
    let backend = newBackend(queuedReader(@[hello(1), answer]), recordingWriter(recorder))
    waitFor backend.handshake()
    recorder.frames.setLen(0)

    let pending = backend.call("storage.put", newJObject(), requestBody)
    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    check (waitFor pending).payload == responseBody
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "call"
      check recorder.frames[0].payload == requestBody
      check not recorder.frames[0].header.hasKey("more")
      check not recorder.frames[0].header.hasKey("size")

  test "incoming large-call fixture delivers its one MiB request in one frame":
    let recorder = RecordingWriter()
    let frames = fixtureFrames("large-call", "guest")
    let backend = newBackend(queuedReader(@[hello(1)] & frames), recordingWriter(recorder))
    let received = newFuture[Frame]("whole call")
    waitFor backend.handshake()

    let read = backend.readLoop(proc(frame: Frame): Future[void] {.async.} =
      received.complete(frame)
    )
    check waitFor withTimeout(read, TestTimeoutMs)
    check received.finished
    check received.read.payload.len == 1_048_576
    check received.read.header["op"].getStr == "storage.put"
    check not received.read.header.hasKey("more")
    check not received.read.header.hasKey("size")

  test "incoming large-answer fixture completes a pending call from one response frame":
    let recorder = RecordingWriter()
    var answerFrames = fixtureFrames("large-answer", "host")
    for frame in answerFrames.mitems:
      frame.header["id"] = %1
    let backend = newBackend(queuedReader(@[hello(1)] & answerFrames), recordingWriter(recorder))
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    let pending = backend.call("storage.get", newJObject())
    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    let answer = waitFor pending
    check answer.payload.len == 1_048_576

  test "legacy piece metadata does not split a one-frame call":
    let recorder = RecordingWriter()
    let call = Frame(header: %*{
      "id": 4, "more": true, "op": "storage.put", "size": 12, "t": "call",
    }, payload: "body")
    let backend = newBackend(queuedReader(@[hello(1), call]), recordingWriter(recorder))
    var received = 0
    var payload = ""
    waitFor backend.handshake()
    waitFor backend.readLoop(proc(frame: Frame): Future[void] {.async.} =
      inc received
      payload = frame.payload
    )

    check received == 1
    check payload == "body"

  test "err payload above the frame ceiling is rejected and legacy metadata is ignored":
    let oversizedError = Frame(
      header: %*{"code": "internal", "id": 9, "t": "err"},
      payload: repeat('x', MaxCallPayloadBytes + 1),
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

    let pieceMetadata = Frame(header: %*{
      "code": "internal", "id": 1, "more": true, "size": 2, "t": "err",
    }, payload: "a")
    let receivingBackend = newBackend(queuedReader(@[hello(1), pieceMetadata]),
      recordingWriter(RecordingWriter()))
    waitFor receivingBackend.handshake()
    let pendingCall = receivingBackend.call("probe", newJObject())
    check waitFor withTimeout(receivingBackend.readLoop(), TestTimeoutMs)
    var internalError = false
    try:
      discard waitFor pendingCall
    except HostError as error:
      internalError = error.code == hcInternal
    check internalError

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

  test "payload-limited reader refuses an oversized HTTP call and continues":
    let recorder = RecordingWriter()
    let oversized = Frame(header: %*{
      "id": 4, "method": "POST", "op": "http.request", "route": "small", "t": "call",
    }, payload: "12345")
    let ping = Frame(header: %*{"id": 5, "op": "ping", "t": "call"})
    let limitFor: PayloadLimit = proc(header: JsonNode): int =
      if header["t"].getStr == "call" and header.hasKey("op") and
          header["op"].getStr == "http.request" and header.hasKey("route") and
          header["route"].getStr == "small":
        return 4
      if header["t"].getStr in ["call", "ok", "err"]:
        return MaxCallPayloadBytes
      MaxPayloadBytes
    let backend = newBackend(payloadLimitedReader(@[hello(1), oversized, ping], limitFor),
      recordingWriter(recorder))
    var handlerRan = false
    backend.http("small", proc(request: Request): Future[Response] {.async.} =
      handlerRan = true
      return Response(status: 200, headers: newJObject())
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()

    check not handlerRan
    check recorder.frames.anyIt(it.header.hasKey("id") and it.header["id"].getInt == 4 and
      it.header["t"].getStr == "err" and it.header["code"].getStr == "limit")
    check recorder.frames.anyIt(it.header.hasKey("id") and it.header["id"].getInt == 5 and
      it.header["t"].getStr == "ok")

  test "payload-limited reader fails pending calls for oversized ok and err answers":
    for responseType in ["ok", "err"]:
      let payload = repeat('x', MaxCallPayloadBytes + 1)
      var header = %*{"id": 1, "t": responseType}
      if responseType == "err":
        header["code"] = %"internal"
      let oversized = Frame(header: header, payload: payload)
      let limitFor: PayloadLimit = proc(header: JsonNode): int =
        if header["t"].getStr in ["call", "ok", "err"]: MaxCallPayloadBytes else: MaxPayloadBytes
      let backend = newBackend(payloadLimitedReader(@[hello(1), oversized], limitFor),
        recordingWriter(RecordingWriter()))
      waitFor backend.handshake()
      let pending = backend.call("storage.get", newJObject())
      waitFor backend.readLoop()

      var failedWithLimit = false
      try:
        discard waitFor pending
      except HostError as error:
        failedWithLimit = error.code == hcLimit
      check failedWithLimit

  test "payload-limited WebSocket data closes only its stream with 1009":
    let recorder = RecordingWriter()
    let handlerFinished = newFuture[void]("oversized WebSocket handler finished")
    let open = Frame(header: %*{
      "headers": newJObject(), "id": 9, "op": "ws.open", "protocol": "",
      "query": "", "route": "trace", "sid": 7, "t": "call",
    })
    let oversized = Frame(header: %*{"kind": "text", "sid": 7, "t": "data"}, payload: "12345")
    let limitFor: PayloadLimit = proc(header: JsonNode): int =
      if header["t"].getStr == "data" and header.hasKey("sid") and header["sid"].getInt == 7:
        return 4
      if header["t"].getStr in ["call", "ok", "err"]: return MaxCallPayloadBytes
      MaxPayloadBytes
    let backend = newBackend(payloadLimitedReader(@[hello(1), open, oversized], limitFor),
      recordingWriter(recorder))
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      discard await connection.receive()
      handlerFinished.complete()
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()
    check waitFor withTimeout(handlerFinished, 1_000)
    check not recorder.frames.anyIt(it.header["t"].getStr == "credit")
    check recorder.frames.anyIt(it.header["t"].getStr == "close" and
      it.header["sid"].getInt == 7 and it.header["code"].getInt == 1009)

  test "payload-limited process line is dropped and credited":
    let recorder = RecordingWriter()
    let processStarted = newFuture[void]("process.start call sent")
    let processFinished = newFuture[void]("process handler finished")
    let open = Frame(header: %*{
      "headers": newJObject(), "id": 9, "op": "ws.open", "protocol": "",
      "query": "", "route": "trace", "sid": 17, "t": "call",
    })
    let processResponse = Frame(header: %*{"id": 1, "pid": 42, "sid": 30, "t": "ok"})
    let oversized = Frame(header: %*{"kind": "lines", "sid": 30, "t": "data"}, payload: "12345")
    let closed = Frame(header: %*{
      "exitCode": 0, "reason": "exit", "sid": 30, "t": "close",
    })
    let shutdown = Frame(header: %*{"t": "shutdown"})
    let limitFor: PayloadLimit = proc(header: JsonNode): int =
      if header["t"].getStr == "data" and header.hasKey("sid") and header["sid"].getInt == 30:
        return 4
      if header["t"].getStr in ["call", "ok", "err"]: return MaxCallPayloadBytes
      MaxPayloadBytes
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case index
      of 0:
        inc index
        return some(hello(1))
      of 1:
        inc index
        return some(open)
      of 2:
        await processStarted
        inc index
        return some(frameWithinPayloadLimit(processResponse, limitFor))
      of 3:
        inc index
        return some(frameWithinPayloadLimit(oversized, limitFor))
      of 4:
        inc index
        return some(closed)
      of 5:
        inc index
        return some(shutdown)
      else:
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "process.start" and
          not processStarted.finished:
        processStarted.complete()
    let backend = newBackend(reader, writer)
    var dropped = 0
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      let process = await connection.startProcess(ProcessSpec(path: "probe", maxLineBytes: 4))
      let line = await process.readLine()
      check line.isNone
      dropped = (await process.wait()).dropped
      processFinished.complete()
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()
    check waitFor withTimeout(processFinished, 1_000)
    check dropped == 1
    check recorder.frames.anyIt(it.header["t"].getStr == "credit" and
      it.header["sid"].getInt == 30 and it.header["bytes"].getInt == 5 + 64)

  test "reader hands a whole call of any size to the handler and goes on":
    let recorder = RecordingWriter()
    let limitedHello = hello(1)
    let oversizedCall = Frame(header: %*{"id": 4, "op": "storage.put", "t": "call"},
      payload: "123456789")
    let followingCall = Frame(header: %*{"id": 5, "op": "test.work", "t": "call"})
    let backend = newBackend(queuedReader(@[limitedHello, oversizedCall, followingCall]),
      recordingWriter(recorder))
    waitFor backend.handshake()
    var handlerRan = false
    waitFor backend.readLoop(proc(frame: Frame): Future[void] {.async.} =
      handlerRan = true
    )

    check handlerRan
    check not recorder.frames.anyIt(it.header.hasKey("code") and it.header["code"].getStr == "busy")

  test "failed error reply does not bypass read loop cleanup":
    let allowNextFrame = newFuture[void]("allow unsupported call")
    let limitedHello = hello(1)
    let ping = Frame(header: %*{"id": 1, "op": "ping", "t": "call"})
    let oversizedCall = Frame(header: %*{"id": 2, "op": "storage.put", "t": "call"},
      payload: "123456789")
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

  test "a response of any size completes its pending call and the next frame is handled":
    let recorder = RecordingWriter()
    let response = Frame(header: %*{"id": 1, "t": "ok"}, payload: "123456789")
    let ping = Frame(header: %*{"id": 2, "op": "ping", "t": "call"})
    let backend = newBackend(queuedReader(@[hello(1), response, ping]), recordingWriter(recorder))
    waitFor backend.handshake()
    let pending = backend.call("storage.get", newJObject())
    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)

    check (waitFor pending).payload == "123456789"
    check recorder.frames.anyIt(it.header.hasKey("id") and it.header["id"].getInt == 2 and
      it.header["t"].getStr == "ok")

  test "shutdown ends an open WebSocket without a close from the host":
    let recorder = RecordingWriter()
    let accepted = newFuture[void]("ws.open answered")
    let handlerDone = newFuture[void]("WebSocket handler finished")
    var closeCallbacks = 0
    let open = Frame(header: %*{
      "headers": newJObject(), "id": 9, "op": "ws.open", "protocol": "",
      "query": "", "route": "trace", "sid": 17, "t": "call",
    })
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case index
      of 0:
        inc index
        return some(hello(1))
      of 1:
        inc index
        return some(open)
      of 2:
        await accepted
        inc index
        return some(Frame(header: %*{"deadlineMs": 5000, "t": "shutdown"}))
      else:
        # Nothing follows shutdown: the host sends no close for the stream.
        await sleepAsync(10 * TestTimeoutMs)
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header["t"].getStr == "ok" and frame.header["id"].getInt == 9 and not accepted.finished:
        accepted.complete()
    let backend = newBackend(reader, writer)
    var received = some(StreamMessage())
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      connection.scope.onClose(proc() = inc closeCallbacks)
      received = await connection.receive()
      handlerDone.complete()
    )
    waitFor backend.handshake()
    let loop = backend.readLoop()
    check waitFor withTimeout(handlerDone, 5 * TestTimeoutMs)
    check received.isNone
    check loop.finished
    check closeCallbacks == 1
    check not recorder.frames.anyIt(it.header["t"].getStr == "close")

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

  test "shutdown closes core calls before a handler can start another core call":
    let recorder = RecordingWriter()
    let shutdownFrame = newFuture[Option[Frame]]("shutdown after storage call")
    let request = fixtureFrames("http-call", "host")[0]
    var reads = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case reads
      of 0:
        inc reads
        return some(hello(1))
      of 1:
        inc reads
        return some(request)
      of 2:
        inc reads
        return await shutdownFrame
      else:
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "storage.get" and
          not shutdownFrame.finished:
        shutdownFrame.complete(some(Frame(header: %*{"t": "shutdown"})))
    let backend = newBackend(reader, writer)
    let handlerDone = newFuture[HostErrorCode]("post-shutdown storage error")
    var firstErrorCode = hcInternal
    backend.http("state", proc(request: Request): Future[Response] {.async.} =
      try:
        discard await request.storage().get("pending-before-shutdown")
      except HostError as error:
        firstErrorCode = error.code
      try:
        discard await request.storage().get("after-shutdown")
        handlerDone.complete(hcInternal)
      except HostError as error:
        handlerDone.complete(error.code)
      return Response(status: 200, headers: newJObject())
    )

    waitFor backend.handshake()
    let loop = backend.readLoop()
    check waitFor withTimeout(loop, 1_000)
    check waitFor withTimeout(handlerDone, 1_000)
    check firstErrorCode == hcClosed
    if handlerDone.finished:
      check handlerDone.read == hcClosed
    check recorder.frames.countIt(it.header.hasKey("op") and it.header["op"].getStr == "storage.get") == 1

  test "hello after the handshake remains a protocol error":
    let backend = newBackend(queuedReader(@[hello(1), hello(1)]), recordingWriter(RecordingWriter()))
    waitFor backend.handshake()
    expect ProtocolError:
      waitFor backend.readLoop()

  test "calls after end of file fail immediately with closed":
    let backend = newBackend(queuedReader(@[hello(1)]), recordingWriter(RecordingWriter()))
    waitFor backend.handshake()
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

    let erroredBackend = newBackend(queuedReader(@[hello(1), Frame(header: %*{"t": "unknown"})]),
      recordingWriter(RecordingWriter()))
    waitFor erroredBackend.handshake()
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
    let backend = newBackend(queuedReader(@[hello(1), malformedError]), recordingWriter(RecordingWriter()))
    waitFor backend.handshake()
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

  test "outbound fixture frames match the shared handshake, ping, HTTP, and large-call transcripts":
    let handshakeRecorder = RecordingWriter()
    let handshakeBackend = newBackend(queuedReader(fixtureFrames("handshake", "host")),
      recordingWriter(handshakeRecorder))
    waitFor handshakeBackend.handshake()
    waitFor handshakeBackend.readLoop()
    checkGuestFixtures(handshakeRecorder, "handshake")

    # The host pings while an HTTP request is pending, so the ping is answered before the request is.
    let pingRecorder = RecordingWriter()
    let releaseRequest = newFuture[void]("release ping fixture request")
    let answered = newFuture[void]("ping fixture answers sent")
    let pingBackend = newBackend(queuedReader(@[hello(1)] & fixtureFrames("ping", "host")),
      proc(frame: Frame): Future[void] {.async.} =
        pingRecorder.frames.add(frame)
        if pingRecorder.frames.len == 2:
          answered.complete()
    )
    pingBackend.http("state", proc(request: Request): Future[Response] {.async.} =
      await releaseRequest
      return Response(status: 200, headers: newJObject())
    )
    waitFor pingBackend.handshake()
    pingRecorder.frames.setLen(0)
    waitFor pingBackend.readLoop()
    releaseRequest.complete()
    check waitFor withTimeout(answered, TestTimeoutMs)
    checkGuestFixtures(pingRecorder, "ping")

    let httpRecorder = RecordingWriter()
    let httpBackend = newBackend(queuedReader(@[hello(1)] & fixtureFrames("http-call", "host")),
      recordingWriter(httpRecorder))
    httpBackend.http("state", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 200,
        headers: %*{"content-type": @["application/json"], "x-reply": @["1", "2"]},
        body: "{\"activeRuns\":0}")
    )
    waitFor httpBackend.handshake()
    httpRecorder.frames.setLen(0)
    waitFor httpBackend.readLoop()
    checkGuestFixtures(httpRecorder, "http-call")

    let largeCallRecorder = RecordingWriter()
    let largeCallFrames = fixtureFrames("large-call", "guest")
    let largeCallBackend = newBackend(
      queuedReader(@[hello(1)] & fixtureFrames("large-call", "host")),
      recordingWriter(largeCallRecorder),
    )
    waitFor largeCallBackend.handshake()
    largeCallRecorder.frames.setLen(0)
    for frame in largeCallFrames:
      waitFor largeCallBackend.send(frame)
    waitFor largeCallBackend.readLoop()
    checkGuestFixtures(largeCallRecorder, "large-call")

  test "guest error texts match the shared transcripts":
    # The text of a guest err is part of the contract, so a core written in another language says the same.
    for name in ["unsupported-operation", "diagnostics-unsupported"]:
      let recorder = RecordingWriter()
      let backend = newBackend(queuedReader(@[hello(1)] & fixtureFrames(name, "host")),
        recordingWriter(recorder))
      waitFor backend.handshake()
      recorder.frames.setLen(0)
      waitFor backend.readLoop()
      checkGuestFixtures(recorder, name)

    # The host answers a call it does not know with unsupported: the guest sees the code.
    let unknownRecorder = RecordingWriter()
    let unknownBackend = newBackend(queuedReader(@[hello(1)] & fixtureFrames("unknown-guest-operation", "host")),
      recordingWriter(unknownRecorder))
    waitFor unknownBackend.handshake()
    unknownRecorder.frames.setLen(0)
    let unknownCall = unknownBackend.call("future.op", newJObject())
    waitFor unknownBackend.readLoop()
    var unknownCode = hcInternal
    try:
      discard waitFor unknownCall
    except HostError as error:
      unknownCode = error.code
    check unknownCode == hcUnsupported
    checkGuestFixtures(unknownRecorder, "unknown-guest-operation")

    # A canceled request is answered with the same text once its handler returns.
    let cancelRecorder = RecordingWriter()
    let release = newFuture[void]("release canceled fixture request")
    let cancelFrames = fixtureFrames("cancel-call", "host")
    var cancelIndex = 0
    var helloPending = true
    let allCanceled = newFuture[void]("cancel fixture read")
    let cancelReader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      if helloPending:
        helloPending = false
        return some(hello(1))
      if cancelIndex < cancelFrames.len:
        inc cancelIndex
        return some(cancelFrames[cancelIndex - 1])
      allCanceled.complete()
      await release
      return none(Frame)
    let cancelBackend = newBackend(cancelReader, recordingWriter(cancelRecorder))
    cancelBackend.http("state", proc(request: Request): Future[Response] {.async.} =
      await release
      return Response(status: 200, headers: newJObject())
    )
    waitFor cancelBackend.handshake()
    cancelRecorder.frames.setLen(0)
    let cancelRead = cancelBackend.readLoop()
    waitFor allCanceled
    release.complete()
    check waitFor withTimeout(cancelRead, TestTimeoutMs)
    checkGuestFixtures(cancelRecorder, "cancel-call")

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
    let backend = newBackend(queuedReader(@[hello(1), request, ping]), recordingWriter(recorder))
    backend.http("large", proc(request: Request): Future[Response] {.async.} =
      return Response(status: 200, headers: largeHeaders)
    )
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    try:
      waitFor backend.readLoop()
    except FrameError:
      discard

    check recorder.frames.anyIt(it.header.hasKey("status") and it.header["status"].getInt == 500)
    check recorder.frames.anyIt(it.header.hasKey("id") and it.header["id"].getInt == 6 and
      it.header["t"].getStr == "ok")
