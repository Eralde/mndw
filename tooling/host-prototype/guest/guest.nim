import std/[json, posix, strutils]

const
  descriptor = 3.cint
  maxHeaderBytes = 16 * 1024
  maxPayloadBytes = 64 * 1024

proc readExact(fd: cint, size: int): string =
  result = newString(size)
  var offset = 0
  while offset < size:
    let count = posix.read(fd, cast[pointer](addr result[offset]), size - offset)
    if count <= 0:
      quit(1)
    offset += count

proc writeAll(fd: cint, data: string) =
  var offset = 0
  while offset < data.len:
    let count = posix.write(fd, cast[pointer](unsafeAddr data[offset]), data.len - offset)
    if count <= 0:
      quit(1)
    offset += count

proc readFrame(fd: cint): tuple[header: JsonNode, payload: string] =
  let prefix = readExact(fd, 4)
  let size = (uint32(ord(prefix[0])) shl 24) or
    (uint32(ord(prefix[1])) shl 16) or
    (uint32(ord(prefix[2])) shl 8) or
    uint32(ord(prefix[3]))
  if size == 0 or size > uint32(maxHeaderBytes + 1 + maxPayloadBytes):
    quit(2)

  let frame = readExact(fd, int(size))
  let separator = frame.find('\n')
  if separator < 0 or separator > maxHeaderBytes:
    quit(2)
  if frame.len - separator - 1 > maxPayloadBytes:
    quit(2)

  result.header = parseJson(frame[0 ..< separator])
  result.payload = frame[separator + 1 ..< frame.len]

proc writeFrame(fd: cint, header: JsonNode, payload = "") =
  let encodedHeader = $header
  if encodedHeader.len > maxHeaderBytes or payload.len > maxPayloadBytes:
    quit(2)

  let frame = encodedHeader & "\n" & payload
  let size = uint32(frame.len)
  var prefix = newString(4)
  prefix[0] = char((size shr 24) and 0xff)
  prefix[1] = char((size shr 16) and 0xff)
  prefix[2] = char((size shr 8) and 0xff)
  prefix[3] = char(size and 0xff)
  writeAll(fd, prefix & frame)

proc field(header: JsonNode, name: string): string =
  if header.kind == JObject and header.hasKey(name) and header[name].kind == JString:
    return header[name].getStr()

  return ""

proc runGuest() =
  let hello = readFrame(descriptor)
  if field(hello.header, "t") != "hello":
    quit(2)
  writeFrame(descriptor, %*{"t": "ready", "types": []})

  while true:
    let incoming = readFrame(descriptor)
    let messageType = field(incoming.header, "t")
    if messageType == "call":
      let requestId = field(incoming.header, "id")
      case field(incoming.header, "op")
      of "http.request":
        var response = %*{"t": "ok", "id": requestId, "status": 200,
          "headers": {"Content-Type": "application/json"}}
        let body = if field(incoming.header, "method") == "GET" and
          field(incoming.header, "path") == "/state":
            "{\"state\":\"ready\"}"
          else:
            "{\"error\":\"not found\"}"
        if body == "{\"error\":\"not found\"}":
          response["status"] = %*404
        writeFrame(descriptor, response, body)
      of "ws.open":
        writeFrame(descriptor, %*{"t": "ok", "id": requestId, "sid": "trace"})
      else:
        writeFrame(descriptor, %*{"t": "err", "id": requestId,
          "code": "unsupported", "message": "unsupported operation"})
    elif messageType == "data":
      writeFrame(descriptor, %*{"t": "data", "sid": field(incoming.header, "sid")},
        "{\"type\":\"error\",\"code\":\"INVALID_INPUT\",\"message\":\"Invalid message\"}")
    else:
      quit(2)

runGuest()
