import std/[asyncdispatch, json, tables]
import ./[calls, frame, scopes]

type
  TimerCallback* = proc() {.closure.}
  Timer* = ref object
    id*: int64
    ready*: Future[void]
    manager: TimerManager
    scope: Scope
    callback: TimerCallback
    afterMs: int64
    everyMs: int64
    canceled: bool
    cancelRequested: bool
    acknowledged: bool
    failed: bool
    pendingTicks: int
  TimerRegistry* = ref object
    nextId: int64
    timers: Table[int64, Timer]
  TimerManager* = ref object
    mode: string
    call: ScopedCall
    cancelCall: ScopedCall
    registry: TimerRegistry

proc newTimerRegistry*(): TimerRegistry =
  TimerRegistry(nextId: 1, timers: initTable[int64, Timer]())

proc newTimerManager*(clockMode: string, call: ScopedCall,
    registry: TimerRegistry = nil, cancelCall: ScopedCall = nil): TimerManager =
  if clockMode notin ["local", "host"] or call.isNil:
    raise newException(ValueError, "timer manager needs a clock mode and host call")
  TimerManager(
    mode: clockMode,
    call: call,
    cancelCall: cancelCall,
    registry: if registry.isNil: newTimerRegistry() else: registry,
  )

proc setClockMode*(manager: TimerManager, clockMode: string) =
  if clockMode notin ["local", "host"] or manager.registry.timers.len > 0:
    raise newException(ValueError, "timer clock mode is invalid or timers are already active")
  manager.mode = clockMode

proc removeTimer(timer: Timer) =
  if timer.isNil or timer.canceled:
    return
  timer.canceled = true
  if timer.manager.registry.timers.hasKey(timer.id):
    timer.manager.registry.timers.del(timer.id)
  timer.scope.release()

proc cancelRemote(timer: Timer): Future[void] {.async.} =
  try:
    let cancelCall = if timer.manager.cancelCall.isNil: timer.manager.call else: timer.manager.cancelCall
    discard await cancelCall("timer.cancel", %*{"timerId": timer.id}, "")
  except CatchableError:
    discard

proc cancel*(timer: Timer) =
  if timer.isNil or timer.canceled:
    return
  if not timer.ready.finished:
    var error = newException(HostError, "timer was canceled before it became ready")
    error.code = hcCanceled
    timer.ready.fail(error)
  let wasAcknowledged = timer.acknowledged
  let isHostClock = timer.manager.mode == "host"
  if isHostClock and not wasAcknowledged:
    timer.cancelRequested = true
  timer.removeTimer()
  if isHostClock and wasAcknowledged:
    asyncCheck timer.cancelRemote()

proc fireTimer(timer: Timer) =
  if timer.isNil or timer.canceled or timer.failed or not timer.acknowledged:
    return
  try:
    timer.callback()
  except CatchableError:
    discard
  if timer.everyMs == 0:
    timer.removeTimer()

proc setRemoteTimer(timer: Timer): Future[void] {.async.} =
  try:
    discard await timer.manager.call("timer.set", %*{
      "afterMs": timer.afterMs,
      "everyMs": timer.everyMs,
      "timerId": timer.id,
    }, "")
    if timer.canceled:
      if timer.cancelRequested:
        asyncCheck timer.cancelRemote()
      return
    timer.acknowledged = true
    if not timer.ready.finished:
      timer.ready.complete()
    let pending = timer.pendingTicks
    timer.pendingTicks = 0
    for _ in 0 ..< pending:
      timer.fireTimer()
  except CatchableError as error:
    timer.failed = true
    if not timer.ready.finished:
      timer.ready.fail(error)
    timer.removeTimer()
    if timer.cancelRequested:
      asyncCheck timer.cancelRemote()

proc sleepMilliseconds(delayMs: int64): Future[void] {.async.} =
  var remaining = delayMs
  while remaining > 0:
    let chunk = int(min(remaining, int64(high(cint))))
    await sleepAsync(chunk)
    remaining -= int64(chunk)

proc localTimer(timer: Timer): Future[void] {.async.} =
  if timer.afterMs > 0:
    await sleepMilliseconds(timer.afterMs)
  while not timer.canceled:
    timer.fireTimer()
    if timer.everyMs == 0 or timer.canceled:
      return
    await sleepMilliseconds(timer.everyMs)

proc createTimer(manager: TimerManager, scope: Scope, afterMs, everyMs: int64,
    callback: TimerCallback): Timer =
  if manager.isNil or scope.isNil or callback.isNil or afterMs < 0 or everyMs < 0:
    raise newException(ValueError, "timer delay, repeat interval and callback are invalid")
  if not scope.retain():
    var error = newException(HostError, "resource scope is closing")
    error.code = hcCanceled
    raise error
  let id = manager.registry.nextId
  inc manager.registry.nextId
  if manager.registry.nextId <= 0:
    manager.registry.nextId = 1
  let timer = Timer(
    id: id,
    ready: newFuture[void]("mndw timer ready"),
    manager: manager,
    scope: scope,
    callback: callback,
    afterMs: afterMs,
    everyMs: everyMs,
  )
  result = timer
  manager.registry.timers[id] = timer
  scope.onClose(proc() = timer.cancel())
  if manager.mode == "host":
    asyncCheck timer.setRemoteTimer()
  else:
    timer.acknowledged = true
    timer.ready.complete()
    asyncCheck timer.localTimer()

proc after*(manager: TimerManager, scope: Scope, delayMs: int64,
    callback: TimerCallback): Timer =
  manager.createTimer(scope, delayMs, 0, callback)

proc every*(manager: TimerManager, scope: Scope, intervalMs: int64,
    callback: TimerCallback): Timer =
  if intervalMs <= 0:
    raise newException(ValueError, "repeat interval must be positive")
  manager.createTimer(scope, intervalMs, intervalMs, callback)

proc handleFrame*(manager: TimerManager, frame: Frame): Future[void] {.async.} =
  if frame.header["t"].getStr != "timer" or not frame.header.hasKey("timerId") or
      frame.header["timerId"].kind != JInt:
    raise newException(ProtocolError, "invalid timer frame")
  let timerId = frame.header["timerId"].getBiggestInt
  if manager.registry.timers.hasKey(timerId):
    let timer = manager.registry.timers[timerId]
    if timer.acknowledged:
      timer.fireTimer()
    elif not timer.failed:
      inc timer.pendingTicks
