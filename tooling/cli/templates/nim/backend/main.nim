## The page calls GET /hello through the host; this handler answers with JSON.
import std/[asyncdispatch, json]
import mndw/backend

proc hello(request: Request): Future[Response] {.async.} =
  return Response(
    status: 200,
    headers: %*{"content-type": @["application/json"]},
    body: $(%*{"message": "Hello from Nim"}),
  )

when isMainModule:
  let service = newBackend()
  service.http("hello", hello)
  service.run()
