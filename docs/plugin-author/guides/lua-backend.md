# Lua backend

A Lua backend is a script that `mndwd` runs for your plugin on the router. It answers the plugin's HTTP routes and
WebSockets, starts programs, keeps state between requests, saves documents and calls the router's RCI. There is no
build step: the same script runs on every router type, and `mndwd` itself runs it, so the router needs no Lua. Backend
approval is a trust boundary: an approved backend runs with daemon/device privileges. Approve only code you trust.

On Windows, run backend development commands from WSL. See the [Windows setup guide](/guides/windows) before
continuing.

The full example is the [traceroute widget in Lua](https://github.com/Eralde/mndw/tree/master/plugins/examples/traceroute-widget-lua).
Its backend is quoted below. Every function a script can call is in the [host API reference](/reference/host-api).

## What you need

- mndw and `@mndw/cli` 0.5.0 or later. Older versions have neither `--backend lua` nor the `embedded-lua` runtime.
- Node.js and the `mndw` CLI, as in [project setup](/guides/project-setup).
- Linux or macOS to run the backend's tests.

## Create, test, ship

A Lua backend comes with a vanilla page. From the plugins project:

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
    index.test.ts
    index.ts
    l10n.test.ts
    test-helpers.ts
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
- `hostServices` names the services the script calls, each with version 1: `"storage"`, `"rci"` and `"process"`.
  Timers, logs, JSON and WebSockets need no entry. A call to a service that is not listed fails with
  `not_permitted`.
- `args` (optional) is a list of strings that the script reads as `mndw.args`.

The traceroute example starts a program, so it lists `process` and grants the program with an `exec:` capability:

```json
{
  "capabilities": ["exec:traceroute"],
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "runtime": "embedded-lua",
    "hostServices": {"process": 1},
    "command": "backend/traceroute.lua",
    "routes": [
      {"id": "state", "transport": "http", "method": "GET", "path": "state"},
      {"id": "trace", "transport": "websocket", "path": "trace", "maxMessageBytes": 4096}
    ]
  }
}
```

The page calls a route by its `id`: `ctx.backend.call('state')` for HTTP, `ctx.backend.socket('trace')` for a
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

## The traceroute example

The example's backend runs `traceroute`, reads its output line by line and sends each hop over a WebSocket. Here is
`backend/traceroute.lua`, whole, in parts.

### Setup

<!-- docs-check: file plugins/examples/traceroute-widget-lua/backend/traceroute.lua -->
```lua
-- The traceroute backend in Lua: runs `traceroute`, parses its output line by line and streams the hops over a
-- WebSocket. The host owns the cleanup: a run belongs to its connection, so closing the socket stops the program,
-- and the run's timeout is the process's own.
local mndw = require("mndw")
local json = mndw.json
local rules = require("rules")

local MAX_RUNS = 2
```

`require("rules")` loads `backend/rules.lua`, the file next to the script. It holds the parts that do not talk to the
host: the line parser, the host name check and the check of a message from the page. Keep such code in its own module;
it is plain Lua and easy to test.

### Arguments

<!-- docs-check: file plugins/examples/traceroute-widget-lua/backend/traceroute.lua -->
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

-- `--traceroute <path>` and `--run-timeout <seconds>`, each also as `--name=value`. A relative program path is
-- resolved against the plugin directory.
local function parse_arguments(arguments)
  local program = "traceroute"
  local timeout = 90
  local index = 1

  while index <= #arguments do
    local argument = arguments[index]
    local name, value = argument:match("^(%-%-[a-z-]+)=(.*)$")

    if name == nil then
      name = argument

      if name == "--traceroute" or name == "--run-timeout" then
        index = index + 1
        value = arguments[index]
      end
    end

    if name == "--traceroute" then
      if value == nil or value == "" then
        fail_argument("--traceroute requires a non-empty path")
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

`mndw.args` holds the manifest's `backend.args`. An error at the top level, such as a bad argument here, stops the
plugin at start; the error is the last line of its log.

### State

<!-- docs-check: file plugins/examples/traceroute-widget-lua/backend/traceroute.lua -->
```lua
local program, run_timeout = parse_arguments(mndw.args)
local started_at = mndw.now()
local active_runs = 0
local total_runs = 0
local last = json.null
```

Plain local variables keep state between requests: the script stays loaded while the plugin runs. `json.null` is
JSON's `null`; Lua's `nil` cannot be kept in a table.

### Sending

<!-- docs-check: file plugins/examples/traceroute-widget-lua/backend/traceroute.lua -->
```lua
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

`ws:send` returns `false` when the socket has closed meanwhile. That is a race, not a mistake, so the example ignores
it. `mndw.now()` counts seconds since the plugin started, with a fraction.

### The end of a run

<!-- docs-check: file plugins/examples/traceroute-widget-lua/backend/traceroute.lua -->
```lua
-- The last non-empty line of stderr, 200 bytes at most, or the exit code.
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
    -- A continuation byte at the cut means the preceding code point is incomplete.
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
```

<!-- docs-check: file plugins/examples/traceroute-widget-lua/backend/traceroute.lua -->
```lua
-- The host reports why the program ended: `exit`, `timeout` or `canceled` (a stop, or the connection is gone). A
-- connection that is gone can leave no exit table at all.
local function finish(run, exit)
  local result = {host = run.host, durationMs = elapsed_ms(run), hops = run.hops}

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

`proc:wait()` gives the exit as a table: `reason`, `code` or `signal`, `stderr` (its last 4 KiB) and `dropped`.
`failure_message` cuts the text only between whole UTF-8 characters. Do the same with any text from a program: the
host does not check the text messages a plugin sends, and the browser closes the socket on one that is not valid UTF-8.

### Following the program

<!-- docs-check: file plugins/examples/traceroute-widget-lua/backend/traceroute.lua -->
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

    -- Lines printed after a stop stay out of the result (the host drops them as well).
    local hop = not run.stopping and rules.parse_line(line) or nil

    if hop ~= nil then
      run.hops[#run.hops + 1] = hop
      send(ws, {type = "hop", ttl = hop.ttl, probes = hop.probes})
    end
  end

  local exit = run.proc:wait()

  if ticker ~= nil then
    ticker:cancel() -- nil: the connection was gone before this follower began
  end

  run.finished = true
  active_runs = active_runs - 1
  last = finish(run, exit)

  send(ws, {
    type = "done",
    status = last.status,
    hops = #run.hops,
    durationMs = last.durationMs,
    message = last.message,
  })
end
```

`follow` runs as its own task, so the WebSocket handler can go on reading the page's messages while this task reads
the program's output.

- `mndw.every(1, fn)` calls `fn` every second as a new task; the first call comes one second from now. It returns a
  timer, or `nil` when the task's scope has already ended. The period is at least 0.1 seconds (100 ms), and a plugin
  can have at most 64 active timers, one-shot and repeating together; a call above that returns
  `nil, "limit", message`.
- `run.proc:read_line()` waits for the next line and returns `nil` when the output ends or the program was stopped.
- `run.proc:wait()` waits for the end and returns the exit table.

### The routes

<!-- docs-check: file plugins/examples/traceroute-widget-lua/backend/traceroute.lua -->
```lua
mndw.http("GET", "/state", function()
  return {
    status = 200,
    headers = {["Cache-Control"] = "no-store"},
    json = {
      uptimeSeconds = mndw.now() - started_at,
      activeRuns = active_runs,
      totalRuns = total_runs,
      rssKb = mndw.rss_kb() or json.null,
      last = last,
    },
  }
end)
```

<!-- docs-check: file plugins/examples/traceroute-widget-lua/backend/traceroute.lua -->
```lua
mndw.websocket("/trace", {}, function(ws)
  local run = nil

  while true do
    local data, kind = ws:receive()

    if data == nil then
      break -- the host stops the run with the connection
    end

    local request = rules.read_request(kind == "text" and json.decode(data) or nil)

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
      -- The slot is taken before the start, so the count stays right if the start suspends this task.
      active_runs = active_runs + 1

      local proc, code = mndw.process.start({
        path = program,
        args = {"-n", "-q", "2", "-w", "1", "-m", tostring(request.maxHops), request.host},
        timeout = run_timeout,
      })

      if proc == nil then
        active_runs = active_runs - 1

        if code == "limit" then
          fail(ws, "BUSY", "A run is already active") -- the plugin's process cap is reached
        elseif code ~= "canceled" and code ~= "closed" then -- canceled: the connection is gone
          fail(ws, "MISSING_TOOL", "The traceroute program was not found")
        end
      else
        total_runs = total_runs + 1
        run = {proc = proc, host = request.host, started = mndw.now(), hops = json.array({})}
        send(ws, {type = "started", host = request.host, maxHops = request.maxHops})
        mndw.spawn(follow, ws, run)
      end
    end
  end
end)
```

- The handler reads messages with `ws:receive()` until it returns `nil`: the page closed the socket. When the handler
  returns, the host closes the socket with 1000.
- `mndw.process.start` starts the program in the socket's scope. When the page closes the socket, the host stops the
  program, `read_line` in `follow` returns `nil`, and `wait` reports `canceled`.
- A failed start returns `nil` and an error code. `limit` means the plugin's 16 programs are running; `closed` means
  the socket or the plugin ended meanwhile. The example also checks `canceled`, which does no harm.
- `run.proc:stop(0)` kills the program at once. `stop()` without a number sends TERM and KILL 2 seconds later.
- `json.array({})` makes `hops` a list, so an empty one is sent as `[]`, not `{}`.
- `mndw.spawn(follow, ws, run)` starts `follow(ws, run)` as a new task in the same scope.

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
installed plugin). Deleting the plugin removes the data folder too, unless the operator checks **Keep the plugin's
saved data and settings** in the delete confirmation. It needs `"storage": 1` in `hostServices`.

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

A shutdown function may run before a WebSocket handler's `ws:receive()` returns `nil`. The host waits at most 5 seconds
for the shutdown functions, then cancels the timers and stops every program.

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

The traceroute example keeps four scenarios in `test/scenarios/` and one test file per case in `test/backend/`. Its
`test/backend/run.js` runs `mndw test-backend` once for each pair:

```sh
npx mndw test-backend . --scenario test/scenarios/normal.json -- node --test test/backend/normal.scenario.js
```

The test talks to the host through the Unix socket in `MNDW_TEST_BACKEND_SOCKET`, and moves the fake clock with
`POST /_mndw/test/clock`. RCI calls fail with `unsupported` under the test host. See
[`mndw test-backend`](/reference/cli#mndw-test-backend) for the scenario file and the clock.

## Errors

- **A failed call** returns `nil, code, message`. Branch on `code`, one of the 13 codes in the
  [reference](/reference/host-api#error-codes). `canceled` and `closed` usually mean that the request, the socket or
  the plugin ended meanwhile: a race, not a mistake.
- **A mistake in the arguments** raises a Lua error. In an HTTP handler, the request gets 500; in a WebSocket handler,
  the socket is closed with 1011; any other task ends. The host writes one line to the log, and the plugin keeps
  running.
- **An error while the script loads** stops the plugin. The error is the last line of its log.
