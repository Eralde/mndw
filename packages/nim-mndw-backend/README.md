# Nim backend SDK

`mndw/backend` is the Nim API for `native-guest` plugin backends. It provides HTTP and WebSocket handlers, storage,
RCI, process, timer, and history services. The CLI compiles it with the shared C core for Linux, aarch64, mips, and
mipsel.

Each service is available from a `Backend`, HTTP `Request`, or WebSocket `Connection`; the call lifetime follows that
owner. Host calls return Nim `Future`s and fail with `HostError`, whose `code` is a `HostErrorCode`.

## History

Declare `hostServices.history: 1` and the series in the plugin manifest. Then use `history()`:

```nim
let history = backend.history()
await history.writeSamples("wan", %*[{"values": {"up": 1, "rtt": 12.4}}])
await history.writeEvent("outages", %*{"type": "down", "agoMs": 15000})
let answer = await history.query("wan", HistoryQuery(
  fromMs: some(fromMs), toMs: some(toMs), step: some("1h"), fields: @["up", "rtt"],
))
let events = await history.events("outages", HistoryEventsQuery(
  fromMs: some(fromMs), toMs: some(toMs), types: @["down"],
))
let status = await history.status()
```

`HistoryQuery` has `fromMs`, `toMs`, and `step` as `Option`s, plus `keys` and `fields` as `seq[string]`.
`HistoryEventsQuery` has optional `fromMs`, `toMs`, and `limit`, plus `keys` and `types`. Time bounds are whole
milliseconds; `some(0)` sends zero, while `none(int64)` omits the bound. Writes return `Future[void]`; reads return
`Future[JsonNode]` because each series defines its own answer fields.

Import `std/[asyncdispatch, json, options]` and `mndw/backend`. Build sample and event payloads with `%*`; use
`newJNull()` for a missing gauge value, which stays distinct from zero. Read answers are decoded `JsonNode`s. The
daemon owns series, range, rate, and size checks. A read may return 262,144 bytes of JSON; decoding temporarily keeps
the copied payload and a tree whose per-node allocation can make memory use several times larger than the wire answer.
Ask only for the keys, fields, and time range the plugin needs.

See the [Nim backend guide](../../docs/plugin-author/guides/nim-backend.md) for the plugin workflow and API errors.

## Tests

Run the native and router-target suites from the repository root:

```sh
sh packages/nim-mndw-backend/tests/run.sh
```
