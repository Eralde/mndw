import std/[asyncdispatch, json, options, os, sequtils, strutils, unittest]
import mndw/backend
import mndw/private/scopes
import mndw/rci
import mndw/storage
import ./[backend_test_support, wire_test_client]

const TestTimeoutMs = 100
const LargeFixtureTimeoutMs = 10_000

type RecordingWriter = ref object
  frames: seq[Frame]
  changed: Future[void]
type FrameGate = ref object
  frames: seq[Frame]
  nextIndex: int
  changed: Future[void]
  ended: bool

proc queuedReader(frames: seq[Frame]): FrameReader =
  var index = 0
  result = proc(): Future[Option[Frame]] {.async.} =
    if index >= frames.len:
      return none(Frame)
    let frame = frames[index]
    index += 1
    return some(frame)

proc gatedReader(gate: FrameGate): FrameReader =
  result = proc(): Future[Option[Frame]] {.async.} =
    while gate.nextIndex >= gate.frames.len and not gate.ended:
      gate.changed = newFuture[void]("gated host frame")
      await gate.changed
    if gate.nextIndex >= gate.frames.len:
      return none(Frame)
    let frame = gate.frames[gate.nextIndex]
    inc gate.nextIndex
    return some(frame)

proc pushFrame(gate: FrameGate, frame: Frame) =
  gate.frames.add(frame)
  if not gate.changed.isNil and not gate.changed.finished:
    gate.changed.complete()

proc endFrames(gate: FrameGate) =
  gate.ended = true
  if not gate.changed.isNil and not gate.changed.finished:
    gate.changed.complete()

proc ignoreLateSubscribe(pending: Future[EventsSubscription]): Future[void] {.async.} =
  try:
    discard await pending
  except CatchableError:
    discard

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

proc readyBackend(hostFrames: seq[Frame], recorder: RecordingWriter): Backend =
  var frames = @[Frame(header: %*{"proto": 1, "t": "hello"})]
  frames.add(hostFrames)
  result = newBackend(queuedReader(frames), recordingWriter(recorder))
  waitFor result.handshake()
  recorder.frames.setLen(0)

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
  let count = repeated["count"].getInt
  if byte.len != 1 or count < 0:
    raise newException(ValueError, "invalid repeated fixture payload")
  return prefix & repeat(byte[0], count)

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
  check recorder.frames.mapIt(encodeFrame(it)) == fixtureWires(name, "guest")

suite "host storage, RCI, and history services":
  test "closed events subscriptions leave no backend registration":
    let recorder = RecordingWriter()
    let gate = FrameGate(frames: @[Frame(header: %*{"proto": 1, "t": "hello"})])
    let backend = newBackend(gatedReader(gate), recordingWriter(recorder))
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    let read = backend.readLoop()

    let pending = backend.events().subscribe(@["wan"])
    waitFor waitForFrames(recorder, 1)
    gate.pushFrame(Frame(header: %*{"id": 1, "sid": 25, "t": "ok", "topics": @["wan"]}))
    let subscription = waitFor pending
    check backend.eventSubscriptionCountForTest == 1

    let closing = subscription.close()
    waitFor waitForFrames(recorder, 2)
    gate.pushFrame(Frame(header: %*{"id": 2, "t": "ok"}))
    waitFor closing
    gate.pushFrame(Frame(header: %*{"reason": "unsubscribed", "sid": 25, "t": "close"}))
    gate.endFrames()

    check waitFor withTimeout(read, TestTimeoutMs)
    check backend.eventSubscriptionCountForTest == 0

  test "late events subscribe success is unsubscribed after its HTTP scope closes":
    let recorder = RecordingWriter()
    let gate = FrameGate(frames: @[Frame(header: %*{"proto": 1, "t": "hello"})])
    let backend = newBackend(gatedReader(gate), recordingWriter(recorder))
    backend.http("late", proc(request: Request): Future[Response] {.async.} =
      let pending = request.events().subscribe(@["wan"])
      asyncCheck ignoreLateSubscribe(pending)
      return Response(status: 200, headers: newJObject())
    )
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    let read = backend.readLoop()
    check not gate.changed.isNil
    discard getGlobalDispatcher()
    gate.pushFrame(Frame(header: %*{
      "headers": {}, "id": 80, "method": "GET", "op": "http.request", "query": "", "route": "late", "t": "call",
    }))

    waitFor waitForFrames(recorder, 1)
    check recorder.frames.anyIt(it.header.hasKey("op") and it.header["op"].getStr == "events.subscribe")
    gate.pushFrame(Frame(header: %*{"id": 1, "sid": 25, "t": "ok", "topics": @["wan"]}))

    let beforeUnsubscribe = recorder.frames.len
    waitFor waitForFrames(recorder, beforeUnsubscribe + 1)
    check recorder.frames.anyIt(it.header.hasKey("op") and it.header["op"].getStr == "events.unsubscribe" and
      it.header.hasKey("sid") and it.header["sid"].getInt == 25)
    gate.pushFrame(Frame(header: %*{"id": 2, "t": "ok"}))
    gate.pushFrame(Frame(header: %*{"reason": "unsubscribed", "sid": 25, "t": "close"}))
    gate.endFrames()

    check waitFor withTimeout(read, TestTimeoutMs)

  test "request and connection notice calls follow their scopes":
    let notice = NoticeSpec(key: "smoke.notice", level: "info", text: "Notice")
    let requestRecorder = RecordingWriter()
    let requestBackend = readyBackend(@[], requestRecorder)
    let request = Request(backend: requestBackend, scope: newScope(%*{"call": 81}))
    let requestPublish = request.events().publish(notice)
    waitFor waitForFrames(requestRecorder, 1)
    request.scope.close()
    var requestCanceled = false
    try:
      if waitFor withTimeout(requestPublish, TestTimeoutMs):
        waitFor requestPublish
    except HostError as error:
      requestCanceled = error.code == hcCanceled
    waitFor waitForFrames(requestRecorder, 2)
    check requestCanceled
    check requestRecorder.frames.len == 2
    if requestRecorder.frames.len == 2:
      check requestRecorder.frames[0].header["op"].getStr == "events.publish"
      check requestRecorder.frames[1].header["t"].getStr == "cancel"
      check requestRecorder.frames[1].header["id"] == requestRecorder.frames[0].header["id"]

    let connectionRecorder = RecordingWriter()
    let connectionBackend = readyBackend(@[], connectionRecorder)
    let connection = Connection(backend: connectionBackend, scope: newScope(%*{"sid": 82}))
    let connectionPublish = connection.events().publish(notice)
    waitFor waitForFrames(connectionRecorder, 1)
    connection.scope.close()
    var connectionCanceled = false
    try:
      if waitFor withTimeout(connectionPublish, TestTimeoutMs):
        waitFor connectionPublish
    except HostError as error:
      connectionCanceled = error.code == hcCanceled
    waitFor waitForFrames(connectionRecorder, 2)
    check connectionCanceled
    check connectionRecorder.frames.len == 2
    if connectionRecorder.frames.len == 2:
      check connectionRecorder.frames[0].header["op"].getStr == "events.publish"
      check connectionRecorder.frames[1].header["t"].getStr == "cancel"
      check connectionRecorder.frames[1].header["id"] == connectionRecorder.frames[0].header["id"]

  test "notice daemon refusal preserves code and message through the backend":
    let recorder = RecordingWriter()
    let gate = FrameGate(frames: @[Frame(header: %*{"proto": 1, "t": "hello"})])
    let backend = newBackend(gatedReader(gate), recordingWriter(recorder))
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    let read = backend.readLoop()
    let pending = backend.events().publish(NoticeSpec(key: "backup.failed", level: "error", text: "Backup failed"))
    waitFor waitForFrames(recorder, 1)
    check recorder.frames[0].header["op"].getStr == "events.publish"
    gate.pushFrame(Frame(header: %*{
      "code": "bad_request", "id": 1, "message": "bad_request: key: must be lowercase", "t": "err",
    }))

    var preserved = false
    try:
      waitFor pending
    except HostError as error:
      preserved = error.code == hcBadRequest and error.msg.splitLines()[0] == "bad_request: key: must be lowercase"
    check preserved
    gate.endFrames()
    check waitFor withTimeout(read, TestTimeoutMs)

  test "written notice at shutdown deadline returns timeout":
    let recorder = RecordingWriter()
    let gate = FrameGate(frames: @[Frame(header: %*{"proto": 1, "t": "hello"})])
    let backend = newBackend(gatedReader(gate), recordingWriter(recorder))
    waitFor backend.handshake()
    recorder.frames.setLen(0)
    let read = backend.readLoop()
    let pending = backend.events().publish(NoticeSpec(key: "backup.failed", level: "error", text: "Backup failed"))
    waitFor waitForFrames(recorder, 1)
    check recorder.frames[0].header["op"].getStr == "events.publish"
    gate.pushFrame(Frame(header: %*{"deadlineMs": 0, "reason": "remove", "t": "shutdown"}))

    var timedOut = false
    try:
      waitFor pending
    except HostError as error:
      timedOut = error.code == hcTimeout and error.msg.splitLines()[0] == "connection ended before the notice answer"
    check timedOut
    check waitFor withTimeout(read, TestTimeoutMs)

  test "native notice rejects invalid UTF-8 before writing":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[], recorder)
    var refused = false
    try:
      waitFor backend.events().publish(NoticeSpec(
        key: "backup.failed",
        level: "error",
        text: "bad \xC0\xAF text",
      ))
    except HostError as error:
      refused = error.code == hcBadRequest
    check refused
    check recorder.frames.len == 0

  test "storage calls match the shared fixture and preserve not_found":
    let recorder = RecordingWriter()
    let backend = readyBackend(fixtureFrames("storage-calls", "host"), recorder)
    let storage = backend.storage()
    let put = storage.put("state", "document")
    let get = storage.get("state")
    let list = storage.list()
    let remove = storage.remove("state")
    let missing = storage.get("state")

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    waitFor put
    check (waitFor get) == "document"
    check (waitFor list) == @["state"]
    waitFor remove

    var notFound = false
    try:
      discard waitFor missing
    except HostError as error:
      notFound = error.code == hcNotFound and error.msg.contains("no document")
    check notFound
    checkGuestFixtures(recorder, "storage-calls")

  test "busy-payload fixture maps core storage error to typed busy":
    let recorder = RecordingWriter()
    let backend = readyBackend(fixtureFrames("busy-payload", "host"), recorder)
    let pending = backend.storage().put("state", repeat('x', 1_048_576))

    check waitFor withTimeout(backend.readLoop(), LargeFixtureTimeoutMs)
    var errorCode = none(HostErrorCode)
    try:
      waitFor pending
    except HostError as error:
      errorCode = some(error.code)
    check errorCode == some(hcBusy)
    checkGuestFixtures(recorder, "busy-payload")

  test "large-call fixture replays through the typed storage service":
    let recorder = RecordingWriter()
    let backend = readyBackend(fixtureFrames("large-call", "host"), recorder)
    let pending = backend.storage().put("large", repeat('x', 1_048_576))

    check waitFor withTimeout(backend.readLoop(), LargeFixtureTimeoutMs)
    waitFor pending
    checkGuestFixtures(recorder, "large-call")

  test "unknown-guest-operation fixture maps unsupported to a typed service error":
    let recorder = RecordingWriter()
    let hostFrames = fixtureFrames("unknown-guest-operation", "host")
    let backend = readyBackend(hostFrames, recorder)
    let pending = backend.storage().get("unsupported")

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    var errorCode = none(HostErrorCode)
    try:
      discard waitFor pending
    except HostError as error:
      errorCode = some(error.code)
    check errorCode == some(hcUnsupported)
    check hostFrames.len == 1
    if hostFrames.len == 1:
      check fixtureWires("unknown-guest-operation", "host") == @[encodeFrame(hostFrames[0])]

  test "storage.put encodes a one MiB document in one frame":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[Frame(header: %*{"id": 1, "t": "ok"})], recorder)
    let storage = backend.storage()
    let document = repeat('d', 1_048_576)
    let pending = storage.put("large", document)

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    waitFor pending
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["t"].getStr == "call"
      check recorder.frames[0].payload == document
      check not recorder.frames[0].header.hasKey("more")
      check not recorder.frames[0].header.hasKey("size")

  test "request-scoped storage calls preserve typed host errors":
    let recorder = RecordingWriter()
    let answer = Frame(header: %*{
      "code": "not_found",
      "id": 1,
      "message": "missing",
      "t": "err",
    })
    let backend = readyBackend(@[answer], recorder)
    let request = Request(backend: backend, scope: newScope(%*{"call": 9}))
    let missing = request.storage().get("missing")

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    var notFound = false
    try:
      discard waitFor missing
    except HostError as error:
      notFound = error.code == hcNotFound
    check notFound
    check recorder.frames.len == 1

  test "request-scoped RCI calls preserve responses":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[Frame(header: %*{
      "id": 1,
      "status": 200,
      "t": "ok",
    })], recorder)
    let request = Request(backend: backend, scope: newScope(%*{"call": 10}))
    let pending = request.rci().request(RciRequest(
      target: "node-1",
      `method`: "GET",
      path: "/status",
    ))

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    check (waitFor pending).status == 200
    check recorder.frames.len == 1

  test "a storage call in flight is canceled with its connection scope":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[], recorder)
    let connection = Connection(backend: backend, scope: newScope(%*{"sid": 4}))
    let pending = connection.storage().get("slow")

    waitFor waitForFrames(recorder, 1)
    connection.scope.close()
    var canceled = false
    try:
      if waitFor withTimeout(pending, TestTimeoutMs):
        discard waitFor pending
    except HostError as error:
      canceled = error.code == hcCanceled
    waitFor waitForFrames(recorder, 2)
    check canceled
    check recorder.frames.len == 2
    if recorder.frames.len == 2:
      check recorder.frames[0].header["op"].getStr == "storage.get"
      check recorder.frames[1].header["t"].getStr == "cancel"
      check recorder.frames[1].header["id"] == recorder.frames[0].header["id"]

  test "connection RCI calls preserve responses":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[Frame(header: %*{"id": 1, "t": "ok"}, payload: "[]")], recorder)
    let connection = Connection(backend: backend, scope: newScope(%*{"sid": 5}))
    let pending = connection.rci().targets()

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    check (waitFor pending).len == 0
    check recorder.frames.len == 1

  test "RCI calls match the shared fixture and preserve typed answers and errors":
    let recorder = RecordingWriter()
    let backend = readyBackend(fixtureFrames("rci-calls", "host"), recorder)
    let rci = backend.rci()
    let targets = rci.targets()
    let request = rci.request(RciRequest(
      target: "node-1",
      `method`: "POST",
      path: "rci/show/version",
      body: some(%*{"enabled": true}),
    ))
    let unreachable = rci.request(RciRequest(
      target: "offline",
      `method`: "GET",
      path: "rci/show/version",
    ))

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    let receivedTargets = waitFor targets
    check receivedTargets.len == 1
    if receivedTargets.len == 1:
      check receivedTargets[0].identity == "node-1"
      check receivedTargets[0].name == "Node 1"
      check receivedTargets[0].mac == "aa:bb:cc:dd:ee:ff"
    let receivedResponse = waitFor request
    check receivedResponse.status == 200
    check receivedResponse.body.isSome
    if receivedResponse.body.isSome:
      check receivedResponse.body.get == %*{"ok": true}

    var targetUnreachable = false
    try:
      discard waitFor unreachable
    except HostError as error:
      targetUnreachable = error.code == hcTargetUnreachable and error.msg.contains("target-unreachable")
    check targetUnreachable
    checkGuestFixtures(recorder, "rci-calls")
    check recorder.frames.len == 3
    if recorder.frames.len == 3:
      check recorder.frames[1].header.hasKey("target")
      check recorder.frames[2].header.hasKey("target")
      if recorder.frames[1].header.hasKey("target"):
        check recorder.frames[1].header["target"].getStr == "node-1"
      if recorder.frames[2].header.hasKey("target"):
        check recorder.frames[2].header["target"].getStr == "offline"

  test "history calls match the shared fixture and decode query answers":
    let recorder = RecordingWriter()
    let backend = readyBackend(fixtureFrames("history-calls", "host"), recorder)
    let history = backend.history()
    let samples = history.writeSamples("wan", %*[{"values": {"up": 1}}])
    let query = history.query("wan", HistoryQuery(
      fromMs: some(1_800_000_000_000'i64),
      toMs: some(1_800_003_600_000'i64),
      step: some("1h"),
    ))
    let event = history.writeEvent("outages", %*{"type": "down", "agoMs": 0})
    let events = history.events("outages", HistoryEventsQuery(
      fromMs: some(1_799_996_400_000'i64),
      toMs: some(1_800_003_600_000'i64),
      types: @["down"],
    ))
    let status = history.status()

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    waitFor samples
    waitFor event
    let queryAnswer = waitFor query
    check queryAnswer["series"].getStr == "wan"
    check queryAnswer["keys"][""]["up"]["last"][0].getInt == 1
    let eventsAnswer = waitFor events
    check eventsAnswer["events"][0]["type"].getStr == "down"
    let statusAnswer = waitFor status
    check statusAnswer["mainArea"]["usedBytes"].getInt == 0
    checkGuestFixtures(recorder, "history-calls")

  test "history preserves JSON null separately from zero and maps host errors":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[
      Frame(header: %*{"id": 1, "t": "ok"}),
      Frame(header: %*{"id": 2, "t": "ok"}, payload: "{\"missing\":null,\"zero\":0}"),
      Frame(header: %*{"code": "busy", "id": 3, "message": "try later", "t": "err"}),
    ], recorder)
    let history = backend.history()
    let write = history.writeSamples("wan", %*[{"values": {"missing": newJNull(), "zero": 0}}])
    let read = history.query("wan", HistoryQuery())
    let failed = history.status()

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    waitFor write
    let answer = waitFor read
    check answer["missing"].kind == JNull
    check answer["zero"].getInt == 0
    var busy = false
    try:
      discard waitFor failed
    except HostError as error:
      busy = error.code == hcBusy
    check busy
    check recorder.frames.len == 3
    if recorder.frames.len == 3:
      let sample = parseJson(recorder.frames[0].payload)[0]["values"]
      check sample["missing"].kind == JNull
      check sample["zero"].getInt == 0

  test "history forwards zero and invalid query bounds for daemon validation":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[Frame(header: %*{
      "code": "bad_request",
      "id": 1,
      "message": "invalid range",
      "t": "err",
    })], recorder)
    let pending = backend.history().query("wan", HistoryQuery(
      fromMs: some(0'i64),
      toMs: some(-1'i64),
      keys: @["00:11:22:33:44:55"],
    ))

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    var badRequest = false
    try:
      discard waitFor pending
    except HostError as error:
      badRequest = error.code == hcBadRequest
    check badRequest
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].payload == "from=0&to=-1&keys=00%3A11%3A22%3A33%3A44%3A55"

  test "large-answer fixture completes a one MiB RCI response through the core":
    let recorder = RecordingWriter()
    let hostFrames = fixtureFrames("large-answer", "host")
    let backend = readyBackend(hostFrames, recorder)
    let pending = backend.rci().request(RciRequest(
      target: "router",
      `method`: "POST",
      path: "rci/show/version",
      body: some(newJObject()),
    ))

    check hostFrames.len == 1
    if hostFrames.len == 1:
      check hostFrames[0].payload.len == 1_048_576
    check waitFor withTimeout(backend.readLoop(), LargeFixtureTimeoutMs)
    let response = waitFor pending
    check response.status == 200
    check response.body.isSome
    checkGuestFixtures(recorder, "large-answer")

  test "RCI request sends timeoutMs and JSON body in the defined frame fields":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[Frame(header: %*{
      "id": 1,
      "status": 202,
      "t": "ok",
    }, payload: "null")], recorder)
    let rci = backend.rci()
    let pending = rci.request(RciRequest(
      target: "node-1",
      `method`: "POST",
      path: "/settings",
      timeoutMs: some(1250'i64),
      body: some(%*{"enabled": true}),
    ))

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    let response = waitFor pending
    check response.status == 202
    check response.body.isSome
    if recorder.frames.len == 1:
      check recorder.frames[0].header.hasKey("target")
      if recorder.frames[0].header.hasKey("target"):
        check recorder.frames[0].header["target"].getStr == "node-1"
      check recorder.frames[0].header["method"].getStr == "POST"
      check recorder.frames[0].header["path"].getStr == "/settings"
      check recorder.frames[0].header["timeoutMs"].getInt == 1250
      check recorder.frames[0].payload == "{" & "\"enabled\":true}"
    else:
      check false

  test "RCI request leaves a zero timeoutMs out of the frame":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[Frame(header: %*{"id": 1, "status": 200, "t": "ok"})], recorder)
    let rci = backend.rci()
    let pending = rci.request(RciRequest(target: "node-1", `method`: "GET", path: "rci/show/version",
      timeoutMs: some(0'i64)))

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    discard waitFor pending
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check not recorder.frames[0].header.hasKey("timeoutMs")

  test "RCI rejects an answer with no status":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[Frame(header: %*{"id": 1, "t": "ok"})], recorder)
    let pending = backend.rci().request(RciRequest(
      target: "node-1",
      `method`: "GET",
      path: "rci/show/version",
    ))

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    var invalid = false
    try:
      discard waitFor pending
    except ProtocolError as error:
      invalid = error.msg.contains("rci.request response has no valid integer status")
    check invalid

  test "storage and RCI preserve empty list, status, and body answers":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[
      Frame(header: %*{"id": 1, "t": "ok"}, payload: "[]"),
      Frame(header: %*{"id": 2, "status": 503, "t": "ok"}, payload: "{\"error\":\"unavailable\"}"),
      Frame(header: %*{"id": 3, "status": 204, "t": "ok"}),
    ], recorder)
    let storage = backend.storage()
    let rci = backend.rci()
    let names = storage.list()
    let unavailable = rci.request(RciRequest(
      target: "node-1",
      `method`: "GET",
      path: "/status",
    ))
    let noContent = rci.request(RciRequest(
      target: "node-1",
      `method`: "GET",
      path: "/empty",
    ))

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    check (waitFor names).len == 0
    let unavailableResponse = waitFor unavailable
    check unavailableResponse.status == 503
    check unavailableResponse.body.isSome
    if unavailableResponse.body.isSome:
      check unavailableResponse.body.get == %*{"error": "unavailable"}
    let emptyResponse = waitFor noContent
    check emptyResponse.status == 204
    check emptyResponse.body.isNone

  test "storage rejects documents above one MiB as limit before making a call":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[], recorder)
    let storage = backend.storage()
    var errorCode = none(HostErrorCode)
    try:
      let pending = storage.put("large", repeat('x', 1_048_577))
      if waitFor withTimeout(pending, TestTimeoutMs):
        waitFor pending
    except HostError as error:
      errorCode = some(error.code)
    except ValueError:
      discard
    check errorCode == some(hcLimit)
    check recorder.frames.len == 0

when isMainModule:
  discard
