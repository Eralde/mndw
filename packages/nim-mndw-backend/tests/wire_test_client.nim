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
  FrameReader* = proc(): Future[Option[Frame]] {.closure.}
  FrameWriter* = proc(frame: Frame): Future[void] {.closure.}

proc frameError(message: string): ref FrameError =
  newException(FrameError, message)

proc encodeFrameImpl(frame: Frame, allowLargeCall: bool): string =
  if frame.header.isNil or frame.header.kind != JObject:
    raise frameError("frame header must be a JSON object")
  if not frame.header.hasKey("t") or frame.header["t"].kind != JString or frame.header["t"].getStr.len == 0:
    raise frameError("frame header must have a nonempty string t")
  if frame.payload.len > MaxPayloadBytes or
      (not allowLargeCall and frame.header["t"].getStr in ["call", "ok", "err"] and
        frame.payload.len > MaxCallPayloadBytes):
    raise frameError("frame payload exceeds limit")
  var keys: seq[string]
  for key in frame.header.keys:
    keys.add(key)
  keys.sort()
  var header = newJObject()
  for key in keys:
    header[key] = frame.header[key]
  let headerBytes = $header
  if validateUtf8(headerBytes) != -1 or headerBytes.len == 0 or headerBytes.len > MaxHeaderBytes:
    raise frameError("frame header exceeds limit or is not valid UTF-8")
  let bodyLength = headerBytes.len + 1 + frame.payload.len
  result = newString(4 + bodyLength)
  result[0] = char((bodyLength shr 24) and 0xff)
  result[1] = char((bodyLength shr 16) and 0xff)
  result[2] = char((bodyLength shr 8) and 0xff)
  result[3] = char(bodyLength and 0xff)
  for index, value in headerBytes:
    result[index + 4] = value
  result[4 + headerBytes.len] = '\n'
  for index, value in frame.payload:
    result[5 + headerBytes.len + index] = value

proc encodeFrame*(frame: Frame): string =
  encodeFrameImpl(frame, false)

proc encodeFrameUnchecked*(frame: Frame): string =
  encodeFrameImpl(frame, true)

proc decodeFrame*(wire: string): Frame =
  if wire.len < 4:
    raise frameError("incomplete frame length")
  let bodyLength = (uint32(ord(wire[0])) shl 24) or (uint32(ord(wire[1])) shl 16) or
    (uint32(ord(wire[2])) shl 8) or uint32(ord(wire[3]))
  if bodyLength < 3 or bodyLength > uint32(MaxFrameBodyBytes) or uint64(wire.len - 4) != uint64(bodyLength):
    raise frameError("frame body length is invalid")
  var separator = -1
  for index in 4 ..< wire.len:
    if wire[index] == '\n':
      separator = index
      break
  if separator < 0 or separator - 4 > MaxHeaderBytes:
    raise frameError("frame header has no separator or exceeds its limit")
  let headerBytes = wire[4 ..< separator]
  if validateUtf8(headerBytes) != -1:
    raise frameError("frame header is not valid UTF-8")
  try:
    result.header = parseJson(headerBytes)
  except CatchableError as error:
    raise frameError("invalid frame header: " & error.msg)
  if result.header.kind != JObject or not result.header.hasKey("t") or result.header["t"].kind != JString:
    raise frameError("frame header has no message type")
  let payloadLength = wire.len - separator - 1
  let payloadLimit = if result.header["t"].getStr in ["call", "ok", "err"]:
    MaxCallPayloadBytes
  else:
    MaxPayloadBytes
  if payloadLength > payloadLimit:
    raise frameError("frame payload exceeds limit")
  result.payload = wire[separator + 1 .. ^1]

proc popFrame*(bytes: var string): Option[Frame] =
  if bytes.len < 4:
    return none(Frame)
  let bodyLength = (uint32(ord(bytes[0])) shl 24) or (uint32(ord(bytes[1])) shl 16) or
    (uint32(ord(bytes[2])) shl 8) or uint32(ord(bytes[3]))
  if bodyLength < 3 or bodyLength > uint32(MaxFrameBodyBytes):
    raise frameError("frame body length is invalid")
  let total = 4 + int(bodyLength)
  if bytes.len < total:
    return none(Frame)
  result = some(decodeFrame(bytes[0 ..< total]))
  bytes = if total == bytes.len: "" else: bytes[total .. ^1]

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
  let bodyLength = (uint32(ord(prefix[0])) shl 24) or (uint32(ord(prefix[1])) shl 16) or
    (uint32(ord(prefix[2])) shl 8) or uint32(ord(prefix[3]))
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
  let header = parseJson(headerBytes[0 ..< headerBytes.len - 1])
  let payloadLength = int(bodyLength) - headerBytes.len
  let payloadLimit = if header["t"].getStr in ["call", "ok", "err"]: MaxCallPayloadBytes else: MaxPayloadBytes
  if payloadLength > payloadLimit:
    raise frameError("frame payload exceeds limit")
  return some(Frame(header: header, payload: await readBytes(socket, payloadLength, false)))

proc writeFrame*(socket: AsyncSocket, frame: Frame): Future[void] {.async.} =
  await socket.send(encodeFrame(frame))

proc socketReader*(socket: AsyncSocket): FrameReader =
  result = proc(): Future[Option[Frame]] {.async.} =
    return await readFrame(socket)

proc socketWriter*(socket: AsyncSocket): FrameWriter =
  result = proc(frame: Frame): Future[void] {.async.} =
    await socket.writeFrame(frame)
