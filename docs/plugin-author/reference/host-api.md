# Host API for Lua backends

This page lists every function that a Lua backend can call. A Lua backend is a script that `mndwd` runs inside its
plugin host; the manifest says `"runtime": "embedded-lua"`. The [Lua backend guide](/guides/lua-backend) shows how to
create, test and ship one.

Every example on this page is a whole script. A test in the mndw repository runs each of them against a real host.

## The language

The host runs Lua 5.1. Every number is a 64-bit float, so `3` and `3.0` are the same value.

These libraries are there: the base functions, `table`, `string`, `math` and `coroutine`. These are not: `io`, `os`,
`debug`, `package`, `dofile`, `loadfile` and `module`. Files, time and programs come from the host, through the `mndw`
module.

`require` loads three kinds of names:

- `require("mndw")`: the host API on this page.
- `require("mndw.net")`: [two checks for host names and addresses](#mndw-net).
- `require("rules")`: the file `rules.lua` next to your script. The name may hold only letters, digits and `_`, so a
  module cannot be in a subfolder. Each module runs once; later calls return the same value.

## Results and errors

Most calls return their result, or three values when they fail: `nil`, an error code and a message.

<!-- lua-example: fragment -->
```lua
local value, code, message = mndw.storage.read("settings.json")
```

- `code` is one of the 13 [error codes](#error-codes). Branch on it.
- `message` is text for people. It may change between versions; do not compare it.

A mistake in the arguments, such as a number where a string belongs, raises a Lua error instead. So does a call at
the wrong moment, such as `mndw.http` after loading. An error that leaves a handler ends that handler's task:

| The error leaves | The host then |
| --- | --- |
| an HTTP handler | answers 500 with `{"error":"internal error"}` |
| a WebSocket handler | closes the socket with code 1011 |
| any other task | ends that task |

In each case the host writes one line to the plugin's log: the message and the Lua lines it passed through. The plugin
keeps running. See [Backend logs](/guides/backend-logs) for where the line goes.

## Tasks

Each HTTP request, WebSocket, timer callback, `mndw.spawn` function and `on_shutdown` hook runs as a **task**. Only one
task runs at a time. A task gives the others a turn only in a call that waits.

The calls that wait are marked **waits** on this page. They work only inside a task, and only in plain Lua code. A
waiting call raises an error in these places:

- at the top level of the script, while it loads;
- inside `pcall` or `xpcall`;
- inside a function that a library calls for you, such as the comparator of `table.sort` or the function given to
  `string.gsub`;
- inside the iterator function of a `for ... in` loop (the loop body is fine);
- inside a metamethod;
- inside the `accept` function of a WebSocket route and an `on_diagnostics` hook.

`coroutine.yield` raises an error in a task. Your own coroutines still work, but a waiting call inside one raises an
error.

### Scopes

Every task has a scope. When the scope ends, the host stops what belongs to it:

| Task | Its scope ends when |
| --- | --- |
| the top level of the script | the plugin stops |
| an HTTP handler | the handler returns or the request ends without an answer (504, or the browser went away), whichever comes first |
| a WebSocket handler | the handler returns or the socket closes, whichever comes first |
| a timer callback or a `mndw.spawn` function | the scope of the task that started it ends |
| an `on_shutdown` hook | the plugin stops |

Programs, timers, spawned tasks and event subscriptions take the scope of the task that starts them. `mndw.spawn` and
`mndw.process.start` take `scope = "plugin"` to belong to the plugin instead; a subscription has no such option, so
make it at the top level or in a task that `mndw.spawn(fn, {scope = "plugin"})` started.

When a scope ends:

- each program in it gets TERM, then KILL 2 seconds later, and its output is dropped;
- each of its timers is canceled;
- each of its event subscriptions is closed;
- each waiting call of its tasks returns `nil, "canceled"`;
- the tasks themselves go on until they return; a call that would start something new in the ended scope fails with
  `canceled` or `closed`.

## Loading

The script's top level runs once, when the plugin starts. It registers the routes and hooks and sets up state. These
four calls work only there: `mndw.http`, `mndw.websocket`, `mndw.on_shutdown` and `mndw.on_diagnostics`. After the top
level, every route in the manifest must have a handler; one without a handler stops the plugin with "declared route
GET /state has no Lua handler".

The top level cannot wait. To read storage or run a program at startup, start a task with `mndw.spawn`, as in
[Shutdown and diagnostics](#shutdown-and-diagnostics).

## HTTP routes

### `mndw.http(method, path, handler)`

Registers the handler of one HTTP route of the manifest. `method` is the manifest's method in capitals. `path` is the
manifest's `path` with a `/` in front: the manifest's `"hello"` is `"/hello"` here.

The handler gets one argument, the request, and returns the response. A fourth argument raises an error: a route's
body limit is `maxBodyBytes` in the manifest.

<!-- lua-example: hello -->
```lua
local mndw = require("mndw")

mndw.http("GET", "/hello", function(request)
  local name = request.query.name and request.query.name[1] or "world"

  return {status = 200, json = {message = "Hello, " .. name}}
end)
```

**The request** is a table:

| Field | Value |
| --- | --- |
| `method` | `"GET"`, `"POST"` and so on |
| `path` | the path the host saw, such as `"/hello"` |
| `query` | each query parameter's name, with a list of its values: `request.query.name[1]` |
| `headers` | each header's name, with a list of its values: `request.headers["Content-Type"][1]` |
| `body` | the body as a string; `""` when there is none |

Only these request headers reach the script: `Accept`, `Content-Type`, `Content-Length`, `If-None-Match`,
`If-Modified-Since`, `Range` and `User-Agent`. `mndwd` drops all others, such as `Cookie` and `Authorization`, and
adds `X-Mndw-Plugin-Id` and `X-Mndw-Route-Id`. Header names are written as `Content-Type`: each word starts with a
capital letter.

**The response** is a table, or `nil` for an empty 200:

| Field | Value |
| --- | --- |
| `status` | the HTTP status; 200 when left out |
| `headers` | header names with string values: `{["Cache-Control"] = "no-store"}` |
| `json` | a value to send as JSON; the content type is `application/json` unless `headers` names another |
| `body` | a string to send as it is; used only when there is no `json` |

A response the host cannot use, such as a `json` value with a function in it, becomes a 500.

The host waits 30 seconds for the answer. After that the browser gets 504 and the handler's scope ends, as in
[Scopes](#scopes): its programs are stopped, its timers canceled, and its waiting calls return `nil, "canceled"`. The
handler still runs to its end, and its answer is dropped.

<!-- lua-example: settings -->
```lua
local mndw = require("mndw")
local json = mndw.json

mndw.http("GET", "/settings", function()
  local text, code = mndw.storage.read("settings.json")

  if text == nil and code == "not_found" then
    return {json = {interval = 60}} -- nothing saved yet: the defaults
  elseif text == nil then
    return {status = 500, json = {error = code}}
  end

  return {body = text, headers = {["Content-Type"] = "application/json"}}
end)

mndw.http("POST", "/settings", function(request)
  local settings, problem = json.decode(request.body)

  if type(settings) ~= "table" then
    return {status = 400, json = {error = problem or "expected a JSON object"}}
  end

  local saved, code, message = mndw.storage.write("settings.json", json.encode(settings))

  if saved == nil then
    mndw.log("save settings: " .. code .. ": " .. message)

    return {status = 500, json = {error = code}}
  end

  return {status = 204}
end)
```

## WebSocket routes

### `mndw.websocket(path, options, handler)`

Registers the handler of one WebSocket route of the manifest. `path` follows the same rule as for `mndw.http`.
`options` is a table, `{}` when you need none. The handler gets the socket and the opening request, and runs as long
as the socket needs it. When the handler returns, the host closes the socket with 1000.

`options` takes one field, `accept`, described [below](#accepting-or-refusing-a-socket). A `max_message_bytes` field
raises an error: a route's message limit is `maxMessageBytes` in the manifest.

<!-- lua-example: echo -->
```lua
local mndw = require("mndw")

mndw.websocket("/echo", {}, function(ws, request)
  while true do
    local data, kind = ws:receive()

    if data == nil then
      return -- the socket closed; kind is its close code
    end

    ws:send(data, kind)
  end
end)
```

### `ws:receive()`

**Waits** for the next message from the browser. Returns `data, kind`: the message as a string, and `"text"` or
`"binary"`.

When the socket has closed, it returns `nil, code, reason`: the close code as a number and its reason as a string. A
socket that ended without a close code gives 1006. Later calls return the same three values.

Only one task may wait in `receive` on a socket. A second one gets `nil, "busy", message` at once.

A message above the route's `maxMessageBytes` closes the socket with 1009, and `receive` returns `nil, 1009`.

### `ws:send(data [, kind])`

Queues one message for the browser. `kind` is `"text"` (the default) or `"binary"`. Returns `true` when the message was
queued, `false` when it was not: the socket is closed or closing, it was closed just now because a queue is full, or
the message is too long (then with `"limit"` and a message).

The host keeps a queue for each socket. A message counts as its length plus 64 bytes.

- A message longer than 4,194,240 bytes can never fit the 4 MiB below. The send returns
  `false, "limit", message`, sends nothing and leaves the socket open.
- When the socket's queue already holds 256 KiB or more, the send returns `false` and the host closes the socket
  with 1013.
- All sockets of the plugin share 4 MiB, together with the messages the browsers sent that the plugin has not read
  yet. When a send would go above it, the send returns `false` and the host closes that socket with 1013.
- A message that does not reach the browser within 2 seconds closes the socket with 1006.

A text message must be valid UTF-8; the browser closes the socket on one that is not. The host does not check it.

### `ws:close([code [, reason]])`

Closes the socket. `code` is a number from 1000 to 4999, 1000 by default. Do not use 4001 to 4009: mndw keeps them for
its own closes. Returns `true` when the close was started, `false` when the socket was already closed.

### Accepting or refusing a socket

`accept` is a function that gets the opening request and decides before the socket opens. It returns `true` to accept,
or `false, status, message` to refuse:

- `status` is one of 400, 401, 403, 404, 409, 429 and 503. Any other number becomes 503. Without a status, the
  refusal is 403.
- The browser gets the status with `{"error": message}` as the body.

`accept` runs outside any task, so it must not wait. An error in it refuses the socket with 403 and writes the error
to the log.

The opening request has the fields of an HTTP request. Its only headers are `X-Mndw-Plugin-Id` and `X-Mndw-Route-Id`.
It also has `protocol`, when the route lists protocols in the manifest's `protocols`: `mndwd` takes the first
protocol the browser asked for that the list names, passes on only that one, and the host answers with it. A route
without `protocols` gets no `protocol`. The example's route lists `"protocols": ["status.v1"]`.

<!-- lua-example: accept -->
```lua
local mndw = require("mndw")

local open = 0

local function accept(request)
  if request.protocol ~= "status.v1" then
    return false, 400, "use the status.v1 protocol"
  end

  if open >= 4 then
    return false, 429, "too many status pages are open"
  end

  return true
end

mndw.websocket("/status", {accept = accept}, function(ws)
  open = open + 1
  ws:send(mndw.json.encode({type = "hello", open = open}))

  repeat
    local data = ws:receive()
  until data == nil

  open = open - 1
end)
```

## Programs

A backend may start only the programs that its manifest grants with an `exec:` capability, and it needs `"process": 1`
in `hostServices`. A path is a bare name, `./name` or an absolute path. A bare name such as `ping` is an Entware
program: it is looked up only in `/opt/sbin`, `/opt/bin`, `/opt/usr/sbin` and `/opt/usr/bin`, in that order. `./tool` is
a file in the plugin's `backend/` folder; `exec:*` allows any program outside the plugin. Any other relative path, such
as `bin/tool` or `../tool`, fails with `bad_request`.

A program that Entware does not have fails with `not_found`, and the message names the directories; install it with
opkg. Firmware programs are not used, even where the firmware has one of the same name: firmware 6.0 ships its own
`traceroute` and `ping`, with other options. To run a firmware-only tool such as `ndmc`, call it by its absolute path
from a script in the plugin's own `backend/`, granted as `exec:./script`. Your backend's own `PATH` is the same Entware
list. These rules cover how a bare `exec:` name is looked up; a backend that sets `PATH` in a program's `env` chooses
the programs that program runs by name.

A plugin runs at most 16 programs at once, and holds at most 128 descriptors. Each running program takes 2
descriptors until its output is closed; each open HTTP request and each WebSocket takes 1. A start above either cap
returns `nil, "limit", message`.

### `mndw.process.start(spec)`

Starts a program and returns the process at once. Read its output with `proc:read_line()` and its end with
`proc:wait()`.

`spec` is a table:

| Field | Value |
| --- | --- |
| `path` | the program, as granted by `exec:`. Required. |
| `args` | a list of strings |
| `env` | names with string values: `{LANG = "C"}` |
| `timeout` | seconds until the host stops the program; none when left out |
| `stdout` | `"lines"` (the default) or `"discard"` |
| `max_line_bytes` | the longest output line kept, 1 to 1,048,576; 65,536 when left out |
| `scope` | `"plugin"` to keep the program after this task's scope ends |

A line above `max_line_bytes` is dropped and counted in the exit's `dropped`.

Fails with `not_permitted` (not granted, or `process` is not in `hostServices`), `not_found` (no such program),
`permission` (not executable), `limit` (a cap is reached), `closed` (the scope or the plugin is ending) or
`bad_request` (a relative path that does not start with `./`). A field of the wrong type, or a number out of its
range, raises an error.

### `proc:read_line()`

**Waits** for the next line of standard output, without its line ending. Returns `nil` when the output has ended,
when the process was stopped, and for a process started with `stdout = "discard"`.

### `proc:wait()`

**Waits** until the process has ended, and returns a table:

| Field | Value |
| --- | --- |
| `reason` | `"exit"` (it ended on its own), `"timeout"` (its `timeout` ran out) or `"canceled"` (it was stopped, or its scope ended) |
| `code` | the exit code, when no signal ended it |
| `signal` | the signal number, when a signal ended it |
| `stderr` | the last 4 KiB of its standard error |
| `dropped` | how many lines were too long |

`wait` drops any output that was not read. Only one task may wait for a process: a second one gets `nil, "busy",
message`. For a process the host no longer knows, it returns `nil, "not_found", message`.

### `proc:stop([grace])`, `proc:kill()`, `proc:signal(name)`

- `proc:stop(grace)` sends TERM, and KILL after `grace` seconds (2 when left out). `proc:stop(0)` sends KILL at once.
- `proc:kill()` sends KILL at once.
- `proc:signal("term")` and `proc:signal("kill")` send one signal and nothing after it. Another name returns
  `nil, "unsupported", message`.

Each returns `true` when the signal was sent. After `stop` or `kill`, `read_line` returns `nil` and the process's
output is dropped. The signal goes to the program's whole process group.

`proc.pid` is the process id.

<!-- lua-example: ping -->
```lua
local mndw = require("mndw")
local net = require("mndw.net")

mndw.websocket("/ping", {}, function(ws)
  local host = ws:receive()

  if host == nil then
    return
  end

  if not net.valid_host(host) then
    ws:close(4400, "not a host name")

    return
  end

  -- The program belongs to this socket: when the page closes it, the host stops ping.
  local proc, code, message = mndw.process.start({path = "ping", args = {"-c", "3", host}, timeout = 10})

  if proc == nil then
    mndw.log("ping: " .. code .. ": " .. message)
    ws:send(mndw.json.encode({error = code}))

    return
  end

  while true do
    local line = proc:read_line()

    if line == nil then
      break
    end

    ws:send(mndw.json.encode({line = line}))
  end

  local exit = proc:wait()

  if exit ~= nil then
    ws:send(mndw.json.encode({reason = exit.reason, code = exit.code, signal = exit.signal}))
  end
end)
```

### `mndw.process.capture(spec)`

**Waits** until a program has ended, and returns all of its output in one table: `stdout`, `stderr`, and `code` or
`signal`.

`spec` takes `path`, `args`, `env`, `timeout` and `scope` as for `start`, and two limits:

| Field | Value |
| --- | --- |
| `timeout` | seconds; 30 when left out |
| `max_stdout_bytes` | 1 to 1,048,576; 65,536 when left out |
| `max_stderr_bytes` | 1 to 1,048,576; 4,096 when left out. The last bytes are kept. |

`stdout` and `max_line_bytes` are refused with `bad_request`. A program that writes more than `max_stdout_bytes` is
stopped, and the call fails with `output_limit`. One that runs past its `timeout` is stopped, and the call fails with
`timeout`. A failed capture returns no output.

It fails with the codes of `start`, and also `output_limit`, `timeout` and `canceled` (the scope ended).

<!-- lua-example: capture -->
```lua
local mndw = require("mndw")

mndw.http("GET", "/kernel", function()
  local result, code, message = mndw.process.capture({path = "uname", args = {"-r"}, timeout = 5})

  if result == nil then
    return {status = 500, json = {error = code, message = message}}
  end

  if result.code ~= 0 then
    return {status = 500, json = {error = "uname failed", stderr = result.stderr}}
  end

  return {json = {kernel = (result.stdout:gsub("%s+$", ""))}}
end)
```

## Tasks and time

### `mndw.spawn(fn [, options] [, ...])`

Starts `fn` as a new task, after the current one gives a turn. The other arguments are passed to `fn`. The task
takes the current task's scope; `options = {scope = "plugin"}` makes it belong to the plugin. A table as the second
argument is taken as `options` only when it has a `scope` field.

### `mndw.sleep(seconds)`

**Waits** for `seconds` and returns `true`. Returns `nil, "canceled", message` when the scope ends first.

### `mndw.event()`, `event:wait([timeout])`, `event:notify()`

An event lets one task wake another.

- `event:wait(timeout)` **waits** until another task calls `notify`, and returns `true`. With a `timeout` in seconds,
  it returns `false` when the time runs out first. It returns `nil, "canceled", message` when the scope ends.
- `event:notify()` wakes the task that waited longest, and returns `true`. When no task waits, it returns `false`
  and nothing is kept for later.

<!-- lua-example: background -->
```lua
local mndw = require("mndw")

local state = {refreshes = 0}
local wake = mndw.event()

local function refresh()
  state.refreshes = state.refreshes + 1
  state.updated = mndw.utc(mndw.time())
end

-- One task for the whole plugin: it refreshes once a minute, or at once when it is woken.
mndw.spawn(function()
  while true do
    refresh()
    wake:wait(60)
  end
end)

mndw.http("POST", "/refresh", function()
  wake:notify()

  return {status = 202}
end)

mndw.http("GET", "/state", function()
  return {json = state}
end)
```

### `mndw.after(seconds, fn)`, `mndw.every(seconds, fn)`

`after` calls `fn` once, `seconds` from now. `every` calls `fn` every `seconds`; the first call comes one period after
`every`. `seconds` may be a fraction. Each call of `fn` is a new task. When `fn` of an `every` timer is still running
at the next period, that period is skipped.

`every` needs a period of at least 0.1 seconds (100 ms); a shorter one raises an error. A plugin has at most 64 active
timers, `after` and `every` together; the 65th returns `nil, "limit", message`. A timer stops counting once it is
canceled, its one-shot has fired, or its scope ends.

Both return a timer. `timer:cancel()` stops it and returns `true`, or `false` when it had already ended. Called in a
scope that is ending, they return `nil, "canceled", message`.

A timer takes the scope of the task that starts it, so a timer set in an HTTP handler ends when the handler returns or
its request ends. To start a timer that outlives the request, start it from a task with `scope = "plugin"`:

<!-- lua-example: timers -->
```lua
local mndw = require("mndw")

local ticks = 0
local ticker = nil

-- A timer set while the script loads belongs to the plugin.
mndw.after(0.5, function()
  mndw.log("half a second after the start")
end)

mndw.http("POST", "/ticker", function()
  if ticker == nil then
    mndw.spawn(function()
      ticker = mndw.every(1, function()
        ticks = ticks + 1
      end)
    end, {scope = "plugin"})
  end

  return {status = 202}
end)

mndw.http("DELETE", "/ticker", function()
  if ticker ~= nil then
    ticker:cancel()
    ticker = nil
  end

  return {status = 204}
end)

mndw.http("GET", "/ticker", function()
  return {json = {running = ticker ~= nil, ticks = ticks}}
end)
```

### `mndw.now()`, `mndw.time()`, `mndw.utc(seconds)`

- `mndw.now()` is the number of seconds since the plugin started, with a fraction. Use it to measure time.
- `mndw.time()` is the current time as Unix seconds, with a fraction.
- `mndw.utc(seconds)` turns Unix seconds into text such as `"2026-12-10T08:30:00Z"`.

All timers and clocks follow the host's clock. Under `mndw test-backend` that is a fake clock that moves only when the
test steps it, and it starts at the Unix epoch.

## Storage

Storage keeps whole documents in the plugin's data folder; they stay there across restarts and updates (uploading a
new version over the installed plugin). Deleting the plugin removes the data folder unless the person chooses to keep
it. Shutdown hooks get `remove` when data is deleted and `disable` when it is kept; undo device settings only on
`remove`. Storage needs `"storage": 1` in `hostServices`; without it, every storage call fails with `not_permitted`.

A document name is 1 to 128 characters: letters, digits, `.`, `_`, `+` and `-`, and it starts with a letter or a digit.
A document holds at most 1 MiB. See the [settings example](#http-routes) above.

| Call | Returns | Fails with |
| --- | --- | --- |
| `mndw.storage.read(name)` **waits** | the document as a string | `not_found` (no such document), `bad_request` (a bad name), `limit` (above 1 MiB), `permission`, `internal`, `canceled` |
| `mndw.storage.write(name, text)` **waits** | `true`; the document is written whole or not at all | `bad_request`, `limit` (above 1 MiB, or the disk is full), `permission`, `internal`, `canceled` |
| `mndw.storage.remove(name)` **waits** | `true`, also for a document that does not exist | `bad_request`, `permission`, `internal`, `canceled` |
| `mndw.storage.list()` **waits** | the names of all documents, sorted | `permission`, `internal`, `canceled` |

## History

History records the series declared by the plugin's manifest. This section lists the Lua calls. The
[History guide](/guides/history) says what history is for, how the page reads it, what the limits and errors mean and
what the person can change. Add `"history": 1` to `backend.hostServices` and declare at least one series in top-level
`history.series`. This manifest declares a gauge, an event stream, and a keyed counter:

```json
{
  "manifestVersion": 1,
  "name": "history-demo",
  "version": "0.1.0",
  "type": "page",
  "label": "History demo",
  "route": "/history-demo",
  "entry": "index.js",
  "history": {
    "series": [
      {
        "id": "wan",
        "kind": "gauge",
        "step": "1m",
        "fields": [{"name": "up", "unit": "bool"}, {"name": "rtt", "unit": "ms"}]
      },
      {"id": "outages", "kind": "event", "types": ["down", "up"]},
      {
        "id": "traffic",
        "kind": "counter",
        "step": "5m",
        "keyed": true,
        "fields": [{"name": "rx", "unit": "bytes"}, {"name": "tx", "unit": "bytes"}]
      }
    ]
  },
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "runtime": "embedded-lua",
    "hostServices": {"history": 1},
    "command": "backend/main.lua",
    "routes": [{"id": "history", "transport": "http", "method": "GET", "path": "history"}]
  }
}
```

A series' `step` in the manifest is `1m` or `5m`. A query may ask for `1m`, `5m`, `1h`, `1d` or `auto`, and not for a
step finer than the series. A sample must name every declared field. Use
`mndw.json.null` for a gauge field with no value; Lua `nil` omits the field and the daemon refuses that sample.

`mndw test-backend` runs this backend with a temporary file-backed history store. Its fake clock starts at the Unix epoch
and advances only when a test steps it. Rate limits use that clock too, so step it between repeated history calls.

Each call waits. On success, write calls return `true`; reads return a table. On failure, calls return `nil, code,
message`. A gauge value of `mndw.json.null` means that field has no value for that sample.

| Call | Arguments and result | Errors |
| --- | --- | --- |
| `mndw.history.write_samples(series, samples)` | `samples` is a nonempty array of `{key?, values}`. Every sample must include every declared field. Use numbers, or `mndw.json.null` for a gauge field with no value; `nil` omits a field and is refused. Up to 1,024 samples per call. | `bad_request`, `not_permitted`, `not_found`, `limit`, `unsupported`, `busy`, `internal`, `timeout`, `canceled` |
| `mndw.history.write_event(series, event)` | event has `type` and optional `agoMs`, `key`, and numeric `value`. `agoMs` is 0 through 600,000; fractional milliseconds round down. | `bad_request`, `not_permitted`, `not_found`, `limit`, `unsupported`, `busy`, `internal`, `timeout`, `canceled` |
| `mndw.history.query(series, options)` | options has required `fromMs` and `toMs` Unix milliseconds; fractions round down. Optional `step`, `keys`, and `fields`. `step` is `1m`, `5m`, `1h`, `1d`, or `auto`. Returns the columnar query result. | `bad_request`, `not_permitted`, `not_found`, `limit`, `unsupported`, `busy`, `internal`, `timeout`, `canceled` |
| `mndw.history.events(series, options)` | options has required `fromMs` and `toMs` Unix milliseconds; fractions round down. Optional `types`, `keys`, and `limit`. `limit` must be 1 through 1,000. Returns `{events: [...]}`, newest first. | `bad_request`, `not_permitted`, `not_found`, `limit`, `unsupported`, `busy`, `internal`, `timeout`, `canceled` |
| `mndw.history.status()` | Returns `enabled`, `anchored`, `mainArea`, and `dropped` store status, including when telemetry is off. | `not_permitted`, `not_found`, `limit`, `unsupported`, `busy`, `internal`, `timeout`, `canceled` |

The host uses the same history socket API as the device daemon, so series declarations, event types, field names, key
rules, request rates, and store limits are checked there. A host that does not serve the declared service returns
`unsupported`; a manifest with no history series returns `not_permitted` with a message naming that omission. When
Background telemetry is off, or the plugin is off, history writes and reads return `not_permitted`; `status()` still
works and reports `enabled = false`.

The host accepts at most 10 history calls per second and 60 events per minute per event series. A rate refusal returns
`busy`; retry later. The daemon API permits queries of up to 200,000 bucket-key-field values. Lua answers also have a
262,144-byte JSON limit to bound decoding memory; a larger answer returns `limit`. Use a coarser step, fewer keys or
fields, or a shorter range.

A query result has `times` and `keys`. For a keyed series, each key is under `keys[key]`; an unkeyed series uses the
empty string key `keys[""]`. Each field contains arrays such as `keys[key][field].avg[i]`, `min`, `max`, `last`, and
`count` for gauges, or `sum`, `count`, and `reset` for counters. Array index `i` describes `times[i]`. An empty bucket
has `null` in every array, including `count`. For a gauge sample whose field is `mndw.json.null`, its statistics are
`null` and its `count` is zero.

The `events` call returns an object with an `events` array. Read an event as `result.events[i]`; each item has `timeMs`,
`type`, `key`, and `value`. `key` and `value` may be `null` when the event did not include them. `keys` and `types`
filter the returned events, and `limit` selects at most 1,000 newest matching records.

Keep the plugin's source entry at `src/index.ts`; `mndw test-backend` checks it even though this test only exercises the
Lua backend. Create `backend/main.lua` to write the gauge and event, then read both back:

<!-- lua-example: history-monitor -->
```lua
local mndw = require("mndw")

mndw.http("GET", "/history", function()
  local ok, code, message = mndw.history.write_samples("wan", {
    {values = {up = 1, rtt = 12.4}},
  })
  if not ok then error(code .. ": " .. message) end

  local event_ok, event_code, event_message = mndw.history.write_event("outages", {
    type = "down", agoMs = 0,
  })
  if not event_ok then error(event_code .. ": " .. event_message) end

  local nowMs = mndw.time() * 1000
  local fromMs = math.floor(nowMs / 60000) * 60000
  local query = mndw.history.query("wan", {fromMs = fromMs, toMs = fromMs + 60000, step = "1m"})
  local events = mndw.history.events("outages", {fromMs = fromMs, toMs = fromMs + 60000, limit = 10})
  local status = mndw.history.status()
  return {json = {query = query, events = events.events, status = status}}
end)
```

Put this in `check/scenario.json`. The test host requires one scripted program even when this backend does not start it:

```json
{"program": "unused", "exit": {"afterMs": 0, "code": 0}}
```

Then create `check/history.test.js`:

```js
import assert from 'node:assert/strict';
import {request} from 'node:http';
import test from 'node:test';

test('writes and reads plugin history', async () => {
  const response = await new Promise((resolve, reject) => {
    const call = request(
      {socketPath: process.env.MNDW_TEST_BACKEND_SOCKET, path: '/history', method: 'GET', agent: false},
      (answer) => {
        const chunks = [];
        answer.on('data', (chunk) => chunks.push(chunk));
        answer.on('end', () => resolve({status: answer.statusCode, body: Buffer.concat(chunks).toString('utf8')}));
      },
    );
    call.on('error', reject);
    call.end();
  });

  assert.equal(response.status, 200);
  const result = JSON.parse(response.body);
  assert.equal(result.query.keys[''].up.last[0], 1);
  assert.equal(result.events[0].type, 'down');
});
```

Run the check from the plugin directory:

```sh
mndw test-backend . --scenario check/scenario.json -- node --test check/history.test.js
```

For a keyed counter, write cumulative values and query the key. The store records the difference between each total and
the one before; the [History guide](/guides/history#write-from-a-backend) has the rules for restarts and resets.

<!-- lua-example: history-query -->
```lua
local mndw = require("mndw")

local function traffic()
  local key = "00:11:22:33:44:55"
  assert(mndw.history.write_samples("traffic", {
    {key = key, values = {rx = 123456, tx = 7890}},
  }))

  return mndw.history.query("traffic", {
    fromMs = (mndw.time() - 3600) * 1000,
    toMs = mndw.time() * 1000,
    step = "1h",
    keys = {key},
  })
end

mndw.http("GET", "/traffic", function()
  return {json = traffic()}
end)
```

## Events

Events are the notes that mndw makes about the device and about itself: the connection went down, an extender came
back, storage is low, a plugin stopped. `mndw.events` reads them.

It needs two lines in the manifest, and both are required: `"events": 1` in `hostServices` and an `events:` capability
that names the topics, for example `events:wan,mws`. Without `"events": 1` in `hostServices`, `mndw.events` is `nil`:
the manifest does not list the service. It does not mean an old mndw. A plugin that lists `"events": 1` needs mndw 0.9,
and an older mndw does not start it. The capability is the right to read. The person approves it, and it names
top-level topics only; a new topic below an approved one needs no new approval.

Every topic, what is in it, when it comes and what it needs is on the [Events reference](/reference/events).

Do not mix up `mndw.event()`, which wakes another task of your plugin, with `mndw.events`, which reads the events of
mndw.

```json
{
  "capabilities": ["events:wan,mws"],
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "runtime": "embedded-lua",
    "hostServices": {"events": 1},
    "command": "backend/main.lua",
    "routes": []
  }
}
```

| Call | Returns | Fails with |
| --- | --- | --- |
| `mndw.events.subscribe(topics, options)` | `sub`, or `nil, code, message`. `topics` is a list of strings: a topic such as `wan.connected`, a part of one up to a dot such as `wan`, or `*` for everything you may read. `options.after` is the `id` of the last event you dealt with. `sub.topics` lists the topics you really get; `sub.dropped` lists those you asked for and may not read, and is `nil` when there are none. | `bad_request` (no topics, a bad topic, an unknown option, `after` that is not a string), `not_permitted` (none of the topics is granted), `limit` (you already have a subscription), `closed` (the plugin is stopping, or mndwd has no event socket for it) |
| `sub:next()` **waits** | `event`; or `nil, "resync", reason`; or `nil, "closed"`. | `busy` (another task already waits on this subscription), `canceled` (the scope of the waiting task ends: the plugin stops, or the request is over) |
| `sub:close()` | nothing. It ends the subscription and frees the one slot. A `next` that waits in another task returns `nil, "closed"`. Closing twice is no error. | |

An event is a table with `id` (a string), `ts` (the time of the event in milliseconds, an integer), `topic`, `source`
and `payload` (a table). A field that is not there is `nil`; a `null` in the payload is `mndw.json.null`. A field that
mndw adds later is in the table too, so do not rely on a closed list of fields.

Take what you need and ignore the rest. A topic that you do not know is not an error.

`sub:next()` waits as long as it must, so call it in a task of its own (`mndw.spawn`), like `proc:read_line()`. It is an
error to call it outside a task, or inside `pcall`, with the same text as the other calls that wait. One task waits on
a subscription at a time: a second `next` returns `nil, "busy", message` at once, as `ws:receive` and `proc:wait` do.
When the scope of the waiting task ends, `next` returns `nil, "canceled"`: stop reading, do not subscribe again, and do
not call `mndw.sleep` in a loop that ignores its result (see the [guide](/guides/lua-backend#events)).

**`resync` means that you may have missed something: read the state again.** It is not a failure and the stream goes on
after it. The third value says why:

- `started`: you subscribed without `after`. Nothing from before is sent. This is the first item.
- `cursor_expired`: you gave an `after` that mndw no longer has (mndw was restarted, or too many events came since), or
  the plugin was so slow that mndw could not keep the events for it. Some events may be lost. Everything that mndw
  still has follows, oldest first.

`closed` means that the subscription has ended for good: mndw refused it, or you or another task called `sub:close()`,
or the task that made it has ended (see below). It stays closed: every further `next` returns `closed` too. The slot is
free by then, so call `subscribe` again after a pause.

A subscription belongs to the scope of the task that made it, as a timer or a program does (see [Scopes](#scopes)).
Make it at the top level, or in a task that `mndw.spawn(fn, {scope = "plugin"})` started, and it lasts as long as the
plugin. Make it in an HTTP handler and it ends when the request is over; another request that reads it gets `closed`.
It also ends when the task that made it fails with an error. A subscription that has ended frees the one slot at once.

Events come in the order in which mndw published them. The `ts` of a `log` event or of an `mws` event can be earlier
than the `ts` of the event before it: see [Time and order](/reference/events#time-and-order). A subscription never reads
ahead of you: mndw sends the next event when you ask for it with `next`. A plugin that is slow holds the stream back,
and does not fill its memory. If it falls so far behind that mndw cannot keep the events, it gets `resync` with
`cursor_expired`.

To lose nothing across a restart of the plugin, keep the `id` of the last event in [storage](#storage) and give it as
`after` the next time. The [Lua guide](/guides/lua-backend#events) shows how. After a restart of mndw itself the old
`id` is gone and you get `cursor_expired`.

Under `mndw test-backend` the events come from the scenario file. See
[Test with recorded scenarios](/guides/lua-backend#test-with-recorded-scenarios).

This script reads the `wan` events, and tells which of them it has seen:

<!-- lua-example: events -->
```lua
local mndw = require("mndw")

local seen = {}

mndw.spawn(function()
  local sub, code, message = mndw.events.subscribe({"wan"})
  if sub == nil then
    mndw.log("no events: " .. code .. ": " .. message)
    return
  end

  while true do
    local event, code, reason = sub:next()
    if event then
      seen[#seen + 1] = event.id .. " " .. event.topic
    elseif code == "resync" then
      seen[#seen + 1] = "resync " .. reason
    else
      return -- closed, or canceled: the plugin is stopping
    end
  end
end)

mndw.http("GET", "/seen", function()
  return {json = seen}
end)
```

## Notices

A notice is a short message for the person who runs the device, such as "Backup failed: disk not found". mndw adds it to
the event log, and the Notifier plugin can send it on. Lua uses `mndw.events.publish`; C and C++ use
`mndw_core_events_publish` and `Plugin::events_publish`, and Nim uses `backend.events().publish`. See the
[Lua guide](/guides/lua-backend#send-a-notice), [C++ guide](/guides/cpp-backend#send-a-notice),
[C guide](/guides/cpp-backend#send-a-notice-in-c), and [Nim guide](/guides/nim-backend#send-a-notice).

Sending needs `"events": 1` in `hostServices`. It needs no `events:` capability and shows no line in the approval
window, and it works while you read no events. The plugin needs a backend that runs.

| Call | Returns | Fails with |
| --- | --- | --- |
| `mndw.events.publish(notice)` **waits** | The call returns `true` or `nil, code, message`. `notice` is a table with `key`, `level`, `text` and optional `texts`. | A host refusal returns one of the notice codes below. |
| C `mndw_core_events_publish(...)` | The call returns `MNDW_OK` when queued; then one `MNDW_EV_CALL_RESULT` carries the host code and message. | A host refusal is delivered through that result. |
| C++ `Plugin::events_publish(NoticeSpec, fn)` | The call returns an immediate `Status`; when queued, it calls `fn` once with the host `Result`. | A host refusal arrives in the callback's `Result`. |
| Nim `backend.events().publish(NoticeSpec)` | The call returns after the host answers. A local core or host refusal raises `HostError` with its code and message. | It raises a `HostError` with one of the notice codes below. |

Host refusal codes are `not_permitted`, `bad_request`, `limit`, `closed`, `busy`, `timeout` and `canceled`. C and C++
use the matching `MNDW_E_NOT_PERMITTED`, `MNDW_E_BAD_REQUEST`, `MNDW_E_LIMIT`, `MNDW_E_CLOSED`, `MNDW_E_BUSY`,
`MNDW_E_TIMEOUT` and `MNDW_E_CANCELED` statuses. Before writing, C and C++ can return `MNDW_E_ARGUMENT` for invalid
input or duplicate languages, `MNDW_E_LIMIT` for a header over 16 KiB, `MNDW_E_STATE` before the core is ready,
`MNDW_E_CLOSED` after the core ends, or `MNDW_E_MEMORY` when allocation fails. Those statuses mean no call was queued.
In Nim, `limit` from a header over 16 KiB means the notice is too long; shorten its text or translations. Waiting only
helps when `limit` means the per-minute rate limit.

- `key` is 1 to 64 lowercase letters and digits, starts with a letter, and has single `.`, `_` or `-` between its parts:
  `backup.failed`.
- `level` is `"info"`, `"warning"` or `"error"`.
- `text` is 1 to 240 characters. It has no line break, no line or paragraph separator (U+2028, U+2029), no other control
  character and no character that changes the direction of text (U+202A to U+202E, U+2066 to U+2069). Lua input with
  invalid UTF-8 is replaced with U+FFFD. C and C++ return `MNDW_E_ARGUMENT` before writing; Nim raises `HostError` with
  code `bad_request`.
- `texts` maps unique language tags (`en`, `ru`, `pt-br`) to the same message, each up to 240 characters. C and C++ return
  `MNDW_E_ARGUMENT` for a duplicate language before writing; Nim raises `HostError` with code `bad_request`.
- The whole notice is at most 4 KiB. Another field is refused: mndw sets `plugin` and `label` itself.
- mndw takes 10 notices a minute from one plugin. The 11th gets `limit`.

mndw checks notice fields and limits. Its answer to a broken rule is `bad_request` with a short message naming the field
and rule.

**The code says whether the notice may be out.** `bad_request` and `limit` are mndw's answer: not published. `closed` and
`busy` mean that nothing was sent: there is no event socket for the plugin or it cannot be reached, the plugin is
stopping, the plugin has all its event connections open, or another notice was still on its way when this one ran out of
time (a call lasts at most 10 seconds). `timeout` means the notice was written but its answer was lost, either at the
10-second call limit or when the connection ended; mndw may have published it. `canceled` before the notice was written
means it was not sent; after it, mndw may have published it. The host never sends a notice twice by itself, so do not
read `timeout` as "not sent".

One notice at a time uses the connection to mndw; the others wait their turn and go on afterwards. Call it from any
task.

After an install or an enable, mndw starts the backend before its event socket exists, so a notice sent in the first
moments of the script may get `closed`; send it later. In an `on_shutdown` function a notice goes out for the reasons
`remove`, `disable`, `restart`, `upgrade` and `reconcile`. With the reason `stop` (mndw restarts, or the device
restarts) mndw has closed its event sockets before it stops the backends, so the call returns `closed` and nothing is
sent. Do not count on a notice at a stop of the device.

Under `mndw test-backend` the notices are kept: see
[Test with recorded scenarios](/guides/lua-backend#test-with-recorded-scenarios).

<!-- lua-example: notice -->
```lua
local mndw = require("mndw")

mndw.http("POST", "/test-notice", function()
  local sent, code, message = mndw.events.publish({
    key = "test",
    level = "info",
    text = "Test notice from the plugin",
    texts = {ru = "Проверочное сообщение от плагина"},
  })

  if not sent then
    return {status = 502, json = {error = code, message = message}}
  end

  return {json = {sent = true}}
end)
```

## RCI

RCI calls reach the routers of the plugin's persistent RCI session. They need `"rci": 1` in `hostServices` and the
capability `persistent-rci-session:read` in the manifest; a call that changes something on the router also needs
`persistent-rci-session:write`. The user must also turn on **Background device access** for the plugin. Without the
service, the capability or the user's grant, the calls fail with `not_permitted`. Under `mndw test-backend` they fail
with `unsupported`. Under `mndw dev` they go to the router named by `--addr`.

### `mndw.rci.targets()`

**Waits** for the list of routers the session reaches. Each entry is a table with `identity`, `name` and `mac`. Pass
`identity` as the `target` of a request.

### `mndw.rci.request(request)`

**Waits** for one RCI call. `request` is a table:

| Field | Value |
| --- | --- |
| `target` | a target's `identity`. Required. |
| `method` | `"GET"`, `"POST"` and so on. Required. |
| `path` | the RCI path, such as `"rci/show/version"`. Required. |
| `body` | a JSON string, or a table that is sent as JSON |
| `timeout` | seconds, at most 30; 30 when left out |

Returns a table with the router's answer: `status`, its HTTP status, and `body`, its JSON as a string. A status such as
404 is still an answer, not a failure.

It fails with:

| Code | When | What to do |
| --- | --- | --- |
| `target_unreachable` | the router did not answer | try again later |
| `not_found` | the router is not in the plugin's RCI session any more | read the targets again |
| `not_permitted` | the grant is missing, or the call needs the write grant | fix the manifest |
| `bad_request` | a field is missing, the body is not JSON, or the timeout is above 30 | fix the call |
| `timeout` | no answer within the timeout | try again later |
| `closed` | the connection to the session service ended | try again; the next call connects again |
| `unsupported` | the router's firmware does not support the session, or the plugin runs under the test host | |
| `canceled` | the task's scope ended | |
| `internal` | the session service answered with an error that has no code of its own; the message ends with its word, as in `RCI session answered: <word>` | log the message |

The host never sends a call twice. After `timeout`, `closed` or `canceled`, you do not know whether the router did
it: read the state again before you repeat a change.

<!-- lua-example: rci -->
```lua
local mndw = require("mndw")

mndw.http("GET", "/versions", function()
  local targets, code, message = mndw.rci.targets()

  if targets == nil then
    return {status = 502, json = {error = code, message = message}}
  end

  local versions = {}

  for _, target in ipairs(targets) do
    local response, failure, detail = mndw.rci.request({
      target = target.identity,
      method = "GET",
      path = "rci/show/version",
      timeout = 10,
    })

    if response == nil then
      if failure == "target_unreachable" then
        versions[target.name] = "offline, try again later"
      else
        mndw.log("rci " .. target.name .. ": " .. detail)
        versions[target.name] = failure
      end
    elseif response.status ~= 200 then
      versions[target.name] = "HTTP " .. response.status
    else
      local answer = mndw.json.decode(response.body)
      versions[target.name] = type(answer) == "table" and answer.release or "unknown"
    end
  end

  return {json = versions}
end)
```

## JSON

`mndw.json` turns Lua values into JSON text and back.

- `json.encode(value)` returns the JSON text. Object keys come out sorted. It raises an error for a function, a cycle,
  NaN or infinity, and a table that mixes list and named keys.
- `json.decode(text)` returns the value, or `nil, message` for text that is not one JSON value.
- `json.null` stands for JSON `null`. Lua's `nil` cannot be a table value, so a decoded `null` is `json.null`, and you
  put `json.null` in a table to send `null`.
- `json.array(table)` marks a table as a list and returns it. An empty table is sent as `{}` unless it is marked;
  marked, it is sent as `[]`. Lists that `decode` returns are marked already.

<!-- lua-example: json -->
```lua
local mndw = require("mndw")
local json = mndw.json

mndw.http("GET", "/json", function()
  local value = json.decode('{"host":null,"hops":[]}')
  -- value.host == json.null, and value.hops is an empty list

  value.checked = true

  return {body = json.encode(value)} -- {"checked":true,"hops":[],"host":null}
end)
```

## The plugin and its log

| Name | Value |
| --- | --- |
| `mndw.args` | a list of the strings in the manifest's `backend.args` |
| `mndw.plugin.id` | the plugin's name |
| `mndw.plugin.dir` | the folder the plugin is installed in |
| `mndw.plugin.data_dir` | the folder of its storage |
| `mndw.plugin.runtime_dir` | a folder for files that need not survive a restart |
| `mndw.rss_kb()` | the host's memory use in KiB, or `nil` where the system does not say |
| `mndw.random_bytes(count)` | `count` random bytes as a string, 0 to 1,048,576; `nil, "internal", message` if the system has none |

`mndw.log(text)` writes `text` as one line to the plugin's log. `print(...)` does the same with its arguments joined
by tabs. The host holds up to 64 lines that are not written yet. A line that finds them full is dropped and counted.
[Backend logs](/guides/backend-logs) says where the lines go and where to see the count.

<!-- lua-example: info -->
```lua
local mndw = require("mndw")

mndw.log("starting " .. mndw.plugin.id .. " with " .. #mndw.args .. " arguments")

mndw.http("GET", "/info", function()
  return {json = {
    id = mndw.plugin.id,
    args = mndw.json.array(mndw.args),
    uptimeSeconds = mndw.now(),
    memoryKb = mndw.rss_kb() or mndw.json.null,
  }}
end)
```

## Shutdown and diagnostics

### `mndw.on_shutdown(fn)`

Registers a function to run when the plugin stops. Call it while the script loads; each registered function runs as
its own task in the plugin's scope. The function receives one string argument, `reason`.

`reason` is one of `remove`, `disable`, `restart`, `upgrade`, `stop` or `reconcile`. These mean plugin deletion,
operator disable, explicit restart, update, daemon stop or platform maintenance, and host-side correction after a
configuration, approval, or activation-gate change. A later disable or removal may supersede a restart before another
start. Missing or unknown values are treated as `stop`.

Replacing a plugin version in Settings → Plugins sends `upgrade`; `remove` is sent only when the plugin is deleted.
The host gives the hook up to 20 seconds for `remove` and 5 seconds for other reasons. If the person keeps plugin data
during deletion, the reason is `disable`; leave device settings in place.
Raise an error to report a failed Lua cleanup. The host logs it and the delete answer reports `failed`; returning
`false` is a normal return and reports `done`.

When the plugin stops, the host first answers the HTTP requests in progress with 503 and ends their tasks, and asks
each browser socket to close with 1012. Then the hooks run. Storage, RCI and timers still work there, and so do
programs that are already running. A new `process.start` or `process.capture` fails with `closed`. The hooks may
start before a WebSocket handler's `ws:receive()` returns `nil`. The host waits at most 5 seconds for all
hooks normally and 20 seconds for `remove`, then cancels the timers and stops every program.

### `mndw.on_diagnostics(fn)`

Registers a function that returns a table of numbers and short strings about the plugin's state. Call it while the
script loads. The host calls it when someone reads the plugin's diagnostics, and puts the fields of all such
functions together. `fn` runs outside any task and must not wait. Above 64 KiB of JSON, the host shows
`{"error":"diagnostics too large"}` instead.

<!-- lua-example: counters -->
```lua
local mndw = require("mndw")
local json = mndw.json

local counters = {requests = 0}

-- The top level cannot wait, so a task reads the saved counters.
mndw.spawn(function()
  local text = mndw.storage.read("counters.json")
  local saved = text and json.decode(text)

  if type(saved) == "table" and type(saved.requests) == "number" then
    counters.requests = counters.requests + saved.requests
  end
end)

mndw.http("GET", "/count", function()
  counters.requests = counters.requests + 1

  return {json = counters}
end)

mndw.on_diagnostics(function()
  return {requests = counters.requests}
end)

mndw.on_shutdown(function()
  local saved, code = mndw.storage.write("counters.json", json.encode(counters))

  if saved == nil then
    mndw.log("save counters: " .. code)
  end
end)
```

## `mndw.net`

`require("mndw.net")` gives two checks. Both return `false` for a value that is not a string.

- `net.is_ip(text)` is `true` for an IPv4 or IPv6 address.
- `net.valid_host(text)` is `true` for a host name: labels of letters, digits and `-`, joined by dots, 1 to 253
  characters, each label 1 to 63 characters and not starting or ending with `-`. An address such as `192.168.1.1`
  passes too.

<!-- lua-example: net -->
```lua
local mndw = require("mndw")
local net = require("mndw.net")

mndw.http("GET", "/check", function(request)
  local host = request.query.host and request.query.host[1] or ""

  return {json = {address = net.is_ip(host), name = net.valid_host(host)}}
end)
```

## Error codes

These are all the codes a call can return. They are the same for Lua and native backends.

| Code | Meaning | Returned by |
| --- | --- | --- |
| `bad_request` | A value in the call is not valid. | storage calls (a bad name), `mndw.events.subscribe` (no topics, a bad topic, an unknown option), `rci.request`, `process.start` and `process.capture` (a relative path that does not start with `./`), `process.capture` with `stdout` or `max_line_bytes`; `mndw.events.publish` (a notice that breaks a rule) |
| `unsupported` | The host or the router cannot do this. | storage, RCI and process calls when `hostServices` asks for a newer version than the host serves (only under the test host: on a router such a plugin does not start); RCI calls under the test host or on firmware without the session; `proc:signal` with a name other than `term` or `kill` |
| `not_permitted` | The manifest does not allow it, or telemetry is switched off. | storage, RCI and process calls when their service is not in `hostServices`; history writes and reads when telemetry is off or the manifest declares no history series; `mndw.events.subscribe` when no topic is granted; `process.start` and `process.capture` for a program that `exec:` does not grant; RCI calls without the grant |
| `not_found` | It does not exist. | `storage.read`; `process.start` and `process.capture` for a missing program; `rci.request` when the router is not in the plugin's RCI session any more; `proc:wait` for a process the host no longer knows |
| `permission` | The system refused access. | storage calls; `process.start` and `process.capture` for a program that is not executable |
| `limit` | A request or stored result exceeds a fixed cap. | `storage.read` and `storage.write` (1 MiB, or the disk is full); history writes (more than 1,024 samples), reads (answer above 262,144 bytes) and a full store; `mndw.events.subscribe` (a second subscription); `process.start` and `process.capture` (16 programs, 128 descriptors); `mndw.after` and `mndw.every` (64 active timers); `ws:send` (Lua: a message above 4,194,240 bytes; C++: above 4 MiB); `mndw.events.publish` (the 11th notice in a minute) |
| `output_limit` | A program wrote more than its limit. | `process.capture` |
| `timeout` | It took too long. | `process.capture`; RCI calls; `mndw.events.publish` (the notice was written and no answer came: it may be published) |
| `canceled` | The task's scope ended. | every call that waits; `mndw.after`, `mndw.every` and `mndw.sleep` in a scope that is ending |
| `closed` | The connection or the plugin is ending. | `mndw.events.subscribe` when the plugin stops or mndwd has no event socket for it, and `sub:next()` when the stream has ended; `process.start` and `process.capture` while the scope or the plugin ends; RCI calls when the connection to the session service ended; `mndw.sleep` and `event:wait` while the plugin stops; `mndw.events.publish` (nothing was sent: no event socket, or mndw is stopping) |
| `busy` | Try again later; a shared resource is unavailable or a rate limit was reached. | history calls above 10 requests per second, event writes above 60 per minute per series, or an unavailable history socket; `ws:receive`, `proc:wait` and `sub:next` when another task waits on the same socket, process or subscription; `mndw.events.publish` when another notice is still on its way or the plugin has all its event connections open (nothing was sent; the notice rate limit is `limit`) |
| `target_unreachable` | The router did not answer. Try again later. | `rci.request` |
| `internal` | Something failed in the host. The message says what. | any call that reaches the host; `rci.request` when the session service answered with an error word that has no code of its own |

The WebSocket close codes are numbers, not error codes: `ws:receive` returns them after `nil`.

## Events in C, C++ and Nim

Native backends need `"events": 1` in `hostServices` and an `events:` capability. Add `"storage": 1` to
`hostServices` when saving the cursor. This needs mndw 0.9; an older mndw does not start the plugin. The approved
topics are top-level roots. `after` is the id of the last event handled; save it in storage and pass it to the next
subscription after a plugin restart. C++, Nim, and Lua request one event at a time. The low-level C call keeps a
`window` argument; use `1` for the same behavior.

| Backend | Subscribe and read |
| --- | --- |
| C | `mndw_core_events_subscribe` starts a stream. Read `MNDW_DATA_EVENT` or `MNDW_DATA_RESYNC` from `MNDW_STREAM_EVENTS`; call `mndw_core_stream_consumed` after taking each item. Use `mndw_core_events_unsubscribe` to stop. |
| C++ | `Plugin::events_subscribe` takes `EventsSpec` with `topics` and optional `after`. The result gives `EventsSubscription`, including granted `topics` and optional `dropped`. Call `next` once per item. |
| Nim | `backend.events().subscribe(topics, after = some(id))` returns an `EventsSubscription`. `next` returns an `Option[EventsItem]`; `none` means the supplied timeout elapsed. |

`resync` is not a failure. `started` means the subscription begins with new events only. `cursor_expired` means some
events may be missing; read the device state again, then continue with the retained events. `closed` means the host or
the plugin ended the subscription and freed its slot. `canceled` means the plugin stopped or the host connection ended;
Lua and Nim also report it when the subscription's task scope ends. One reader may wait at a time; a second returns
`busy`. A slow reader returns no credit, so the host does not read ahead. Examples are in the
[C and C++ guide](/guides/cpp-backend#events-in-c) and the [Nim guide](/guides/nim-backend#events).
