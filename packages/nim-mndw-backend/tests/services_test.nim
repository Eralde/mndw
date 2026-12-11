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

suite "host storage and RCI services":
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

  test "request-scoped storage calls preserve typed host errors without adding wire scope":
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
    if recorder.frames.len == 1:
      check not recorder.frames[0].header.hasKey("scope")

  test "request-scoped RCI calls preserve responses without adding wire scope":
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
    if recorder.frames.len == 1:
      check not recorder.frames[0].header.hasKey("scope")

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
      check not recorder.frames[0].header.hasKey("scope")
      check recorder.frames[1].header["t"].getStr == "cancel"
      check recorder.frames[1].header["id"] == recorder.frames[0].header["id"]

  test "backend RCI calls use the core call path and omit host scope":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[], recorder)
    discard backend.rci().targets()

    waitFor waitForFrames(recorder, 1)
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["op"].getStr == "rci.targets"
      check not recorder.frames[0].header.hasKey("scope")

  test "backend storage calls use the core call path and omit host scope":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[], recorder)
    discard backend.storage().get("state")

    waitFor waitForFrames(recorder, 1)
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["op"].getStr == "storage.get"
      check not recorder.frames[0].header.hasKey("scope")

  test "connection RCI calls carry the connection scope":
    let recorder = RecordingWriter()
    let backend = readyBackend(@[Frame(header: %*{"id": 1, "t": "ok"}, payload: "[]")], recorder)
    let connection = Connection(backend: backend, scope: newScope(%*{"sid": 5}))
    let pending = connection.rci().targets()

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    check (waitFor pending).len == 0
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check not recorder.frames[0].header.hasKey("scope")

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
