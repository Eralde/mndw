import std/[asyncdispatch, json, options, strutils]
import mndw/backend

var appBackend: Backend
var tickCount = 0
var repeatTimer: Timer
var requestTimerArmed = false
var processExitReason = "pending"

proc response(status: int, body: string): Response =
  Response(status: status, headers: %*{"content-type": ["text/plain"]}, body: body)

proc hostErrorMessage(error: ref HostError): string =
  # Debug Nim builds append an async traceback after the original host message.
  error.msg.splitLines()[0]

proc main() {.async.} =
  appBackend = newBackend()

  appBackend.http("arm", proc(request: Request): Future[Response] {.async.} =
    tickCount = 0
    repeatTimer = appBackend.every(1000, proc() = inc tickCount)
    await repeatTimer.ready
    return response(200, "armed")
  )
  appBackend.http("ticks", proc(request: Request): Future[Response] {.async.} =
    return response(200, $tickCount)
  )
  appBackend.http("cancel", proc(request: Request): Future[Response] {.async.} =
    repeatTimer.cancel()
    return response(200, "canceled")
  )
  appBackend.http("request-timer", proc(request: Request): Future[Response] {.async.} =
    requestTimerArmed = false
    let fired = newFuture[void]("request timer fired")
    let timer = request.after(500, proc() = fired.complete())
    await timer.ready
    requestTimerArmed = true
    await fired
    return response(200, "fired")
  )
  appBackend.http("request-timer-armed", proc(request: Request): Future[Response] {.async.} =
    return response(200, if requestTimerArmed: "armed" else: "pending")
  )
  appBackend.http("process-state", proc(request: Request): Future[Response] {.async.} =
    return response(200, processExitReason)
  )
  appBackend.http("storage-round-trip", proc(request: Request): Future[Response] {.async.} =
    let storage = request.storage()
    let document = repeat('d', 1_048_576)
    try:
      await storage.put("round-trip.json", document)
      let received = await storage.get("round-trip.json")
      let names = await storage.list()
      await storage.remove("round-trip.json")
      var missingCode = "missing-error"
      try:
        discard await storage.get("round-trip.json")
      except HostError as error:
        missingCode = hostErrorCodeName(error.code)
      let matched = received == document
      let listed = names == @["round-trip.json"]
      return response(200, $received.len & "|" & $matched & "|" & $listed & "|" & missingCode)
    except HostError as error:
      return response(500, hostErrorCodeName(error.code) & "|" & error.msg)
  )
  appBackend.http("storage-denied", proc(request: Request): Future[Response] {.async.} =
    try:
      discard await request.storage().get("not-permitted")
      return response(500, "expected-not_permitted")
    except HostError as error:
      return response(200, hostErrorCodeName(error.code))
  )
  appBackend.http("history-round-trip", proc(request: Request): Future[Response] {.async.} =
    let history = request.history()
    try:
      await history.writeSamples("wan", %*[{"values": {"up": 1, "rtt": 12.5}}])
      await history.writeSamples("wan", %*[{"values": {"up": 0, "rtt": newJNull()}}])
      await history.writeEvent("outages", %*{"type": "down"})
      let answer = await history.query("wan", HistoryQuery(
        fromMs: some(0'i64), toMs: some(3_600_000'i64), step: some("1h"),
      ))
      let events = await history.events("outages", HistoryEventsQuery(
        fromMs: some(0'i64), toMs: some(3_600_000'i64),
      ))
      let status = await history.status()
      let upCount = answer{"keys", "", "up", "count"}[0].getInt()
      let rttCount = answer{"keys", "", "rtt", "count"}[0].getInt()
      let upAverage = answer{"keys", "", "up", "avg"}[0].getFloat()
      let eventType = events{"events"}[0]{"type"}.getStr()
      return response(200, $upCount & "|" & $rttCount & "|" & $upAverage & "|" & eventType & "|" &
        $status{"enabled"}.getBool())
    except HostError as error:
      return response(500, hostErrorCodeName(error.code) & "|" & error.msg)
  )
  appBackend.http("rci-targets", proc(request: Request): Future[Response] {.async.} =
    try:
      let targets = await request.rci().targets()
      return response(200, "targets:" & $targets.len)
    except HostError as error:
      return response(200, hostErrorCodeName(error.code) & "|" & hostErrorMessage(error))
  )
  appBackend.http("rci-request", proc(request: Request): Future[Response] {.async.} =
    try:
      discard await request.rci().request(RciRequest(
        target: "router",
        `method`: "GET",
        path: "rci/show/version",
        body: some(%*{"probe": true}),
      ))
      return response(200, "unexpected-rci-response")
    except HostError as error:
      return response(200, hostErrorCodeName(error.code) & "|" & hostErrorMessage(error))
  )
  appBackend.websocket("big", proc(connection: Connection): Future[void] {.async.} =
    let message = await connection.receive()
    if message.isSome:
      await connection.send($message.get.payload.len)
  )
  appBackend.websocket("small", proc(connection: Connection): Future[void] {.async.} =
    discard await connection.receive()
  )
  appBackend.websocket("outbound", proc(connection: Connection): Future[void] {.async.} =
    await connection.send(repeat('o', 102_400))
  )
  appBackend.websocket("process", proc(connection: Connection): Future[void] {.async.} =
    let process = await connection.startProcess(ProcessSpec(path: "hold", stdout: "lines"))
    processExitReason = "running"
    let exit = await process.wait()
    processExitReason = exit.reason
  )

  appBackend.run()

when isMainModule:
  waitFor main()
