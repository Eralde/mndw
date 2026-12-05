import std/[asyncdispatch, json]

type
  ScopeState* = enum
    scopeOpen, scopeClosing, scopeClosed
  ScopeCallback* = proc() {.closure.}
  Scope* = ref object
    state*: ScopeState
    wireValue*: JsonNode
    active: int
    closeCallbacks: seq[ScopeCallback]
    done: Future[void]

proc newScope*(wireValue: JsonNode = nil): Scope =
  Scope(
    state: scopeOpen,
    wireValue: if wireValue.isNil: %"plugin" else: wireValue.copy(),
    done: newFuture[void]("mndw scope closed"),
  )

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

proc onClose*(scope: Scope, callback: ScopeCallback) =
  if scope.isNil or callback.isNil:
    return
  if scope.state == scopeOpen:
    scope.closeCallbacks.add(callback)
  else:
    callback()

proc close*(scope: Scope) =
  if scope.isNil or scope.state != scopeOpen:
    return
  scope.state = scopeClosing
  let callbacks = move(scope.closeCallbacks)
  for callback in callbacks:
    try:
      callback()
    except CatchableError:
      discard
  scope.finishIfIdle()

proc waitClosed*(scope: Scope): Future[void] {.async.} =
  if scope.isNil or scope.state == scopeClosed:
    return
  await scope.done
