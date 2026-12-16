import std/[asyncdispatch, deques, json, options, os, sequtils, strutils, unittest]
import mndw/backend
import mndw/private/errors
import mndw/private/scopes
import ./[backend_test_support, wire_test_client]

const TestTimeoutMs = 50

type RecordingWriter = ref object
  frames: seq[Frame]
  changed: Future[void]

type RespondingHost = ref object
  incoming: Deque[Frame]
  waiters: Deque[Future[Option[Frame]]]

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

proc gatedFixtureHostReader(
  recorder: RecordingWriter,
  name: string,
  hostOpen: Future[Option[Frame]],
): FrameReader =
  let fixtureDir = getEnv("MNDW_FIXTURE_DIR", "contracts/hostproto/fixtures")
  let transcript = parseJson(readFile(fixtureDir / (name & ".json")))
  let hostFrames = fixtureFrames(name, "host")
  var guestFrames = 0
  var guestFramesBefore: seq[int]
  for item in transcript["frames"]:
    if item["from"].getStr == "guest":
      inc guestFrames
    else:
      guestFramesBefore.add(guestFrames)

  var index = 0
  result = proc(): Future[Option[Frame]] {.async.} =
    if index >= hostFrames.len:
      return await hostOpen

    let next = (frame: hostFrames[index], guestFramesBefore: guestFramesBefore[index])
    inc index
    while recorder.frames.len < next.guestFramesBefore:
      let changed = recorder.changed
      doAssert not changed.isNil
      await changed
    return some(next.frame)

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

proc processAtInputEnd(readFails: bool): tuple[reason, loopError: string] =
  let startCallSent = newFuture[void]("process.start call sent")
  let processStarted = newFuture[void]("process started")
  let handlerFinished = newFuture[void]("process handler finished")
  let helloBytes = encodeFrameUnchecked(hello(1))
  let openBytes = encodeFrameUnchecked(Frame(header: %*{
    "headers": newJObject(), "id": 9, "op": "ws.open", "protocol": "",
    "query": "", "route": "trace", "sid": 17, "t": "call",
  }))
  var readIndex = 0
  let reader: BackendTestReader = proc(): Future[string] {.async.} =
    case readIndex
    of 0:
      inc readIndex
      return helloBytes
    of 1:
      inc readIndex
      return openBytes
    of 2:
      await startCallSent
      inc readIndex
      return encodeFrameUnchecked(Frame(header: %*{"id": 1, "pid": 42, "sid": 30, "t": "ok"}))
    of 3:
      await processStarted
      inc readIndex
      if readFails:
        raise newException(IOError, "host read failed")
      return ""
    else:
      return ""
  let writer: BackendTestWriter = proc(bytes: string): Future[int] {.async.} =
    if "process.start" in bytes and not startCallSent.finished:
      startCallSent.complete()
    return bytes.len
  let backend = newBackendForTest(reader, writer)
  var exitReason = "<none>"
  backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
    let process = await connection.startProcess(ProcessSpec(path: "probe"))
    processStarted.complete()
    exitReason = (await process.wait()).reason
    handlerFinished.complete()
  )
  waitFor backend.handshakeForTest()
  try:
    waitFor backend.readLoopForTest()
  except CatchableError as error:
    result.loopError = error.msg
  check waitFor withTimeout(handlerFinished, TestTimeoutMs * 20)
  result.reason = exitReason

proc splitWire(bytes: string, chunkSize: int): seq[string] =
  if chunkSize == 0:
    return @[bytes]
  var offset = 0
  while offset < bytes.len:
    let endOffset = min(offset + chunkSize, bytes.len)
    result.add(bytes[offset ..< endOffset])
    offset = endOffset

proc deliver(host: RespondingHost, frame: Frame) =
  if host.waiters.len > 0:
    host.waiters.popFirst().complete(some(frame))
  else:
    host.incoming.addLast(frame)

proc respondingReader(host: RespondingHost): FrameReader =
  result = proc(): Future[Option[Frame]] {.async.} =
    if host.incoming.len > 0:
      return some(host.incoming.popFirst())
    let waiter = newFuture[Option[Frame]]("test host input")
    host.waiters.addLast(waiter)
    return await waiter

proc respondingWriter(host: RespondingHost): FrameWriter =
  result = proc(frame: Frame): Future[void] {.async.} =
    if frame.header.hasKey("t") and frame.header["t"].getStr == "call":
      host.deliver(Frame(header: %*{"id": frame.header["id"], "t": "ok"}))

suite "host protocol calls":
  test "wire-only fields are not exposed through the author API":
    check not compiles(block:
      var request: Request
      discard request.callId
    )
    check not compiles(block:
      var request: Request
      discard request.scope.state
    )
    check not compiles(block:
      var request: Request
      discard request.scope.wireValue
    )
    check not compiles(block:
      var backend: Backend
      discard backend.scope.state
    )
    check not compiles(block:
      var backend: Backend
      discard backend.scope.wireValue
    )
    check not compiles(block:
      var connection: Connection
      discard connection.stream.closeHeader
    )
    check not compiles(block:
      var connection: Connection
      discard connection.stream.closePayload
    )

  test "process ends as closed when the core reports stream closure at EOF":
    let outcome = processAtInputEnd(false)
    check outcome.loopError == ""
    check outcome.reason == "closed"

  test "a failed host read ends core input":
    let outcome = processAtInputEnd(true)
    check outcome.loopError == ""
    check outcome.reason == "closed"

  test "byte transport handles fragmented and coalesced frames with short writes and write failure":
    for chunkSize in [1, 7, 0]:
      let helloChunks = splitWire(encodeFrameUnchecked(hello(1)), chunkSize)
      let openChunks = splitWire(encodeFrameUnchecked(Frame(header: %*{
        "headers": newJObject(), "id": 9, "op": "ws.open", "protocol": "",
        "query": "", "route": "trace", "sid": 17, "t": "call",
      })), chunkSize)
      let messageChunks = splitWire(
        encodeFrameUnchecked(Frame(header: %*{"id": 10, "op": "ping", "t": "call"})) &
        encodeFrameUnchecked(Frame(header: %*{"kind": "text", "sid": 17, "t": "data"}, payload: "message")),
        chunkSize)
      let finalChunks = splitWire(encodeFrameUnchecked(Frame(
        header: %*{"kind": "text", "sid": 17, "t": "data"}, payload: "after")), chunkSize)
      let storageSent = newFuture[void]("storage call written")
      let handlerFinished = newFuture[void]("pending storage call failed")
      let openAccepted = newFuture[void]("WebSocket open acknowledged")
      var helloIndex = 0
      var openIndex = 0
      var messageIndex = 0
      var finalIndex = 0
      let reader: BackendTestReader = proc(): Future[string] {.async.} =
        if helloIndex < helloChunks.len:
          let bytes = helloChunks[helloIndex]
          inc helloIndex
          return bytes
        if openIndex < openChunks.len:
          let bytes = openChunks[openIndex]
          inc openIndex
          return bytes
        if not openAccepted.finished:
          await openAccepted
        if messageIndex < messageChunks.len:
          let bytes = messageChunks[messageIndex]
          inc messageIndex
          return bytes
        if not storageSent.finished:
          await storageSent
        if finalIndex < finalChunks.len:
          let bytes = finalChunks[finalIndex]
          inc finalIndex
          return bytes
        return ""
      var pendingOutput = ""
      var writtenFrames: seq[Frame]
      var failNextWrite = false
      var failedWriteCalls = 0
      var shortWrites = 0
      let writer: BackendTestWriter = proc(bytes: string): Future[int] {.async.} =
        if failNextWrite:
          inc failedWriteCalls
          raise newException(IOError, "simulated output failure")
        let written = min(7, bytes.len)
        if written < bytes.len:
          inc shortWrites
        pendingOutput.add(bytes[0 ..< written])
        while true:
          let frame = pendingOutput.popFrame()
          if frame.isNone:
            break
          writtenFrames.add(frame.get)
          if frame.get.header["t"].getStr == "ok" and frame.get.header["id"].getBiggestInt == 9 and
              not openAccepted.finished:
            openAccepted.complete()
          if frame.get.header["t"].getStr == "call" and frame.get.header["op"].getStr == "storage.get":
            if not storageSent.finished:
              storageSent.complete()
            failNextWrite = true
        return written
      let backend = newBackendForTest(reader, writer)
      var receivedMessage = false
      var pendingError = hcInternal
      backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
        let message = await connection.receive()
        receivedMessage = message.isSome and message.get.payload == "message"
        let pendingCall = connection.storage().get("pending")
        discard await connection.receive()
        try:
          discard await pendingCall
        except HostError as error:
          pendingError = error.code
          handlerFinished.complete()
      )

      waitFor backend.handshakeForTest()
      var writeFailed = false
      try:
        waitFor backend.readLoopForTest()
      except CatchableError as error:
        writeFailed = error.msg.contains("simulated output failure")
      check waitFor withTimeout(handlerFinished, TestTimeoutMs * 20)
      check receivedMessage
      check pendingError == hcClosed
      check writeFailed
      check failedWriteCalls == 1
      check shortWrites > 0
      check writtenFrames.mapIt(it.header["t"].getStr) == @["ready", "ok", "ok", "credit", "call"]
      check writtenFrames[1].header["id"].getBiggestInt == 9
      check writtenFrames[2].header["id"].getBiggestInt == 10
      check writtenFrames[3].header == %*{"bytes": 71, "sid": 17, "t": "credit"}
      check writtenFrames[4].header["op"].getStr == "storage.get"

  test "settled calls on the plugin scope remove their close callbacks":
    let host = RespondingHost(incoming: initDeque[Frame](), waiters: initDeque[Future[Option[Frame]]]())
    host.deliver(hello(1))
    let backend = newBackend(host.respondingReader(), host.respondingWriter())
    waitFor backend.handshake()
    let readLoop = backend.readLoop()

    for index in 0 ..< 10_000:
      waitFor backend.storage().remove("settled-" & $index)

    check backend.scope.pendingCloseCallbacks() == 0
    host.deliver(Frame(header: %*{"t": "shutdown"}))
    check waitFor withTimeout(readLoop, TestTimeoutMs * 20)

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

  test "process stream internals are not exposed through Process":
    check not compiles(block:
      var process: Process
      discard process.stream
    )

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

  test "handshake rejects an unsupported protocol version":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[hello(2)]), recordingWriter(recorder))

    try:
      waitFor backend.handshake()
      check false
    except ProtocolError as error:
      check error.msg.contains("core status 103")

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

  test "shutdown reason is read-only and defaults to stop when no reason arrives":
    let shutdown = Frame(header: %*{"deadlineMs": 1000, "reason": "remove", "t": "shutdown"})
    let backend = newBackend(queuedReader(@[hello(1), shutdown]), recordingWriter(RecordingWriter()))
    waitFor backend.handshake()
    waitFor backend.readLoop()
    check backend.shutdownReason == "remove"
    when compiles(backend.shutdownReason = "disable"):
      check false
    else:
      check true

    let ended = newBackend(queuedReader(@[hello(1)]), recordingWriter(RecordingWriter()))
    waitFor ended.handshake()
    waitFor ended.readLoop()
    check ended.shutdownReason == "stop"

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
    let backend = newBackend(queuedReader(@[hello(1)] & fixtureFrames("unknown-type", "guest")),
      recordingWriter(recorder))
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
    let pending = backend.storage().get("pending")
    waitFor backend.readLoop()

    var closed = false
    try:
      discard waitFor pending
    except HostError as error:
      closed = error.code == hcClosed
    check closed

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
    var handlerRan = false
    backend.http("state", proc(request: Request): Future[Response] {.async.} =
      handlerRan = true
      return Response(status: 200, headers: newJObject())
    )
    waitFor backend.handshake()
    recorder.frames.setLen(0)

    waitFor backend.readLoop()

    check not handlerRan
    check recorder.frames.len > 0
    check not recorder.frames.anyIt(it.header.hasKey("status") and it.header["status"].getInt == 200)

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
    let storageCallSent = newFuture[void]("HTTP storage call sent")
    let responseWritten = newFuture[void]("HTTP response written")
    var readIndex = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case readIndex
      of 0:
        inc readIndex
        return some(hello(1))
      of 1:
        inc readIndex
        return some(request)
      of 2:
        await storageCallSent
        inc readIndex
        return some(answer)
      else:
        await responseWritten
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "storage.get" and
          not storageCallSent.finished:
        storageCallSent.complete()
      if frame.header.hasKey("status") and not responseWritten.finished:
        responseWritten.complete()
    var backend: Backend
    backend = newBackend(reader, writer)
    backend.http("state", proc(request: Request): Future[Response] {.async.} =
      let body = await request.storage().get("probe")
      return Response(status: 200, headers: newJObject(), body: body)
    )
    waitFor backend.handshake()
    let read = backend.readLoop()

    check waitFor withTimeout(read, TestTimeoutMs)
    check recorder.frames.len == 3
    if recorder.frames.len >= 3:
      check recorder.frames[1].header["op"].getStr == "storage.get"
      check recorder.frames[2].header["status"].getInt == 200
      check recorder.frames[2].payload == "value"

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

  test "route-limits fixture replays through the Backend byte adapter":
    let recorder = RecordingWriter()
    let handlerFinished = newFuture[void]("route limits handler finished")
    let backend = newBackend(queuedReader(fixtureFrames("route-limits", "host")),
      recordingWriter(recorder))
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      let message = await connection.receive()
      check message.isNone
      handlerFinished.complete()
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()
    check waitFor withTimeout(handlerFinished, TestTimeoutMs)
    checkGuestFixtures(recorder, "route-limits")

  test "websocket-route-direction fixture replays through the Backend byte adapter":
    let recorder = RecordingWriter()
    let guestDataSent = newFuture[void]("fixture WebSocket data sent")
    let fixtureHostFrames = fixtureFrames("websocket-route-direction", "host")
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      if index < fixtureHostFrames.len:
        let frame = fixtureHostFrames[index]
        inc index
        return some(frame)
      await guestDataSent
      return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header["t"].getStr == "data" and not guestDataSent.finished:
        guestDataSent.complete()
    let backend = newBackend(reader, writer)
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      await connection.send(repeat('x', 204_800), "text")
      discard await connection.receive()
    )
    waitFor backend.handshake()
    waitFor backend.readLoop()
    checkGuestFixtures(recorder, "websocket-route-direction")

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
        check scopeState(connectionScope) == scopeClosing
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
      check scopeState(connection.scope) == scopeClosing
      check exitState == "valid"
      exitState = "process exit ran"
      handlerFinished.complete()
    )

    waitFor backend.handshake()
    waitFor backend.readLoop()
    check waitFor withTimeout(connectionScope.waitClosed(), TestTimeoutMs)
    check scopeState(connectionScope) == scopeClosed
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

  test "process.start registers its stream before data coalesced after the ok":
    let processStartSent = newFuture[void]("process.start sent")
    let processStopSent = newFuture[void]("process.stop sent")
    let processSignalSent = newFuture[void]("process.signal sent")
    let lineReceived = newFuture[string]("first process line")
    let processFinished = newFuture[ProcessExit]("process exit after core calls")
    var readStage = 0
    var coalescedReply = false
    let reader: BackendTestReader = proc(): Future[string] {.async.} =
      case readStage
      of 0:
        inc readStage
        return encodeFrameUnchecked(hello(1))
      of 1:
        inc readStage
        return encodeFrameUnchecked(Frame(header: %*{
          "headers": newJObject(), "id": 9, "op": "ws.open", "protocol": "",
          "query": "", "route": "trace", "sid": 17, "t": "call",
        }))
      of 2:
        await processStartSent
        inc readStage
        coalescedReply = true
        return encodeFrameUnchecked(Frame(header: %*{"id": 1, "pid": 42, "sid": 30, "t": "ok"})) &
          encodeFrameUnchecked(Frame(header: %*{"kind": "text", "sid": 30, "t": "data"}, payload: "ready\n"))
      of 3:
        await processStopSent
        inc readStage
        return encodeFrameUnchecked(Frame(header: %*{"id": 2, "t": "ok"}))
      of 4:
        await processSignalSent
        inc readStage
        return encodeFrameUnchecked(Frame(header: %*{"id": 3, "t": "ok"})) &
          encodeFrameUnchecked(Frame(
            header: %*{"dropped": 1, "exitCode": 0, "reason": "exit", "sid": 30, "t": "close"},
            payload: "stderr tail"))
      else:
        discard await processFinished
        return encodeFrameUnchecked(Frame(header: %*{"t": "shutdown"}))
    var outputBytes = ""
    var guestFrames: seq[Frame]
    let writer: BackendTestWriter = proc(bytes: string): Future[int] {.async.} =
      outputBytes.add(bytes)
      while true:
        let frame = outputBytes.popFrame()
        if frame.isNone:
          break
        let outgoing = frame.get
        guestFrames.add(outgoing)
        if outgoing.header.hasKey("op"):
          case outgoing.header["op"].getStr
          of "process.start": processStartSent.complete()
          of "process.stop": processStopSent.complete()
          of "process.signal": processSignalSent.complete()
          else: discard
      return bytes.len
    let backend = newBackendForTest(reader, writer)
    backend.websocket("trace", proc(connection: Connection): Future[void] {.async.} =
      let process = await connection.startProcess(ProcessSpec(path: "sleep"))
      let line = await process.readLine()
      lineReceived.complete(if line.isSome: line.get else: "")
      await process.stop()
      await process.signal("TERM")
      processFinished.complete(await process.wait())
    )

    waitFor backend.handshakeForTest()
    waitFor backend.readLoopForTest()

    check coalescedReply
    check lineReceived.finished
    check lineReceived.read == "ready\n"
    check processFinished.finished
    if processFinished.finished:
      let processExit = processFinished.read
      check processExit.reason == "exit"
      check processExit.dropped == 1
      check processExit.stderr == "stderr tail"
    check guestFrames.anyIt(it.header["t"].getStr == "credit" and it.header["sid"].getBiggestInt == 30 and
      it.header["bytes"].getBiggestInt == 70)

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

  test "host-timers fixture replays through the Backend byte adapter":
    let recorder = RecordingWriter()
    let hostFrames = fixtureFrames("host-timers", "host")
    let cancelSent = newFuture[void]("host timer cancel sent")
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      if index >= hostFrames.len:
        return none(Frame)
      if index == 3:
        await cancelSent
      let frame = hostFrames[index]
      inc index
      return some(frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "timer.cancel" and
          not cancelSent.finished:
        cancelSent.complete()
    let backend = newBackend(reader, writer)
    waitFor backend.handshake()
    let timerFired = newFuture[void]("host timer fixture fired")
    var timer: Timer
    timer = backend.every(1000, proc() =
      timerFired.complete()
      timer.cancel()
    )
    let readLoop = backend.readLoop()
    asyncCheck readLoop
    waitFor timer.ready
    check waitFor withTimeout(readLoop, TestTimeoutMs)
    check timerFired.finished
    checkGuestFixtures(recorder, "host-timers")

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
    let responseWritten = newFuture[void]("request timer response written")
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
        await responseWritten
        return none(Frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      recorder.frames.add(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "timer.set":
        setSent.complete()
      if frame.header.hasKey("status") and not responseWritten.finished:
        responseWritten.complete()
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
    check scopeState(connectionScope) == scopeClosed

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
    check scopeState(connectionScope) == scopeClosed
    check recorder.frames.anyIt(it.header.hasKey("op") and it.header["op"].getStr == "timer.cancel")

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

  test "oversized WebSocket data closes only its stream with 1009 through the byte adapter":
    const RouteMessageLimit = 4 * 1024 * 1024 - 64
    let recorder = RecordingWriter()
    let handlerFinished = newFuture[void]("oversized WebSocket handler finished")
    let open = Frame(header: %*{
      "headers": newJObject(), "id": 9, "op": "ws.open", "protocol": "",
      "query": "", "route": "trace", "sid": 7, "t": "call",
    })
    let oversized = Frame(header: %*{"kind": "text", "sid": 7, "t": "data"},
      payload: repeat('x', RouteMessageLimit + 1))
    let backend = newBackend(queuedReader(@[hello(1), open, oversized]), recordingWriter(recorder))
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

  test "oversized process line is dropped and credited through the byte adapter":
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
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      if index == 2:
        await processStarted
      if index >= 6:
        return none(Frame)
      let frames = @[hello(1), open, processResponse, oversized, closed, shutdown]
      let frame = frames[index]
      inc index
      return some(frame)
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

  test "a response of any size completes its pending call and the next frame is handled":
    let recorder = RecordingWriter()
    let response = Frame(header: %*{"id": 1, "t": "ok"}, payload: "123456789")
    let ping = Frame(header: %*{"id": 2, "op": "ping", "t": "call"})
    let backend = newBackend(queuedReader(@[hello(1), response, ping]), recordingWriter(recorder))
    waitFor backend.handshake()
    let pending = backend.storage().get("pending")
    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)

    check (waitFor pending) == "123456789"
    check recorder.frames.anyIt(it.header.hasKey("id") and it.header["id"].getInt == 2 and
      it.header["t"].getStr == "ok")

  test "ready hook can call the host after ready":
    let recorder = RecordingWriter()
    let storageAnswer = fixtureFrames("storage-calls", "host")[0]
    let backend = newBackend(queuedReader(@[hello(1), storageAnswer]), recordingWriter(recorder))
    var readyCalled = false
    backend.onReady(proc(service: Backend): Future[void] {.async.} =
      readyCalled = true
      await service.storage().put("state", "document")
    )

    waitFor backend.handshake()
    waitFor backend.readLoop()

    let expectedGuest = fixtureWires("storage-calls", "guest")
    check readyCalled
    check recorder.frames.len == 2
    if recorder.frames.len == 2:
      check encodeFrame(recorder.frames[0]) == fixtureWires("handshake", "guest")[0]
      check encodeFrame(recorder.frames[1]) == expectedGuest[0]

  test "ready hook can set and fire a host timer":
    let recorder = RecordingWriter()
    let hostFrames = fixtureFrames("host-timers", "host")
    let cancelSent = newFuture[void]("ready hook timer cancel sent")
    var index = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      if index >= hostFrames.len:
        return none(Frame)
      if index == 3:
        await cancelSent
      let frame = hostFrames[index]
      inc index
      return some(frame)
    let writer: FrameWriter = proc(frame: Frame): Future[void] {.async.} =
      await recordingWriter(recorder)(frame)
      if frame.header.hasKey("op") and frame.header["op"].getStr == "timer.cancel" and not cancelSent.finished:
        cancelSent.complete()
    let backend = newBackend(reader, writer)
    var timer: Timer
    var timerFired = false
    backend.onReady(proc(service: Backend): Future[void] {.async.} =
      timer = service.every(1000, proc() =
        timerFired = true
        timer.cancel()
      )
      await timer.ready
    )

    waitFor backend.handshake()
    waitFor backend.readLoop()

    check timerFired
    checkGuestFixtures(recorder, "host-timers")

  test "shutdown hook starts while the ready hook is still running":
    let readyStarted = newFuture[void]("ready hook started")
    let readyPending = newFuture[void]("ready hook held open")
    var readIndex = 0
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case readIndex
      of 0:
        inc readIndex
        return some(hello(1))
      of 1:
        inc readIndex
        await readyStarted
        return some(Frame(header: %*{"deadlineMs": 5000, "reason": "stop", "t": "shutdown"}))
      else:
        await sleepAsync(TestTimeoutMs)
        return none(Frame)
    let backend = newBackend(reader, recordingWriter(RecordingWriter()))
    var shutdownCalled = false
    var shutdownDeadlineMs = 0'i64
    var shutdownReason = ""
    backend.onReady(proc(service: Backend): Future[void] =
      discard service
      readyStarted.complete()
      return readyPending
    )
    backend.onShutdown(proc(service: Backend, deadlineMs: int64, reason: string): Future[void] =
      discard service
      shutdownCalled = true
      shutdownDeadlineMs = deadlineMs
      shutdownReason = reason
      let completed = newFuture[void]("shutdown hook completed")
      completed.complete()
      return completed
    )

    waitFor backend.handshake()
    let read = backend.readLoop()
    check waitFor withTimeout(read, TestTimeoutMs * 10)
    check shutdownCalled
    check shutdownDeadlineMs == 5000
    check shutdownReason == "stop"
    check not readyPending.finished
    readyPending.complete()

  test "shutdown hook saves state and uses a timer, as the shutdown-calls transcript shows":
    let recorder = RecordingWriter()
    let hostOpen = newFuture[Option[Frame]]("host kept open after shutdown save")
    let reader = gatedFixtureHostReader(recorder, "shutdown-calls", hostOpen)
    let backend = newBackend(reader, recordingWriter(recorder))
    var shutdownDeadlineMs = 0'i64
    var shutdownReason = ""
    var saved = false
    var timerFired = false
    let timerCompleted = newFuture[void]("shutdown timer fired")
    var timer: Timer
    backend.onShutdown(proc(service: Backend, deadlineMs: int64, reason: string): Future[void] {.async.} =
      shutdownDeadlineMs = deadlineMs
      shutdownReason = reason
      await service.storage().put("state", "document")
      saved = true
      timer = service.every(1000, proc() =
        timerFired = true
        timer.cancel()
        if not timerCompleted.finished:
          timerCompleted.complete()
      )
      await timer.ready
      await timerCompleted
    )

    waitFor backend.handshake()
    let read = backend.readLoop()
    check waitFor withTimeout(read, TestTimeoutMs * 10)

    check shutdownDeadlineMs == 5000
    check shutdownReason == "stop"
    check saved
    check timerFired
    check not hostOpen.finished
    checkGuestFixtures(recorder, "shutdown-calls")
    hostOpen.complete(none(Frame))

  test "shutdown hook is bounded by the host deadline":
    let handshakeHost = @[
      hello(1),
      Frame(header: %*{"deadlineMs": 20, "reason": "stop", "t": "shutdown"}),
    ]
    let hookPending = newFuture[void]("shutdown hook pending past deadline")
    let hostOpen = newFuture[Option[Frame]]("host connection held open")
    var readIndex = 0
    var hookStarted = false
    var hookDeadlineMs = 0'i64
    let reader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      case readIndex
      of 0, 1:
        let frame = handshakeHost[readIndex]
        inc readIndex
        return some(frame)
      else:
        return await hostOpen
    let backend = newBackend(reader, recordingWriter(RecordingWriter()))
    backend.onShutdown(proc(service: Backend, deadlineMs: int64, reason: string): Future[void] =
      discard service
      discard reason
      hookStarted = true
      hookDeadlineMs = deadlineMs
      return hookPending
    )

    waitFor backend.handshake()
    let read = backend.readLoop()
    check waitFor withTimeout(read, TestTimeoutMs * 10)
    check hookStarted
    check hookDeadlineMs == 20
    check not hookPending.finished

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
    let pending = backend.storage().get("pending")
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

  test "request-scoped pending calls are canceled at input end and later calls are closed":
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
    check firstErrorCode == hcCanceled
    if handlerDone.finished:
      check handlerDone.read == hcClosed
    check recorder.frames.countIt(it.header.hasKey("op") and it.header["op"].getStr == "storage.get") == 1

  test "hello after the handshake remains a protocol error":
    let backend = newBackend(queuedReader(@[hello(1), hello(1)]), recordingWriter(RecordingWriter()))
    waitFor backend.handshake()
    waitFor backend.readLoop()

  test "calls after end of file fail immediately with closed":
    let backend = newBackend(queuedReader(@[hello(1)]), recordingWriter(RecordingWriter()))
    waitFor backend.handshake()
    waitFor backend.readLoop()
    let pending = backend.storage().get("pending")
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
    let afterError = erroredBackend.storage().get("after-error")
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
    let pending = backend.storage().get("pending")
    waitFor backend.readLoop()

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

  test "outbound fixture frames match the shared handshake, ping, and HTTP transcripts":
    let handshakeRecorder = RecordingWriter()
    let handshakeBackend = newBackend(queuedReader(fixtureFrames("handshake", "host")),
      recordingWriter(handshakeRecorder))
    waitFor handshakeBackend.handshake()
    waitFor handshakeBackend.readLoop()
    checkGuestFixtures(handshakeRecorder, "handshake")

    # The core answers the host ping while the route response remains asynchronous.
    let pingRecorder = RecordingWriter()
    let responseWritten = newFuture[void]("ping fixture HTTP response written")
    let pingAnswered = newFuture[void]("ping fixture pong written")
    let answered = newFuture[void]("ping fixture answers sent")
    let pingFrames = @[hello(1)] & fixtureFrames("ping", "host")
    var pingIndex = 0
    let pingReader: FrameReader = proc(): Future[Option[Frame]] {.async.} =
      if pingIndex < pingFrames.len:
        let frame = pingFrames[pingIndex]
        inc pingIndex
        return some(frame)
      await responseWritten
      return none(Frame)
    let pingBackend = newBackend(pingReader,
      proc(frame: Frame): Future[void] {.async.} =
        pingRecorder.frames.add(frame)
        if pingRecorder.frames.len == 2:
          answered.complete()
        if frame.header.hasKey("id") and frame.header["id"].getInt == 2 and
            frame.header["t"].getStr == "ok" and not pingAnswered.finished:
          pingAnswered.complete()
        if frame.header.hasKey("status") and not responseWritten.finished:
          responseWritten.complete()
    )
    pingBackend.http("state", proc(request: Request): Future[Response] {.async.} =
      await pingAnswered
      return Response(status: 200, headers: newJObject())
    )
    waitFor pingBackend.handshake()
    pingRecorder.frames.setLen(0)
    waitFor pingBackend.readLoop()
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
