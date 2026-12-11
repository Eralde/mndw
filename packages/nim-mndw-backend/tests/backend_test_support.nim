import std/[asyncdispatch, json, options, strutils]
import mndw/backend
import mndw/private/[core, streams]
import ./wire_test_client

type TestOutput = ref object
  bytes: string
  writer: FrameWriter

proc frameLength(bytes: string): int =
  if bytes.len < 4:
    return 0
  let bodyLength = (uint32(ord(bytes[0])) shl 24) or (uint32(ord(bytes[1])) shl 16) or
    (uint32(ord(bytes[2])) shl 8) or uint32(ord(bytes[3]))
  if bodyLength < 3 or bodyLength > uint32(MaxFrameBodyBytes):
    raise newException(FrameError, "test host received invalid frame length")
  let total = 4 + int(bodyLength)
  if bytes.len < total:
    return 0
  total

proc newBackend*(reader: FrameReader, writer: FrameWriter): Backend =
  let output = TestOutput(writer: writer)
  let byteReader: BackendTestReader = proc(): Future[string] {.async.} =
    let frame = await reader()
    if frame.isNone:
      return ""
    return encodeFrameUnchecked(frame.get)
  let byteWriter: BackendTestWriter = proc(bytes: string): Future[int] {.async.} =
    output.bytes.add(bytes)
    while true:
      let total = frameLength(output.bytes)
      if total == 0:
        break
      let wire = output.bytes[0 ..< total]
      output.bytes = if total == output.bytes.len: "" else: output.bytes[total .. ^1]
      await output.writer(decodeFrame(wire))
    return bytes.len
  newBackendForTest(byteReader, byteWriter)

proc handshake*(backend: Backend, beforeReady: BeforeReadyHandler = nil): Future[void] =
  backend.handshakeForTest(beforeReady)

proc readLoop*(backend: Backend): Future[void] =
  backend.readLoopForTest()

proc receiveFrame*(stream: Stream, frame: Frame): Future[void] {.async.} =
  if frame.header["t"].getStr == "close":
    stream.receiveClosed(frame.header, frame.payload)
    return
  var dataKind = CoreDataOutput
  if frame.header.hasKey("kind") and frame.header["kind"].kind == JString:
    dataKind = if frame.header["kind"].getStr == "binary": CoreDataBinary else: CoreDataText
  await stream.receiveData(dataKind, frame.payload)
