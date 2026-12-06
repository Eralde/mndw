import std/[algorithm, asyncdispatch, asyncnet, json, options, unicode]

const
  MaxHeaderBytes* = 16 * 1024
  MaxPayloadBytes* = 4 * 1024 * 1024
  MaxCallPayloadBytes* = 1024 * 1024
  MaxFrameBodyBytes* = MaxHeaderBytes + 1 + MaxPayloadBytes

type
  Frame* = object
    header*: JsonNode
    payload*: string
  FrameError* = object of CatchableError
  PayloadTooLargeError* = object of FrameError
    header*: JsonNode
    payloadBytes*: int
    limit*: int
  ProtocolError* = object of CatchableError
  FrameReader* = proc(): Future[Option[Frame]] {.closure.}
  FrameWriter* = proc(frame: Frame): Future[void] {.closure.}
  PayloadLimit* = proc(header: JsonNode): int {.closure.}

proc frameError(message: string): ref FrameError =
  newException(FrameError, message)

proc encodeFrame*(frame: Frame): string =
  if frame.header.isNil or frame.header.kind != JObject:
    raise frameError("frame header must be a JSON object")
  if not frame.header.hasKey("t") or frame.header["t"].kind != JString or frame.header["t"].getStr.len == 0:
    raise frameError("frame header must have a nonempty string t")
  let messageType = frame.header["t"].getStr
  let payloadLimit = if messageType in ["call", "ok", "err"]: MaxCallPayloadBytes else: MaxPayloadBytes
  if frame.payload.len > payloadLimit:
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

proc decodeHeader(headerJson: string): JsonNode =
  if headerJson.len == 0 or headerJson.len > MaxHeaderBytes:
    raise frameError("frame header exceeds limit")
  if validateUtf8(headerJson) != -1:
    raise frameError("frame header is not valid UTF-8")
  try:
    result = parseJson(headerJson)
  except CatchableError as error:
    raise frameError("invalid frame header: " & error.msg)
  if result.kind != JObject:
    raise frameError("frame header must be a JSON object")
  if not result.hasKey("t") or result["t"].kind != JString or result["t"].getStr.len == 0:
    raise frameError("frame header must have a nonempty string t")

proc decodeFrame*(wire: string): Frame =
  if wire.len < 4:
    raise frameError("incomplete frame length")
  let bodyLength =
    (uint32(ord(wire[0])) shl 24) or
    (uint32(ord(wire[1])) shl 16) or
    (uint32(ord(wire[2])) shl 8) or
    uint32(ord(wire[3]))
  if bodyLength < 3 or bodyLength > uint32(MaxFrameBodyBytes):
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
  let header = decodeHeader(wire[4 ..< separator])
  let payloadLength = wire.len - separator - 1
  let messageType = header["t"].getStr
  let payloadLimit = if messageType in ["call", "ok", "err"]: MaxCallPayloadBytes else: MaxPayloadBytes
  if payloadLength > payloadLimit:
    raise frameError("frame payload exceeds limit")
  result = Frame(header: header, payload: wire[separator + 1 .. ^1])

proc readBytes(socket: AsyncSocket, size: int, allowEof: bool): Future[string] {.async.} =
  while result.len < size:
    let chunk = await socket.recv(size - result.len)
    if chunk.len == 0:
      if allowEof and result.len == 0:
        return ""
      raise frameError("unexpected end of frame")
    result.add(chunk)

proc discardBytes(socket: AsyncSocket, size: int): Future[void] {.async.} =
  var remaining = size
  while remaining > 0:
    let chunk = await socket.recv(min(remaining, 64 * 1024))
    if chunk.len == 0:
      raise frameError("unexpected end of frame")
    remaining -= chunk.len

proc readFrame*(socket: AsyncSocket, payloadLimit: PayloadLimit = nil): Future[Option[Frame]] {.async.} =
  let prefix = await readBytes(socket, 4, true)
  if prefix.len == 0:
    return none(Frame)
  let bodyLength =
    (uint32(ord(prefix[0])) shl 24) or
    (uint32(ord(prefix[1])) shl 16) or
    (uint32(ord(prefix[2])) shl 8) or
    uint32(ord(prefix[3]))
  if bodyLength < 3 or bodyLength > uint32(MaxFrameBodyBytes):
    raise frameError("frame body exceeds limit")

  var headerBytes = ""
  while headerBytes.len < int(bodyLength) and headerBytes.len <= MaxHeaderBytes:
    let byte = await socket.recv(1)
    if byte.len == 0:
      raise frameError("unexpected end of frame header")
    headerBytes.add(byte)
    if byte[0] == '\n':
      break
  if headerBytes.len == 0 or headerBytes[^1] != '\n' or headerBytes.len - 1 > MaxHeaderBytes:
    raise frameError("frame header has no separator")

  let header = decodeHeader(headerBytes[0 ..< headerBytes.len - 1])
  let payloadLength = int(bodyLength) - headerBytes.len
  var limit = MaxPayloadBytes
  if header["t"].getStr in ["call", "ok", "err"]:
    limit = MaxCallPayloadBytes
  if not payloadLimit.isNil:
    limit = payloadLimit(header)
  if limit < 0 or limit > MaxPayloadBytes:
    raise frameError("frame payload limit is invalid")
  if payloadLength > limit:
    await socket.discardBytes(payloadLength)
    var error = newException(PayloadTooLargeError, "frame payload exceeds limit")
    error.header = header
    error.payloadBytes = payloadLength
    error.limit = limit
    raise error

  let payload = await readBytes(socket, payloadLength, false)
  return some(Frame(header: header, payload: payload))

proc writeFrame*(socket: AsyncSocket, frame: Frame): Future[void] {.async.} =
  await socket.send(encodeFrame(frame))

proc socketReader*(socket: AsyncSocket, payloadLimit: PayloadLimit = nil): FrameReader =
  result = proc(): Future[Option[Frame]] {.async.} =
    return await readFrame(socket, payloadLimit)

proc socketWriter*(socket: AsyncSocket): FrameWriter =
  result = proc(frame: Frame): Future[void] {.async.} =
    await writeFrame(socket, frame)
