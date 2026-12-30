# Nim backend

A Nim backend is a program that `mndwd` starts on the router and keeps running. It answers your plugin's HTTP routes
and WebSockets, starts other programs, sets timers, keeps documents in storage and calls the router's RCI. You write
it against the `mndw/backend` module, which comes with `@mndw/cli`. The CLI compiles it into one static binary for
each router type. Backend approval is a trust boundary: an approved backend runs with daemon/device privileges.
Approve only code you trust.

Every handler is an `async` proc. Never block in one: read [Rules](#rules) before you write code.

On Windows, build and test Nim backends from WSL. See the [Windows setup guide](/guides/windows) before continuing.

The [Nim smoke plugin](https://github.com/Eralde/mndw/tree/master/plugins/tests/backend-nim-smoke) is quoted below.

## What you need

- mndw and `@mndw/cli` 0.5.0 or later. Older versions have neither `--backend nim` nor the `native-guest` runtime.
- Node.js and the `mndw` CLI, as in [project setup](/guides/project-setup).
- Nim 2.4.2 and Zig 0.17.1, exactly these versions. Install Nim from the standalone archive on nim-lang.org. The CLI
  uses Zig as the C compiler and no system C compiler. Set `ZIG` to use a Zig binary that is not on your `PATH`.
- Linux to build for your own machine and to test there. On other systems, build for the router with `--target` and
  test on the router.

`package.json` names the language and the main file:

```json
{
  "mndw": {
    "backendBuildScript": "build-backend",
    "backend": {
      "language": "nim",
      "binaryName": "demo",
      "entryPackage": "main.nim"
    }
  }
}
```

`entryPackage` is the main file, relative to `backend/`. The build compiles it and every module it imports.

The manifest declares a `service` backend with the `native-guest` runtime. Its routes have no command, because the
one program serves all of them:

```json
{
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "runtime": "native-guest",
    "hostServices": {},
    "command": "backend/demo",
    "routes": [
      {"id": "hello", "transport": "http", "method": "GET", "path": "hello"}
    ]
  }
}
```

`hostServices` lists the host services the backend uses: `storage`, `rci`, `process` and `history`, each with version
1. The template uses none of them, so its list is empty. See [Calls to the host](#calls-to-the-host).

## Create, build, test

A Nim backend works with any framework; this guide uses a vanilla page. From the plugins project:

```sh
npx mndw create demo --type page --framework vanilla --backend nim
```

This creates:

<!-- docs-check: scaffold demo --type page --framework vanilla --backend nim -->
```text
demo/
  .gitignore
  backend/
    main.nim        # the backend
  check/
    hello.js        # a test of GET /hello
    scenario.json
  i18n/
    en.json
    ru.json
  manifest.json
  package.json
  src/
    index.css
    index.ts
    l10n.test.ts
```

Build the backend for your machine and test it:

```sh
cd demo
npm run check-backend
```

The script runs two commands. `npx mndw build-backend` writes the binary to `backend/demo`. Then this command starts
the test host, a real `mndwd` host with a fake clock and no router, and runs `check/hello.js` against it:

```sh
npx mndw test-backend . --scenario check/scenario.json -- node --test check/hello.js
```

The test sends `GET /hello` and checks the JSON answer. `test-backend` always needs a scenario file; the template's
file names a program that the backend never starts. See [Testing with scenarios](#testing-with-scenarios).

Then build the upload archives for the router:

```sh
npx mndw zip . --target all
```

This builds the backend for `aarch64`, `mips` and `mipsel` and writes `demo-aarch64.zip`, `demo-mips.zip` and
`demo-mipsel.zip`. Install the one that matches your device. The [install guide](/install) names the router types. To
build one binary for a router without an archive, pass the target and a folder:

```sh
npx mndw build-backend . --target mips --out-dir out/mips
```

The binary for a router is static, so it runs there as it is. See
[`mndw build-backend`](/reference/cli#mndw-build-backend) for the exact flags.

## The smallest backend

This is the template's `backend/main.nim`:

<!-- docs-check: file tooling/cli/templates/nim/backend/main.nim -->
```nim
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
```

- `newBackend()` connects to `mndwd`. Make one, in the main module.
- `service.http("hello", hello)` handles the route whose `id` is `hello` in the manifest.
- The handler returns a `Response`: the status, the headers and the body.
- `service.run()` talks to `mndwd` until the host stops the plugin, and then returns.

### Rules

1. **Never block.** The backend runs on Nim's `asyncdispatch` loop, in one thread. Do not call `sleep`, `waitFor`,
   `execProcess` or `osproc`, and do not read a slow file or socket without `await`. The backend answers the host's
   checks only while the loop runs. While the host waits for the backend, it sends a check after 5 seconds of
   silence and stops the backend after 10 more seconds without an answer. Use the host's timers and processes
   instead.
2. **One thread.** The build uses `--threads:off`. Do not start threads.
3. **Catch what you expect.** A call to the host raises `HostError` when it fails. An exception out of a handler is
   caught: see [Errors](#errors).

## Answering a request

An HTTP handler gets a `Request` and returns a `Response`:

| `Request` field | What it holds |
| --- | --- |
| `route` | The route's `id` from the manifest. |
| `method` | The HTTP method, such as `GET`. |
| `query` | The raw query string, without `?`. |
| `headers` | A `JsonNode` object: each lowercase header name holds an array of strings. |
| `body` | The request body. |

Look a header up by its lowercase name: `request.headers{"content-type"}`.

Only a few of the browser's headers reach the backend: `accept`, `content-type`, `content-length`, `if-none-match`,
`if-modified-since`, `range` and `user-agent`. `mndwd` adds `x-mndw-plugin-id` and `x-mndw-route-id`. Every other
header, such as `cookie`, `authorization` or one of your own, is dropped on the router. Under `mndw test-backend`
the test talks to the host directly, so every header it sends arrives.

`Response` has `status`, `headers` and `body`. `headers` is a `JsonNode` object; each value is a string or an array of
strings. A status outside 100 to 999 becomes 500. The body may be at most 1 MiB; a larger answer is not sent, and the
browser gets an error status instead.

A handler can `await` calls to the host before it returns:

```nim
proc settings(request: Request): Future[Response] {.async.} =
  try:
    let document = await request.storage().get("settings.json")
    return Response(status: 200, headers: %*{"content-type": @["application/json"]}, body: document)
  except HostError as error:
    if error.code == hcNotFound:
      return Response(status: 404)
    stderr.writeLine("settings: " & hostErrorCodeName(error.code) & ": " & error.msg)
    return Response(status: 500)
```

- A handler that raises answers 500.
- A route in the manifest that has no handler answers 404.
- A request body above the route's `maxBodyBytes` gets 413 before the backend sees it. Without the field, the limit
  is 1 MiB, which is also the most a route can set.
- The browser can leave, or the request can time out after 30 seconds; the browser then gets 504. The host cancels
  the request: calls made through `request` fail with `canceled`, and the answer the handler returns is not sent.

## Calls to the host

The backend reaches the host through five services. Each one is a proc on `backend`, on a `request` or on a
`connection`:

| Service | Procs | Manifest |
| --- | --- | --- |
| `storage()` | `get`, `put`, `remove`, `list` | `"storage": 1` in `hostServices` |
| `rci()` | `targets`, `request` | `"rci": 1` in `hostServices` and a `persistent-rci-session` capability |
| `process()` | `start`, `capture` | `"process": 1` in `hostServices` and an `exec:` capability |
| `history()` | `writeSamples`, `writeEvent`, `query`, `events`, `status` | `"history": 1` in `hostServices` and the series in `history` |
| `after`, `every` | timers | nothing |

```json
{"backend": {"hostServices": {"storage": 1, "rci": 1, "process": 1}}}
```

A call to a service that is not in `hostServices` fails with `not_permitted`.

The object you call through decides how long the call may live. A call through `request` ends when the handler
returns or the request is canceled. A call through `connection` ends when the WebSocket closes. A call through
`backend` lives as long as the plugin. A call whose owner ended fails with `canceled`.

A failed call raises `HostError`. Its `code` is one of 13 values; branch on it, not on `msg`, which is text for
people and may change:

| `code` | Name | Means |
| --- | --- | --- |
| `hcBadRequest` | `bad_request` | A bad argument, such as a storage name with a slash. |
| `hcUnsupported` | `unsupported` | The host does not offer this here, such as RCI under the test host. |
| `hcNotPermitted` | `not_permitted` | The manifest does not allow it. |
| `hcNotFound` | `not_found` | No such document, program or RCI target. |
| `hcPermission` | `permission` | The system refused access to a file or program. |
| `hcLimit` | `limit` | Too big or too many. |
| `hcOutputLimit` | `output_limit` | A capture's output went over its limit. |
| `hcTimeout` | `timeout` | The call or the program ran out of time. |
| `hcCanceled` | `canceled` | The request or socket that owned the call ended. |
| `hcClosed` | `closed` | The connection to the host ended, or the host is stopping. |
| `hcBusy` | `busy` | Too many calls at once; try again later. |
| `hcTargetUnreachable` | `target_unreachable` | The RCI target did not answer; try again later. |
| `hcInternal` | `internal` | Anything else. |

`hostErrorCodeName(error.code)` gives the name. The [host API reference](/reference/host-api) lists which call
returns which code; the codes and their meaning are the same for Nim.

At most 16 storage, RCI and capture calls can wait for their answer at once. The next one fails with `busy`.

## Startup

`run` takes an optional `beforeReady` proc. It runs after the host's `hello` and before the backend sends `ready`:

```nim
proc initialize(backend: Backend): Future[void] {.async.} =
  let info = backend.hostInfo()
  stderr.writeLine("data directory: " & info{"plugin", "dataDir"}.getStr())

when isMainModule:
  let service = newBackend()
  service.http("hello", hello)
  service.run(initialize)
```

`backend.hostInfo()` returns what the host sent at the start, as a `JsonNode`:

- `args`: the strings from the manifest's `backend.args`;
- `plugin`: `id`, `dir` (the plugin's folder) and `dataDir` (its data folder);
- `services`: the services the host offers and their versions;
- `capabilities`: the plugin's capabilities.

Use `beforeReady` to validate arguments or read local files. Do not call host services or set timers there: the shared
core rejects those operations locally with `closed`. An uncaught exception stops the backend. The host waits at most
5 seconds for the backend to be ready.

The example reads its arguments here. Its `ensureArguments` parses `args` and makes a relative program path absolute
with the plugin's `dir`:

```nim
proc initialize(backend: Backend): Future[void] {.async.} =
  ensureArguments(backend)
```

For startup work that needs host calls or timers, register `onReady` before `run`. It runs after the `ready` frame is
sent. It can await storage or RCI calls and timer setup:

```nim
service.onReady(proc(backend: Backend): Future[void] {.async.} =
  let ticker = backend.every(60_000, proc() = discard)
  await ticker.ready
)
```

An uncaught `onReady` exception before shutdown propagates from `run` and stops the backend. If it fails after
shutdown starts, the backend logs the exception and continues shutdown.

Register `onShutdown` before `run` to save state while the host is stopping the backend. The callback receives the
backend, the host's `deadlineMs` budget, and the shutdown reason. Storage, RCI, and timer calls remain available during
this window. It starts as soon as shutdown arrives, even if `onReady` is still running, so the two hooks may overlap.
`run` returns when `onShutdown`, any still-running `onReady`, and all outstanding host calls finish. It also stops
when host input ends or `deadlineMs` passes; the backend enforces that local deadline even if work remains, and the
host may stop it sooner:

```nim
service.onShutdown(proc(backend: Backend, deadlineMs: int64, reason: string): Future[void] {.async.} =
  if deadlineMs > 0:
    await backend.storage().put("last-shutdown", reason)
)
```

## WebSockets

`service.websocket("stream", stream)` handles each WebSocket on the smoke plugin's `stream` route. The complete
[Nim backend smoke plugin](https://github.com/Eralde/mndw/tree/master/plugins/tests/backend-nim-smoke) follows
in four checked parts and source order.

The smoke plugin's folder has no `lines.sh`: host checks keep it in
[`tooling/host-check/lines.sh`][host-lines], and the [archive packer][host-packer] adds it to `backend/`.

[host-lines]: https://github.com/Eralde/mndw/blob/master/tooling/host-check/lines.sh
[host-packer]: https://github.com/Eralde/mndw/blob/master/tooling/host-check/pack-check-plugin.js

### Input and host setup

The first part defines run state, reads backend arguments and plugin directory, validates mode names, and accepts
only valid text messages.

<!-- docs-check: file plugins/tests/backend-nim-smoke/backend/main.nim -->
```nim
import std/[asyncdispatch, json, monotimes, options, os, strutils, times]
from std/unicode import validateUtf8
import mndw/backend

const
  maxRuns = 2
  maxModeBytes = 32
  defaultRunTimeoutMs = 90_000'i64

type
  RequestKind = enum
    requestInvalid, requestStop, requestStart
  Run = ref object
    mode: string
    started: MonoTime
    lines: seq[string]
    process: Process
    stopping: bool
    finished: bool
    slotHeld: bool

var
  program = "./lines.sh"
  runTimeoutMs = defaultRunTimeoutMs
  startedAt = getMonoTime()
  activeRuns = 0
  totalRuns = 0
  eventCount = 0
  eventResyncs = 0
  eventClosed = false
  eventsError = ""
  noticeStarted = false
  noticeSent = false
  lateSubscribeDone = false
  lateSubscribeCanceled = false
  rootBackend: Backend
  last = newJNull()

proc elapsedMs(since: MonoTime): int64 =
  max(0'i64, int64((getMonoTime() - since).inMilliseconds))

proc decimal(value: string): bool =
  if value.len == 0:
    return false
  for character in value:
    if character < '0' or character > '9':
      return false
  true

proc parseArguments(arguments: seq[string], pluginDirectory: string) =
  var index = 0
  while index < arguments.len:
    var name = arguments[index]
    var value = ""
    let equals = name.find('=')
    if equals >= 0:
      value = name[equals + 1 .. ^1]
      name = name[0 ..< equals]
    elif name in ["--program", "--run-timeout"]:
      inc index
      if index >= arguments.len:
        raise newException(ValueError, name & " requires a value")
      value = arguments[index]

    case name
    of "--program":
      if value.len == 0:
        raise newException(ValueError, "--program requires a non-empty path")
      program = value
    of "--run-timeout":
      if not decimal(value):
        raise newException(ValueError, "--run-timeout requires whole seconds above zero")
      var seconds: int64
      try:
        seconds = parseBiggestInt(value)
      except ValueError:
        raise newException(ValueError, "--run-timeout requires whole seconds above zero")
      if seconds <= 0 or seconds >= 9_223_372_037'i64:
        raise newException(ValueError, "--run-timeout requires whole seconds above zero")
      runTimeoutMs = seconds * 1000
    else:
      raise newException(ValueError, "unknown argument: " & arguments[index])
    inc index

  if program.contains('/') and not program.isAbsolute and pluginDirectory.len > 0:
    program = pluginDirectory / program

proc hostArguments(backend: Backend): seq[string] =
  let info = backend.hostInfo()
  if info.hasKey("args") and info["args"].kind == JArray:
    for argument in info["args"]:
      if argument.kind != JString:
        raise newException(ValueError, "host args must contain only strings")
      result.add(argument.getStr)

proc pluginDirectory(backend: Backend): string =
  let info = backend.hostInfo()
  if info.hasKey("plugin") and info["plugin"].kind == JObject and
      info["plugin"].hasKey("dir") and info["plugin"]["dir"].kind == JString:
    return info["plugin"]["dir"].getStr
  ""

proc validMode(value: string): bool =
  if value.len == 0 or value.len > maxModeBytes or value[0] == '-':
    return false
  for character in value:
    if character notin {'a'..'z', '0'..'9', '-'}:
      return false
  true

proc readRequest(message: StreamMessage): tuple[kind: RequestKind, mode: string] =
  if message.kind != "text":
    return (requestInvalid, "")
  var value: JsonNode
  try:
    value = parseJson(message.payload)
  except CatchableError:
    return (requestInvalid, "")
  if value.kind != JObject or not value.hasKey("type") or value["type"].kind != JString:
    return (requestInvalid, "")
  case value["type"].getStr
  of "stop":
    return (requestStop, "")
  of "start":
    if not value.hasKey("mode") or value["mode"].kind != JString or not validMode(value["mode"].getStr):
      return (requestInvalid, "")
    return (requestStart, value["mode"].getStr)
  else:
    return (requestInvalid, "")
```

### The `Connection` API

The handler keeps the socket open until it returns; when it returns, the backend closes the socket. Read messages in a
loop until `receive()` returns `none` because either side closed the socket. A `StreamMessage` has `kind` (`"text"` or
`"binary"`) and `payload`. Import `std/options` to use `isNone` and `get`.

- `connection.send(payload)` sends text; `connection.send(payload, "binary")` sends binary. After the socket closes,
  `send` does nothing.
- `connection.close(code, reason)` accepts 1000, 1001, 1003, 1007, 1008, 1009, 1011, 1012, 1013, or 4000–4999.
  The reason may be at most 123 bytes; another code or a longer reason raises `ValueError`.
- An exception from a WebSocket handler closes the socket with 1011.

`Connection` carries the fields from `ws.open`:

| Field | What it holds |
| --- | --- |
| `route` | The route's `id` from the manifest. |
| `query` | The raw query string, without `?`. |
| `protocol` | The raw `Sec-WebSocket-Protocol` offer, or `""` when absent. |
| `headers` | Lowercase header names mapped to arrays of strings. |

The host removes WebSocket handshake headers before passing `headers` to the backend. A route without a handler is
refused with 503. The backend cannot refuse a socket itself; accept it and close it with a code from 4000 to 4999.

Text sent by a backend must be valid UTF-8. The smoke backend's `boundedMessage` uses `validateUtf8` and replaces bad
bytes with U+FFFD. The host does not validate text frames, and a browser closes the connection on invalid UTF-8.

### Limits

- A message from the browser is limited by the route's `maxMessageBytes` in the manifest: 64 KiB without the field,
  at most 4,194,240 bytes. The host closes a socket that sends more with 1009.
- A message the backend sends may be at most 4 MiB. The backend closes the socket with 1013 instead of sending a
  bigger one.
- Until the handler calls `receive`, the host holds the browser's messages. It reads more from the browser only while
  the socket's window has room: 64 KiB by default; `service.websocket(route, handler, window = 131072)` sets another.
- `mndwd` keeps a queue for each browser socket. Each message counts as its length plus 64 bytes, and `mndwd` takes
  a new message while the queue holds less than 256 KiB. When a message comes and the queue already holds 256 KiB or
  more, `mndwd` closes that socket with 1013. Each message has 2 seconds to go out to the browser; if it does not,
  `mndwd` closes the socket with 1006. The plugin's other sockets go on as before.
- All queues of the plugin together hold at most 4 MiB, counted the same way. When they are full, the socket that
  sends next is closed with 1013, even if its own browser keeps up.

Send one message per event, not one per line of a long text: each message costs 64 bytes on top of its text. Let the
page connect again after a close, and send the whole state on connect, so a page that was closed for being slow
catches up at once.

## Processes

A program runs in one of three scopes. The scope decides when the host stops it:

| Start with | Scope | The host stops the program when |
| --- | --- | --- |
| `backend.process().start(...)` | the plugin | the plugin stops |
| `request.process().start(...)` | one request | the handler returns, or the request is canceled |
| `connection.process().start(...)` | one socket | the socket closes |

When a scope ends, the host sends the program TERM, then KILL after 2 seconds, and drops its output. Use the request
scope only for a program that ends before the handler answers. `startProcess` and `captureProcess` on `backend`,
`request` and `connection` are short forms of `process().start` and `process().capture`.

The smoke backend starts `backend/lines.sh` in the WebSocket's scope. Its source sends output, records completion,
and cancels a periodic timer when the child ends.

### Output and completion

<!-- docs-check: file plugins/tests/backend-nim-smoke/backend/main.nim -->
```nim
proc sendJson(connection: Connection, value: JsonNode): Future[void] {.async.} =
  try:
    await connection.send($value)
  except CatchableError:
    discard

proc sendError(connection: Connection, code, message: string): Future[void] {.async.} =
  await sendJson(connection, %*{"type": "error", "code": code, "message": message})

proc rssKb(): JsonNode =
  try:
    for line in readFile("/proc/self/status").splitLines():
      if line.startsWith("VmRSS:"):
        let fields = line.splitWhitespace()
        if fields.len >= 2:
          return %parseInt(fields[1])
  except CatchableError:
    discard
  newJNull()

proc boundedMessage(text: string): string =
  var index = 0
  while index < text.len:
    let invalid = validateUtf8(text.toOpenArray(index, text.high))
    if invalid < 0:
      result.add(text[index .. ^1])
      break
    result.add(text[index ..< index + invalid])
    result.add("�")
    index += invalid + 1
  var stop = min(result.len, 200)
  while stop < result.len and (result[stop].uint8 and 0xC0) == 0x80:
    dec stop
  result.setLen(stop)

proc failureMessage(exit: ProcessExit): string =
  for line in exit.stderr.splitLines():
    let candidate = line.strip()
    if candidate.len > 0:
      result = candidate
  if result.len > 0:
    return boundedMessage(result)
  if exit.signal.isSome:
    return "exit code " & $(128 + exit.signal.get)
  return "exit code " & $(if exit.code.isSome: exit.code.get else: 1)

proc lineValues(run: Run): JsonNode =
  result = newJArray()
  for index, value in run.lines:
    result.add(%*{"n": index + 1, "text": value})

proc finishValues(run: Run, exit: ProcessExit, hasExit: bool): tuple[state: JsonNode, done: JsonNode] =
  var status = "stopped"
  var message = ""
  let duration = if hasExit and exit.reason == "timeout": runTimeoutMs else: elapsedMs(run.started)
  if hasExit:
    if exit.reason == "timeout":
      status = "timeout"
    elif exit.reason notin ["canceled", "closed"] and exit.code.isSome and exit.code.get == 0:
      status = "completed"
    elif exit.reason notin ["canceled", "closed"]:
      status = "failed"
      message = failureMessage(exit)
  result.state = %*{
    "mode": run.mode,
    "status": status,
    "durationMs": duration,
    "lines": lineValues(run),
  }
  result.done = %*{
    "type": "done",
    "status": status,
    "lines": run.lines.len,
    "durationMs": duration,
  }
  if message.len > 0:
    result.state["message"] = %message
    result.done["message"] = %message
```

### Process, timer, and cleanup

`follow` reads child output, sends one line per message, and uses `finally` to cancel its timer and release its slot.

<!-- docs-check: file plugins/tests/backend-nim-smoke/backend/main.nim -->
```nim
proc releaseSlot(run: Run) =
  if run.slotHeld:
    run.slotHeld = false
    activeRuns = max(0, activeRuns - 1)

proc follow(connection: Connection, run: Run) {.async.} =
  var ticker: Timer
  var exit: ProcessExit
  var hasExit = false
  try:
    ticker = connection.every(1000, proc() =
      asyncCheck sendJson(connection, %*{"type": "tick", "elapsedMs": elapsedMs(run.started)}))
    try:
      await ticker.ready
    except CatchableError:
      discard

    while true:
      let line = await run.process.readLine()
      if line.isNone:
        break
      if not run.stopping:
        run.lines.add(line.get)
        await sendJson(connection, %*{"type": "line", "n": run.lines.len, "text": line.get})
    exit = await run.process.wait()
    hasExit = true
  except CatchableError:
    discard
  finally:
    if not ticker.isNil:
      ticker.cancel()
    if not run.finished:
      run.finished = true
      releaseSlot(run)
      let values = finishValues(run, exit, hasExit)
      last = values.state
      await sendJson(connection, values.done)
```

### HTTP state and WebSocket routes

`GET /state` returns run counters and the latest result. `stream` starts or stops one child process per socket; the
entry point registers both routes after parsing the backend arguments.

<!-- docs-check: file plugins/tests/backend-nim-smoke/backend/main.nim -->
```nim
proc state(request: Request): Future[Response] {.async.} =
  let body = %*{
    "uptimeSeconds": elapsedMs(startedAt) div 1000,
    "activeRuns": activeRuns,
    "totalRuns": totalRuns,
    "eventCount": eventCount,
    "eventResyncs": eventResyncs,
    "eventClosed": eventClosed,
    "eventsError": eventsError,
    "noticeSent": noticeSent,
    "lateSubscribeDone": lateSubscribeDone,
    "lateSubscribeCanceled": lateSubscribeCanceled,
    "rssKb": rssKb(),
    "last": last,
  }
  return Response(
    status: 200,
    headers: %*{"cache-control": @ ["no-store"], "content-type": @ ["application/json"]},
    body: $body,
  )

proc stream(connection: Connection) {.async.} =
  var run: Run
  while true:
    let message = await connection.receive()
    if message.isNone:
      if not run.isNil and not run.finished:
        run.stopping = true
        try:
          await run.process.stop(graceMs = 0)
        except CatchableError:
          discard
      return

    let request = readRequest(message.get)
    case request.kind
    of requestInvalid:
      await sendError(connection, "INVALID_INPUT", "Invalid message")
    of requestStop:
      if not run.isNil and not run.finished:
        run.stopping = true
        try:
          await run.process.stop(graceMs = 0)
        except CatchableError:
          discard
    of requestStart:
      if (not run.isNil and not run.finished) or activeRuns >= maxRuns:
        await sendError(connection, "BUSY", "A run is already active")
        continue
      inc activeRuns
      let reserved = Run(mode: request.mode, started: getMonoTime(), slotHeld: true)
      try:
        reserved.process = await connection.process().start(ProcessSpec(
          path: program,
          args: @[request.mode],
          timeoutMs: runTimeoutMs,
          stdout: "lines",
        ))
        reserved.started = getMonoTime()
        run = reserved
        inc totalRuns
        await sendJson(connection, %*{"type": "started", "mode": request.mode})
        asyncCheck follow(connection, run)
      except HostError as error:
        releaseSlot(reserved)
        case error.code
        of hcBusy, hcLimit:
          await sendError(connection, "BUSY", "A run is already active")
        of hcCanceled, hcClosed:
          discard
        else:
          await sendError(connection, "MISSING_TOOL", "The line program was not found")
      except CatchableError:
        releaseSlot(reserved)
        await sendError(connection, "MISSING_TOOL", "The line program was not found")

proc readEvents(backend: Backend): Future[void] {.async.} =
  try:
    let subscription = await backend.events().subscribe(@["wan"], after = some("smoke-before"))
    if not noticeStarted:
      noticeStarted = true
      await backend.events().publish(NoticeSpec(
        key: "smoke.nim",
        level: "error",
        text: "Test notice from the plugin",
        texts: @[ ("ru", "Проверочное сообщение от плагина") ],
      ))
      noticeSent = true
    while true:
      let next = await subscription.next()
      if next.isNone:
        continue

      case next.get.kind
      of eventsItemEvent:
        inc eventCount
        await subscription.close()
        let closed = await subscription.next()
        eventClosed = closed.isSome and closed.get.kind == eventsItemClosed
        return
      of eventsItemResync:
        inc eventResyncs
      of eventsItemClosed, eventsItemCanceled:
        eventClosed = true
        return
  except CatchableError as error:
    eventsError = error.msg

proc observeLateSubscribe(events: EventsService): Future[void] {.async.} =
  try:
    let subscription = await events.subscribe(@["wan"])
    let item = await subscription.next()
    lateSubscribeCanceled = item.isSome and item.get.kind == eventsItemCanceled
  except HostError as error:
    lateSubscribeCanceled = error.code == hcCanceled
  except CatchableError as error:
    eventsError = error.msg
  lateSubscribeDone = true

proc lateSubscribe(request: Request): Future[Response] {.async.} =
  asyncCheck observeLateSubscribe(request.events())
  return Response(
    status: 202,
    headers: %*{"content-type": @["application/json"]},
    body: "{\"started\":true}",
  )

proc probeEvents(request: Request): Future[Response] {.async.} =
  discard request
  try:
    let subscription = await rootBackend.events().subscribe(@["wan"])
    await subscription.close()
    while true:
      let item = await subscription.next()
      if item.isSome and item.get.kind == eventsItemClosed:
        return Response(status: 200, headers: %*{"content-type": @["application/json"]}, body: "{\"ok\":true}")
      if item.isSome and item.get.kind == eventsItemCanceled:
        return Response(status: 500, headers: %*{"content-type": @["application/json"]}, body: "{\"ok\":false}")
  except HostError as error:
    if error.code == hcLimit:
      return Response(status: 409, headers: %*{"content-type": @["application/json"]}, body: "{\"ok\":false}")
    return Response(status: 500, headers: %*{"content-type": @["application/json"]}, body: "{\"ok\":false}")
  except CatchableError:
    return Response(status: 500, headers: %*{"content-type": @["application/json"]}, body: "{\"ok\":false}")
  return Response(status: 500, headers: %*{"content-type": @["application/json"]}, body: "{\"ok\":false}")

proc initialize(backend: Backend): Future[void] {.async.} =
  parseArguments(hostArguments(backend), pluginDirectory(backend))

when isMainModule:
  let service = newBackend()
  rootBackend = service
  service.http("state", state)
  service.http("late", lateSubscribe)
  service.http("probe", probeEvents)
  service.websocket("stream", stream)
  service.onReady(proc(backend: Backend): Future[void] {.async.} =
    asyncCheck readEvents(backend))
  service.run(initialize)
```

When `receive()` returns `none`, `stream` calls `process.stop(graceMs = 0)` to stop its child immediately. The host
would also stop a socket-scoped program, with TERM followed by KILL after two seconds; the explicit zero grace avoids
waiting for that period after the WebSocket has gone.

`ProcessSpec` describes the program:

| Field | Meaning |
| --- | --- |
| `path` | The program: a bare name of an Entware program, or a path. |
| `args` | Its arguments. |
| `env` | Extra environment, as `NAME=value` strings. |
| `timeoutMs` | For `start`, 0 means no time limit. For `capture`, 0 means 30 seconds. |
| `stdout` | `"lines"` (the default), `"bytes"` or `"discard"`. |
| `maxLineBytes` | In `"lines"`: the longest line, 64 KiB by default, at most 1 MiB. |
| `window` | How much output the host may send before the backend reads it: 64 KiB by default. |
| `maxStdoutBytes`, `maxStderrBytes` | For `capture`: 64 KiB and 4 KiB by default, at most 1 MiB together. |

- In `"lines"`, `readLine()` returns one line without its line ending, and `none` at the end. A line above
  `maxLineBytes` is dropped; `exit.dropped` counts the dropped lines.
- In `"bytes"`, `readBytes()` returns parts of at most 32 KiB, cut anywhere, also inside a line or a UTF-8
  character.
- `wait()` reads and drops what is left of the output, then returns the `ProcessExit`. Read the output first if you
  need it.

`ProcessExit` says how the program ended:

- `reason`: `"exit"` (it ended by itself), `"timeout"` (its `timeoutMs` ran out), `"canceled"` (its scope ended), or
  `"closed"` (the connection to the host ended);
- `code`: the exit code, set when `reason` is `"exit"`. When a signal ended the program, `code` is -1 and `signal`
  holds the signal;
- `stderr`: the last 4 KiB of its standard error;
- `dropped`: the number of dropped lines.

`process.stop(graceMs)` sends TERM, then KILL after the grace time; without `graceMs`, the host waits 2 seconds.
`process.signal("TERM")`, `process.signal("KILL")` and `process.kill()` send one signal.

`capture` runs a program to the end and returns all of its output at once:

```nim
let captured = await request.captureProcess(ProcessSpec(path: "uname", args: @["-a"]))
if captured.exitCode.isSome and captured.exitCode.get == 0:
  return Response(status: 200, body: captured.stdout)
```

`ProcessCapture` has `stdout`, `stderr`, `exitCode` and `signal`. A capture whose output goes over its limit raises
`output_limit`, and one that runs out of time raises `timeout`.

The backend may start only programs granted with an `exec:` capability:

```json
{"capabilities": ["exec:./lines.sh"]}
```

The smoke plugin grants its local `backend/lines.sh` runner. A bare name such as `traceroute` is an Entware program;
`./tool` is another file in the plugin's `backend/` folder. `*` allows any program outside the plugin. A program that
is not granted fails with `not_permitted`, and one that does not exist fails with `not_found`.

Entware programs come from `/opt/sbin`, `/opt/bin`, `/opt/usr/sbin` or `/opt/usr/bin`; install a missing one with
opkg. Firmware programs are not used, even where the firmware has one of the same name; for a firmware-only tool
such as `ndmc`, see [Programs](/reference/host-api#programs).

## Storage

Storage keeps whole documents in the plugin's data folder; they stay there across restarts and updates (uploading a
new version over the installed plugin). Deleting the plugin removes the data folder unless the person chooses to keep
it. A shutdown callback gets `remove` when data is deleted and `disable` when it is kept; undo device settings only
for `remove`. A document is any text or bytes up to 1 MiB.

```nim
let store = backend.storage()
await store.put("settings.json", $settings)
let text = await store.get("settings.json")
let names = await store.list()
await store.remove("old.json")
```

- A name is at most 128 bytes. It starts with a letter or a digit and holds only letters, digits, `.`, `_`, `+` and
  `-`; it has no slash. Another name fails with `bad_request`.
- `get` of a missing document fails with `not_found`.
- `put` replaces the whole document at once: a reader, or the router after a power cut, sees the old document or the
  new one, never a part. A document above 1 MiB fails with `limit`.

## RCI

`rci()` sends requests to the router's RCI through the persistent RCI session. The manifest needs `"rci": 1` in
`hostServices` and the capability `persistent-rci-session:read`, or `persistent-rci-session:write` to change
settings. The user must also turn on **Background router access** for the plugin. Without the grant, calls fail with
`not_permitted`.

```nim
let targets = await backend.rci().targets()
if targets.len > 0:
  let answer = await backend.rci().request(RciRequest(
    target: targets[0].identity,
    `method`: "GET",
    path: "rci/show/version",
  ))
  if answer.status == 200 and answer.body.isSome:
    stderr.writeLine("firmware: " & answer.body.get{"title"}.getStr())
```

- `targets()` returns the routers the session reaches. Each has `identity`, `name` and `mac`; pass the `identity` as
  `target`.
- `request` takes `target`, `method`, `path` (it starts with `rci/` and has no query), an optional JSON `body` and an
  optional `timeoutMs` (30 seconds when left out, and at most that). It returns the router's HTTP `status` and its
  JSON `body`.
- `target_unreachable` means the target did not answer: try again later. `not_found` means the router is not in the
  plugin's RCI session any more: read the targets again. `closed` means the session's socket was gone. Any other
  error of the session comes back as `internal`, with the session's word in the message.
- The host never repeats a request. After an error, the request may or may not have run on the router; read the
  state again before you change it.
- Under `mndw test-backend`, every RCI call fails with `unsupported`.

## History

History records numbers and events over time, and the plugin's page reads them back. The
[History guide](/guides/history) explains what it is for, how to declare the series and what the limits are. The
manifest needs `"history": 1` in `hostServices` and a top-level `history.series`. `history()` is a proc of `backend`,
`request` and `connection`, like `storage()`.

| Proc | Does |
| --- | --- |
| `writeSamples(series, samples)` | Writes the samples in the `JsonNode` array `samples`. |
| `writeEvent(series, event)` | Writes one event, a `JsonNode` object. |
| `query(series, options)` | Reads the buckets of a gauge or counter series. `options` is a `HistoryQuery`. |
| `events(series, options)` | Reads the records of an event series, newest first. `options` is a `HistoryEventsQuery`. |
| `status()` | Reads whether the plugin may write, the space it uses and what the store dropped. |

The writes return `Future[void]`. The reads return the answer as a decoded `JsonNode`. Build samples and events with
`%*`. A gauge field with no value is `newJNull()`, which is not `0`. `HistoryQuery` has the optional `fromMs`, `toMs`
and `step`, and `keys` and `fields`. `HistoryEventsQuery` has the optional `fromMs`, `toMs` and `limit`, and `keys`
and `types`. The times are whole UTC milliseconds in an `Option[int64]`: `none(int64)` leaves the bound out, and
`some(0)` sends 0. The daemon checks series, ranges and rates; the proc does not.

<!-- docs-check: file packages/nim-mndw-backend/tests/docs_history_test.nim -->
```nim
import std/[asyncdispatch, json, options, times]
import mndw/backend

proc writeSample*(backend: Backend, rttMs: Option[float]) {.async.} =
  ## Writes one sample of "wan". With no answer from the host, up is 0 and rtt is JSON null: no value, not zero.
  let up = if rttMs.isSome: 1 else: 0
  let rtt = if rttMs.isSome: %rttMs.get else: newJNull()

  await backend.history().writeSamples("wan", %*[{"values": {"up": up, "rtt": rtt}}])

proc writeEvent*(backend: Backend, up: bool) {.async.} =
  ## Writes "down" or "up" to "outages" when the state changes.
  await backend.history().writeEvent("outages", %*{"type": (if up: "up" else: "down")})

proc minutesDown*(backend: Backend): Future[int] {.async.} =
  ## Counts the minutes of the last hour in which at least one probe failed.
  let nowMs = getTime().toUnix * 1000
  let answer = await backend.history().query("wan", HistoryQuery(
    fromMs: some(nowMs - 3_600_000), toMs: some(nowMs), step: some("1m"), fields: @["up"],
  ))

  # A bucket with no samples has null here; it is not a number, so it is not counted.
  for avg in answer{"keys", "", "up", "avg"}.getElems():
    if avg.kind in {JInt, JFloat} and avg.getFloat() < 1.0:
      inc result
```

A failed call raises `HostError`, as the other services do, and the examples above let it go to the caller: catch it
there. [Calls to the host](#calls-to-the-host) lists the codes. The [History guide](/guides/history#errors) says what
each one means for a history call and what to do. A read answer can be 256 KiB of JSON.
Nim holds the text and the tree that `parseJson` builds from it at the same time, so ask only for the keys, fields and
range that you need.

## Events

Declare `"events": 1` in `hostServices` and an `events:` capability such as `events:wan`. Add `"storage": 1` to
`hostServices` too, because this example saves its cursor. This needs mndw 0.9; an older mndw does not start the plugin.
The person approves the topics. `backend.events().subscribe` takes the topics and an optional `after` id. Keep the last
handled event id in storage and pass it after a plugin restart. The returned subscription lists the granted `topics` and
any `dropped` topics. Nim asks for one event at a time.

`next()` waits for one item. `EventsItem.kind` is `eventsItemEvent`, `eventsItemResync`, `eventsItemClosed` or
`eventsItemCanceled`. An event is the event object, with its `id`, `ts`, `topic`, `source` and `payload`; unknown fields
stay there. On `eventsItemResync`, read the device state again. `reason` is `started` or `cursor_expired`. Only one
`next` may wait at a time; a second raises `HostError` with `busy`. `next(timeoutMs)` returns `none` on timeout and
keeps the event for the next call.

A failed subscribe or `eventsItemClosed` means the host ended the subscription and freed its slot. Pause 60 seconds
before subscribing again. `eventsItemCanceled` means the task scope ended, the plugin is stopping, or the host
connection ended; end the loop. A failed call is caught inside the reader below, so it cannot make a retry loop spin.

At startup, read the saved id from storage and pass it as `some(id)`. Pass `none(string)` the first time. The complete
program saves changed ids at most once a minute and again at shutdown. It waits 60 seconds after a closed stream or a
refused subscribe:

<!-- docs-check: file packages/nim-mndw-backend/tests/docs_events_example_test.nim -->
```nim
import std/[asyncdispatch, json, monotimes, options, strutils, times]
import mndw/backend

const cursorName = "last-event-id.json"

var
  lastEventId = ""
  savedEventId = ""
  lastSavedAt = getMonoTime()
  savingCursor = false
  saveAgain = false
  stopping = false

proc saveCursor(backend: Backend, force = false): Future[void] {.async.} =
  if lastEventId.len == 0 or lastEventId == savedEventId:
    return
  if not force and getMonoTime() - lastSavedAt < initDuration(minutes = 1):
    return
  if savingCursor:
    saveAgain = true
    return

  savingCursor = true
  saveAgain = false
  let snapshot = lastEventId
  var wrote = false
  try:
    await backend.storage().put(cursorName, $(%*{"id": snapshot}))
    savedEventId = snapshot
    lastSavedAt = getMonoTime()
    wrote = true
  except CatchableError as error:
    stderr.writeLine("events storage save failed: " & error.msg)
  savingCursor = false
  if wrote and (saveAgain or (stopping and lastEventId != savedEventId)):
    await saveCursor(backend, force = true)

proc readCurrentWanState() =
  stderr.writeLine("events cursor expired; read current WAN state")

proc readWanEvents(backend: Backend): Future[void] {.async.} =
  while not stopping:
    var subscription: EventsSubscription
    try:
      let after = if lastEventId.len > 0: some(lastEventId) else: none(string)
      subscription = await backend.events().subscribe(@["wan"], after = after)
    except CatchableError as error:
      stderr.writeLine("events subscribe failed: " & error.msg)
      await sleepAsync(60_000)
      continue

    try:
      while not stopping:
        let next = await subscription.next()
        if next.isNone:
          continue
        let item = next.get
        case item.kind
        of eventsItemEvent:
          # Handle the event before advancing the cursor.
          stderr.writeLine("event " & item.event["topic"].getStr)
          if item.event.hasKey("id") and item.event["id"].kind == JString:
            lastEventId = item.event["id"].getStr
            await saveCursor(backend)
        of eventsItemResync:
          if item.reason == "cursor_expired":
            readCurrentWanState()
        of eventsItemClosed:
          await sleepAsync(60_000)
          break
        of eventsItemCanceled:
          return
    except CatchableError as error:
      stderr.writeLine("events read failed: " & error.msg)
      if subscription.isOpen:
        try:
          await subscription.close()
        except CatchableError as closeError:
          stderr.writeLine("events close failed: " & closeError.msg)
      await sleepAsync(60_000)

proc loadCursor(backend: Backend): Future[void] {.async.} =
  try:
    let document = parseJson(await backend.storage().get(cursorName))
    if document.kind == JObject and document.hasKey("id") and document["id"].kind == JString:
      lastEventId = document["id"].getStr
      savedEventId = lastEventId
  except HostError as error:
    if error.code != hcNotFound:
      stderr.writeLine("events cursor load failed: " & error.msg)
  except CatchableError as error:
    stderr.writeLine("events cursor load failed: " & error.msg)
  lastSavedAt = getMonoTime()
  discard backend.every(60_000, proc() = asyncCheck saveCursor(backend))
  asyncCheck readWanEvents(backend)

when isMainModule and not defined(mndwBackendTests):
  let service = newBackend()
  service.onReady(proc(backend: Backend): Future[void] {.async.} =
    await loadCursor(backend)
  )
  service.onShutdown(proc(backend: Backend, deadlineMs: int64, reason: string): Future[void] {.async.} =
    discard deadlineMs
    discard reason
    stopping = true
    await saveCursor(backend, force = true)
  )
  service.run()
```

`subscribe` without `after` starts with `resync: started`, then reads new events. With a saved id, it continues after
that event. If the id expired, `resync: cursor_expired` arrives before the retained events.

### Send a notice

Declare `"events": 1` in `hostServices`. Sending needs no `events:` capability or subscription. The publish call
returns after the host answers or raises `HostError`; request and connection scoped services cancel the call when their
scope ends. Do not send at plugin startup; mndw's event socket might not be ready yet. The
[Notices reference](/reference/host-api#notices) explains what each code means.

<!-- docs-check: file packages/nim-mndw-backend/tests/docs_notice_example.nim -->
```nim
import std/asyncdispatch
import mndw/backend

proc sendTestNotice(events: EventsService): Future[bool] {.async.} =
  try:
    await events.publish(NoticeSpec(
      key: "test",
      level: "info",
      text: "Test notice from the plugin",
      texts: @[("ru", "Проверочное сообщение от плагина")],
    ))
    return true
  except HostError as error:
    stderr.writeLine("notice failed (" & hostErrorCodeName(error.code) & "): " & error.msg)
    return false
```

## Timers

All timers are host timers. On the router they follow the router's clock. Under the test host they follow its fake
clock, which moves only when a test steps it. So do not wait for time yourself; set a timer.

```nim
let ticker = connection.every(1000, proc() =
  asyncCheck sendJson(connection, %*{"type": "tick"}))
```

- `after(delayMs, callback)` calls `callback` once, after the delay. `every(periodMs, callback)` calls it once per
  period; the first call comes one period after `every`.
- `backend`, `request` and `connection` each have `after` and `every`. A timer of a `request` ends when the handler
  returns; a timer of a `connection` ends when the socket closes.
- The callback is a plain proc, not an `async` one. Start async work from it with `asyncCheck`. An exception out of
  the callback is dropped.
- `timer.cancel()` stops a timer. `timer.ready` is a future that completes when the host has set the timer and fails
  with `HostError` when the host refused it.
- The period of `every` is at least 100 ms; a shorter one raises `ValueError` at once. A plugin has at most 64 active
  timers; the 65th timer's `ready` fails with `limit`, and it never fires.
- A backend that falls behind does not get a queue of missed firings: the firings in between are dropped.

## Limits per plugin

The host gives each plugin at most 16 running programs and 128 descriptors. The host keeps 4 descriptors for
itself. Each open HTTP request takes 1, each WebSocket 1, and each running program 2, a capture's too. Over a limit:

- a program start or a capture fails with `limit`;
- an HTTP request gets 503;
- a WebSocket is refused with 503.

## Logs

Write logs to standard error, one line per event:

```nim
  stderr.writeLine("program could not start: " & hostErrorCodeName(error.code))
```

`mndwd` keeps the last lines in the plugin's log. Do not use standard output for logs. See
[Backend logs](/guides/backend-logs) for what is kept, its limits, and good and bad examples.

## Shutdown

When `mndwd` stops the plugin, the host closes every browser WebSocket with 1012 and calls `onShutdown` with one of
`remove`, `disable`, `restart`, `upgrade`, `stop` or `reconcile`. The callback can save state through storage or RCI
before the host's `deadlineMs` budget expires (5 seconds normally, 20 seconds for `remove`). If the person keeps plugin
data during deletion, the reason is `disable`; leave device settings in place. The core closes backend WebSocket
streams before it delivers shutdown,
so `connection.receive()` returns `none` and handlers can end their receive loops. Exceptions from `onShutdown` are
logged and ignored for other shutdown reasons. On `remove`, an exception makes `run` exit nonzero, so mndwd reports
`failed` after deleting the plugin. Programs that are still running are stopped by the host. After `run`
returns, the read-only getter `backend.shutdownReason` still reports the reason; it reports `stop` if the host omits
the field, sends an unknown value, or the connection ends without a shutdown frame.

Replacing a plugin version in Settings → Plugins sends `upgrade`; `remove` is sent only when the plugin is deleted.
The hook does not run when the plugin is off, crashed or blocked. A [removal script](/guides/removal-script) covers
these cases.

## Errors

- **A call to the host** raises `HostError`; see [Calls to the host](#calls-to-the-host). `canceled` and `closed`
  mean that the request or socket ended while the backend was still working. That is a race, not a mistake; ignore
  those two.
- **A wrong argument** raises `ValueError` at once, before anything is sent: an empty program path, an `every` below
  100 ms, a close code that is not allowed.
- **An exception out of a handler** is caught. In an HTTP handler, the request gets 500. In a WebSocket handler, the
  socket is closed with 1011. In a timer callback, it is dropped. The backend keeps running.

## Develop and test

### `mndw dev`

`mndw dev` builds the Nim backend on startup, then rebuilds it when backend source files change. From the plugins
project:

```sh
npx mndw dev demo --addr 192.168.1.1
```

Dev rebuilds omit LTO to shorten iteration time. They need Linux, Nim 2.4.2, and Zig 0.17.1. On another host,
`mndw dev` warns once, skips the backend build, and still starts the frontend. Release builds through
`mndw build-backend` and `mndw zip` use LTO.

Programs such as `traceroute` may be missing on your computer, or have another version. With `--ssh`, the backend
runs them on the router and everything else on your computer:

```sh
npx mndw dev demo --addr 192.168.1.1 --ssh root@192.168.1.1
```

`--ssh` needs key-based SSH access to the router. See
[Run system programs on the router](/guides/local-development#run-system-programs-on-the-router) for what runs where
and its limits.

### Testing with scenarios

`mndw test-backend` runs the backend under the test host. Programs do not run there: each one is played from a
scenario file that says what it prints, when, and how it exits. A scenario for one traceroute run:

```json
{
  "program": "traceroute",
  "output": [
    { "afterMs": 1000, "stdout": "1  192.168.1.1  0.512 ms  0.401 ms\n" }
  ],
  "exit": { "afterMs": 0, "code": 0 }
}
```

The test talks to the backend over the socket in `MNDW_TEST_BACKEND_SOCKET`, and moves the fake clock with
`POST /_mndw/test/clock`. Host timers and the `afterMs` delays follow that clock; Nim's own `getMonoTime` does not.

To get a real scenario, record one with `mndw dev`. With `--ssh`, `--record <program>` saves every run of that
program in `test/scenarios/`:

```sh
npx mndw dev demo --addr 192.168.1.1 --ssh root@192.168.1.1 --record traceroute
```

Then replay it with your own test of the route, here `test/trace.test.js`. From the plugin folder:

```sh
npx mndw test-backend . --scenario test/scenarios/traceroute-1.json -- node --test test/trace.test.js
```

See [`mndw test-backend`](/reference/cli#mndw-test-backend) for the scenario format and the fake clock, and
[Record a run as a test scenario](/guides/local-development#record-a-run-as-a-test-scenario) for recording. The
example's `test/backend/` folder runs one test per scenario.
