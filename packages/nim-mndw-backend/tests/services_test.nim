import std/[asyncdispatch, json, options, os, sequtils, strutils, unittest]
import mndw/backend
import mndw/private/frame
import mndw/rci
import mndw/storage

const TestTimeoutMs = 100

type RecordingWriter = ref object
  frames: seq[Frame]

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
  check recorder.frames.mapIt(encodeFrame(it)) == fixtureWires(name, "guest")

proc unscopedCall(backend: Backend): ScopedCall =
  result = proc(operation: string, fields: JsonNode, payload: string): Future[Frame] {.closure.} =
    backend.call(operation, fields, payload)

suite "host storage and RCI services":
  test "storage calls match the shared fixture and preserve not_found":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(fixtureFrames("storage-calls", "host")), recordingWriter(recorder))
    let storage = newStorageService(unscopedCall(backend))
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

  test "storage.put encodes a one MiB document in one frame":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[Frame(header: %*{"id": 1, "t": "ok"})]),
      recordingWriter(recorder))
    let storage = newStorageService(unscopedCall(backend))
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

  test "request-scoped storage calls carry the request scope":
    let recorder = RecordingWriter()
    let answer = Frame(header: %*{
      "code": "not_found",
      "id": 1,
      "message": "missing",
      "t": "err",
    })
    let backend = newBackend(queuedReader(@[answer]), recordingWriter(recorder))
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
      check recorder.frames[0].header["scope"]["call"].getInt == 9

  test "request-scoped RCI calls carry the request scope":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[Frame(header: %*{
      "id": 1,
      "status": 200,
      "t": "ok",
    })]), recordingWriter(recorder))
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
      check recorder.frames[0].header["scope"]["call"].getInt == 10

  test "a storage call in flight is canceled with its connection scope":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[]), recordingWriter(recorder))
    let connection = Connection(backend: backend, scope: newScope(%*{"sid": 4}))
    let pending = connection.storage().get("slow")

    waitFor sleepAsync(10)
    connection.scope.close()
    var canceled = false
    try:
      if waitFor withTimeout(pending, TestTimeoutMs):
        discard waitFor pending
    except HostError as error:
      canceled = error.code == hcCanceled
    waitFor sleepAsync(10)
    check canceled
    check recorder.frames.len == 2
    if recorder.frames.len == 2:
      check recorder.frames[0].header["scope"]["sid"].getInt == 4
      check recorder.frames[1].header["t"].getStr == "cancel"
      check recorder.frames[1].header["id"] == recorder.frames[0].header["id"]

  test "an RCI call carries the backend scope":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[]), recordingWriter(recorder))
    discard backend.rci().targets()

    waitFor sleepAsync(10)
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["scope"].getStr == "plugin"

  test "backend storage calls carry the backend scope":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[]), recordingWriter(recorder))
    discard backend.storage().get("state")

    waitFor sleepAsync(10)
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["scope"].getStr == "plugin"

  test "connection RCI calls carry the connection scope":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[Frame(header: %*{"id": 1, "t": "ok"}, payload: "[]")]),
      recordingWriter(recorder))
    let connection = Connection(backend: backend, scope: newScope(%*{"sid": 5}))
    let pending = connection.rci().targets()

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    check (waitFor pending).len == 0
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check recorder.frames[0].header["scope"]["sid"].getInt == 5

  test "RCI calls match the shared fixture and preserve typed answers and errors":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(fixtureFrames("rci-calls", "host")), recordingWriter(recorder))
    let rci = newRciService(unscopedCall(backend))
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

  test "RCI request sends timeoutMs and JSON body in the defined frame fields":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[Frame(header: %*{
      "id": 1,
      "status": 202,
      "t": "ok",
    }, payload: "null")]), recordingWriter(recorder))
    let rci = newRciService(unscopedCall(backend))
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
    let backend = newBackend(queuedReader(@[Frame(header: %*{"id": 1, "status": 200, "t": "ok"})]),
      recordingWriter(recorder))
    let rci = newRciService(unscopedCall(backend))
    let pending = rci.request(RciRequest(target: "node-1", `method`: "GET", path: "rci/show/version",
      timeoutMs: some(0'i64)))

    check waitFor withTimeout(backend.readLoop(), TestTimeoutMs)
    discard waitFor pending
    check recorder.frames.len == 1
    if recorder.frames.len == 1:
      check not recorder.frames[0].header.hasKey("timeoutMs")

  test "storage and RCI preserve empty list, status, and body answers":
    let recorder = RecordingWriter()
    let backend = newBackend(queuedReader(@[
      Frame(header: %*{"id": 1, "t": "ok"}, payload: "[]"),
      Frame(header: %*{"id": 2, "status": 503, "t": "ok"}, payload: "{\"error\":\"unavailable\"}"),
      Frame(header: %*{"id": 3, "status": 204, "t": "ok"}),
    ]), recordingWriter(recorder))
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
    let backend = newBackend(queuedReader(@[]), recordingWriter(recorder))
    let storage = newStorageService(unscopedCall(backend))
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
