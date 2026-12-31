import std/[json, options, os, strutils, unittest]
import mndw/private/core
import ./wire_test_client

proc decodeHex(value: string): string =
  var index = 0
  while index < value.len:
    result.add char(parseHexInt(value[index .. index + 1]))
    index += 2

proc fixtureFrames(name, direction: string): seq[string] =
  let fixtureDir = getEnv("MNDW_FIXTURE_DIR", "contracts/hostproto/fixtures")
  let transcript = parseJson(readFile(fixtureDir / (name & ".json")))
  for item in transcript["frames"]:
    if item["from"].getStr == direction:
      result.add decodeHex(item["hex"].getStr)

suite "Nim SDK shared-core protocol probe":
  test "deferred WebSocket close events preserve close code and reason fields":
    let core = newCore()
    defer: core.destroy()

    let hostFrames = fixtureFrames("route-limits", "host")
    core.receive(hostFrames[0])
    discard core.nextEventDeferred()
    core.ready()
    discard core.takeOutput()
    core.receive(hostFrames[1])
    let opened = core.nextEventDeferred()
    check opened.isSome
    if opened.isSome:
      core.wsAccept(opened.get.id, 65_536, 44)
    discard core.takeOutput()

    core.receive(hostFrames[2])
    let closed = core.nextEventDeferred()
    check closed.isSome
    if closed.isSome:
      check closed.get.kind == CoreEventStreamClosed
      check closed.get.sid == 1
      check closed.get.tag == 44
      check closed.get.streamKind == CoreStreamWebSocket
      check closed.get.closeCode == 1009
      check closed.get.reason == 0

  test "events stream replays the shared transcript with deferred credit":
    let core = newCore()
    defer: core.destroy()

    core.receive(encodeFrame(Frame(header: %*{
      "args": newJArray(),
      "capabilities": newJArray(),
      "plugin": {"dataDir": "/data/test", "dir": "/plugins/test", "id": "test"},
      "proto": 1,
      "services": {"events": 1},
      "t": "hello",
    })))
    discard core.nextEventDeferred()
    core.ready()
    discard core.takeOutput()

    let guestFrames = fixtureFrames("events-stream", "guest")
    let hostFrames = fixtureFrames("events-stream", "host")
    check guestFrames.len == 6
    check hostFrames.len == 7

    discard core.eventsSubscribe(@["wan"], some("missing"), 1, 1)
    check core.takeOutput() == @[guestFrames[0]]

    core.receive(hostFrames[0])
    let subscribed = core.nextEvent()
    check subscribed.isSome and subscribed.get.kind == CoreEventCallResult
    if subscribed.isSome:
      check subscribed.get.sid == 1
      check subscribed.get.code == CoreStatusOk

    core.receive(hostFrames[1])
    let resync = core.nextEvent()
    check resync.isSome and resync.get.streamKind == CoreStreamEvents
    if resync.isSome:
      check resync.get.kind == CoreEventStreamData
      check resync.get.dataKind == CoreDataResync
      check resync.get.reason == CoreResyncCursorExpired
      check resync.get.payload == """{"reason":"cursor_expired","type":"resync"}"""
    check core.takeOutput().len == 0
    core.streamConsumed(1)
    check core.takeOutput() == @[guestFrames[1]]

    core.receive(hostFrames[2])
    let first = core.nextEvent()
    check first.isSome and first.get.kind == CoreEventStreamData
    if first.isSome:
      check first.get.dataKind == CoreDataEvent
      check parseJson(first.get.payload)["event"]["id"].getStr == "01J5KZ00000000000000000000"
    core.streamConsumed(1)
    check core.takeOutput() == @[guestFrames[2]]

    core.receive(hostFrames[3])
    let second = core.nextEvent()
    check second.isSome and second.get.kind == CoreEventStreamData
    if second.isSome:
      check parseJson(second.get.payload)["event"]["payload"]["future"].getBool
    core.streamConsumed(1)
    check core.takeOutput() == @[guestFrames[3]]

    discard core.eventsSubscribe(@["wifi"], none(string), 1, 2)
    check core.takeOutput() == @[guestFrames[4]]
    core.receive(hostFrames[4])
    let refused = core.nextEvent()
    check refused.isSome and refused.get.kind == CoreEventCallResult
    if refused.isSome:
      check refused.get.code == CoreStatusNotPermitted

    discard core.eventsUnsubscribe(1, 3)
    check core.takeOutput() == @[guestFrames[5]]
    core.receive(hostFrames[5])
    let unsubscribed = core.nextEvent()
    check unsubscribed.isSome and unsubscribed.get.kind == CoreEventCallResult
    core.receive(hostFrames[6])
    let closed = core.nextEvent()
    check closed.isSome and closed.get.kind == CoreEventStreamClosed
    if closed.isSome:
      check closed.get.reason == CoreCloseEventsUnsubscribed

  test "events publish replays the shared transcript and preserves host errors":
    let core = newCore()
    defer: core.destroy()

    let handshake = fixtureFrames("handshake", "host")
    core.receive(handshake[0])
    discard core.nextEvent()
    core.ready()
    discard core.takeOutput()

    let guestFrames = fixtureFrames("events-publish", "guest")
    let hostFrames = fixtureFrames("events-publish", "host")
    check guestFrames.len == 4
    check hostFrames.len == 4

    discard core.eventsPublish("backup.failed", "error", "Backup failed: disk not found", @[], 1)
    check core.takeOutput() == @[guestFrames[0]]
    core.receive(hostFrames[0])
    let sent = core.nextEvent()
    check sent.isSome and sent.get.kind == CoreEventCallResult and sent.get.code == CoreStatusOk

    discard core.eventsPublish("backup.failed", "error", "Backup failed: disk not found",
      @[("en", "Backup failed: disk not found"), ("pt-br", "Falha no backup: disco nao encontrado")], 2)
    check core.takeOutput() == @[guestFrames[1]]
    core.receive(hostFrames[1])
    let translated = core.nextEvent()
    check translated.isSome and translated.get.kind == CoreEventCallResult and translated.get.code == CoreStatusOk

    discard core.eventsPublish("Backup Failed", "error", "Backup failed: disk not found", @[], 3)
    check core.takeOutput() == @[guestFrames[2]]
    core.receive(hostFrames[2])
    let invalid = core.nextEvent()
    check invalid.isSome and invalid.get.kind == CoreEventCallResult
    if invalid.isSome:
      check invalid.get.code == CoreStatusBadRequest
      check invalid.get.message == "bad_request: key must contain 1 to 64 lowercase ASCII letters and digits, start with a letter, and use single '.', '_' or '-' separators"

    discard core.eventsPublish("backup.failed", "error", "Backup failed: disk not found", @[], 4)
    check core.takeOutput() == @[guestFrames[3]]
    core.receive(hostFrames[3])
    let limited = core.nextEvent()
    check limited.isSome and limited.get.kind == CoreEventCallResult
    if limited.isSome:
      check limited.get.code == CoreStatusLimit
      check limited.get.message == "limit: plugin notice rate limit exceeded"
