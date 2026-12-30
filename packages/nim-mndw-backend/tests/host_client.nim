import std/[asyncdispatch, asyncnet, base64, nativesockets, os, strutils]

type WebSocketFrame = object
  opcode: int
  payload: string

let socketPath = getEnv("MNDW_BACKEND_SOCKET")

proc unixSocket(): AsyncSocket =
  newAsyncSocket(AF_UNIX, SOCK_STREAM, IPPROTO_IP, buffered = false)

proc readExact(socket: AsyncSocket, size: int): Future[string] {.async.} =
  if size < 0:
    raise newException(ValueError, "negative read length")
  while result.len < size:
    let chunk = await socket.recv(size - result.len)
    if chunk.len == 0:
      raise newException(IOError, "unexpected end of socket")
    result.add(chunk)

proc readLineExact(socket: AsyncSocket): Future[string] {.async.} =
  while true:
    let byte = await socket.recv(1)
    if byte.len == 0:
      raise newException(IOError, "unexpected end of socket while reading a line")
    if byte[0] == '\n':
      if result.len > 0 and result[^1] == '\r':
        result.setLen(result.len - 1)
      return
    result.add(byte)

proc readHttp(socket: AsyncSocket): Future[tuple[status: int, body: string]] {.async.} =
  let statusLine = await socket.readLineExact()
  let statusFields = statusLine.splitWhitespace()
  if statusFields.len < 2:
    raise newException(IOError, "invalid HTTP status line: " & statusLine)
  let status = parseInt(statusFields[1])
  var contentLength = 0
  while true:
    let line = await socket.readLineExact()
    if line.len == 0:
      break
    let separator = line.find(':')
    if separator > 0 and line[0 ..< separator].toLowerAscii() == "content-length":
      contentLength = parseInt(line[separator + 1 .. ^1].strip())
  return (status, await socket.readExact(contentLength))

proc request(verb, path: string, body = ""): Future[tuple[status: int, body: string]] {.async.} =
  let socket = unixSocket()
  await socket.connectUnix(socketPath)
  await socket.send(verb & " " & path & " HTTP/1.1\r\n" &
    "Host: localhost\r\nConnection: close\r\nContent-Length: " & $body.len & "\r\n\r\n" & body)
  try:
    result = await socket.readHttp()
  except CatchableError as error:
    raise newException(IOError, verb & " " & path & ": " & error.msg)
  socket.close()

proc stepClock(milliseconds: int): Future[void] {.async.} =
  let result = await request("POST", "/_mndw/test/clock", "{\"advanceMs\":" & $milliseconds & "}")
  if result.status != 200:
    raise newException(IOError, "clock step failed: " & $result.status & " " & result.body)

proc openWebSocket(path: string): Future[AsyncSocket] {.async.} =
  let socket = unixSocket()
  await socket.connectUnix(socketPath)
  let key = base64.encode("0123456789abcdef")
  await socket.send("GET " & path & " HTTP/1.1\r\n" &
    "Host: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" &
    "Sec-WebSocket-Key: " & key & "\r\nSec-WebSocket-Version: 13\r\n\r\n")
  let statusLine = await socket.readLineExact()
  if " 101 " notin statusLine:
    raise newException(IOError, "WebSocket upgrade failed: " & statusLine)
  while true:
    let line = await socket.readLineExact()
    if line.len == 0:
      break
  return socket

proc sendClientFrame(socket: AsyncSocket, opcode: int, payload: string): Future[void] {.async.} =
  let mask = [0x13'u8, 0x37'u8, 0x42'u8, 0x99'u8]
  var header = newStringOfCap(14)
  header.add char(0x80 or opcode)
  if payload.len <= 125:
    header.add char(0x80 or payload.len)
  elif payload.len <= 65_535:
    header.add char(0x80 or 126)
    header.add char((payload.len shr 8) and 0xff)
    header.add char(payload.len and 0xff)
  else:
    header.add char(0x80 or 127)
    for shift in countdown(56, 0, 8):
      header.add char((payload.len shr shift) and 0xff)
  for byte in mask:
    header.add char(byte)
  var masked = newString(payload.len)
  for index, value in payload:
    masked[index] = char(ord(value) xor int(mask[index mod 4]))
  await socket.send(header & masked)

proc readWebSocketFrame(socket: AsyncSocket): Future[WebSocketFrame] {.async.} =
  let first = (await socket.readExact(2))
  let opcode = ord(first[0]) and 0x0f
  let masked = (ord(first[1]) and 0x80) != 0
  var length = ord(first[1]) and 0x7f
  if length == 126:
    let extension = await socket.readExact(2)
    length = (ord(extension[0]) shl 8) or ord(extension[1])
  elif length == 127:
    let extension = await socket.readExact(8)
    length = 0
    for value in extension:
      length = (length shl 8) or ord(value)
  var mask: string
  if masked:
    mask = await socket.readExact(4)
  result.opcode = opcode
  result.payload = await socket.readExact(length)
  if masked:
    for index in 0 ..< result.payload.len:
      result.payload[index] = char(ord(result.payload[index]) xor ord(mask[index mod 4]))

proc closeSocket(socket: AsyncSocket) =
  socket.close()

proc expectHttp(verb, path, body: string, status: int, expectedBody: string) {.async.} =
  let result = await request(verb, path, body)
  if result.status != status:
    raise newException(IOError, verb & " " & path & " status " & $result.status & "; expected " & $status)
  if result.body != expectedBody:
    raise newException(IOError, verb & " " & path & " body " & repr(result.body) & " (" &
      $result.body.len & " bytes); expected " & repr(expectedBody) & " (" & $expectedBody.len & " bytes)")

proc waitForHttpBody(path, expectedBody: string): Future[void] {.async.} =
  for attempt in 0 ..< 120:
    let current = await request("GET", path)
    if current.status == 200 and current.body == expectedBody:
      return
    await sleepAsync(25)
  raise newException(IOError, "timed out waiting for " & path & " to return " & expectedBody)

proc runRows() {.async.} =
  doAssert socketPath.len > 0, "MNDW_BACKEND_SOCKET is unset"

  if getEnv("MNDW_HOST_NO_STORAGE") == "1":
    await expectHttp("GET", "/storage-denied", "", 200, "not_permitted")
    return

  await expectHttp("POST", "/arm", "", 200, "armed")
  await stepClock(1000)
  await expectHttp("GET", "/ticks", "", 200, "1")
  await stepClock(1000)
  await expectHttp("GET", "/ticks", "", 200, "2")

  await expectHttp("POST", "/storage-round-trip", "", 200,
    "1048576|true|true|not_found")
  await expectHttp("POST", "/history-round-trip", "", 200, "2|1|0.5|down|true")
  let rciTestHostError = "unsupported|RCI is not available under the test host"
  await expectHttp("GET", "/rci-targets", "", 200, rciTestHostError)
  await expectHttp("POST", "/rci-request", "", 200, rciTestHostError)
  await expectHttp("POST", "/cancel", "", 200, "canceled")
  await sleepAsync(20)
  await stepClock(5000)
  await expectHttp("GET", "/ticks", "", 200, "2")

  let waitingRequest = request("GET", "/request-timer")
  await waitForHttpBody("/request-timer-armed", "armed")
  await stepClock(500)
  if not await withTimeout(waitingRequest, 3000):
    raise newException(IOError, "request timer did not finish after the host clock step")
  let requestResult = waitingRequest.read()
  doAssert requestResult.status == 200 and requestResult.body == "fired"

  let largeSocket = await openWebSocket("/big")
  await largeSocket.sendClientFrame(2, repeat('m', 1_048_576))
  let largeReply = await largeSocket.readWebSocketFrame()
  doAssert largeReply.opcode == 1 and largeReply.payload == "1048576"
  largeSocket.closeSocket()

  let bigLimitSocket = await openWebSocket("/big")
  await bigLimitSocket.sendClientFrame(2, repeat('x', 2_097_153))
  let bigLimitReply = await bigLimitSocket.readWebSocketFrame()
  doAssert bigLimitReply.opcode == 8 and bigLimitReply.payload.len >= 2
  doAssert (ord(bigLimitReply.payload[0]) shl 8 or ord(bigLimitReply.payload[1])) == 1009
  bigLimitSocket.closeSocket()

  let defaultLimitSocket = await openWebSocket("/small")
  await defaultLimitSocket.sendClientFrame(2, repeat('s', 65_537))
  let defaultLimitReply = await defaultLimitSocket.readWebSocketFrame()
  doAssert defaultLimitReply.opcode == 8 and defaultLimitReply.payload.len >= 2
  doAssert (ord(defaultLimitReply.payload[0]) shl 8 or ord(defaultLimitReply.payload[1])) == 1009
  defaultLimitSocket.closeSocket()

  let outboundSocket = await openWebSocket("/outbound")
  let outbound = await outboundSocket.readWebSocketFrame()
  doAssert outbound.opcode == 1 and outbound.payload.len == 102_400,
    "text send reached the host with opcode=" & $outbound.opcode &
      " bytes=" & $outbound.payload.len
  outboundSocket.closeSocket()

  let processSocket = await openWebSocket("/process")
  await waitForHttpBody("/process-state", "running")
  await processSocket.sendClientFrame(8, "\x03\xe8")
  processSocket.closeSocket()
  var processState = "pending"
  for attempt in 0 ..< 40:
    let current = await request("GET", "/process-state")
    if current.status == 200:
      processState = current.body
    if processState == "canceled":
      break
    await sleepAsync(25)
  doAssert processState == "canceled", "connection process exit reason was " & processState

when isMainModule:
  waitFor runRows()
