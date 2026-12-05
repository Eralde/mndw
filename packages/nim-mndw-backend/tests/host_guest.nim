import std/[asyncdispatch, json, options, strutils]
import mndw/backend

var appBackend: Backend
var tickCount = 0
var repeatTimer: Timer
var requestTimerArmed = false
var processExitReason = "pending"

proc response(status: int, body: string): Response =
  Response(status: status, headers: %*{"content-type": ["text/plain"]}, body: body)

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

  appBackend.websocket("big", proc(connection: Connection): Future[void] {.async.} =
    let message = await connection.receive()
    if message.isSome:
      await connection.send($message.get.payload.len)
  , maxMessageBytes = 2_097_152)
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
