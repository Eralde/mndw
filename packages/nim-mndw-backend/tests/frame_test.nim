import std/[asyncdispatch, asyncnet, json, nativesockets, options, os, posix, strutils, unittest]
import mndw/private/frame

proc decodeHex(value: string): string =
  var index = 0
  while index < value.len:
    result.add char(parseHexInt(value[index .. index + 1]))
    index += 2

proc fixtureWire(item: JsonNode): string =
  if item.hasKey("hex"):
    return decodeHex(item["hex"].getStr)
  let prefix = decodeHex(item["hexPrefix"].getStr)
  let repeated = item["payloadRepeat"]
  let byte = repeated["byte"].getStr
  if byte.len != 1 or repeated["count"].getInt < 0:
    raise newException(ValueError, "invalid repeated fixture payload")
  prefix & repeat(byte[0], repeated["count"].getInt)

proc frameWire(header: string, payload = ""): string =
  let bodyLength = header.len + 1 + payload.len
  result = newString(4 + bodyLength)
  result[0] = char((bodyLength shr 24) and 0xff)
  result[1] = char((bodyLength shr 16) and 0xff)
  result[2] = char((bodyLength shr 8) and 0xff)
  result[3] = char(bodyLength and 0xff)
  result[4 ..< 4 + header.len] = header
  result[4 + header.len] = '\n'
  if payload.len > 0:
    result[5 + header.len .. ^1] = payload

proc bodyWire(body: string): string =
  result = newString(4 + body.len)
  result[0] = char((body.len shr 24) and 0xff)
  result[1] = char((body.len shr 16) and 0xff)
  result[2] = char((body.len shr 8) and 0xff)
  result[3] = char(body.len and 0xff)
  result[4 .. ^1] = body

proc socketPair(): tuple[reader, writer: AsyncSocket] =
  var descriptors: array[0..1, cint]
  if posix.socketpair(posix.AF_UNIX, posix.SOCK_STREAM, 0, descriptors) != 0:
    raiseOSError(osLastError())
  register(AsyncFD(descriptors[0]))
  register(AsyncFD(descriptors[1]))
  result.reader = newAsyncSocket(AsyncFD(descriptors[0]), AF_UNIX, SOCK_STREAM, IPPROTO_IP, buffered = true)
  result.writer = newAsyncSocket(AsyncFD(descriptors[1]), AF_UNIX, SOCK_STREAM, IPPROTO_IP, buffered = true)

suite "host protocol frames":
  test "every contract fixture decodes and re-encodes byte for byte":
    let fixtureDir = getEnv("MNDW_FIXTURE_DIR", "contracts/hostproto/fixtures")
    var fixtureCount = 0

    for kind, path in walkDir(fixtureDir):
      if kind != pcFile or not path.endsWith(".json"):
        continue

      fixtureCount += 1
      let transcript = parseJson(readFile(path))
      for fixtureFrame in transcript["frames"]:
        let wire = fixtureWire(fixtureFrame)
        let headerEnd = wire.find('\n', 4)
        let wireHeader = parseJson(wire[4 ..< headerEnd])
        if wireHeader["t"].getStr in ["call", "ok", "err"] and wire.len - headerEnd - 1 > MaxCallPayloadBytes:
          # A call payload above 1 MiB is what the decoder refuses; the transcript shows the guest's answer.
          expect FrameError:
            discard decodeFrame(wire)
          check fixtureFrame["header"].getStr == wire[4 ..< headerEnd]
          continue
        let frame = decodeFrame(wire)
        if fixtureFrame["header"].getStr.contains("\\u00"):
          # The Go host writes <, > and & as \u003c, \u003e and \u0026; this encoder writes them as they are.
          # Both are the same JSON, so the frame must survive its own encoding.
          let reencoded = decodeFrame(encodeFrame(frame))
          check reencoded.header == frame.header
          check reencoded.payload == frame.payload
        else:
          check encodeFrame(frame) == wire
        check fixtureFrame["header"].getStr == wire[4 ..< headerEnd]
        check frame.header == parseJson(fixtureFrame["header"].getStr)

        let hasTextPayload = fixtureFrame.hasKey("payload")
        let hasBinaryPayload = fixtureFrame.hasKey("payloadHex")
        let hasRepeatedPayload = fixtureFrame.hasKey("payloadRepeat")
        check int(hasTextPayload) + int(hasBinaryPayload) + int(hasRepeatedPayload) == 1
        if hasTextPayload:
          check frame.payload == fixtureFrame["payload"].getStr
        elif hasBinaryPayload:
          check frame.payload == decodeHex(fixtureFrame["payloadHex"].getStr)
        elif hasRepeatedPayload:
          let repeated = fixtureFrame["payloadRepeat"]
          let byte = repeated["byte"].getStr
          check byte.len == 1
          check frame.payload == repeat(byte[0], repeated["count"].getInt)

    check fixtureCount > 0

  test "decoder rejects malformed frames and invalid headers":
    var oversizedBodyPrefix = newString(4)
    let bodyLength = MaxFrameBodyBytes + 1
    oversizedBodyPrefix[0] = char((bodyLength shr 24) and 0xff)
    oversizedBodyPrefix[1] = char((bodyLength shr 16) and 0xff)
    oversizedBodyPrefix[2] = char((bodyLength shr 8) and 0xff)
    oversizedBodyPrefix[3] = char(bodyLength and 0xff)
    let oversizedHeader = "{\"t\":\"" & repeat('x', MaxHeaderBytes) & "\"}"
    let oversizedPayload = repeat('x', MaxPayloadBytes + 1)
    let invalidUtf8Header = "{\"t\":\"ok\",\"op\":\"" & "\xff" & "\"}"
    let invalidFrames = @[
      "\x00\x00\x00\x00",
      "\x00\x00\x00\x02xx",
      frameWire("{}") & "x",
      bodyWire("abc"),
      frameWire(oversizedHeader),
      frameWire("{\"t\":\"ok\"}", oversizedPayload),
      frameWire("[]"),
      frameWire("{}"),
      frameWire("{\"t\":\"\"}"),
      frameWire("{\"t\":1}"),
      frameWire(invalidUtf8Header),
      oversizedBodyPrefix,
    ]

    for wire in invalidFrames:
      expect FrameError:
        discard decodeFrame(wire)

  test "encoder rejects call payloads above one MiB":
    expect FrameError:
      discard encodeFrame(Frame(header: %*{"t": "call"}, payload: repeat('x', MaxCallPayloadBytes + 1)))

  test "encoder rejects a missing or empty message type":
    for header in [newJObject(), %*{"t": ""}, %*{"t": 1}]:
      expect FrameError:
        discard encodeFrame(Frame(header: header))

  test "socket reader rejects an oversized prefix without waiting for a body":
    let pair = socketPair()
    let bodyLength = MaxFrameBodyBytes + 1
    var oversizedPrefix = newString(4)
    oversizedPrefix[0] = char((bodyLength shr 24) and 0xff)
    oversizedPrefix[1] = char((bodyLength shr 16) and 0xff)
    oversizedPrefix[2] = char((bodyLength shr 8) and 0xff)
    oversizedPrefix[3] = char(bodyLength and 0xff)
    waitFor pair.writer.send(oversizedPrefix)

    expect FrameError:
      discard waitFor readFrame(pair.reader)

    pair.reader.close()
    pair.writer.close()

  test "socket reader completes a frame split across writes":
    let pair = socketPair()
    let wire = decodeHex("000000207b226964223a382c226f70223a2270696e67222c2274223a2263616c6c227d0a")
    waitFor pair.writer.send(wire[0 ..< 2])
    let finishWrite = proc(): Future[void] {.async.} =
      await pair.writer.send(wire[2 .. ^1])
    asyncCheck finishWrite()

    let decoded = waitFor readFrame(pair.reader)
    check decoded.isSome
    check decoded.get.header["op"].getStr == "ping"

    pair.reader.close()
    pair.writer.close()

  test "socket reader skips a payload over its limit and decodes the next frame":
    let pair = socketPair()
    let payloadLimit: PayloadLimit = proc(header: JsonNode): int = 4
    let oversized = frameWire("{\"sid\":1,\"t\":\"data\"}", "12345")
    let next = frameWire("{\"t\":\"ping\"}")
    waitFor pair.writer.send(oversized & next)

    var skipped = false
    try:
      discard waitFor readFrame(pair.reader, payloadLimit)
    except PayloadTooLargeError as error:
      skipped = error.payloadBytes == 5 and error.limit == 4
    check skipped
    let decoded = waitFor readFrame(pair.reader, payloadLimit)
    check decoded.isSome
    if decoded.isSome:
      check decoded.get.header["t"].getStr == "ping"
      check decoded.get.payload.len == 0

    pair.reader.close()
    pair.writer.close()

  test "socket reader rejects end of file after the length prefix":
    let pair = socketPair()
    waitFor pair.writer.send("\x00\x00\x00\x12")
    pair.writer.close()

    expect FrameError:
      discard waitFor readFrame(pair.reader)

    pair.reader.close()
