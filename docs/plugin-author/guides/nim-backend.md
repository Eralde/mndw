# Nim backend

A Nim backend is a program that `mndwd` starts on the router and keeps running. It answers your plugin's HTTP routes
and WebSockets, starts other programs, sets timers, keeps documents in storage and calls the router's RCI. You write
it against the `mndw/backend` module, which comes with `@mndw/cli`. The CLI compiles it into one static binary for
each router type. Backend approval is a trust boundary: an approved backend runs with daemon/device privileges.
Approve only code you trust.

Every handler is an `async` proc. Never block in one: read [Rules](#rules) before you write code.

On Windows, build and test Nim backends from WSL. See the [Windows setup guide](/guides/windows) before continuing.

The full example is the [traceroute widget in Nim](https://github.com/Eralde/mndw/tree/master/plugins/examples/traceroute-widget-nim).
Parts of it are quoted below.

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

`hostServices` lists the host services the backend uses: `storage`, `rci` and `process`, each with version 1. The
template uses none of them, so its list is empty. See [Calls to the host](#calls-to-the-host).

## Create, build, test

A Nim backend comes with a vanilla page. From the plugins project:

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
    index.test.ts
    index.ts
    l10n.test.ts
    test-helpers.ts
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
`demo-mipsel.zip`. Upload the one that matches your router. The [install guide](/install) names the router types. To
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

The backend reaches the host through four services. Each one is a proc on `backend`, on a `request` or on a
`connection`:

| Service | Procs | Manifest |
| --- | --- | --- |
| `storage()` | `get`, `put`, `remove`, `list` | `"storage": 1` in `hostServices` |
| `rci()` | `targets`, `request` | `"rci": 1` in `hostServices` and a `persistent-rci-session` capability |
| `process()` | `start`, `capture` | `"process": 1` in `hostServices` and an `exec:` capability |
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

`service.websocket("trace", trace)` runs `trace` for every WebSocket on the route. The handler gets a `Connection`
and keeps it open until it returns: when the handler returns, the backend closes the socket. So the handler reads
messages in a loop until the socket closes.

This is the example's handler, without the part that starts the program:

```nim
proc trace(connection: Connection) {.async.} =
  var run: Run
  while true:
    let message = await connection.receive()
    if message.isNone:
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
      discard # starts traceroute; see Processes
```

- `connection.receive()` returns the next message, or `none` when the socket closed, from either side. A message has
  `kind` (`"text"` or `"binary"`) and `payload`. Import `std/options` for `isNone` and `get`.
- `connection.send(payload)` sends a text message; `connection.send(payload, "binary")` sends a binary one. After the
  socket closed, `send` does nothing.
- `connection.close(code, reason)` closes the socket. The code is 1000, 1001, 1003, 1007, 1008, 1009, 1011, 1012, 1013
  or 4000 to 4999, and the reason at most 123 bytes; anything else raises `ValueError`.
- A handler that raises closes the socket with 1011.

`Connection` also carries the fields from `ws.open`:

| Field | What it holds |
| --- | --- |
| `route` | The route's `id` from the manifest. |
| `query` | The raw query string, without `?`. |
| `protocol` | The raw `Sec-WebSocket-Protocol` offer, or `""` when absent. |
| `headers` | A `JsonNode` object: lowercase header names map to arrays of strings. |

The host removes WebSocket handshake headers before passing `headers` to the backend.

A socket on a route that has no handler is refused with 503. The backend cannot refuse a socket itself; accept it and
close it with a code of 4000 to 4999.

Text that comes from a program may not be valid UTF-8. The example's `boundedMessage` replaces bad bytes with
U+FFFD before it sends the text. Do the same: the host does not check the text messages a backend sends, and the
browser closes the connection on a text message that is not valid UTF-8.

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

This is how the example starts traceroute for one socket:

```nim
reserved.process = await connection.process().start(ProcessSpec(
  path: program,
  args: @["-n", "-q", "2", "-w", "1", "-m", $request.hops, request.host],
  timeoutMs: runTimeoutMs,
  stdout: "lines",
))
```

Then another proc reads the lines until the program ends, and waits for its exit:

```nim
while true:
  let line = await run.process.readLine()
  if line.isNone:
    break
  # stop may leave buffered lines; they do not belong in the completed run.
  if not run.stopping:
    let hop = parseLine(line.get)
    if hop.isSome:
      run.hops.add(hop.get)
      await sendJson(connection, hopJson(hop.get))
exit = await run.process.wait()
```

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

The backend may start only the programs that its manifest grants with an `exec:` capability:

```json
{"capabilities": ["exec:traceroute"]}
```

A bare name (`traceroute`) is a system program. `./tool` is a file in the plugin's `backend/` folder. `*` allows any
program outside the plugin. A program that is not granted fails with `not_permitted`, and a program that does not exist
fails with `not_found`.

A bare name is an Entware program, from `/opt/sbin`, `/opt/bin`, `/opt/usr/sbin` or `/opt/usr/bin`; install a missing
one with opkg. Firmware programs are not used, even where the firmware has one of the same name; for a firmware-only
tool such as `ndmc`, see [Programs](/reference/host-api#programs).

## Storage

Storage keeps whole documents in the plugin's data folder; they stay there across restarts and updates (uploading a
new version over the installed plugin). Deleting the plugin removes the data folder too, unless the operator checks
**Keep the plugin's saved data and settings** in the delete confirmation. A document is any text or bytes up to 1 MiB.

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
stderr.writeLine("traceroute could not start: " & hostErrorCodeName(error.code))
```

`mndwd` keeps the last lines in the plugin's log. Do not use standard output for logs. See
[Backend logs](/guides/backend-logs) for what is kept, its limits, and good and bad examples.

## Shutdown

When `mndwd` stops the plugin, the host closes every browser WebSocket with 1012 and calls `onShutdown` with one of
`remove`, `disable`, `restart`, `upgrade`, `stop` or `reconcile`. The callback can save state through storage or RCI
before the host's `deadlineMs` budget expires. The core closes backend WebSocket streams before it delivers shutdown,
so `connection.receive()` returns `none` and handlers can end their receive loops. Exceptions from `onShutdown` are
logged and ignored so shutdown can continue. Programs that are still running are stopped by the host. After `run`
returns, the read-only getter `backend.shutdownReason` still reports the reason; it reports `stop` if the host omits
the field, sends an unknown value, or the connection ends without a shutdown frame.

Replacing a plugin version in Settings → Plugins sends `upgrade`; `remove` is sent only when the plugin is deleted.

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
