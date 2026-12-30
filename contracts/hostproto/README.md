# Host protocol frame contract

For message types, calls, streams, limits, and shutdown behavior, see [PROTOCOL.md](PROTOCOL.md).

## Wire grammar

Each frame is a 4-byte unsigned big-endian body length followed by that many bytes. The length excludes the
4-byte prefix and includes the JSON header, one line-feed byte, and the raw payload:

```text
frame   = length(u32, big-endian) header "\n" payload
header  = one UTF-8 JSON object, at most 16,384 bytes
payload = raw bytes, at most 4,194,304 bytes
```

The outer body length must be between 3 and 4,210,689 bytes, inclusive (16,384 header bytes, one separator byte, and
4,194,304 payload bytes). The separator is the first line feed. JSON whitespace is accepted in the header, but a line
feed cannot appear in the header because it terminates the header. Payload bytes are never interpreted as text.

A receiver rejects an outer length above 4,210,689 immediately after reading the 4-byte prefix. The host reads and
parses headers before accepting payloads; a guest may wait for the whole frame. Call, success, and error payloads are limited to 1 MiB; process output lines are
limited to 1 MiB; browser-to-plugin WebSocket data is limited by its route and the 4 MiB frame ceiling;
guest-to-browser data is limited only by the 4 MiB frame ceiling. The host drains a guest payload over its message
limit but within the outer frame limit without storing it, so the next frame stays aligned. A guest-to-browser payload
over 4 MiB is skipped without storing and closes that connection with 1013; other streams continue. The host sends no
call or answer payload above 1 MiB, so a guest checks only the frame ceiling.
The receiver rejects a missing separator, a header over 16,384 bytes, invalid UTF-8 or JSON, a non-object header, or
a missing, empty, or non-string `t`. Header fields unknown to a receiver are ignored by its protocol layer. A header
must not repeat a key; a receiver may reject a frame that does, and a sender must not rely on which value survives. An
unknown nonempty `t` value is a protocol error handled above the frame codec.

## Storage and RCI calls

A guest request uses `t: "call"`, `id`, and `op`; the other request fields are in the header. An answer carries the
same `id` and uses `t: "ok"` or `t: "err"`. Error answers include `code` from the service error and its `message`
text. `payload` is the raw frame payload. Each document is one frame, up to 1 MiB.

| Op | Guest call header | Call payload | `ok` answer | Errors |
| --- | --- | --- | --- | --- |
| `storage.get` | `name` | empty | document bytes | `not_found`, `bad_request` (name), `limit`, `not_permitted`, `unsupported`, `permission`, `internal` |
| `storage.put` | `name` | document bytes in one frame, at most 1 MiB | empty | `bad_request`, `limit`, `not_permitted`, `unsupported`, `permission`, `internal` |
| `storage.remove` | `name` | empty | empty; a missing document is removed | `bad_request`, `not_permitted`, `unsupported`, `permission`, `limit`, `internal` |
| `storage.list` | none | empty | JSON array of sorted names | `not_permitted`, `unsupported`, `permission`, `limit`, `internal` |
| `rci.targets` | none | empty | JSON array of `{identity, name, mac}` objects | `not_permitted`, `not_found`, `closed`, `timeout`, `canceled`, `internal`, `unsupported` |
| `rci.request` | `target`, `method`, `path`, optional `timeoutMs` | JSON body or empty | `status`; response body in payload | `bad_request`, `target_unreachable`, `not_found`, `not_permitted`, `closed`, `timeout`, `canceled`, `internal`, `unsupported` |

Any call can be answered `busy` (see [call errors](PROTOCOL.md#guest-calls) and
[limits](PROTOCOL.md#limits-and-lifetime)). Only the host counts the budget and issues that refusal; the SDK keeps
none and sends no `busy` or close code for memory.

Lists are payloads rather than header fields, whose size is limited to 16 KiB. RCI request and response bodies use
the payload and fit in one frame, up to 1 MiB.

## Fixtures

Each `fixtures/*.json` file is one protocol transcript. The Go host produces them. From `daemon/mndwd`,

```sh
go test ./internal/pluginhost/guest -run TestHostProtocolFixtures [-update]
```

plays the guest's side of every transcript against the real adapter and fails when a frame the host sends differs
from the file by one byte. After the last frame the host may send only the 1012 close of a stream still open, and
`shutdown`; any other frame fails the test. With `-update` it writes the host's frames back, and the host-issued
ids and the `hex` of the guest's frames; it writes nothing when a check fails. The guest frames, and what the
browser and the services do around them, are written by hand (the test's scenario table). A guest call id starts
at 1 in every transcript; a host call id and a stream id are the ones the host issued in a fresh run.

A transcript the Go host cannot produce has a top-level `"handMade": "<reason>"`, and the test skips it with that
reason. A transcript may be a fragment: one that does not start with `hello` begins after the handshake.

The Go host replay, Nim SDK frame and services tests, and C core replay consume this corpus. Each fixture needs a core
driver or a documented host-only reason; `build/mndw-core-fixtures.test.ts` checks that inventory without Zig.

```json
{
  "name": "handshake",
  "frames": [
    {
      "from": "host",
      "header": "{\"t\":\"hello\"}",
      "payload": "",
      "hex": "000000..."
    },
    {
      "from": "guest",
      "header": "{\"t\":\"ready\"}",
      "payloadHex": "00ff",
      "hex": "000000..."
    }
  ]
}
```

For ordinary payload metadata, `hex` is the complete wire frame, including its length prefix. `header` must exactly
match the header bytes in the wire prefix.
Use `payload` for UTF-8 text (including the empty string), `payloadHex` for binary bytes, or `payloadRepeat` for a
repeated single-byte payload; exactly one is required per frame. `payloadRepeat` has `byte` and `count` fields and
uses `hexPrefix` instead of `hex`. `hexPrefix` contains the complete 4-byte length prefix, header, and line feed;
replayers append the repeated byte `count` times. Fixture headers use sorted keys for byte-for-byte checks; this is a
fixture convention, not a protocol requirement. A guest that replays the fixtures writes headers with sorted keys and
no spaces; the host accepts any key order and spacing. A host frame is the Go host's own bytes, so it writes `<`, `>`
and `&` as `\u003c`, `\u003e` and `\u0026`; a guest frame does not escape them. Both are valid JSON, and readers must
accept either. `from` is descriptive and is not part of the frame. A transcript may include an explanatory `note`
when it intentionally records only part of an interaction.

These fixtures cover the handshake, HTTP, WebSocket credits, route limits, and `websocket-route-direction`. A route's
limits are not on the wire: they come from the plugin manifest, so the replay gives its scenario routes the limit
(`route-limits` sets `maxMessageBytes` 4096) and the transcript records only the effect, the host's 1009 close. They
also cover the `credit-per-message` transcript from [the stream rules](PROTOCOL.md#streams) (the host reads while the
remainder is above zero, so it sends a second message before any credit, and the SDK returns one credit per message
taken), the `storage-calls` and `rci-calls` service transcripts, process output, large single-frame calls and answers,
process capture, cancellation, `busy`, `ping`, timers, an unknown `t`, and the texts a guest answers with
for an unknown operation and for `diagnostics` it does not have. The host's answer to an unknown guest operation is
there too. The `history-calls` transcript covers sample and event writes, query, event query, and status; the C core
replay and Nim SDK services test both drive it. The `events-publish` transcript covers sending a notice, one with
translations, a refused notice and the rate limit; only the Go host replays it, because the C core and the Nim SDK
have no call to send one yet.

**The cost of a message on a stream.** Every `data` message the host sends a guest costs `len(payload) + 64` bytes
in the stream's window, and its `credit` is the same amount. The 64 is a protocol constant
([the stream rules](PROTOCOL.md#streams)), not a `hello` field. An empty message therefore costs 64 and is credited
64; a `credit` of 0 is a protocol error. The transcripts with a `credit` frame (`credit-per-message`,
`websocket-credits`, `process-stream`) use these amounts, and `websocket-credits` has an empty message.

## Service table

`host-services.json` lists the versions of the core and other host services in this release. Go owns it
(`daemon/mndwd/internal/pluginhost/services/table.go`): `go test ./internal/pluginhost/services -run
TestHostServicesGolden -update` from `daemon/mndwd` writes it, and `pnpm generate-contracts` copies it to
`tooling/cli/src/host-services.generated.json`, which `mndw validate` uses for its warnings. Do not edit it by hand.
