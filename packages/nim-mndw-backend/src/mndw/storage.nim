import std/[asyncdispatch, json]
import ./private/[calls, core, frame]

const MaxStorageDocumentBytes* = 1_048_576

type StorageService* = ref object
  call: CoreCall

proc newStorageService*(call: CoreCall): StorageService =
  if call.isNil:
    raise newException(ValueError, "storage service requires a core call")
  StorageService(call: call)

proc get*(storage: StorageService, name: string): Future[string] {.async.} =
  let response = await storage.call("storage.get", %*{"name": name}, "")
  return response.payload

proc put*(storage: StorageService, name, document: string): Future[void] {.async.} =
  if document.len > MaxStorageDocumentBytes:
    let error = newException(HostError, "storage.put exceeds " & $MaxStorageDocumentBytes & " bytes")
    error.code = hcLimit
    raise error
  discard await storage.call("storage.put", %*{"name": name}, document)

proc remove*(storage: StorageService, name: string): Future[void] {.async.} =
  discard await storage.call("storage.remove", %*{"name": name}, "")

proc list*(storage: StorageService): Future[seq[string]] {.async.} =
  let response = await storage.call("storage.list", newJObject(), "")
  var names: JsonNode
  try:
    names = parseJson(response.payload)
  except CatchableError as error:
    raise newException(ProtocolError, "storage.list response is invalid JSON: " & error.msg)
  if names.kind != JArray:
    raise newException(ProtocolError, "storage.list response is not an array")
  for name in names:
    if name.kind != JString:
      raise newException(ProtocolError, "storage.list response contains a non-string name")
    result.add(name.getStr)
