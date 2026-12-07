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

A receiver rejects an outer length above 4,210,689 immediately after reading the 4-byte prefix. It reads and parses
headers before accepting payloads. Call, success, and error payloads are limited to 1 MiB; process output lines are
limited to 1 MiB; browser-to-plugin WebSocket data is limited by its route and the 4 MiB frame ceiling;
guest-to-browser data is limited only by the 4 MiB frame ceiling. A payload over its message limit but within the
outer frame limit is drained without storing it, so the next frame stays aligned. A guest-to-browser payload over
4 MiB is skipped without storing and closes that connection with 1013; other streams continue.
The receiver rejects a missing separator, a header over 16,384 bytes, invalid UTF-8 or JSON, a non-object header, or
a missing, empty, or non-string `t`. Header fields unknown to a receiver are ignored by its protocol layer. An
unknown nonempty `t` value is a protocol error handled above the frame codec.

## Storage and RCI calls

A guest request uses `t: "call"`, `id`, and `op`; the other request fields are in the header. An answer carries the
same `id` and uses `t: "ok"` or `t: "err"`. Error answers include `code` from the service error and its `message`
text. `payload` is the raw frame payload. Each document is one frame, up to 1 MiB.

| Op | Guest call header | Call payload | `ok` answer | Errors |
| --- | --- | --- | --- | --- |
| `storage.get` | `name` | empty | document bytes | `not_found`, `bad_request` (name), `limit`, `not_permitted`, `permission`, `internal` |
| `storage.put` | `name` | document bytes in one frame, at most 1 MiB | empty | `bad_request`, `limit`, `not_permitted`, `permission`, `internal` |
| `storage.remove` | `name` | empty | empty; a missing document is removed | `bad_request`, `not_permitted`, `permission`, `limit`, `internal` |
| `storage.list` | none | empty | JSON array of sorted names | `not_permitted`, `permission`, `limit`, `internal` |
| `rci.targets` | none | empty | JSON array of `{identity, name, mac}` objects | `not_permitted`, `not_found`, `closed`, `timeout`, `canceled`, `internal`, `unsupported` |
| `rci.request` | `target`, `method`, `path`, optional `timeoutMs` | JSON body or empty | `status`; response body in payload | `bad_request`, `target_unreachable`, `not_found`, `not_permitted`, `closed`, `timeout`, `canceled`, `internal`, `unsupported` |

Any call can be answered `busy` (see [call errors](PROTOCOL.md#guest-calls) and
[limits](PROTOCOL.md#limits-and-lifetime)). Only the host counts the budget and issues that refusal; the SDK keeps
none and sends no `busy` or close code for memory.

Lists are payloads rather than header fields, whose size is limited to 16 KiB. RCI request and response bodies use
the payload and fit in one frame, up to 1 MiB.

## Fixtures

Each `fixtures/*.json` file is one protocol transcript:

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
fixture convention, not a protocol requirement. Fixture headers do not escape `<`, `>`, or `&`; the Go host
escapes them (`<`, `>`, `&`). Both are valid JSON, and readers must accept either. `from` is descriptive and is not part of the frame. A transcript may include an explanatory `note` when it
intentionally records only part of an interaction.

These fixtures cover the handshake, HTTP, WebSocket credits, route limits, and `websocket-route-direction`. They
also cover the `credit-per-message` transcript from [the stream rules](PROTOCOL.md#streams) (the host reads while the
remainder is above zero, so it sends a second message before any credit, and the SDK returns one credit per message
taken), the `storage-calls` and `rci-calls` service transcripts, process output, large single-frame calls and answers,
process capture, cancellation, `busy`, `ping`, host-clock timers, and an unknown `t`.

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
