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
