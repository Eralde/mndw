import std/[json, options, os, strutils, unittest]
import mndw/events
import mndw/private/[core, errors, scopes]

include ./docs_notice_example

type EventHarness = ref object
  nextSid: uint64
  registered: EventsSubscription
  consumed: int
  unsubscribed: int
  failUnsubscribe: bool
  failSubscribe: bool
  failPublish: bool
  lastFields: JsonNode
  responseTopics: seq[string]
  droppedTopics: seq[string]

proc newHarness(scope: Scope, failUnsubscribe = false, responseTopics: seq[string] = @[],
    droppedTopics: seq[string] = @[], failSubscribe = false,
    failPublish = false): tuple[service: EventsService, state: EventHarness] =
  let state = EventHarness(
    nextSid: 1,
    failUnsubscribe: failUnsubscribe,
    failSubscribe: failSubscribe,
    failPublish: failPublish,
    responseTopics: responseTopics,
    droppedTopics: droppedTopics,
  )
  let startCall: EventsSubscribeCall = proc(fields: JsonNode,
      onResponse: EventsResponseHandler): Future[CoreEvent] {.async.} =
    state.lastFields = fields.copy()
    if state.failSubscribe:
      var error = newException(HostError, "subscription was refused")
      error.code = hcLimit
      raise error
    var responseHeader = %*{"sid": state.nextSid, "topics": fields["topics"]}
    if state.responseTopics.len > 0:
      responseHeader["topics"] = %state.responseTopics
    if state.droppedTopics.len > 0:
      responseHeader["dropped"] = %state.droppedTopics
    let response = CoreEvent(
      tag: state.nextSid,
      header: $responseHeader,
    )
    onResponse(response)
    inc state.nextSid
    return response
  let unsubscribeCall: EventsUnsubscribeCall = proc(sid: uint64): Future[CoreEvent] {.async.} =
    inc state.unsubscribed
    if state.failUnsubscribe:
      raise newException(HostError, "host connection closed")
    return CoreEvent(code: CoreStatusOk, sid: sid)
  let publishCall: EventsPublishCall = proc(fields: JsonNode): Future[CoreEvent] {.async.} =
    state.lastFields = fields.copy()
    if state.failPublish:
      var error = newException(HostError, "bad_request: key: must be lowercase")
      error.code = hcBadRequest
      raise error
    return CoreEvent(code: CoreStatusOk)
  let register: EventsRegistrar = proc(subscription: EventsSubscription, tag: uint64) =
    discard tag
    state.registered = subscription
  let consume: EventsConsumeAction = proc(sid: uint64): Future[void] {.async.} =
    discard sid
    inc state.consumed
  (newEventsService(startCall, publishCall, unsubscribeCall, register, consume, scope), state)

proc eventFrame(sid: uint64, id: string): CoreEvent =
  CoreEvent(
    sid: sid,
    streamKind: CoreStreamEvents,
    dataKind: CoreDataEvent,
    payload: $(%*{
      "type": "event",
      "event": {
        "id": id,
        "ts": 1,
        "topic": "wan.connected",
        "source": "hook",
        "payload": {"up": true},
        "future": true,
      },
    }),
  )

suite "backend events service":
  test "notice guide example handles a daemon refusal":
    let (service, state) = newHarness(newScope(), failPublish = true)
    check not waitFor sendTestNotice(service)
    check state.lastFields == %*{
      "key": "test",
      "level": "info",
      "text": "Test notice from the plugin",
      "texts": {"ru": "Проверочное сообщение от плагина"},
    }

  test "duplicate notice translation language is refused before publish":
    let (service, state) = newHarness(newScope())
    var code = hcInternal
    var message = ""
    try:
      waitFor service.publish(NoticeSpec(
        key: "backup.failed",
        level: "error",
        text: "Backup failed: disk not found",
        texts: @[("en", "first"), ("en", "second")],
      ))
    except HostError as error:
      code = error.code
      message = error.msg
    check code == hcBadRequest
    check message.splitLines()[0] == "events.publish texts has a duplicate language: en"
    check state.lastFields.isNil

  test "publish waits for the event service and serializes notice fields":
    let (service, state) = newHarness(newScope())
    waitFor service.publish(NoticeSpec(
      key: "backup.failed",
      level: "error",
      text: "Backup failed: disk not found",
      texts: @[("en", "Backup failed: disk not found"), ("pt-br", "Falha no backup: disco nao encontrado")],
    ))
    check state.lastFields == %*{
      "key": "backup.failed",
      "level": "error",
      "text": "Backup failed: disk not found",
      "texts": {"en": "Backup failed: disk not found", "pt-br": "Falha no backup: disco nao encontrado"},
    }

  test "subscription passes cursor and topics and only credits items when taken":
    let (service, state) = newHarness(newScope())
    let subscription = waitFor service.subscribe(@["wan"], some("event-4"))

    check state.lastFields == %*{"after": "event-4", "topics": @["wan"], "window": 1}
    check subscription.sid == 1
    check subscription.topics == @["wan"]

    waitFor subscription.receiveData(eventFrame(1, "event-5"))
    check state.consumed == 0
    let item = waitFor subscription.next()
    check item.isSome
    if item.isSome:
      check item.get.kind == eventsItemEvent
      check item.get.event["id"].getStr == "event-5"
      check item.get.event["future"].getBool
    check state.consumed == 1

  test "a second reader is busy and a timed-out read keeps the next event":
    let (service, state) = newHarness(newScope())
    let subscription = waitFor service.subscribe(@["wan"])
    let waiting = subscription.next()
    var busy = false
    try:
      discard waitFor subscription.next()
    except HostError as error:
      busy = error.code == hcBusy
    check busy

    waitFor subscription.receiveData(eventFrame(1, "event-1"))
    check (waitFor waiting).get.event["id"].getStr == "event-1"
    check (waitFor subscription.next(5)).isNone
    waitFor subscription.receiveData(eventFrame(1, "event-2"))
    check state.consumed == 1
    check (waitFor subscription.next()).get.event["id"].getStr == "event-2"
    check state.consumed == 2

  test "close frees the subscription and the same service can subscribe again":
    let (service, state) = newHarness(newScope())
    let first = waitFor service.subscribe(@["wan"])
    waitFor first.close()
    check state.unsubscribed == 1
    first.receiveClosed(CoreEvent(code: CoreStatusOk, sid: first.sid))
    check (waitFor first.next()).get.kind == eventsItemClosed

    let second = waitFor service.subscribe(@["wan"])
    check second.sid == 2
    check second.isOpen

  test "overlapping close calls send only one unsubscribe":
    let (service, state) = newHarness(newScope())
    let subscription = waitFor service.subscribe(@["wan"])
    let firstClose = subscription.close()
    let secondClose = subscription.close()
    waitFor firstClose
    waitFor secondClose

    check state.unsubscribed == 1
    subscription.receiveClosed(CoreEvent(code: CoreStatusOk, sid: subscription.sid))
    check (waitFor subscription.next()).get.kind == eventsItemClosed

  test "scope cancellation wakes a reader with canceled":
    let scope = newScope()
    let (service, state) = newHarness(scope)
    let subscription = waitFor service.subscribe(@["wan"])
    let waiting = subscription.next()
    scope.close()

    let item = waitFor waiting
    check item.isSome and item.get.kind == eventsItemCanceled
    check state.unsubscribed == 1
    waitFor subscription.receiveData(eventFrame(subscription.sid, "late-after-scope-close"))
    check state.consumed == 1
    subscription.receiveClosed(CoreEvent(code: CoreStatusCanceled, sid: subscription.sid))

  test "queued events stay in order and drain before closed":
    let (service, _) = newHarness(newScope())
    let subscription = waitFor service.subscribe(@["wan"])
    waitFor subscription.receiveData(eventFrame(1, "event-1"))
    waitFor subscription.receiveData(eventFrame(1, "event-2"))
    subscription.receiveClosed(CoreEvent(code: CoreStatusOk, sid: subscription.sid))

    let first = (waitFor subscription.next()).get
    let second = (waitFor subscription.next()).get
    let closed = (waitFor subscription.next()).get
    check first.event["id"].getStr == "event-1"
    check second.event["id"].getStr == "event-2"
    check closed.kind == eventsItemClosed

  test "closed wakes a waiting reader":
    let (service, _) = newHarness(newScope())
    let subscription = waitFor service.subscribe(@["wan"])
    let waiting = subscription.next()
    subscription.receiveClosed(CoreEvent(code: CoreStatusOk, sid: subscription.sid))

    let item = (waitFor waiting).get
    check item.kind == eventsItemClosed

  test "connection end cancels a waiting reader":
    let (service, _) = newHarness(newScope())
    let subscription = waitFor service.subscribe(@["wan"])
    let waiting = subscription.next()
    subscription.receiveClosed(CoreEvent(code: CoreStatusClosed, sid: subscription.sid))

    let item = (waitFor waiting).get
    check item.kind == eventsItemCanceled

  test "resync reasons and dropped topics are preserved":
    let (service, _) = newHarness(newScope(), responseTopics = @["wan"], droppedTopics = @["wifi"])
    let subscription = waitFor service.subscribe(@["wan", "wifi"])
    check subscription.topics == @["wan"]
    check subscription.dropped.isSome and subscription.dropped.get == @["wifi"]

    waitFor subscription.receiveData(CoreEvent(
      sid: 1,
      streamKind: CoreStreamEvents,
      dataKind: CoreDataResync,
      reason: CoreResyncStarted,
      payload: "{\"reason\":\"started\",\"type\":\"resync\"}",
    ))
    let started = (waitFor subscription.next()).get
    check started.kind == eventsItemResync and started.reason == "started" and started.event.isNil

    waitFor subscription.receiveData(CoreEvent(
      sid: 1,
      streamKind: CoreStreamEvents,
      dataKind: CoreDataResync,
      reason: CoreResyncCursorExpired,
      payload: "{\"reason\":\"cursor_expired\",\"type\":\"resync\"}",
    ))
    let expired = (waitFor subscription.next()).get
    check expired.kind == eventsItemResync and expired.reason == "cursor_expired" and expired.event.isNil

  test "stream close releases its scope and a refused subscribe releases its scope":
    let scope = newScope()
    let (service, _) = newHarness(scope)
    let subscription = waitFor service.subscribe(@["wan"])
    scope.close()
    subscription.receiveClosed(CoreEvent(code: CoreStatusCanceled, sid: subscription.sid))
    check scope.scopeState == scopeClosed

    let refusedScope = newScope()
    let (refusedService, _) = newHarness(refusedScope, failSubscribe = true)
    var refused = false
    try:
      discard waitFor refusedService.subscribe(@["wan"])
    except HostError as error:
      refused = error.code == hcLimit
    check refused
    refusedScope.close()
    check refusedScope.scopeState == scopeClosed

  test "scope cancellation tolerates an already closed host":
    let scope = newScope()
    let (service, state) = newHarness(scope, failUnsubscribe = true)
    let subscription = waitFor service.subscribe(@["wan"])

    scope.close()
    waitFor sleepAsync(1)

    check not subscription.isOpen
    check state.unsubscribed == 1

  test "an event delivered with the timeout is not lost":
    let (service, state) = newHarness(newScope())
    let subscription = waitFor service.subscribe(@["wan"])
    let waiting = subscription.next(5)
    proc deliverAtTimeout(): Future[void] {.async.} =
      await sleepAsync(5)
      await subscription.receiveData(eventFrame(subscription.sid, "event-at-timeout"))
    let delivering = deliverAtTimeout()

    os.sleep(30)
    let item = waitFor waiting
    waitFor delivering

    check item.isSome
    if item.isSome:
      check item.get.kind == eventsItemEvent
      check item.get.event["id"].getStr == "event-at-timeout"
    check state.consumed == 1

  test "closed and canceled delivered with the timeout are not lost":
    let (closedService, _) = newHarness(newScope())
    let closedSubscription = waitFor closedService.subscribe(@["wan"])
    let closedWaiting = closedSubscription.next(5)
    proc closeAtTimeout(): Future[void] {.async.} =
      await sleepAsync(5)
      closedSubscription.receiveClosed(CoreEvent(code: CoreStatusOk, sid: closedSubscription.sid))
    let closing = closeAtTimeout()

    os.sleep(30)
    let closedItem = waitFor closedWaiting
    waitFor closing
    check closedItem.isSome and closedItem.get.kind == eventsItemClosed

    let scope = newScope()
    let (canceledService, _) = newHarness(scope)
    let canceledSubscription = waitFor canceledService.subscribe(@["wan"])
    let canceledWaiting = canceledSubscription.next(5)
    proc cancelAtTimeout(): Future[void] {.async.} =
      await sleepAsync(5)
      scope.close()
    let canceling = cancelAtTimeout()

    os.sleep(30)
    let canceledItem = waitFor canceledWaiting
    waitFor canceling
    check canceledItem.isSome and canceledItem.get.kind == eventsItemCanceled

