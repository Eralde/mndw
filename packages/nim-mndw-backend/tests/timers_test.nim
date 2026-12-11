import std/[asyncdispatch, json, unittest]
import mndw/private/[core, errors, scopes, timers]

type TimerCallLog = ref object
  operations: seq[string]
  fields: seq[JsonNode]
  setAnswer: Future[CoreEvent]
  changed: Future[void]
  setTag: uint64
  cancelTag: uint64

proc fakeCall(log: TimerCallLog): CoreCall =
  result = proc(operation: string, fields: JsonNode, payload: string): Future[CoreEvent] {.async.} =
    if log.changed.isNil:
      log.changed = newFuture[void]("timer call change")
    let changed = log.changed
    log.changed = newFuture[void]("timer call change")
    log.operations.add(operation)
    log.fields.add(fields.copy())
    changed.complete()
    if operation == "timer.set":
      return await log.setAnswer
    if operation == "timer.cancel":
      return CoreEvent(kind: CoreEventCallResult, id: 2, tag: log.cancelTag, timerCanceled: true)
    raise newException(ValueError, "unexpected timer operation: " & operation)

proc waitForOperations(log: TimerCallLog, count: int): Future[void] {.async.} =
  while log.operations.len < count:
    let changed = log.changed
    if changed.isNil or not await withTimeout(changed, 100):
      return

suite "backend timers":
  test "fired and canceled timers remove their plugin-scope close callbacks":
    let scope = newScope(%"plugin")
    var cancelCount = 0
    let cancelsFinished = newFuture[void]("all timer cancellations completed")
    let call: CoreCall = proc(operation: string, fields: JsonNode, payload: string): Future[CoreEvent] {.async.} =
      discard payload
      let timerId = uint64(fields["timerId"].getBiggestInt)
      if operation == "timer.cancel":
        inc cancelCount
        if cancelCount == 10_000:
          cancelsFinished.complete()
      return CoreEvent(kind: CoreEventCallResult, id: timerId, tag: timerId, timerCanceled: true)
    let manager = newTimerManager(call)
    var ticks = 0

    for index in 0 ..< 10_000:
      let timer = manager.every(scope, 100, proc() = inc ticks)
      waitFor timer.ready
      manager.handleEvent(CoreEvent(kind: CoreEventTimer, id: uint64(timer.id), tag: uint64(timer.id)))
      timer.cancel()

    check waitFor withTimeout(cancelsFinished, 1_000)
    check ticks == 10_000
    check cancelCount == 10_000
    check scope.pendingCloseCallbacks() == 0

  test "a timer waits for matching set acknowledgement and ignores unrelated firing tags":
    let log = TimerCallLog(
      setAnswer: newFuture[CoreEvent]("timer set response"),
      setTag: 7,
      cancelTag: 8,
    )
    let manager = newTimerManager(fakeCall(log))
    let scope = newScope(%"plugin")
    var ticks = 0
    let timer = manager.every(scope, 1000, proc() = inc ticks)

    check log.operations == @["timer.set"]
    if log.fields.len == 1:
      check log.fields[0]["timerId"].getInt == timer.id
      check log.fields[0]["afterMs"].getInt == 1000
      check log.fields[0]["everyMs"].getInt == 1000

    manager.handleEvent(CoreEvent(kind: CoreEventTimer, id: uint64(timer.id), tag: 99, atMs: 999))
    manager.handleEvent(CoreEvent(kind: CoreEventTimer, id: uint64(timer.id), tag: log.setTag, atMs: 1000))
    check ticks == 0
    log.setAnswer.complete(CoreEvent(kind: CoreEventCallResult, id: 1, tag: log.setTag))
    waitFor timer.ready
    check ticks == 1

    manager.handleEvent(CoreEvent(kind: CoreEventTimer, id: uint64(timer.id), tag: log.setTag, atMs: 2000))
    manager.handleEvent(CoreEvent(kind: CoreEventTimer, id: uint64(timer.id), tag: log.setTag, atMs: 3000))
    check ticks == 3

    timer.cancel()
    waitFor waitForOperations(log, 2)
    manager.handleEvent(CoreEvent(kind: CoreEventTimer, id: uint64(timer.id), tag: log.setTag, atMs: 4000))
    check ticks == 3
    check log.operations == @["timer.set", "timer.cancel"]

  test "cancel during set sends cancel only after the set acknowledgement":
    let log = TimerCallLog(
      setAnswer: newFuture[CoreEvent]("timer set response"),
      setTag: 11,
      cancelTag: 12,
    )
    let manager = newTimerManager(fakeCall(log))
    let timer = manager.after(newScope(%"plugin"), 1000, proc() = discard)
    timer.cancel()
    check log.operations == @["timer.set"]

    log.setAnswer.complete(CoreEvent(kind: CoreEventCallResult, id: 1, tag: log.setTag))
    waitFor waitForOperations(log, 2)
    check log.operations == @["timer.set", "timer.cancel"]
    if log.fields.len == 2:
      check log.fields[1]["timerId"].getInt == timer.id

  test "scope close cancels readiness but waits for set acknowledgement before remote cancel":
    let scope = newScope(%"plugin")
    let log = TimerCallLog(
      setAnswer: newFuture[CoreEvent]("timer set response"),
      setTag: 21,
      cancelTag: 22,
    )
    let manager = newTimerManager(fakeCall(log))
    let timer = manager.every(scope, 1000, proc() = discard)
    scope.close()

    var canceled = false
    try:
      waitFor timer.ready
    except HostError as error:
      canceled = error.code == hcCanceled
    check canceled
    check log.operations == @["timer.set"]

    log.setAnswer.complete(CoreEvent(kind: CoreEventCallResult, id: 1, tag: log.setTag))
    waitFor waitForOperations(log, 2)
    check log.operations == @["timer.set", "timer.cancel"]

