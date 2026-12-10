import std/[json, options, os, strutils, unittest]
import mndw/private/core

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

proc fixtureWires(name, direction: string): seq[string] =
  result = fixtureFrames(name, direction)

suite "Nim SDK shared-core protocol probe":
  test "core handles the shared handshake transcript and emits its ready frame":
    let core = newCore()
    defer: core.destroy()

    let hostFrames = fixtureFrames("handshake", "host")
    core.receive(hostFrames[0])
    let event = core.nextEvent()

    check event.isSome
    if event.isSome:
      check event.get.kind == CoreEventHello
      check parseJson(event.get.header)["plugin"]["id"].getStr == "traceroute-nim"

    core.ready()
    check core.takeOutput() == fixtureFrames("handshake", "guest")

  test "core dispatches the shared HTTP transcript and emits the same response":
    let core = newCore()
    defer: core.destroy()

    core.receive(fixtureFrames("handshake", "host")[0])
    discard core.nextEvent()
    core.ready()
    discard core.takeOutput()

    let hostFrames = fixtureFrames("http-call", "host")
    core.receive(hostFrames[0])
    let event = core.nextEvent()

    check event.isSome
    if event.isSome:
      check event.get.kind == CoreEventHttpRequest
      check event.get.id == 1
      check event.get.route == "state"
      check event.get.httpMethod == "POST"
      check event.get.query == "limit=5&debug=1"
      check event.get.payload == "{\"limit\":5}"

    core.httpRespond(1, 200, @[
      CoreHeader(name: "content-type", value: "application/json"),
      CoreHeader(name: "x-reply", value: "1"),
      CoreHeader(name: "x-reply", value: "2"),
    ], "{\"activeRuns\":0}")
    check core.takeOutput() == fixtureFrames("http-call", "guest")

  test "deferred WebSocket events copy metadata and credit messages on consumption":
    let core = newCore()
    defer: core.destroy()

    core.receive(fixtureFrames("handshake", "host")[0])
    discard core.nextEventDeferred()
    core.ready()
    discard core.takeOutput()

    let hostFrames = fixtureFrames("websocket-credits", "host")
    let guestFrames = fixtureWires("websocket-credits", "guest")
    core.receive(hostFrames[0])
    let opened = core.nextEventDeferred()
    check opened.isSome
    if opened.isSome:
      check opened.get.kind == CoreEventWsOpen
      check opened.get.id == 1
      check opened.get.sid == 1
      check opened.get.tag == 0
      check opened.get.route == "trace"
      check opened.get.query == ""
      check opened.get.protocol == ""
      check parseJson(opened.get.header)["headers"].kind == JObject

    core.wsAccept(1, 100, 33)
    check core.takeOutput() == @[guestFrames[0]]

    core.receive(hostFrames[1])
    let binary = core.nextEventDeferred()
    check binary.isSome
    if binary.isSome:
      check binary.get.kind == CoreEventStreamData
      check binary.get.sid == 1
      check binary.get.tag == 33
      check binary.get.streamKind == CoreStreamWebSocket
      check binary.get.dataKind == CoreDataBinary
      check binary.get.payload == "\x00\xffA"
      check binary.get.header == "{\"kind\":\"binary\",\"sid\":1,\"t\":\"data\"}"
    check core.takeOutput().len == 0

    core.streamConsumed(1)
    check core.takeOutput() == @[guestFrames[1]]

    core.receive(hostFrames[2])
    let text = core.nextEventDeferred()
    check text.isSome
    if text.isSome:
      check text.get.dataKind == CoreDataText
      check text.get.payload == "hi"
    core.streamConsumed(1)
    check core.takeOutput() == @[guestFrames[2]]

    core.receive(hostFrames[3])
    let empty = core.nextEventDeferred()
    check empty.isSome
    if empty.isSome:
      check empty.get.dataKind == CoreDataText
      check empty.get.payload.len == 0
    core.streamConsumed(1)
    check core.takeOutput() == @[guestFrames[3]]

    core.wsSend(1, CoreDataText, "ok")
    check core.takeOutput() == @[guestFrames[4]]
    core.wsClose(1, 1000, "done")
    check core.takeOutput() == @[guestFrames[5]]
    core.streamConsumed(1)
    check core.takeOutput().len == 0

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
