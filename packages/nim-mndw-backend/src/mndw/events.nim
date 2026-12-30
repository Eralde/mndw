import std/[asyncdispatch, deques, json, options]
import ./private/[core, errors, scopes]

type
  EventsItemKind* = enum
    eventsItemEvent, eventsItemResync, eventsItemClosed, eventsItemCanceled
  EventsItem* = object
    kind*: EventsItemKind
    event*: JsonNode
    reason*: string
  NoticeTranslation* = tuple[language, text: string]
  NoticeSpec* = object
    key*: string
    level*: string
    text*: string
    texts*: seq[NoticeTranslation]
  EventsResponseHandler* = proc(event: CoreEvent) {.closure.}
  EventsSubscribeCall* = proc(fields: JsonNode,
      onResponse: EventsResponseHandler): Future[CoreEvent] {.closure.}
  EventsPublishCall* = proc(fields: JsonNode): Future[CoreEvent] {.closure.}
  EventsUnsubscribeCall* = proc(sid: uint64): Future[CoreEvent] {.closure.}
  EventsRegistrar* = proc(subscription: EventsSubscription, tag: uint64) {.closure.}
  EventsConsumeAction* = proc(sid: uint64): Future[void] {.closure.}
  EventsService* = ref object
    startCall: EventsSubscribeCall
    publishCall: EventsPublishCall
    unsubscribeCall: EventsUnsubscribeCall
    registerSubscription: EventsRegistrar
    consumeAction: EventsConsumeAction
    scope: Scope
  EventsSubscription* = ref object
    service: EventsService
    sid*: uint64
    topics*: seq[string]
    dropped*: Option[seq[string]]
    messages: Deque[EventsItem]
    waiter: Future[Option[EventsItem]]
    scopeCallbackId: uint64
    open: bool
    closing: bool
    scopeReleased: bool
    terminal: EventsItem

proc newEventsService*(startCall: EventsSubscribeCall, publishCall: EventsPublishCall,
    unsubscribeCall: EventsUnsubscribeCall,
    registerSubscription: EventsRegistrar, consumeAction: EventsConsumeAction, scope: Scope): EventsService =
  if startCall.isNil or publishCall.isNil or unsubscribeCall.isNil or registerSubscription.isNil or
      consumeAction.isNil or scope.isNil:
    raise newException(ValueError, "events service requires calls, streams and a scope")
  EventsService(
    startCall: startCall,
    publishCall: publishCall,
    unsubscribeCall: unsubscribeCall,
    registerSubscription: registerSubscription,
    consumeAction: consumeAction,
    scope: scope,
  )

proc publish*(service: EventsService, notice: NoticeSpec): Future[void] {.async.} =
  for index, translation in notice.texts:
    for previous in 0 ..< index:
      if notice.texts[previous].language == translation.language:
        var error = newException(HostError, "events.publish texts has a duplicate language: " & translation.language)
        error.code = hcBadRequest
        raise error

  var fields = %*{"key": notice.key, "level": notice.level, "text": notice.text}
  if notice.texts.len > 0:
    var translations = newJObject()
    for translation in notice.texts:
      translations[translation.language] = %translation.text
    fields["texts"] = translations
  discard await service.publishCall(fields)

proc requiredPositiveInt(header: JsonNode, key: string): uint64 =
  if not header.hasKey(key) or header[key].kind != JInt:
    raise newException(ProtocolError, "events.subscribe response has no integer " & key)
  let value = header[key].getBiggestInt
  if value <= 0:
    raise newException(ProtocolError, "events.subscribe response has invalid " & key)
  return uint64(value)

proc stringArray(header: JsonNode, key: string): seq[string] =
  if not header.hasKey(key) or header[key].kind != JArray:
    raise newException(ProtocolError, "events.subscribe response has no string array " & key)
  for item in header[key]:
    if item.kind != JString:
      raise newException(ProtocolError, "events.subscribe response has invalid " & key)
    result.add(item.getStr)

proc optionalStringArray(header: JsonNode, key: string): Option[seq[string]] =
  if not header.hasKey(key):
    return none(seq[string])
  return some(stringArray(header, key))

proc terminalItem(subscription: EventsSubscription): EventsItem =
  if subscription.terminal.kind in {eventsItemClosed, eventsItemCanceled}:
    return subscription.terminal
  return EventsItem(kind: eventsItemClosed, reason: "closed")

proc isOpen*(subscription: EventsSubscription): bool =
  not subscription.isNil and subscription.open

proc signalWaiter(subscription: EventsSubscription, item: EventsItem) =
  if not subscription.waiter.isNil and not subscription.waiter.finished:
    let waiter = subscription.waiter
    subscription.waiter = nil
    waiter.complete(some(item))

proc finishScope(subscription: EventsSubscription) =
  if subscription.scopeReleased:
    return
  subscription.scopeReleased = true
  if subscription.scopeCallbackId != 0:
    subscription.service.scope.removeOnClose(subscription.scopeCallbackId)
    subscription.scopeCallbackId = 0
  subscription.service.scope.release()

proc unsubscribeOnScopeClose(subscription: EventsSubscription): Future[void] {.async.} =
  try:
    discard await subscription.service.unsubscribeCall(subscription.sid)
  except CatchableError:
    discard

proc decodeItem(event: CoreEvent): EventsItem =
  if event.dataKind == CoreDataResync:
    let reason = case event.reason
      of CoreResyncStarted: "started"
      of CoreResyncCursorExpired: "cursor_expired"
      else: raise newException(ProtocolError, "events stream has an unknown resync reason")
    return EventsItem(kind: eventsItemResync, event: nil, reason: reason)
  if event.dataKind != CoreDataEvent:
    raise newException(ProtocolError, "events stream has an invalid data kind")
  let envelope = parseJson(event.payload)
  if envelope.kind != JObject or not envelope.hasKey("event") or envelope["event"].kind != JObject:
    raise newException(ProtocolError, "events stream item has no event object")
  return EventsItem(kind: eventsItemEvent, event: envelope["event"].copy())

proc subscribe*(service: EventsService, topics: seq[string], after = none(string)): Future[EventsSubscription] {.async.} =
  if topics.len == 0:
    var error = newException(HostError, "events topics are required")
    error.code = hcBadRequest
    raise error
  if not service.scope.retain():
    var error = newException(HostError, "resource scope is closing")
    error.code = hcCanceled
    raise error
  var keepScope = false
  try:
    var subscription: EventsSubscription
    let onResponse: EventsResponseHandler = proc(event: CoreEvent) =
      if event.header.len == 0:
        raise newException(ProtocolError, "events.subscribe response has no header")
      let header = parseJson(event.header)
      subscription = EventsSubscription(
        service: service,
        sid: requiredPositiveInt(header, "sid"),
        topics: stringArray(header, "topics"),
        dropped: optionalStringArray(header, "dropped"),
        messages: initDeque[EventsItem](),
        open: true,
      )
      service.registerSubscription(subscription, event.tag)
      subscription.scopeCallbackId = service.scope.addOnClose(proc() =
        subscription.open = false
        subscription.terminal = EventsItem(kind: eventsItemCanceled, reason: "canceled")
        subscription.signalWaiter(subscription.terminal)
        asyncCheck subscription.unsubscribeOnScopeClose()
      )

    let fields = %*{"topics": topics}
    if after.isSome:
      fields["after"] = %after.get
    fields["window"] = %1'u32
    let response = await service.startCall(fields, onResponse)
    if subscription.isNil:
      onResponse(response)
    keepScope = true
    return subscription
  finally:
    if not keepScope:
      service.scope.release()

proc receiveData*(subscription: EventsSubscription, event: CoreEvent): Future[void] {.async.} =
  if subscription.isNil or not subscription.open:
    await subscription.service.consumeAction(event.sid)
    return
  let item = decodeItem(event)
  if not subscription.waiter.isNil and not subscription.waiter.finished:
    subscription.signalWaiter(item)
    await subscription.service.consumeAction(subscription.sid)
  else:
    subscription.messages.addLast(item)

proc receiveClosed*(subscription: EventsSubscription, event: CoreEvent) =
  if subscription.isNil:
    return
  if subscription.open:
    subscription.open = false
    if event.code == CoreStatusCanceled or event.code == CoreStatusClosed or
        subscription.terminal.kind == eventsItemCanceled:
      subscription.terminal = EventsItem(kind: eventsItemCanceled, reason: "canceled")
    else:
      subscription.terminal = EventsItem(kind: eventsItemClosed, reason: "closed")
  if subscription.messages.len == 0:
    subscription.signalWaiter(subscription.terminal)
  subscription.finishScope()

proc next*(subscription: EventsSubscription, timeoutMs = -1): Future[Option[EventsItem]] {.async.} =
  if subscription.isNil:
    return none(EventsItem)
  if not subscription.waiter.isNil and not subscription.waiter.finished:
    var error = newException(HostError, "another task is already waiting for an events item")
    error.code = hcBusy
    raise error
  if subscription.messages.len > 0:
    let item = subscription.messages.popFirst()
    await subscription.service.consumeAction(subscription.sid)
    return some(item)
  if not subscription.open:
    return some(subscription.terminalItem())
  let waiter = newFuture[Option[EventsItem]]("mndw events next")
  subscription.waiter = waiter
  if timeoutMs < 0:
    return await waiter
  let completed = await withTimeout(waiter, timeoutMs)
  if completed or waiter.finished:
    return await waiter
  if subscription.waiter == waiter:
    subscription.waiter = nil
  return none(EventsItem)

proc close*(subscription: EventsSubscription): Future[void] {.async.} =
  if subscription.isNil or not subscription.open or subscription.closing:
    return
  subscription.closing = true
  try:
    discard await subscription.service.unsubscribeCall(subscription.sid)
  except CatchableError:
    subscription.closing = false
    raise
