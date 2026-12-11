import std/[asyncdispatch, json]

type
  ScopeState* = enum
    scopeOpen, scopeClosing, scopeClosed
  ScopeCallback* = proc() {.closure.}
  ScopeCallbackEntry = object
    id: uint64
    callback: ScopeCallback
  Scope* = ref object
    state: ScopeState
    wireValue: JsonNode
    active: int
    closeCallbacks: seq[ScopeCallbackEntry]
    nextCloseCallbackId: uint64
    done: Future[void]

proc newScope*(wireValue: JsonNode = nil): Scope =
  Scope(
    state: scopeOpen,
    wireValue: if wireValue.isNil: %"plugin" else: wireValue.copy(),
    nextCloseCallbackId: 1,
    done: newFuture[void]("mndw scope closed"),
  )

proc scopeState*(scope: Scope): ScopeState =
  if scope.isNil:
    return scopeClosed
  scope.state

proc scopeWireValue*(scope: Scope): lent JsonNode =
  scope.wireValue

proc retain*(scope: Scope): bool =
  if scope.isNil or scope.state != scopeOpen:
    return false
  inc scope.active
  true

proc finishIfIdle(scope: Scope) =
  if scope.state == scopeClosing and scope.active == 0:
    scope.state = scopeClosed
    if not scope.done.finished:
      scope.done.complete()

proc release*(scope: Scope) =
  if scope.isNil or scope.active == 0:
    return
  dec scope.active
  scope.finishIfIdle()

proc addOnClose*(scope: Scope, callback: ScopeCallback): uint64 =
  if scope.isNil or callback.isNil:
    return 0
  if scope.state == scopeOpen:
    if scope.nextCloseCallbackId == 0:
      raise newException(ValueError, "scope callback id space is exhausted")
    result = scope.nextCloseCallbackId
    if result == high(uint64):
      scope.nextCloseCallbackId = 0
    else:
      inc scope.nextCloseCallbackId
    scope.closeCallbacks.add(ScopeCallbackEntry(id: result, callback: callback))
  else:
    callback()

proc onClose*(scope: Scope, callback: ScopeCallback) =
  discard scope.addOnClose(callback)

proc removeOnClose*(scope: Scope, callbackId: uint64) =
  if scope.isNil or callbackId == 0:
    return
  var index = scope.closeCallbacks.high
  while index >= 0:
    if scope.closeCallbacks[index].id == callbackId:
      scope.closeCallbacks.delete(index)
      return
    dec index

proc pendingCloseCallbacks*(scope: Scope): int =
  if not scope.isNil:
    return scope.closeCallbacks.len

proc close*(scope: Scope) =
  if scope.isNil or scope.state != scopeOpen:
    return
  scope.state = scopeClosing
  let callbacks = move(scope.closeCallbacks)
  for entry in callbacks:
    try:
      entry.callback()
    except CatchableError:
      discard
  scope.finishIfIdle()

proc waitClosed*(scope: Scope): Future[void] {.async.} =
  if scope.isNil or scope.state == scopeClosed:
    return
  await scope.done
