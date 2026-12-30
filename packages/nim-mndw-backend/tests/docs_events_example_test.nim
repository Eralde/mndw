import std/[asyncdispatch, json, monotimes, options, strutils, times]
import mndw/backend

const cursorName = "last-event-id.json"

var
  lastEventId = ""
  savedEventId = ""
  lastSavedAt = getMonoTime()
  savingCursor = false
  saveAgain = false
  stopping = false

proc saveCursor(backend: Backend, force = false): Future[void] {.async.} =
  if lastEventId.len == 0 or lastEventId == savedEventId:
    return
  if not force and getMonoTime() - lastSavedAt < initDuration(minutes = 1):
    return
  if savingCursor:
    saveAgain = true
    return

  savingCursor = true
  saveAgain = false
  let snapshot = lastEventId
  var wrote = false
  try:
    await backend.storage().put(cursorName, $(%*{"id": snapshot}))
    savedEventId = snapshot
    lastSavedAt = getMonoTime()
    wrote = true
  except CatchableError as error:
    stderr.writeLine("events storage save failed: " & error.msg)
  savingCursor = false
  if wrote and (saveAgain or (stopping and lastEventId != savedEventId)):
    await saveCursor(backend, force = true)

proc readCurrentWanState() =
  stderr.writeLine("events cursor expired; read current WAN state")

proc readWanEvents(backend: Backend): Future[void] {.async.} =
  while not stopping:
    var subscription: EventsSubscription
    try:
      let after = if lastEventId.len > 0: some(lastEventId) else: none(string)
      subscription = await backend.events().subscribe(@["wan"], after = after)
    except CatchableError as error:
      stderr.writeLine("events subscribe failed: " & error.msg)
      await sleepAsync(60_000)
      continue

    try:
      while not stopping:
        let next = await subscription.next()
        if next.isNone:
          continue
        let item = next.get
        case item.kind
        of eventsItemEvent:
          # Handle the event before advancing the cursor.
          stderr.writeLine("event " & item.event["topic"].getStr)
          if item.event.hasKey("id") and item.event["id"].kind == JString:
            lastEventId = item.event["id"].getStr
            await saveCursor(backend)
        of eventsItemResync:
          if item.reason == "cursor_expired":
            readCurrentWanState()
        of eventsItemClosed:
          await sleepAsync(60_000)
          break
        of eventsItemCanceled:
          return
    except CatchableError as error:
      stderr.writeLine("events read failed: " & error.msg)
      if subscription.isOpen:
        try:
          await subscription.close()
        except CatchableError as closeError:
          stderr.writeLine("events close failed: " & closeError.msg)
      await sleepAsync(60_000)

proc loadCursor(backend: Backend): Future[void] {.async.} =
  try:
    let document = parseJson(await backend.storage().get(cursorName))
    if document.kind == JObject and document.hasKey("id") and document["id"].kind == JString:
      lastEventId = document["id"].getStr
      savedEventId = lastEventId
  except HostError as error:
    if error.code != hcNotFound:
      stderr.writeLine("events cursor load failed: " & error.msg)
  except CatchableError as error:
    stderr.writeLine("events cursor load failed: " & error.msg)
  lastSavedAt = getMonoTime()
  discard backend.every(60_000, proc() = asyncCheck saveCursor(backend))
  asyncCheck readWanEvents(backend)

when isMainModule and not defined(mndwBackendTests):
  let service = newBackend()
  service.onReady(proc(backend: Backend): Future[void] {.async.} =
    await loadCursor(backend)
  )
  service.onShutdown(proc(backend: Backend, deadlineMs: int64, reason: string): Future[void] {.async.} =
    discard deadlineMs
    discard reason
    stopping = true
    await saveCursor(backend, force = true)
  )
  service.run()
