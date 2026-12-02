import std/[algorithm, asyncdispatch, asyncnet, json, options, unicode]

const
  MaxHeaderBytes* = 16 * 1024
  MaxPayloadBytes* = 64 * 1024
  MaxFrameBodyBytes* = MaxHeaderBytes + 1 + MaxPayloadBytes

type
  Frame* = object
    header*: JsonNode
    payload*: string
  FrameError* = object of CatchableError
  ProtocolError* = object of CatchableError
  FrameReader* = proc(): Future[Option[Frame]] {.closure.}
  FrameWriter* = proc(frame: Frame): Future[void] {.closure.}

proc frameError(message: string): ref FrameError =
  newException(FrameError, message)

proc encodeFrame*(frame: Frame): string =
  if frame.header.isNil or frame.header.kind != JObject:
    raise frameError("frame header must be a JSON object")
  if not frame.header.hasKey("t") or frame.header["t"].kind != JString or frame.header["t"].getStr.len == 0:
    raise frameError("frame header must have a nonempty string t")
  if frame.payload.len > MaxPayloadBytes:
    raise frameError("frame payload exceeds limit")

  var keys: seq[string]
  for key in frame.header.keys:
    keys.add(key)
  keys.sort()
  var orderedHeader = newJObject()
  for key in keys:
    orderedHeader[key] = frame.header[key]

  let header = $orderedHeader
  if validateUtf8(header) != -1:
    raise frameError("frame header is not valid UTF-8")
  if header.len == 0 or header.len > MaxHeaderBytes:
    raise frameError("frame header exceeds limit")

  let bodyLength = header.len + 1 + frame.payload.len
  result = newString(4 + bodyLength)
  result[0] = char((bodyLength shr 24) and 0xff)
  result[1] = char((bodyLength shr 16) and 0xff)
  result[2] = char((bodyLength shr 8) and 0xff)
  result[3] = char(bodyLength and 0xff)
  for index, value in header:
    result[index + 4] = value
  result[4 + header.len] = '\n'
  for index, value in frame.payload:
    result[5 + header.len + index] = value

proc decodeFrame*(wire: string): Frame =
  if wire.len < 4:
    raise frameError("incomplete frame length")

  let bodyLength =
    (uint32(ord(wire[0])) shl 24) or
    (uint32(ord(wire[1])) shl 16) or
    (uint32(ord(wire[2])) shl 8) or
    uint32(ord(wire[3]))
  if bodyLength == 0 or bodyLength > uint32(MaxFrameBodyBytes):
    raise frameError("frame body exceeds limit")
  if uint64(wire.len - 4) != uint64(bodyLength):
    raise frameError("frame length does not match body")

  var separator = -1
  for index in 4 ..< wire.len:
    if wire[index] == '\n':
      separator = index
      break
  if separator < 0:
    raise frameError("frame header has no separator")

  let headerLength = separator - 4
  let payloadLength = wire.len - separator - 1
  if headerLength == 0 or headerLength > MaxHeaderBytes:
    raise frameError("frame header exceeds limit")
  if payloadLength > MaxPayloadBytes:
    raise frameError("frame payload exceeds limit")

  let headerJson = wire[4 ..< separator]
  if validateUtf8(headerJson) != -1:
    raise frameError("frame header is not valid UTF-8")

  var header: JsonNode
  try:
    header = parseJson(headerJson)
  except CatchableError as error:
    raise frameError("invalid frame header: " & error.msg)
  if header.kind != JObject:
    raise frameError("frame header must be a JSON object")
  if not header.hasKey("t") or header["t"].kind != JString or header["t"].getStr.len == 0:
    raise frameError("frame header must have a nonempty string t")

  result.header = header
  result.payload = wire[separator + 1 .. ^1]

proc readBytes(socket: AsyncSocket, size: int, allowEof: bool): Future[string] {.async.} =
  while result.len < size:
    let chunk = await socket.recv(size - result.len)
    if chunk.len == 0:
      if allowEof and result.len == 0:
        return ""
      raise frameError("unexpected end of frame")
    result.add(chunk)

proc readFrame*(socket: AsyncSocket): Future[Option[Frame]] {.async.} =
  let prefix = await readBytes(socket, 4, true)
  if prefix.len == 0:
    return none(Frame)

  let bodyLength =
    (uint32(ord(prefix[0])) shl 24) or
    (uint32(ord(prefix[1])) shl 16) or
    (uint32(ord(prefix[2])) shl 8) or
    uint32(ord(prefix[3]))
  if bodyLength == 0 or bodyLength > uint32(MaxFrameBodyBytes):
    raise frameError("frame body exceeds limit")

  let body = await readBytes(socket, int(bodyLength), false)
  return some(decodeFrame(prefix & body))

proc writeFrame*(socket: AsyncSocket, frame: Frame): Future[void] {.async.} =
  await socket.send(encodeFrame(frame))

proc socketReader*(socket: AsyncSocket): FrameReader =
  result = proc(): Future[Option[Frame]] {.async.} =
    return await readFrame(socket)

proc socketWriter*(socket: AsyncSocket): FrameWriter =
  result = proc(frame: Frame): Future[void] {.async.} =
    await writeFrame(socket, frame)
