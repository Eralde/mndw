# Lua backend

A Lua backend is a script that `mndwd` runs for your plugin on the router. It answers the plugin's HTTP routes and
WebSockets, starts programs, keeps state between requests, saves documents and calls the router's RCI. There is no
build step: the same script runs on every router type, and `mndwd` itself runs it, so the router needs no Lua. Backend
approval is a trust boundary: an approved backend runs with daemon/device privileges. Approve only code you trust.

On Windows, run backend development commands from WSL. See the [Windows setup guide](/guides/windows) before
continuing.

The [Lua smoke plugin](https://github.com/Eralde/mndw/tree/master/plugins/tests/backend-lua-smoke) is quoted below.
Every function a script can call is in the [host API reference](/reference/host-api).

The smoke plugin's folder has no `lines.sh`: host checks keep it in
[`tooling/host-check/lines.sh`][host-lines], and the [archive packer][host-packer] adds it to `backend/`.

[host-lines]: https://github.com/Eralde/mndw/blob/master/tooling/host-check/lines.sh
[host-packer]: https://github.com/Eralde/mndw/blob/master/tooling/host-check/pack-check-plugin.js

## What you need

- mndw and `@mndw/cli` 0.5.0 or later. Older versions have neither `--backend lua` nor the `embedded-lua` runtime.
- Node.js and the `mndw` CLI, as in [project setup](/guides/project-setup).
- Linux or macOS to run the backend's tests.

## Create, test, ship

A Lua backend works with any framework; this guide uses a vanilla page. From the plugins project:

```sh
npx mndw create demo --type page --framework vanilla --backend lua
```

This creates:

<!-- docs-check: scaffold demo --type page --framework vanilla --backend lua -->
```text
demo/
  .gitignore
  backend/
    main.lua        # the backend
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

Test the backend:

```sh
cd demo
npm run check-backend
```

The script runs this command. It starts the test host, a real `mndwd` host with a fake clock and no router, and runs
`check/hello.js` against it:

```sh
npx mndw test-backend . --scenario check/scenario.json -- node --test check/hello.js
```

The test sends `GET /hello` and checks the JSON answer. `test-backend` always needs a scenario file; the template's
file names a program that the backend never starts.

Then build the upload archive:

```sh
npx mndw zip .
```

This writes `demo.zip`. A Lua plugin needs no `--target`: one archive fits every router. `mndw pack` and `mndw zip`
put the script into the archive, and with it every `<name>.lua` file in the script's folder, so that `require` finds
them on the router.

## The manifest

The template's manifest declares a `service` backend with the `embedded-lua` runtime:

```json
{
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "runtime": "embedded-lua",
    "hostServices": {},
    "command": "backend/main.lua",
    "routes": [
      {"id": "hello", "transport": "http", "method": "GET", "path": "hello"}
    ]
  }
}
```

- `runtime` must be `"embedded-lua"`. Left out, it means `"native-standalone"`, a
  [program of its own](/guides/service-backend), which a `.lua` file is not.
- `command` is the script. It must end in `.lua`.
- `routes` lists every route. The script registers a handler for each one; a route without a handler stops the
  plugin at start.
- `hostServices` names the services the script calls, each with version 1: `"storage"`, `"rci"`, `"process"`,
  `"history"` and `"events"`. Timers, logs, JSON and WebSockets need no entry. A call to a service that is not listed
  fails with `not_permitted`; for `"events"`, `mndw.events` is `nil` instead.
- `args` (optional) is a list of strings that the script reads as `mndw.args`.

The Lua smoke backend starts a plugin-local program, so it lists `process` and grants it with an `exec:` capability:

```json
{
  "capabilities": ["exec:./lines.sh"],
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "runtime": "embedded-lua",
    "hostServices": {"process": 1},
    "command": "backend/main.lua",
    "routes": [
      {"id": "state", "transport": "http", "method": "GET", "path": "state"},
      {"id": "stream", "transport": "websocket", "path": "stream", "maxMessageBytes": 4096}
    ]
  }
}
```

The page calls a route by its `id`: `ctx.backend.call('state')` for HTTP, `ctx.backend.socket('stream')` for a
WebSocket.

### Route limits

Each route's size limit is in the manifest, not in the script:

| Field | Route | When left out | Largest value | A bigger request |
| --- | --- | --- | --- | --- |
| `maxBodyBytes` | HTTP | the daemon's request limit, 1 MiB unless set otherwise | 1,048,576 (1 MiB) | gets 413; the script never sees it |
| `maxMessageBytes` | WebSocket | 65,536 (64 KiB) | 4,194,240 (4 MiB less 64 bytes) | closes the socket with 1009 |

The Lua API has no limit options: a `max_message_bytes` field in `mndw.websocket`'s options, or a fourth argument to
`mndw.http`, is an error that stops the plugin at start.

## The smallest backend

This is the template's `backend/main.lua`:

<!-- docs-check: file tooling/cli/templates/lua/backend/main.lua -->
```lua
-- The page calls GET /hello through the host; this handler answers with JSON.
local mndw = require("mndw")

mndw.http("GET", "/hello", function()
  return {
    status = 200,
    json = {message = "Hello from Lua"},
  }
end)
```

- `require("mndw")` gives the host API.
- `mndw.http("GET", "/hello", fn)` registers the handler of the manifest's route with method `GET` and path `hello`.
  The script writes the path with a `/` in front: the manifest's `"hello"` is `"/hello"` here.
- The handler returns the response as a table: `status`, `headers`, and `json` or `body`.

The script's top level runs once, when the plugin starts. Register the routes there. After that, the host calls the
handlers.

## How the script runs

The host runs Lua 5.1, without `io`, `os` and `debug`: files, time and programs come from the `mndw` module.

Each request, WebSocket, timer callback and `mndw.spawn` function runs as a **task**. One task runs at a time. Some
calls wait: `ws:receive()`, `proc:read_line()`, `mndw.sleep(...)`, the storage and RCI calls, and a few more. While a
task waits, the others run. So write plain, straight-line code; there are no callbacks to chain.

Three rules come with it:

1. **Waiting calls only in a task.** The top level cannot wait. To read storage or run a program at start, wrap the
   code in `mndw.spawn(function() ... end)`.
2. **No waiting call inside `pcall`, a library callback (`table.sort`, `string.gsub`), a `for ... in` iterator or a
   metamethod.** Such a call raises an error. The body of a `for` loop is fine.
3. **A task owns what it starts.** A program, timer or spawned task belongs to the scope of the task that starts it.
   An HTTP handler's scope ends when it returns or its request ends without an answer (504, or the browser went
   away); a WebSocket handler's scope ends when the handler returns or the socket closes. Then the host stops the
   programs and cancels the timers of that scope. Pass `scope = "plugin"` to `mndw.spawn` or `mndw.process.start` for
   something that must outlive the request.

The [reference](/reference/host-api#tasks) lists every waiting call and the scope rules in full.

## The Lua smoke backend

The [Lua backend smoke plugin](https://github.com/Eralde/mndw/tree/master/plugins/tests/backend-lua-smoke)
is a compact host-test guest. It serves `GET /state` and a `/stream` WebSocket, starts `backend/lines.sh`,
streams its output, and records the last run. These checked excerpts make up `backend/main.lua` in order.

### Setup and arguments

The script imports the host API and sets limits for active runs and mode names.

<!-- docs-check: file plugins/tests/backend-lua-smoke/backend/main.lua -->
```lua
-- A small process runner for the shared host checks. The program emits one line for each line of stdout.
local mndw = require("mndw")
local json = mndw.json

local MAX_RUNS = 2
local MAX_MODE_BYTES = 32
```

`--program` and `--run-timeout` configure the child process. Relative paths resolve inside the plugin folder.

<!-- docs-check: file plugins/tests/backend-lua-smoke/backend/main.lua -->
```lua
local function fail_argument(message)
  error(message, 0)
end

local function whole_seconds(value, name)
  local seconds = value and value:find("^[0-9]+$") and tonumber(value)

  if not seconds or seconds <= 0 or seconds >= 9223372037 then
    fail_argument(name .. " requires whole seconds above zero")
  end

  return seconds
end

local function parse_arguments(arguments)
  local program = "backend/lines.sh"
  local timeout = 90
  local index = 1

  while index <= #arguments do
    local argument = arguments[index]
    local name, value = argument:match("^(%-%-[a-z-]+)=(.*)$")

    if name == nil then
      name = argument

      if name == "--program" or name == "--run-timeout" then
        index = index + 1
        value = arguments[index]
      end
    end

    if name == "--program" then
      if value == nil or value == "" then
        fail_argument("--program requires a non-empty path")
      end

      program = value
    elseif name == "--run-timeout" then
      timeout = whole_seconds(value, "--run-timeout")
    else
      fail_argument("unknown argument: " .. argument)
    end

    index = index + 1
  end

  if program:find("/", 1, true) and program:sub(1, 1) ~= "/" and mndw.plugin.dir ~= "" then
    program = mndw.plugin.dir .. "/" .. program
  end

  return program, timeout
end
```

`mndw.args` contains the manifest's `backend.args`. A bad value raises at the top level, stops the plugin during
startup, and appears as the last line of its log.

`read_request` accepts only text JSON with a valid `start` mode or a `stop` message.

<!-- docs-check: file plugins/tests/backend-lua-smoke/backend/main.lua -->
```lua
local function valid_mode(mode)
  if type(mode) ~= "string" or #mode < 1 or #mode > MAX_MODE_BYTES or mode:sub(1, 1) == "-" then
    return false
  end

  return mode:find("^[a-z0-9][a-z0-9%-]*$") ~= nil
end

local function read_request(kind, data)
  if kind ~= "text" then
    return nil
  end

  local ok, message = pcall(json.decode, data)

  if not ok or type(message) ~= "table" or message == json.null then
    return nil
  end

  if message.type == "stop" then
    return {type = "stop"}
  end

  if message.type ~= "start" or not valid_mode(message.mode) then
    return nil
  end

  return {type = "start", mode = message.mode}
end
```

### State and completion

Top-level values keep run counts and the last result between requests. The send helpers encode WebSocket messages.

<!-- docs-check: file plugins/tests/backend-lua-smoke/backend/main.lua -->
```lua
local program, run_timeout = parse_arguments(mndw.args or {})
local started_at = mndw.now()
local active_runs = 0
local total_runs = 0
local last = json.null

local function send(ws, value)
  ws:send(json.encode(value))
end

local function fail(ws, code, message)
  send(ws, {type = "error", code = code, message = message})
end

local function elapsed_ms(run)
  return math.floor((mndw.now() - run.started) * 1000)
end
```

`finish` maps the process exit to a status and bounds its error message to valid UTF-8.

`json.null` is JSON `null`; Lua's `nil` cannot be kept as a table value. `mndw.now()` counts seconds since the plugin
started, including a fractional part. `ws:send()` returns `false` if the socket closed meanwhile. `send` ignores that
result because socket closure can race with a message.

<!-- docs-check: file plugins/tests/backend-lua-smoke/backend/main.lua -->
```lua
local function failure_message(exit)
  local message = nil

  for line in (exit.stderr or ""):gmatch("[^\n]+") do
    local trimmed = line:gsub("^%s+", ""):gsub("%s+$", "")

    if trimmed ~= "" then
      message = trimmed
    end
  end

  if message ~= nil then
    local stop = math.min(#message, 200)
    while stop < #message and message:byte(stop + 1) >= 128 and message:byte(stop + 1) < 192 do
      stop = stop - 1
    end
    return message:sub(1, stop)
  end

  if exit.signal ~= nil then
    return "exit code " .. tostring(128 + exit.signal)
  end

  return "exit code " .. tostring(exit.code or 1)
end

local function finish(run, exit)
  local result = {
    mode = run.mode,
    durationMs = elapsed_ms(run),
    lines = run.output,
  }

  if exit == nil or exit.reason == "canceled" then
    result.status = "stopped"
  elseif exit.reason == "timeout" then
    result.status = "timeout"
  elseif exit.code == 0 then
    result.status = "completed"
  else
    result.status = "failed"
    result.message = failure_message(exit)
  end

  return result
end
```

`proc:wait()` returns an exit table with `reason` (`exit`, `timeout`, or `canceled`), `code` or `signal`,
the last 4 KiB of `stderr`, and `dropped` output lines. It can return `nil` when the host connection is gone, which
`finish` treats as stopped. The message is cut only between whole UTF-8 characters: the host does not validate text
messages, and a browser closes the socket on invalid UTF-8. Apply the same rule to text that comes from any program.

### Processes and timers

`follow` runs as a separate task, reads child output, sends one line per event, and emits a periodic tick. When
the child ends, it waits for the exit, cancels the timer, releases the run slot, and updates `last`.

<!-- docs-check: file plugins/tests/backend-lua-smoke/backend/main.lua -->
```lua
local function follow(ws, run)
  local ticker = mndw.every(1, function()
    if not run.finished then
      send(ws, {type = "tick", elapsedMs = elapsed_ms(run)})
    end
  end)

  while true do
    local line = run.proc:read_line()

    if line == nil then
      break
    end

    if not run.stopping then
      run.lines = run.lines + 1
      local result = {n = run.lines, text = line}
      run.output[#run.output + 1] = result
      send(ws, {type = "line", n = result.n, text = result.text})
    end
  end

  local exit = run.proc:wait()

  if ticker ~= nil then
    ticker:cancel()
  end

  run.finished = true
  active_runs = active_runs - 1
  last = finish(run, exit)

  send(ws, {
    type = "done",
    status = last.status,
    lines = #run.output,
    durationMs = last.durationMs,
    message = last.message,
  })
end
```

`run.proc:read_line()` returns `nil` when output ends or the process is stopped. `mndw.spawn(follow, ws, run)` gives
the follower its own task, so the WebSocket handler can keep reading page messages while output arrives.

`mndw.every(1, fn)` first calls `fn` one second later. It returns `nil` if the task scope has already ended, which is
why the follower checks `ticker` before canceling it. Periods must be at least 0.1 seconds; each plugin can hold at
most 64 active timers. A call above that limit returns `nil, "limit", message`.

### HTTP state route

`GET /state` returns uptime, active and total run counts, memory use, and the last completed run.
`last_copy` includes only the public result fields in the response.

<!-- docs-check: file plugins/tests/backend-lua-smoke/backend/main.lua -->
```lua
mndw.http("GET", "/state", function()
  local last_copy = last

  if last ~= json.null then
    last_copy = {
      mode = last.mode,
      status = last.status,
      durationMs = last.durationMs,
      lines = last.lines,
      message = last.message or nil,
    }
  end

  return {
    status = 200,
    headers = {["Cache-Control"] = "no-store"},
    json = {
      uptimeSeconds = mndw.now() - started_at,
      activeRuns = active_runs,
      totalRuns = total_runs,
      rssKb = mndw.rss_kb() or json.null,
      last = last_copy,
    },
  }
end)
```

### WebSocket and process lifecycle

The `/stream` handler validates messages, stops the current child, rejects a second active run, reserves a slot,
and starts the process.

<!-- docs-check: file plugins/tests/backend-lua-smoke/backend/main.lua -->
```lua
mndw.websocket("/stream", {}, function(ws)
  local run = nil

  while true do
    local data, kind = ws:receive()

    if data == nil then
      break
    end

    local request = read_request(kind, data)

    if request == nil then
      fail(ws, "INVALID_INPUT", "Invalid message")
    elseif request.type == "stop" then
      if run ~= nil and not run.finished then
        run.stopping = true
        run.proc:stop(0)
      end
    elseif (run ~= nil and not run.finished) or active_runs >= MAX_RUNS then
      fail(ws, "BUSY", "A run is already active")
    else
      active_runs = active_runs + 1
      local proc, code = mndw.process.start({
        path = program,
        args = {request.mode},
        timeout = run_timeout,
      })

      if proc == nil then
        active_runs = active_runs - 1
```

`ws:receive()` returns `nil` when the page closes the socket. When the handler returns, the host closes it with code
1000. `mndw.process.start()` puts the program in this socket's scope: closing the socket stops it, ends
`read_line()`, and makes `wait()` report `canceled` when it returns an exit table.

`active_runs` increments before `process.start()` because the start can suspend this task; another socket may start
while it waits. A `limit` failure means the host's 16-program plugin cap is full. `closed` and `canceled` mean the
socket ended during start; other start failures report `MISSING_TOOL`. `run.proc:stop(0)` stops the child with zero
grace, rather than waiting for the host's two-second TERM grace period.

A successful start records state, sends `started`, and spawns `follow`; failed starts release the slot and report a
missing tool or busy limit.

<!-- docs-check: file plugins/tests/backend-lua-smoke/backend/main.lua -->
```lua
        if code == "limit" then
          fail(ws, "BUSY", "A run is already active")
        elseif code ~= "canceled" and code ~= "closed" then
          fail(ws, "MISSING_TOOL", "The line program was not found")
        end
      else
        total_runs = total_runs + 1
        run = {proc = proc, mode = request.mode, started = mndw.now(), lines = 0, output = json.array({})}
        send(ws, {type = "started", mode = request.mode})
        mndw.spawn(follow, ws, run)
      end
    end
  end
end)
```

`json.array({})` keeps an empty line list encoded as `[]`, rather than `{}`. The host stops the process when the
socket scope ends, and the final run state remains available from `GET /state`.

## HTTP

```lua
mndw.http("POST", "/settings", function(request)
  local settings = mndw.json.decode(request.body)

  if type(settings) ~= "table" then
    return {status = 400, json = {error = "expected a JSON object"}}
  end

  -- ...
  return {status = 204}
end)
```

The request has `method`, `path`, `query`, `headers` and `body`. A query parameter or a header is a list, because it
can come more than once: `request.query.host[1]`, `request.headers["Content-Type"][1]`. The response is a table, or
`nil` for an empty 200.

Only these request headers reach the script: `Accept`, `Content-Type`, `Content-Length`, `If-None-Match`,
`If-Modified-Since`, `Range` and `User-Agent`. `mndwd` drops all others, such as `Cookie` and `Authorization`, and adds
`X-Mndw-Plugin-Id` and `X-Mndw-Route-Id`. A WebSocket's opening request has only those two.

The host waits 30 seconds for the answer; after that the page gets 504, and the handler's scope ends: its programs
are stopped and its waiting calls return `nil, "canceled"`. The handler runs to its end and its answer is dropped.
An error in the handler answers 500 with `{"error":"internal error"}` and writes one line to the log. The next
request works as before.

## WebSockets

`mndw.websocket(path, options, handler)` registers a WebSocket route. The handler gets the socket and the opening
request. `ws:receive()` waits for the next message, `ws:send(data)` sends one, and `ws:close(code, reason)` closes the
socket. Do not use the close codes 4001 to 4009: mndw keeps them for its own closes.

To refuse some sockets before they open, pass `options.accept`, a function that gets the request and returns `true`,
or `false, status, message`. The [reference](/reference/host-api#accepting-or-refusing-a-socket) has an example.

Limits on the messages:

- A message from the page may be at most the route's `maxMessageBytes`; a bigger one closes the socket with 1009.
- A `ws:send` of a message longer than 4,194,240 bytes, which can never fit the 4 MiB below, returns
  `false, "limit", message`, sends nothing and leaves the socket open.
- `mndwd` keeps a queue for each socket. Each message counts as its length plus 64 bytes. When a `ws:send` finds the
  queue at 256 KiB or more, it returns `false` and the host closes that socket with 1013.
- All sockets of the plugin share 4 MiB, together with the page's messages that the script has not read yet. A send
  that would go above it returns `false`, and the host closes that socket with 1013.
- A message that does not reach the browser within 2 seconds closes the socket with 1006.

When the page sends a lot or the script sends many small messages, join them: send one message per tick with all the
new lines in it.

## Programs

The script may start only the programs that the manifest grants with `exec:`. `exec:traceroute` allows Entware's
`traceroute`; `exec:./tool` allows `backend/tool` in the plugin; `exec:*` allows any program outside the plugin. A
program that is not granted fails with `not_permitted`. A path is a bare name, `./name` or an absolute path; any other
relative path, such as `bin/tool`, fails with `bad_request`. Process calls also need `"process": 1` in `hostServices`.

A bare name is an Entware program, from `/opt/sbin`, `/opt/bin`, `/opt/usr/sbin` or `/opt/usr/bin`; install a missing
one with opkg. Firmware programs are not used, even where the firmware has one of the same name; for a firmware-only
tool such as `ndmc`, see [Programs](/reference/host-api#programs).

- `mndw.process.start(spec)` starts a program and returns it at once. Read its lines with `proc:read_line()` and its
  end with `proc:wait()`.
- `mndw.process.capture(spec)` waits for the program to end and returns its whole output: `stdout`, `stderr`, and
  `code` or `signal`. It stops a program after 30 seconds unless `spec.timeout` says otherwise, and keeps 64 KiB of
  standard output and 4 KiB of standard error unless `max_stdout_bytes` and `max_stderr_bytes` say otherwise.

```lua
-- In a handler or another task: capture waits.
local result, code = mndw.process.capture({path = "uname", args = {"-r"}})

if result == nil then
  mndw.log("uname: " .. code)
end
```

A line of output above 64 KiB is dropped and counted in the exit's `dropped`; `max_line_bytes` raises the limit up to
1 MiB.

## Caps per plugin

| Cap | Value | A call above it |
| --- | --- | --- |
| Programs running at once | 16 | `process.start` and `process.capture` return `nil, "limit"` |
| Descriptors | 128. Each running program takes 2, each open HTTP request and each WebSocket 1. | `process.start` and `process.capture` return `nil, "limit"`; an HTTP request gets 503; a WebSocket that opens gets 503 |
| Memory for messages | 4 MiB, shared by all sockets and request bodies | the socket that sends is closed with 1013 (a single message above 4,194,240 bytes returns `false, "limit"` and the socket stays open); a request body that does not fit gets 503 |
| A stored document | 1 MiB | `storage.read` and `storage.write` return `nil, "limit"` |

## Storage

Storage keeps documents in the plugin's data folder across restarts and updates (uploading a new version over the
installed plugin). Deleting the plugin removes the data folder unless the person chooses to keep it. A shutdown hook
gets `remove` when the data is deleted and `disable` when it is kept; only undo device settings on `remove`. Storage
needs `"storage": 1` in `hostServices`.

```lua
-- In a handler or another task: storage calls wait.
local text, code = mndw.storage.read("settings.json")

if text == nil and code == "not_found" then
  text = "{}"
end

mndw.storage.write("settings.json", text)
```

`read`, `write`, `remove` and `list` all wait. A name is a plain file name: letters, digits, `.`, `_`, `+` and `-`,
starting with a letter or a digit, up to 128 characters. A write replaces the whole document at once.

## History

History records numbers and events over time, and the plugin's page reads them back. The
[History guide](/guides/history) explains what it is for, how to declare the series and what the limits are. The
manifest needs `"history": 1` in `hostServices` and a top-level `history.series`.

`mndw.history` has five calls: `write_samples`, `write_event`, `query`, `events` and `status`. They all wait. Each one
returns a value or `true`, and on failure `nil, code, message`. The [reference](/reference/host-api#history) lists
the arguments and the codes. This function reads the last hour of the `wan` series of the guide and counts the minutes
in which a probe failed:

```lua
-- In a handler or another task: history calls wait.
local function minutes_down()
  local now_ms = math.floor(mndw.time() * 1000)
  local answer, code, message = mndw.history.query("wan", {
    fromMs = now_ms - 3600000, toMs = now_ms, step = "1m", fields = {"up"},
  })

  if answer == nil then
    return nil, code, message
  end

  local down = 0

  for _, avg in ipairs(answer.keys[""].up.avg) do
    -- A minute with no sample has mndw.json.null here, which is not a number.
    if type(avg) == "number" and avg < 1 then
      down = down + 1
    end
  end

  return down
end
```

A gauge field with no value is `mndw.json.null` when you write it and when you read it. It is not `nil`, and it is not
`0`.

## Events

A backend can read the events of mndw: the connection went down, an extender came back, storage is low. To read them the
manifest needs `"events": 1` in `hostServices` and an `events:` capability with the topics, for example
`events:wan,storage`. The two go together: the first turns `mndw.events` on, the second is the right to read, and the
person approves it. To [send a notice](#send-a-notice) only the first is needed. A
plugin that lists `"events": 1` needs mndw 0.9; an older mndw does not start it. A plugin that must also run on 0.8 has
to be a different build, without `"events": 1` and without events. The [reference](/reference/host-api#events) lists
the calls and the codes.

- `wan.connected` and `wan.disconnected` report connection-hook changes.
- `wan.internet_lost` and `wan.internet_restored` report what the device itself finds when it checks internet access.
  Both require **Background router access**; `events:wan` already grants them.

Read events in a task of their own. `sub:next()` waits until something comes. It returns an event, or `nil, "resync"`,
or `nil, "closed"`, or `nil, "canceled"`:

- An **event** is a table with `id`, `ts`, `topic`, `source` and `payload`.
- **`resync`** means that you may have missed something: read the state again. The stream goes on after it.
- **`closed`** means that the subscription has ended. Wait a little and subscribe again.
- **`canceled`** means that the scope of your task has ended, usually because the plugin is stopping. Stop the loop. If
  you ignore it, a loop that subscribes and sleeps again never waits, and it blocks the whole plugin. That is why
  the example checks what `mndw.sleep` returns.

To miss nothing while your plugin is stopped, keep the `id` of the last event and give it to `subscribe` as `after`.
Save it once a minute, and when the plugin stops, and only when it has changed, so that the router's flash is not
written for nothing. At the start read it back. This needs `"storage": 1` in `hostServices` too. This plugin counts the
`wan.disconnected` events:

<!-- lua-guide-example: events -->
```lua
local mndw = require("mndw")

local cursor        -- the id of the last event that is dealt with
local saved         -- the id that is in storage
local lost = 0

local function remember()
  if cursor ~= nil and cursor ~= saved and mndw.storage.write("cursor", cursor) then
    saved = cursor
  end
end

local function read_state()
  -- Here you would ask the device again for what the events tell. This one only counts.
  mndw.log("events may be missing; reading the state again")
end

mndw.spawn(function()
  cursor = mndw.storage.read("cursor") -- nil the first time
  saved = cursor

  while true do
    local sub, code = mndw.events.subscribe({"wan"}, {after = cursor})

    if sub == nil then
      mndw.log("cannot subscribe: " .. code)
      if not mndw.sleep(60) then return end
    else
      while true do
        local event, status = sub:next()

        if event ~= nil then
          if event.topic == "wan.disconnected" then
            lost = lost + 1
          end

          cursor = event.id
        elseif status == "resync" then
          read_state()
        elseif status == "closed" then
          if not mndw.sleep(60) then return end
          break
        else
          return -- canceled: the plugin is stopping
        end
      end
    end
  end
end)

mndw.every(60, remember)
mndw.on_shutdown(remember)

mndw.http("GET", "/lost", function()
  return {json = {lost = lost}}
end)
```

A subscription belongs to the task that made it and ends with the task's scope. Here the task is started at the top
level, so it lasts as long as the plugin. If you subscribe in an HTTP handler, the subscription ends when the request
is over, and another request that reads it gets `closed`. One task waits on a subscription at a time; a second `next`
returns `nil, "busy"`.

After a restart of mndw itself the saved `id` is gone. Then `subscribe` gives `resync` first, and after it everything
that mndw still has. After a crash or a power cut of the device, up to a minute of events comes again. In both cases
an event may arrive that you have seen: skip an `id` that you already dealt with.

### Send a notice

A notice is a short message from your plugin to the person who runs the device: "Backup failed: disk not found". mndw
puts it in the event log, and the Notifier plugin can forward it to Telegram, ntfy or a web address. Use it for what
that person must know and cannot see from a page: a job that failed, a disk that is full, a service that came back.

Sending needs `"events": 1` in `hostServices` and nothing else: no `events:` capability, and no line in the approval
window. The plugin needs a backend that runs, so a page-only plugin and a shell backend cannot send. You do not have to
read events to send, and a subscription that nobody reads does not hold a notice back.

`mndw.events.publish(notice)` **waits** until mndw has answered. It returns `true`, or `nil, code, message`. Other tasks
go on meanwhile, and you may call it from every kind of task: a route, a WebSocket handler, a timer, a spawned task and
an `on_shutdown` function (see [the stop of mndw](#a-notice-when-the-plugin-starts-or-stops) below). The table has
these fields:

- `key`: what happened, for a program to read: `backup.failed`. 1 to 64 lowercase letters and digits, starting with a
  letter, with single `.`, `_` or `-` between the parts.
- `level`: `"info"`, `"warning"` or `"error"`.
- `text`: the message, 1 to 240 characters, on one line. A line break, a line or paragraph separator (U+2028, U+2029),
  another control character and a character that changes the direction of text (U+202A to U+202E, U+2066 to U+2069)
  are refused. Bytes that are not valid UTF-8 are not refused: mndw replaces each with U+FFFD.
- `texts` (optional): the same message in other languages, such as `{ru = "..."}`, each up to 240 characters. A reader
  that has no text for its language shows `text`. The keys are lowercase language tags such as `en`, `ru` or `pt-br`.

The whole notice may be up to 4 KiB, and it may have no other field. mndw adds the name and the label of your plugin
itself, so a notice cannot be sent in another plugin's name. mndw takes 10 notices a minute from one plugin and answers
the 11th with `limit`. Send one notice for one thing, not one for every failed try.

mndw checks every rule. A notice that breaks one gets `bad_request` and mndw's short message, which does not name the
rule: compare the notice with the list above.

The failure tells you whether the notice may be out:

| Code | The notice was | What to do |
| --- | --- | --- |
| `bad_request`, `limit` | not published; mndw answered | Fix the notice, or wait a minute |
| `closed`, `busy` | not sent: mndw has no event socket for the plugin, or the plugin is stopping, or the notice before it was still on its way, or the plugin has all its event connections open | Try later, or give up |
| `timeout` | sent, but no answer came: it may or may not be published | Decide for yourself |
| `canceled` | the call was canceled, for example at the stop of the plugin: before the notice was written it was not sent, after that it may be published | Decide for yourself |

mndw never sends a notice twice by itself. After `timeout` or `canceled` the person may have the notice already. Send it
again and they may get it twice; do not, and they may never get it. Choose the lesser harm for that message.

This plugin runs a backup program every night and sends a notice when the backup fails:

<!-- lua-guide-example: notice -->
```lua
local mndw = require("mndw")

-- manifest: "hostServices": {"process": 1, "events": 1}, "capabilities": ["exec:backup-copy"]
local function backup()
  local result, code, message = mndw.process.capture({path = "backup-copy", timeout = 600})

  if result == nil then
    return false, code .. ": " .. message
  end

  if result.code ~= 0 then
    -- A notice is one line. Take the first line of stderr, without control characters and spaces around it.
    local line = result.stderr:match("[^\r\n]+") or ""

    line = line:gsub("%c", " "):match("^%s*(.-)%s*$")

    -- Not all of it, and never half of a letter: a byte of 128 to 191 after the cut is inside a letter.
    if #line > 150 then
      local cut = line:sub(1, 150)

      if line:sub(151, 151):match("[\128-\191]") then
        cut = cut:gsub("[\128-\191]*$", ""):gsub("[\192-\255]$", "")
      end

      line = cut
    end

    if line == "" then
      line = "exit code " .. result.code
    end

    return false, line
  end

  return true
end

mndw.every(24 * 60 * 60, function()
  local ok, reason = backup()

  if ok then
    return
  end

  local sent, code, message = mndw.events.publish({
    key = "backup.failed",
    level = "error",
    text = "Backup failed: " .. reason,
  })

  if not sent then
    mndw.log("could not send the notice: " .. code .. ": " .. message)
  end
end)
```

The notice is in the event log of the device a moment later, and Notifier sends it on if the person chose that.

#### A notice when the plugin starts or stops

After an install or an enable, mndw starts the backend before its event socket exists. A notice sent in the first
moments of the script may get `closed`; send it from a timer a few seconds later, or send it again when it fails.

In an `on_shutdown` function a notice goes out for the reasons `remove`, `disable`, `restart`, `upgrade` and
`reconcile`. With the reason `stop` (mndw restarts, or the device restarts) mndw has closed its event sockets before it
stops the backends, so the call returns `closed` and nothing is sent. Do not count on a notice at a stop of the device.

## RCI

RCI calls reach the router through the plugin's persistent RCI session. The manifest needs `"rci": 1` in
`hostServices` and the capability `persistent-rci-session:read`; a call that changes the router also needs
`persistent-rci-session:write`. The user must also turn on **Background router access** for the plugin. Without the
grant, the calls fail with `not_permitted`.

```lua
-- In a handler or another task: RCI calls wait.
local targets = mndw.rci.targets()
local response, code = mndw.rci.request({target = targets[1].identity, method = "GET", path = "rci/show/version"})

if response == nil and code == "target_unreachable" then
  -- The router did not answer. Try again later.
end
```

`mndw.rci.request` fails with `target_unreachable` when the router did not answer: try again later. `not_found`
means the router is not in the plugin's RCI session any more: read the targets again. `closed` means that the
connection to the session service ended.
`internal` carries the session service's own word in its message. The
[reference](/reference/host-api#rci) lists every case.

## Timers

```lua
mndw.after(5, function() mndw.log("five seconds later") end)

local ticker = mndw.every(60, function() refresh() end)
-- later: ticker:cancel()
```

`mndw.after` calls a function once; `mndw.every` calls it every period, the first time one period from now. Periods
are in seconds and may have a fraction. Each call is a new task, so it may wait. `mndw.sleep(seconds)` waits inside a
task. Timers need no `hostServices` entry.

A timer belongs to the scope of the task that sets it: one set in an HTTP handler ends when the handler returns or
its request ends. Set long-lived timers at the top level, or in a task started with
`mndw.spawn(fn, {scope = "plugin"})`.

All timers follow the host's clock. Under `mndw test-backend` it is a fake clock that moves only when the test steps
it. So do not measure time yourself; set a timer.

## Logs

`mndw.log(text)` writes one line to the plugin's log; `print(...)` does the same. An error that ends a task writes one
line too:

```text
lua http route=1: /path/to/demo/backend/main.lua:6: attempt to index a non-table object(nil) with key 'value'
```

`http` is the kind of task (`http`, `websocket`, `timer`, `spawn` or `shutdown`), and `route=1` is the first route the
script registered. When the error came through other functions, the line ends with them, such as
`| main.lua:3 in load <- main.lua:6 in <main>`. The host keeps at most 64 lines that are not written yet; a line
that finds them full is dropped and counted as `counters.log_lines_dropped` in the plugin's diagnostics. Write one
line per event, and keep it short. [Backend logs](/guides/backend-logs) explains where the lines go and how long they
stay.

## Shutdown

When `mndwd` stops the plugin, it answers the HTTP requests in progress with 503 and asks each WebSocket to close with
1012. Then each function registered with `mndw.on_shutdown` runs as a task. Storage, RCI and timers still work
there, and so do programs that are already running, so save what you need. A new `process.start` or
`process.capture` fails with `closed`.

For example:

```lua
mndw.on_shutdown(function(reason)
  -- reason: remove, disable, restart, upgrade, stop or reconcile
  mndw.storage.write("state.json", mndw.json.encode(state))
end)
```

Replacing a plugin version in Settings → Plugins sends `upgrade`; `remove` is sent only when the plugin is deleted.
The hook does not run when the plugin is off, crashed or blocked. A [removal script](/guides/removal-script) covers
these cases.

A shutdown function may run before a WebSocket handler's `ws:receive()` returns `nil`. The host waits at most 5 seconds
for ordinary shutdown functions and 20 seconds for `remove`, then cancels the timers and stops every program. When the
person keeps plugin data during deletion, the hook gets `disable`; save state and leave device settings in place.
Raise an error when removal cleanup fails; the host logs it and reports `failed` after deleting the plugin. Returning
`false` is a normal return and reports `done`.

Keep a list in storage when the plugin creates device settings. Store each target and the RCI request that removes its
setting. On `remove`, delete the settings and remove each completed entry from the stored list:

```lua
local mndw = require("mndw")

local function remove_created_settings()
  local text, code, detail = mndw.storage.read("created-settings.json")
  if text == nil then
    if code == "not_found" then return end
    error("could not read created settings: " .. tostring(detail))
  end

  local settings, decode_error = mndw.json.decode(text)
  if settings == nil then error("could not decode created settings: " .. tostring(decode_error)) end

  for index = #settings, 1, -1 do
    local setting = settings[index]
    local response, failure, detail = mndw.rci.request({
      target = setting.target,
      method = setting.method,
      path = setting.path,
      body = setting.body,
    })
    if response == nil then error("could not remove device setting: " .. tostring(detail or failure)) end
    if response.status < 200 or response.status >= 300 then
      error("device rejected setting removal: HTTP " .. response.status)
    end

    table.remove(settings, index)
    local saved, save_code, save_detail = mndw.storage.write("created-settings.json", mndw.json.encode(settings))
    if not saved then error("could not update created settings: " .. tostring(save_detail or save_code)) end
  end
end

mndw.on_shutdown(function(reason)
  if reason == "remove" then remove_created_settings() end
end)
```

The RCI method, path and body depend on the setting being removed. The manifest needs RCI service access and the write
grant for requests that change the device.

## Develop with `mndw dev`

```sh
npx mndw dev demo --addr 192.168.1.1
```

`mndw dev` runs the script on your computer, in a local `mndwd`, and sends RCI calls to the router named by `--addr`.
When you save a `.lua` file under `backend/`, the script named in `command` or one of its modules, it restarts the
backend.

Your computer may not have the programs that the script starts, or may have other versions of them. With `--ssh`, the
programs granted by `exec:` run on the router, and everything else on your computer:

```sh
npx mndw dev demo --addr 192.168.1.1 --ssh root@192.168.1.1
```

`--ssh` needs key-based SSH access to the router's Entware. See
[run system programs on the router](/guides/local-development#run-system-programs-on-the-router) for what runs where
and its limits.

## Test with recorded scenarios

`mndw test-backend` runs the script in the test host. There, a program named in the scenario file does not run: the
host plays the output that the file describes, at the times it gives, on the fake clock.

```json
{
  "program": "traceroute",
  "output": [
    {"afterMs": 0, "stderr": "traceroute to example.test (203.0.113.7), 30 hops max, 38 byte packets\n"},
    {"afterMs": 1000, "stdout": " 1  192.168.1.1  0.412 ms  0.301 ms\n"}
  ],
  "exit": {"afterMs": 0, "code": 0}
}
```

You do not have to write these files by hand. Record real runs on the router with `--record`:

```sh
npx mndw dev demo --addr 192.168.1.1 --ssh root@192.168.1.1 --record traceroute
```

Use the plugin; each run of `traceroute` is saved as `test/scenarios/traceroute-1.json`, `traceroute-2.json` and so
on. Rename them to describe the case, such as `normal.json` or `unreachable.json`. See
[record a run as a test scenario](/guides/local-development#record-a-run-as-a-test-scenario).

Keep scenario files under `test/scenarios/` and run one test per case from `test/backend/`. For example:

```sh
npx mndw test-backend . --scenario test/scenarios/normal.json -- node --test test/backend/normal.test.js
```

The test talks to the host through the Unix socket in `MNDW_TEST_BACKEND_SOCKET`, and moves the fake clock with
`POST /_mndw/test/clock`. RCI calls fail with `unsupported` under the test host. See
[`mndw test-backend`](/reference/cli#mndw-test-backend) for the scenario file and the clock.

To test the reading of events, put them in the same file. `ring` holds the events that mndw keeps, oldest first. A
plugin that subscribes with an `after` from the ring gets what follows it. `events` plays more at the times you give,
on the fake clock: `{"afterMs": 1000, "event": {...}}` adds an event, `{"afterMs": 2000, "resync": true}` stands for a
restart of mndw (the ring is emptied, and the plugin gets `resync` with `cursor_expired`), and `{"afterMs": 3000,
"closed": true}` ends the stream, after which the plugin may subscribe again. Every event needs `id`, `ts`, `topic`,
`source` and `payload`, as a real one has. `GET /_mndw/test/events` answers `{"subscriptions": [{"topics": [...],
"after": "..."}]}`: what the plugin asked for.

To test sending, call `mndw.events.publish` as usual: the test host checks the notice with the rules of mndw, and `GET /_mndw/test/events` also answers `"notices"`, the notices as the event log would show them, with your
plugin's name in `plugin` and `label`. `{"afterMs": 4000, "publishFails": "limit"}` makes the next notice after that
time fail with `limit`, and `"closed"` makes it fail with `closed`; later notices go through. The test host does not
count 10 notices a minute: ask for `limit` where you want to see it. Its answer to a notice that breaks a rule is
`bad_request`, as mndw's is.

## Errors

- **A failed call** returns `nil, code, message`. Branch on `code`, one of the 13 codes in the
  [reference](/reference/host-api#error-codes). `canceled` and `closed` usually mean that the request, the socket or
  the plugin ended meanwhile: a race, not a mistake.
- **A mistake in the arguments** raises a Lua error. In an HTTP handler, the request gets 500; in a WebSocket handler,
  the socket is closed with 1011; any other task ends. The host writes one line to the log, and the plugin keeps
  running.
- **An error while the script loads** stops the plugin. The error is the last line of its log.
