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
