import std/[asyncdispatch, json, tables]
import ./[core, errors, scopes]

const MinRepeatIntervalMs* = 100'i64
  ## The smallest period the host accepts for a repeating timer (PROTOCOL.md, timers).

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
    setTag: uint64
    scopeCallbackId: uint64
    canceled: bool
    cancelRequested: bool
    acknowledged: bool
    failed: bool
    pendingTicks: seq[CoreEvent]
  TimerRegistry* = ref object
    nextId: int64
    timers: Table[int64, Timer]
  TimerManager* = ref object
    call: CoreCall
    registry: TimerRegistry

proc newTimerRegistry*(): TimerRegistry =
  TimerRegistry(nextId: 1, timers: initTable[int64, Timer]())

proc newTimerManager*(call: CoreCall, registry: TimerRegistry = nil): TimerManager =
  ## Every timer is a host timer: core owns its wire calls and dispatches firing events.
  if call.isNil:
    raise newException(ValueError, "timer manager needs a core call")
  TimerManager(
    call: call,
    registry: if registry.isNil: newTimerRegistry() else: registry,
  )

proc removeTimer(timer: Timer) =
  if timer.isNil or timer.canceled:
    return
  timer.canceled = true
  timer.scope.removeOnClose(timer.scopeCallbackId)
  if timer.manager.registry.timers.hasKey(timer.id):
    timer.manager.registry.timers.del(timer.id)
  timer.scope.release()

proc cancelRemote(timer: Timer): Future[void] {.async.} =
  try:
    discard await timer.manager.call("timer.cancel", %*{"timerId": timer.id}, "")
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
  if not wasAcknowledged:
    timer.cancelRequested = true
  timer.removeTimer()
  if wasAcknowledged:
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
    let response = await timer.manager.call("timer.set", %*{
      "afterMs": timer.afterMs,
      "everyMs": timer.everyMs,
      "timerId": timer.id,
    }, "")
    timer.setTag = response.tag
    if timer.canceled:
      if timer.cancelRequested:
        asyncCheck timer.cancelRemote()
      return
    timer.acknowledged = true
    if not timer.ready.finished:
      timer.ready.complete()
    let pending = timer.pendingTicks
    timer.pendingTicks.setLen(0)
    for event in pending:
      if event.tag == timer.setTag:
        timer.fireTimer()
  except CatchableError as error:
    timer.failed = true
    if not timer.ready.finished:
      timer.ready.fail(error)
    timer.removeTimer()
    if timer.cancelRequested:
      asyncCheck timer.cancelRemote()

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
  timer.scopeCallbackId = scope.addOnClose(proc() = timer.cancel())
  asyncCheck timer.setRemoteTimer()

proc after*(manager: TimerManager, scope: Scope, delayMs: int64,
    callback: TimerCallback): Timer =
  manager.createTimer(scope, delayMs, 0, callback)

proc every*(manager: TimerManager, scope: Scope, intervalMs: int64,
    callback: TimerCallback): Timer =
  if intervalMs < MinRepeatIntervalMs:
    raise newException(ValueError, "repeat interval must be at least " & $MinRepeatIntervalMs & " ms")
  manager.createTimer(scope, intervalMs, intervalMs, callback)

proc handleEvent*(manager: TimerManager, event: CoreEvent) =
  if event.kind != CoreEventTimer or event.id > uint64(high(int64)):
    raise newException(ProtocolError, "invalid core timer event")
  let timerId = int64(event.id)
  if manager.registry.timers.hasKey(timerId):
    let timer = manager.registry.timers[timerId]
    if timer.acknowledged:
      if event.tag == timer.setTag:
        timer.fireTimer()
    elif not timer.failed:
      timer.pendingTicks.add(event)
