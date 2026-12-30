# Host protocol v1

The native guest inherits a Unix stream socket at file descriptor 3 (`MNDW_HOST_FD=3`, `MNDW_HOST_PROTOCOL=1`).
The host also sets `MNDW_PLUGIN_ID`, `MNDW_PLUGIN_DIR`, `MNDW_PLUGIN_DATA_DIR`, and `MNDW_PLUGIN_RUNTIME_DIR` when
nonempty. Frame grammar, frame limits, and fixture encoding are in [README.md](README.md).

## Handshake and messages

The host sends `hello` first. The guest sends `ready` after loading its handlers; it is the guest's first frame, and
any other frame before it ends the connection. Routes start serving only after a valid `ready`. Each side assigns
positive call IDs to its own calls, so the two directions have separate ID spaces. The host assigns stream IDs (`sid`).
WebSocket and process streams share one `sid` space; a refused `ws.open` still uses its `sid`.
Unknown header fields are ignored. An unknown message type ends the connection; an unknown operation returns `err` with
`unsupported`.

| `t` | Sender | Header and payload | When |
| --- | --- | --- | --- |
| `hello` | host | `proto` (number), `plugin` (`id`, `dir`, `dataDir`; strings), `args` (array of strings), `limits` (`frame`, `calls`; numbers), `services` (`core`, `events`, `history`, `process`, `rci`, `storage`; version numbers), `capabilities` (array of strings); no payload | First frame. `proto` is 1. `plugin.dataDir` is always present and is `""` when the plugin has no data dir; the runtime dir is only in `MNDW_PLUGIN_RUNTIME_DIR`. `args` are the guest's command-line arguments without the program name (`argv[1]` on). |
| `ready` | guest | `proto`; no payload | Reports readiness. |
| `call` | both | `id`, `op`, operation fields, optional raw payload | Request; receiver answers with `ok` or `err`. |
| `ok` | both | `id`, operation result fields, optional raw payload | Successful call answer. |
| `err` | both | `id`, `code`, `message`; capture errors may include a stderr tail in payload | Failed call answer. |
| `data` | both | `sid`; WebSocket messages also have `kind` (`text` or `binary`); payload is one whole message | WebSocket message, process output, or an events stream item. Host-to-guest process and events data have no `kind`. |
| `credit` | guest to host | `sid`, positive `bytes`; no payload | Returns cost of host-to-guest messages the guest has taken. |
| `close` | both | Direction-specific; see [close codes and stream endings](#close-codes-and-stream-endings) | Ends a WebSocket, process, or events stream. |
| `cancel` | both | `id`; no payload | Requests cancellation of a call. |
| `shutdown` | host | `deadlineMs`, `reason`; no payload | Host is stopping the plugin; guest should save state and exit. |
| `timer` | host | `timerId`, `atMs`; no payload | A timer the guest set fires ([timers](#timers)). |

The message types are the eleven in this table, fixed by `proto`. A new type needs a new `proto`; neither side
announces the types it sends. `ready` has only `proto`: the routes a guest serves and their limits are the plugin
manifest's (`maxBodyBytes` on an HTTP route, `maxMessageBytes` on a WebSocket route; [limits](#limits-and-lifetime)),
which the host reads itself, so a guest has nothing to report. Other fields in `ready`, such as the `types` and
`routes` of an earlier draft, fall under the rule above for unknown header fields: they are ignored and change
nothing.

`ping` is a host `call` with `op: "ping"`, not a message type. It has no fields or payload; the guest normally answers
with `ok` and the same ID. No log message; guest stdout and stderr go to the plugin log.

### Guest errors that end the connection

| Received frame or condition | Result |
| --- | --- |
| Unknown message type; a first frame other than `ready`; guest sends `hello`, `ready`, or `shutdown` after readiness | Connection ends. |
| `call`, `ok`, `err`, or `cancel` has ID 0 | Connection ends. |
| `ok` or `err` answers an unknown ID, except one answer to one of the last 256 ping or canceled call IDs (each removed after one answer); a second such answer, a late answer to an older canceled call, or duplicate ID among in-flight service or capture calls | Connection ends. |
| `data`, `close`, or `credit` names a never-issued `sid`; guest `data` or `close` names an active process or events stream; `data` arrives before WebSocket acceptance | Connection ends. |
| Invalid `data.kind`, guest close code or reason, zero credit, or credit above the outstanding bytes | Connection ends. |

Frames for a stream that has already ended are dropped without error. A guest does the same: its own `close` and the
host's `data` or `close` for that `sid` can cross. A guest owes no `credit` for a frame it drops after the stream has
ended. If it drops an unusable item from a live events stream, it returns credit for that item at once.

### Host frames that end the connection

A guest must end the connection for these host frames, the ones it cannot go on from:

| Received frame | Result |
| --- | --- |
| Bad framing: a length out of range, no separator, a header over 16 KiB | Connection ends. |
| A header that is not a UTF-8 JSON object with a nonempty string `t` | Connection ends. |
| A first frame other than `hello`, or a `hello` with another `proto` | Connection ends. |
| Unknown message type | Connection ends. |

A guest should drop every other host frame it cannot use, and it may end the connection for one instead: an ID 0, a
frame without a field it needs, a host call whose ID is still pending, an answer with no pending guest call, `data` or
`close` for a `sid` it does not hold, `ready`, `credit`, a second `hello`. It drops a `timer` for no active timer or
one whose `timer.cancel` awaits its answer, and it ignores a `cancel` for an ID it does not know, as the host ignores
an unknown guest `cancel`.

## Calls and results

### Host calls

| `op` | Request | Successful answer | Error behavior |
| --- | --- | --- | --- |
| `http.request` | `route`, `method`, raw `query`, `headers`; request body in payload | `status`, `headers`; response body in payload | Guest `err` becomes HTTP 500, except `busy` becomes 503. |
| `ws.open` | `sid`, `route`, raw `query`, `headers`, `protocol`; no payload | `ok` accepts; optional `window` sets host-to-guest window | A guest `err` refuses: the host ignores its `code`; `status` must be 400, 401, 403, 404, 409, 429 or 503, and a missing or other status becomes 503; `message` (at most 512 bytes, made valid UTF-8; empty becomes `websocket refused`) is the `error` field of the JSON refusal body. |
| `diagnostics` | No fields or payload | JSON in payload, at most 64 KiB | An error, invalid or empty JSON, or 2-second timeout yields `{}`. |
| `ping` | No fields or payload | Empty `ok` with same ID | Sent while host awaits a call result or guest activity on a stream. |

For HTTP and WebSocket calls, `route` is the route's `id` in the manifest. `query` is the raw query string without `?`.
Headers are objects of names to arrays of values. In a call to the guest the host writes every header name in lowercase
(`content-type`), repeated names form one array, and the values are unchanged; a guest's answer may use any case.
An `http.request` carries the browser's request headers as the host's server saw them, `content-length` included. A
`ws.open` carries them without the handshake headers, which are the host's business: `connection`, `upgrade`,
`sec-websocket-key`, `sec-websocket-version`, `sec-websocket-extensions` and `sec-websocket-protocol` (the last is
the `protocol` field).
HTTP request and response bodies use raw payload bytes. A missing HTTP response status or one outside 100–999
becomes 200. A request body above the route's `maxBodyBytes` is refused with 413 before the guest sees it. An HTTP
answer over 1 MiB or one that does not fit the host budget becomes 503. If the client goes away or its 30-second
request timeout ends, the host returns 504 when possible and sends `cancel`.

For `ws.open`, `protocol` is the raw browser `Sec-WebSocket-Protocol` header: a comma-separated offer list, or `""` if
absent. The host accepts the first offered value; the guest cannot choose it, and `ok.protocol` is ignored. A `window`
of zero or above 4 MiB is refused with 503. If the browser leaves or the 5-second accept timeout ends before the answer,
the guest receives `cancel` for the call and `close` for its `sid`; the close carries the browser's code when available,
otherwise 1006. If acceptance fails after `ok`, the guest also receives `close` 1006. Sending `data` before the host
accepts that stream is a protocol error. The guest may send `data` as soon as it has sent its `ok`; the host takes a
valid `ok` as acceptance. When the host refuses an `ok`'s `window`, the browser gets 503 and the guest gets `close`
1006; the guest's later `data` and `close` for that `sid` are dropped.

A GET to `/_mndw/diagnostics` sends one `diagnostics` call; its JSON becomes the response's `plugin` field. The guest
answers with `ok` and JSON payload (up to 64 KiB). Empty `ok`, `err`, invalid JSON, or no answer within 2 seconds
produces `{}`. This call uses one of 16 host call slots and counts toward liveness.

### Guest calls

The host's `err` header is `{id, code, message}`. Error codes are `bad_request`, `unsupported`, `not_permitted`,
`not_found`, `permission`, `limit`, `output_limit`, `timeout`, `canceled`, `closed`, `busy`, `target_unreachable`, and
`internal`. Operations use the applicable subset.

| `op` | Request fields and payload | Successful answer | Common operation errors |
| --- | --- | --- | --- |
| `events.subscribe` | `topics` (nonempty string array), optional `after` (event ID) and `window`; no payload | `sid`, effective `topics`, and optional `dropped`; events and resync notices follow on that stream | `bad_request`, `not_permitted`, `unsupported`, `limit`, `closed`, `internal` |
| `events.unsubscribe` | `sid`; no payload | Empty; the host sends `close` with reason `unsubscribed` after the `ok` | `bad_request`, `not_permitted`, `unsupported`, `not_found` |
| `events.publish` | `key`, `level`, `text`, optional `texts` (an object of strings); no payload | Empty | `bad_request`, `limit`, `closed`, `busy`, `timeout`, `canceled`, `not_permitted` |
| `storage.get` | `name`; no payload | Document bytes in payload | `bad_request`, `not_permitted`, `unsupported`, `not_found`, `permission`, `limit`, `busy`, `internal` |
| `storage.put` | `name`; document bytes in payload | Empty | `bad_request`, `not_permitted`, `unsupported`, `permission`, `limit`, `busy`, `internal` |
| `storage.remove` | `name`; no payload | Empty; missing document succeeds | `bad_request`, `not_permitted`, `unsupported`, `permission`, `limit`, `busy`, `internal` |
| `storage.list` | No fields or payload | Sorted JSON array of names in payload | `not_permitted`, `unsupported`, `permission`, `limit`, `busy`, `internal` |
| `rci.targets` | No fields or payload | JSON array of `{identity, name, mac}` objects in payload | `not_permitted`, `not_found`, `closed`, `timeout`, `canceled`, `unsupported`, `busy`, `internal` |
| `rci.request` | `target`, `method`, `path`, optional `timeoutMs`; optional JSON body in payload | `status`; response body in payload | `bad_request`, `target_unreachable`, `not_found`, `not_permitted`, `closed`, `timeout`, `canceled`, `unsupported`, `busy`, `internal` |
| `history.samples` | `series`; JSON sample array in payload (`[{key?,values}]`) | Empty | `bad_request`, `not_permitted`, `not_found`, `limit`, `timeout`, `canceled`, `unsupported`, `busy`, `internal` |
| `history.event` | `series`; JSON event object in payload (`{type,agoMs?,key?,value?}`) | Empty | `bad_request`, `not_permitted`, `not_found`, `limit`, `timeout`, `canceled`, `unsupported`, `busy`, `internal` |
| `history.query` | `series`; UTF-8 URL-encoded query string in payload, using the history socket's `from`, `to`, `step`, `keys` and `fields` parameters | The socket's JSON query result in payload | `bad_request`, `not_permitted`, `not_found`, `limit`, `timeout`, `canceled`, `unsupported`, `busy`, `internal` |
| `history.events` | `series`; UTF-8 URL-encoded query string in payload, using the history socket's `from`, `to`, `types`, `keys` and `limit` parameters | The socket's JSON event result in payload | `bad_request`, `not_permitted`, `not_found`, `limit`, `timeout`, `canceled`, `unsupported`, `busy`, `internal` |
| `history.status` | No fields or payload | The socket's JSON status in payload | `not_permitted`, `not_found`, `limit`, `timeout`, `canceled`, `unsupported`, `busy`, `internal` |
| `process.start` | `path`, `args`, `stdout`, `scope`; optional `env` string array, `timeoutMs`, `maxLineBytes`, `window`; no payload | `sid`, `pid`; output follows on a stream | `bad_request`, `closed`, `not_permitted`, `unsupported`, `not_found`, `permission`, `limit`, `internal` |
| `process.stop` | `sid`, optional `graceMs`; no payload | Empty | `bad_request`, `not_permitted`, `unsupported`, `not_found` |
| `process.signal` | `sid`, `name` (`TERM` or `KILL`, optional `SIG` prefix); no payload | Empty | `bad_request`, `not_permitted`, `unsupported`, `not_found` |
| `process.capture` | `path`, `args`, `scope`; optional `env` string array, `timeoutMs`, `maxStdoutBytes`, `maxStderrBytes`; no payload | `exitCode`, `signal`, `stdoutBytes`; payload is stdout then stderr | `bad_request`, `closed`, `not_permitted`, `unsupported`, `not_found`, `permission`, `limit`, `output_limit`, `timeout`, `canceled`, `busy`, `internal` |
| `timer.set` | `timerId`, `afterMs`, `everyMs`; no payload | Empty `ok`; later `timer` frames report each firing | `bad_request`, `limit`, `closed` |
| `timer.cancel` | `timerId`; no payload | `cancelled` boolean | `bad_request` |

**Optional fields on the wire.** A guest writes the fields below only when they carry a value, so every guest
produces the same bytes for the same call (the fixtures compare bytes):

- `timer.set` always has `timerId`, `afterMs` and `everyMs`, even when 0.
- `process.start` always has `path`, `args`, `scope` and `stdout`; `env` only when not empty; `timeoutMs`,
  `maxLineBytes` and `window` only when not zero.
- `process.capture` always has `path`, `args` and `scope`; `env` only when not empty; `timeoutMs`, `maxStdoutBytes`
  and `maxStderrBytes` only when not zero.
- `process.stop` has `graceMs` only when the guest sets one: absent means the host default (2 seconds), and a
  present value must be 0 or more.
- `rci.request` has `timeoutMs` only when it is not zero.
- The `ok` of a `ws.open` has `window` only when it is not zero.
- An HTTP answer without headers has no `headers` field. Repeated header names go into one array, in the order the
  guest added them. Header values are always arrays of strings. A wrong field type in an answer (a string header
  value, a non-integer `status`) ends the connection.

The host accepts a missing field wherever the table says optional.

A guest branches on the `code` of an `err` the host sends; the host's `message` is for people and may change.

A process start takes no call slot or payload budget; it does not return `busy`. Capture uses both and can return
`busy`. A process start or capture after host shutdown begins can return `closed`. A process close has `reason` `exit`,
`timeout`, or `canceled`, and `dropped`; `exitCode` is present for `exit`, and `signal` is present when nonzero. Both
may be present: when a signal ended the process, `exitCode` is -1 and `signal` names the signal. `exitCode` is also -1
when the exit status is unknown. The close's payload is the last 4 KiB of stderr.

Storage `name` is a plain file name, at most 128 bytes, matching `[A-Za-z0-9][A-Za-z0-9._+-]*`; it is never a path.
Process `env` is an array of `NAME=value` strings. Process paths for start and capture are restricted by the plugin's
`exec:` capability. Storage documents are whole payloads. `rci.request` bodies must be JSON or empty; its `timeoutMs` is
at most 30,000, and zero uses the 30-second default. `process.start` defaults to `stdout: "lines"`; `"bytes"` sends raw
chunks and `"discard"` sends no output data. `process.stop` defaults to a 2-second TERM grace before KILL.
`process.capture` defaults to a 30-second timeout, 64 KiB stdout, and 4 KiB stderr.

For a checked service, a missing `hostServices` declaration returns `not_permitted`; a service the host does not serve,
or a declared version above the served version, returns `unsupported`.

History calls use the plugin id bound to the host and go through the same per-plugin history socket API as the Lua
host. That API owns request validation, rate limits, store limits, and error mapping. `history.query` and
`history.events` pass the socket's URL-encoded query parameters in the call payload; `from` and `to` are Unix
milliseconds. `history.events` accepts optional `keys` and a `limit` from 1 to 1,000; its answer is an object containing
an `events` array with `timeMs`, `type`, `key`, and `value` for each record. The plugin host maps `TOO_MANY_REQUESTS`
to `busy`, so `limit` means reduce the request or answer and `busy`
means retry later. It accepts at most 10 history calls per second and 60 events per minute per event series; each
sample batch holds at most 1,024 samples. Socket calls time out after 30 seconds. Every JSON history answer is limited
to 262,144 bytes; a larger answer returns `limit` with guidance to use a coarser step, fewer keys or fields, or a
shorter range. The socket's 200,000-value query ceiling still applies, but one guest answer must also fit this smaller
byte bound below the 1 MiB frame payload ceiling. This leaves room for Go and Lua JSON decoding on small devices;
history answers are not streamed.

The JSON shapes and fixtures for history answers are in `contracts/history/fixtures/*.json`. Gauge values and summary
fields may be JSON `null` when a sample has no value; clients must preserve that distinction from numeric zero.

The `message` of an `err` a guest sends is part of the contract, as the `code` is. Apart from the two texts below,
the `code` and `message` of a guest `err` are free; the host reads only the `busy` code. A guest that answers a canceled
call with an error uses `canceled` and `request canceled`; a host operation it does not know with `unsupported` and
`unsupported operation` (`diagnostics` included, when the guest has none). The host's `limit` answer to an oversized
guest call has its own text (today `call payload exceeds 1048576 bytes`); like every host `message`, it is for people,
and a guest reads only the `code`.

Cancellation is a request; a receiver may still finish. When the host cancels a call, the guest need not answer it; if
it does, it answers once, with its result or `canceled` / `request canceled`. The host frees that call's slot when it
sends the `cancel`, and it drops one late answer. To keep that bounded, the host remembers only the last 256 canceled
call IDs (and ping IDs); a late answer to an older canceled call is an unknown ID and ends the connection. A guest-sent
`cancel` applies only to asynchronous service and capture calls; an unknown ID is ignored. The host answers every guest
call once, also after the guest's `cancel` (with its result or `canceled`), so a guest call stays pending until that
answer.

### Timers

Every timer a native guest sets is a host timer, on the device as under the test host, whose clock is fake and moves
only when a test steps it. Timer calls are always served; they need no `hostServices` declaration.

A guest chooses a positive `timerId` and cannot reuse it while active (`bad_request`). `afterMs` is the first delay; 0
means now. `everyMs` of 0 makes a one-shot timer; a positive value repeats and must be at least 100 (`bad_request`
below that). A guest has at most 64 active timers; a `timer.set` above that answers `limit`. A one-shot timer is
active until it fires, a repeating one until the guest cancels it or the host stops.

Each firing is one `timer` frame with the `timerId` and `atMs`, the host's wall-clock Unix time of the firing in
milliseconds. Firings go on the control lane ahead of queued stream data and take no credit, budget or call slot. A
repeating timer has at most one firing queued: while its last firing is still queued in the host, not yet taken for
writing, its next firings are dropped, neither queued nor counted, and the next firing written carries its own `atMs`. A
guest that stops reading can thus have, per timer, the firings its socket buffer already holds, one being written and
one queued. A one-shot ID is free after it fires. Canceling an unknown ID or a fired one-shot answers `cancelled:
false`; `cancelled` is the wire spelling. Once a guest has the `ok` of a `timer.cancel`, no firing of that timer
follows; a firing that arrives between the guest's `timer.cancel` and its `ok` is for the canceled timer, and the guest
drops it. The `ok` of a `timer.set` is queued before any firing of the timer can be queued, so no `timer` frame of
its `timerId` comes before that `ok`.

## Services

The host advertises `core: 1`, `events: 1`, `history: 1`, `process: 1`, `rci: 1`, and `storage: 1` in `hello.services`
([host-services.json](host-services.json)). A guest manifest's `hostServices` lists the service versions the plugin
needs. `core: 1` is implied if omitted. The `core` service includes routes, timers, diagnostics, and base calls
`http.request`, `ws.open`, and `ping`.

Every `events.*`, `process.*`, `storage.*`, `rci.*`, and `history.*` call is checked against the guest manifest's
`hostServices`. A missing declaration returns `not_permitted`; an unknown service or a declared version above the
host's served version returns `unsupported`. Process paths for start and capture are separately restricted by `exec:`.

`events: 1` is available in mndw 0.9. A plugin needs `hostServices.events: 1` for every `events.*` call. To subscribe it
also needs an `events:` capability grant; without one, `events.subscribe` returns `not_permitted`. `events.publish`
needs no grant. `events.subscribe`, `events.unsubscribe` and `events.publish` are the guest operations of this protocol
version. A plugin may have one active events subscription; a second subscribe returns `limit`.

### Notices

`events.publish` sends one human-readable notice, which mndwd adds to its events as `plugin.notice` with the plugin's
ID and label. The call carries the four fields of a notice and nothing else: the host copies `key`, `level`, `text` and
`texts` into the daemon's `publish` message and drops every other header field, so a guest cannot name the plugin or
the label. The host does not check the values. The rules (the key, the three levels, the 240-character texts, the 4 KiB
limit, ten notices a minute per plugin) are the daemon's, written in the
[event socket](../events/BACKEND_SOCKET.md#publish-a-notice-mndw-09), and the host passes the daemon's refusal on:
`bad_request` for `INVALID_MESSAGE`, with mndwd's short message naming the invalid notice field and rule; `limit` for
`LIMIT`. A notice that is not one JSON object, or is over the host's own bound of 32 KiB, is `bad_request` without a message to
the daemon; only a Lua notice can be that large. A guest sends the notice in the header of its `call` frame, and a
header over 16 KiB ends the connection instead of getting an answer, so the whole call must fit in the header and the
guest has to check that before it sends (a program's long error output as `text` is the usual way to break it). The
`ok` is empty and means that the daemon answered `published`.

A notice uses a short connection of its own to the event socket, one at a time. It does not depend on a subscription:
it goes out when the guest has no subscription, when it holds one that nothing reads, and when the stream waits for
credit. The call ends within ten seconds and when the guest cancels it or stops, with a `canceled` answer. The code
tells what may have happened to the notice:

- `closed` (no event socket path, no connection, or the daemon closing) and `busy` (the turn did not come in time, or
  the daemon refused the connection because the plugin has all its connections open): nothing was sent.
- `bad_request`, `limit`: the daemon answered and did not publish it.
- `timeout`: the notice was written and no answer came, or the connection ended first. The daemon may have published
  it.
- `canceled`: the guest canceled the call or stopped. If it came after the write, the daemon may have published it.

The event socket may not exist yet when the backend starts after an install or an enable, and mndwd closes the event
sockets before it stops the backends when it stops itself, so a notice sent in the first moments, or while mndwd
itself stops, gets `closed`. The host never sends a notice again by itself, so a guest that sends again after `timeout` or `canceled` may publish it
twice, and one that does not may lose it. The guest chooses. Version 1 of the service stays: nothing was released
before `events.publish`.

`topics` is a nonempty array of topic filters. A filter matches its exact topic and descendants at dot boundaries:
`wan` matches `wan` and `wan.connected`, but not `wanna.connected`. `*` matches every topic. The host intersects the
request with the plugin's `events:` grants. The `ok` returns the effective `topics`; `dropped` is present only when a
requested filter has no overlap with the grant. For example, requesting `*` with grant `events:wan` returns
`topics: ["wan"]` and omits `dropped`. A request with no granted topics returns `not_permitted`. Unknown topic names
under a granted root and unknown event object fields pass through unchanged.

Each event object has `id` (string cursor), `ts` (Unix milliseconds), `topic`, `source`, and `payload`. See the
[event contract](../events/events.schema.json) and [event socket](../events/BACKEND_SOCKET.md). `after` is an event
`id`; an omitted `after` or an empty string starts live-only delivery. The host first sends one
`{"type":"resync","reason":"started"}` item, then events published after that starting point. A retained `after`
starts immediately after that event and does not send `started`.

If the cursor is absent from the ring, the host sends `{"type":"resync","reason":"cursor_expired"}` and then every
matching event still retained in the ring, oldest first, followed by live events. `cursor_expired` can also occur in
the middle of a running stream, for example after mndwd restarts or while a slow guest falls behind the ring. Events
before that resync may have been lost; reread current state when it arrives. The retained ring follows the resync.
During reconnect, the host catches up from the last delivered event ID. A transient socket disconnect does not end the
guest stream, and `started` is sent only once. If the initial connection had no retained event to use as a cursor, the
host replays from the start on reconnect so events published while disconnected are not lost.

Every host-to-guest event item is one `data` frame whose payload is
`{"type":"event","event":<event object>}` or `{"type":"resync","reason":...}`. Events are charged to stream credit
but not to the plugin byte budget. The host reads an event only while the credit remainder is positive; it sends that
whole item even if its cost makes the remainder negative. It does not read another item until later credit makes the
remainder positive again. During ring replay, live events are held in a bounded buffer; if it fills, the socket
reconnects and replays from the latest delivered cursor.

The host queues the subscribe `ok` before starting the stream, so every stream `data` follows that `ok`. On
unsubscribe, it ends the source and frees the subscription before sending `ok`, then sends `close` with reason
`unsubscribed`. A `data` frame already queued can arrive after this `ok`; the `close` is last. After `close`, the guest
may subscribe again. A `close` with reason `closed` means the daemon permanently refused the granted socket
subscription; the host has freed the slot first. Transient disconnects never send `close`. At host shutdown, the guest
may receive `shutdown` without an events `close`.

If mndwd did not configure an event socket path when `events.subscribe` is called, the call returns `closed`. If a
path exists but the socket is not accepting connections, the call returns `ok`; the stream waits while the host
reconnects, and no `started` item is sent until the host connects. The guest can unsubscribe while it waits.

## Scopes

`scope` is `"plugin"`, `{"call": id}`, or `{"sid": sid}`. A call scope names the ID of a pending host `http.request`,
not `ws.open` or `diagnostics`. A stream scope names an existing WebSocket stream that is not closing. The Go host
checks its type and closing state, but not its acceptance state. Missing, unknown, or closing scopes return
`bad_request`.

A call scope ends when its HTTP request is answered, canceled by the client, times out, or ends through shutdown or
guest failure. A WebSocket scope ends when either side closes it, or at shutdown. Plugin scope ends when the host
stops. Ending a scope cancels its captures with `canceled`; a process started in it receives TERM and then KILL after
2 seconds, and its output is discarded. Its stream closes with `reason: "canceled"`. At shutdown the processes of an
ended WebSocket scope are not stopped early: they run, and their output still flows, until the host stops every
process at the end of shutdown.

## Streams

`ws.open` opens a WebSocket stream when answered with `ok`; its `sid` is in the call and optional `window` is in the
answer. `process.start` opens a process output stream and returns its `sid` and `pid`. `events.subscribe` opens one
events stream and returns its `sid` in `ok`.

Host-to-guest `data` carries a browser WebSocket message, process output, or an events envelope. WebSocket data has
`kind: "text"` or `"binary"`; process and event data are raw bytes. Guest-to-host `data` carries WebSocket messages
only. The host does not check
that guest `text` data is UTF-8; sending invalid text is the guest's fault. The route's `maxMessageBytes` applies to
browser-to-guest messages, not messages sent by the guest to the browser.

Each host-to-guest message costs `payload length + 64` bytes. The guest returns that amount in one `credit` per message
it takes. The host reads one source message while the window remainder is positive, then sends it whole; the remainder
can go below zero by one message. It does not read another source message until the remainder is positive again. A
stream can therefore use its window plus one message. Browser WebSocket
messages and process lines stay charged to the plugin budget until credited. Bytes-mode process output is windowed but
not charged. Events are also not charged to the plugin budget. There is no reverse credit flow for guest-to-browser
WebSocket data; that direction uses the plugin budget and per-connection queue limits below.

Process line payloads omit the ending LF or CRLF. An unterminated final line is delivered at EOF. Lines above
`maxLineBytes` or that do not fit the budget are dropped and counted in `close.dropped`. Bytes-mode chunks are at most
32 KiB. `discard` mode still ends with `close`. After process exit, `close` follows all output; after timeout or
cancellation it is sent at once and queued output is dropped.

The writer sends control frames before queued stream frames and serializes whole frames. Each stream has at most one
`data` frame queued and waits for it to be written before queuing the next, so the shared FIFO data lane serves streams
in turn. A control frame may pass queued data but cannot interrupt a frame being written.

The `ok` of a `process.start` comes before every `data` and `close` of its `sid`: the host queues the `ok` before
the stream can queue anything, so a process that prints or ends at once still gives the guest its `sid` first. The
`ok` of `events.subscribe` also comes before all stream `data`. After `events.unsubscribe`, already queued event data
may follow the unsubscribe `ok`, then `close` is last.

### Close codes and stream endings

| Direction / code | Meaning |
| --- | --- |
| Host to guest, WebSocket | `close` has only `sid` and `code`, never `reason`. It carries the browser's close code or a host code below. The guest sends nothing back. |
| Host to guest, 1006 | No close code was available, acceptance failed after `ok`, or the host refused `ok.window`. |
| Host to guest, 1009 | Browser message exceeded the route limit. |
| Host to guest, 1012 | Never a host code: at shutdown the browser gets 1012 and the guest gets `shutdown`, not a `close` ([limits and lifetime](#limits-and-lifetime)). |
| Host to guest, 1013 | Budget or queue limit was exceeded; only that WebSocket closes. |
| Host to guest, events | `close` has `sid` and `reason`: `unsubscribed` after an unsubscribe `ok`, or `closed` after the host permanently gives up. The slot is free before either close. Shutdown may end the stream without a `close`. |
| Guest to host, WebSocket | `close` has `sid`, `code`, and optional UTF-8 `reason` (at most 123 bytes). The host sends no protocol `close` back. |
| Guest to host, process | Guest must not send `data` or `close` for a process `sid`; those frames are protocol errors. |

The guest may send WebSocket close codes 1000, 1001, 1003, 1007, 1008, 1009, 1011, 1012, 1013, or 4000–4999.
Host-to-guest process `close` has `sid`, `reason`, `dropped`, optional `exitCode` and `signal`, with the stderr tail in
payload. `dropped` is always present. Host-to-guest events `close` has `sid` and `reason`, either `unsubscribed` or
`closed`, and no payload. Guest-to-host `close` for an events stream is invalid; use `events.unsubscribe`.

## Limits and lifetime

| Limit | Value |
| --- | --- |
| Frame payload ceiling (`hello.limits.frame`) | 4 MiB |
| Call, answer, and HTTP body | 1 MiB |
| HTTP route `maxBodyBytes` (manifest) | Default 1 MiB; 1 byte–1 MiB |
| WebSocket route `maxMessageBytes` (manifest) | Default 64 KiB; 1 byte–4,194,240 bytes (4 MiB minus 64-byte cost) |
| Stream window | Default 64 KiB; 1 byte–4 MiB |
| Process line output | Default 64 KiB; at most 1 MiB per line |
| Process bytes-mode chunk | At most 32 KiB |
| `storage.*` document | 1 MiB |
| Events replay ring | 1,024 events |
| Events held during ring replay | 1,024 events and 64 KiB |
| `process.capture` stdout plus stderr | At most 1 MiB; defaults are 64 KiB plus 4 KiB |
| Plugin budget | 4 MiB |
| Guest-to-browser WebSocket queue | Per connection: 256 KiB; each message charges its payload plus 64 bytes; accepted while the queue holds less than 256 KiB |
| Call slots | 16 host-to-guest pending calls; 16 asynchronous guest-to-host service/capture calls. `ping` uses no slot. Timer calls and process start, stop, and signal use no slot. |
| Active timers per guest | 64 |
| Repeating timer period (`everyMs`) | At least 100 ms |
| Diagnostics payload | 64 KiB |

The host sends no call or answer payload above 1 MiB, so a guest checks only the frame ceiling on what it reads.

| Event | Bound |
| --- | --- |
| Guest readiness after `hello` | 5 seconds |
| WebSocket accept/refuse after `ws.open` | 5 seconds |
| HTTP request | 30 seconds by default, also bounded by client cancellation |
| Diagnostics answer | 2 seconds |
| `rci.request` | 30 seconds by default; a smaller `timeoutMs` may be supplied |
| `process.capture` | 30 seconds by default |
| Host write | 10 seconds for each frame. A guest must keep reading while it writes; the host fails a guest that has not taken a whole host frame 10 seconds after the host began to write it. |
| Liveness | While a host call is pending, or after host writes `data` or `cancel`, send `ping` after 5 seconds without a guest frame; kill the guest after 10 more seconds without any frame. Any guest frame resets the timer; a ping answer need not be `ok`. |
| Shutdown | `shutdown.deadlineMs` is 5,000 ms by default and 20,000 ms for reason `remove`; it is an upper bound, and the host may kill the guest sooner. |

After taking host-to-guest `data`, the guest must send a frame (normally `credit`) within 15 seconds to avoid the
liveness timeout.

On shutdown, the host runs one sequence: it refuses new HTTP and WebSocket work, closes every open browser WebSocket
with 1012 (best effort), sends `cancel` for every pending `http.request` and `ws.open`, then sends `shutdown`. The
deadline is 20,000 ms only for reason `remove`; every other reason uses 5,000 ms. It waits for the guest to exit until
the advertised deadline, then kills it.

Shutdown ends every WebSocket stream; the guest gets no `close` for them, and the host sends none, so an SDK must not
wait for one. A process stream is not ended by shutdown: it ends with the host's `close`, or at end of file, and `stop`
and `signal` still reach it during shutdown. The host cancels those calls before it sends `shutdown`, so a late guest
answer to one of them is the one late answer the host drops after a cancel (see
[calls and results](#calls-and-results)) and never ends the connection while the guest saves state. A pending
`ws.open` that shutdown cancels gets no `close` either: its `sid` has ended, and frames the guest sends for it are
dropped.

`shutdown` is not the last frame and it does not wait for frames already on their way. After it the guest can still
receive `data` and `close` for a WebSocket `sid`: frames the host had queued, messages it read before the browser's
connection closed, and the `close` of a browser that left just before. The guest drops them, as it drops any frame
for a stream it has ended, and owes no `credit` for them. Process `data` and `close`, answers to the guest's calls,
`timer` and `cancel` still arrive and are handled as usual. The host sends no new `http.request` or `ws.open` after
`shutdown`.

`shutdown.reason` is a closed string set. Its value describes why the host is stopping this plugin:

| Value | Meaning |
| --- | --- |
| `remove` | The plugin is being deleted. |
| `disable` | The plugin is being disabled. |
| `restart` | An explicit restart was requested. A later disable or removal may supersede it before another start. |
| `upgrade` | The plugin is being replaced by another version of itself. The new version starts next; if it fails, the old version starts again. |
| `stop` | `mndwd` is stopping or preparing platform maintenance; it may keep running afterwards. |
| `reconcile` | The host is correcting runtime state after a configuration, approval, or activation-gate change. |

The field is additive: older guests ignore it as an unknown header field. A guest receiving a shutdown frame without
`reason`, or with an unknown reason value, must treat it as `stop`. This keeps new guests compatible with older hosts
and gives unknown values a safe fallback.

During shutdown, process starts and captures can return `closed`. The guest may still call storage and RCI and set
timers. `timer.set` answers `closed` only in two spans: after the host starts to stop and before it has queued the
`cancel`s of its shutdown sequence, and after the host has stopped. Between them it sets timers as usual. Save state,
then exit. End of file means the peer has gone; there is no separate connection-close message. After a `remove`
shutdown, exit status 0 reports that cleanup completed and a nonzero status reports cleanup failure. For other shutdown
reasons, the exit status does not matter. A guest that exits before `shutdown` has failed.

## Fixtures

| Case | Fixture |
| --- | --- |
| Handshake and shutdown | [handshake.json](fixtures/handshake.json), [shutdown-calls.json](fixtures/shutdown-calls.json) |
| HTTP request and answer | [http-call.json](fixtures/http-call.json) |
| WebSocket accept and route limits | [route-limits.json](fixtures/route-limits.json), [websocket-route-direction.json](fixtures/websocket-route-direction.json) |
| WebSocket frames, close, and returned credit | [websocket-credits.json](fixtures/websocket-credits.json), [credit-per-message.json](fixtures/credit-per-message.json) |
| Process output stream | [process-stream.json](fixtures/process-stream.json) |
| Process capture | [capture-outputs.json](fixtures/capture-outputs.json) |
| Storage and RCI calls | [storage-calls.json](fixtures/storage-calls.json), [rci-calls.json](fixtures/rci-calls.json) |
| History service calls | [history-calls.json](fixtures/history-calls.json) |
| Events stream, cursor replay, credit, unsubscribe, and refused subscription | [events-stream.json](fixtures/events-stream.json) |
| Notices: sent, with translations, refused, and over the limit (Go host only) | [events-publish.json](fixtures/events-publish.json) |
| Cancellation, budget refusal, and liveness | [cancel-call.json](fixtures/cancel-call.json), [busy-payload.json](fixtures/busy-payload.json), [ping.json](fixtures/ping.json) |
| Guest `err` texts for an unknown operation, and the host's answer to an unknown guest operation | [diagnostics-unsupported.json](fixtures/diagnostics-unsupported.json), [unsupported-operation.json](fixtures/unsupported-operation.json), [unknown-guest-operation.json](fixtures/unknown-guest-operation.json) |
| Timers | [host-timers.json](fixtures/host-timers.json) |
| Large payloads and unknown message type | [large-call.json](fixtures/large-call.json), [large-answer.json](fixtures/large-answer.json), [unknown-type.json](fixtures/unknown-type.json) |
