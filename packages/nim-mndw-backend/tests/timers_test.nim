import std/[asyncdispatch, json, sequtils, unittest]
import mndw/private/[calls, frame, scopes, timers]

type TimerCallLog = ref object
  operations: seq[string]
  fields: seq[JsonNode]
  setAnswer: Future[Frame]
  setScope: Scope

proc fakeCall(log: TimerCallLog): ScopedCall =
  result = proc(operation: string, fields: JsonNode, payload: string): Future[Frame] {.async.} =
    log.operations.add(operation)
    log.fields.add(fields.copy())
    if operation == "timer.set" and log.setAnswer != nil:
      if not log.setScope.isNil:
        let setAnswer = log.setAnswer
        log.setScope.onClose(proc() =
          if not setAnswer.finished:
            var error = newException(HostError, "resource scope ended")
            error.code = hcCanceled
            setAnswer.fail(error)
        )
      return await log.setAnswer
    if operation == "timer.cancel":
      return Frame(header: %*{"cancelled": true, "id": 2, "t": "ok"})
    return Frame(header: %*{"id": 1, "t": "ok"})

suite "backend timers":
  test "closing a local timer scope stops its repeating callback":
    let manager = newTimerManager("local", fakeCall(TimerCallLog()))
    let scope = newScope(%"plugin")
    var ticks = 0
    discard manager.every(scope, 1, proc() = inc ticks)
    waitFor sleepAsync(4)
    scope.close()
    let ticksAtClose = ticks
    waitFor sleepAsync(5)

    check ticksAtClose > 0
    check ticks == ticksAtClose

  test "host clock timer waits for set acknowledgement, repeats, and stops after cancel":
    let log = TimerCallLog(setAnswer: newFuture[Frame]("timer set response"))
    let manager = newTimerManager("host", fakeCall(log))
    let scope = newScope(%"plugin")
    var ticks = 0
    let timer = manager.every(scope, 1000, proc() = inc ticks)

    waitFor manager.handleFrame(Frame(header: %*{"atMs": 1000, "t": "timer", "timerId": timer.id}))
    check ticks == 0
    log.setAnswer.complete(Frame(header: %*{"id": 1, "t": "ok"}))
    waitFor timer.ready
    waitFor manager.handleFrame(Frame(header: %*{"atMs": 1000, "t": "timer", "timerId": timer.id}))
    waitFor manager.handleFrame(Frame(header: %*{"atMs": 2000, "t": "timer", "timerId": timer.id}))
    check ticks == 3

    timer.cancel()
    waitFor manager.handleFrame(Frame(header: %*{"atMs": 3000, "t": "timer", "timerId": timer.id}))
    check ticks == 3
    check log.operations.count("timer.set") == 1
    check log.operations.count("timer.cancel") == 1

  test "cancel during set sends cancel after the host acknowledges the timer":
    let log = TimerCallLog(setAnswer: newFuture[Frame]("timer set response"))
    let manager = newTimerManager("host", fakeCall(log))
    let timer = manager.after(newScope(%"plugin"), 1000, proc() = discard)
    timer.cancel()
    log.setAnswer.complete(Frame(header: %*{"id": 1, "t": "ok"}))

    waitFor sleepAsync(1)

    check log.operations == @["timer.set", "timer.cancel"]

  test "scope close fails readiness for a timer waiting on host acknowledgement":
    let scope = newScope(%"plugin")
    let log = TimerCallLog(setAnswer: newFuture[Frame]("timer set response"), setScope: scope)
    let manager = newTimerManager("host", fakeCall(log))
    let timer = manager.every(scope, 1000, proc() = discard)
    scope.close()

    var canceled = false
    try:
      waitFor timer.ready
    except HostError as error:
      canceled = error.code == hcCanceled
    check canceled
    waitFor sleepAsync(1)
    check log.operations == @["timer.set", "timer.cancel"]

