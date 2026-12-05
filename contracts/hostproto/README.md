# Host protocol frame contract

## Wire grammar

Each frame is a 4-byte unsigned big-endian body length followed by that many bytes. The length excludes the
4-byte prefix and includes the JSON header, one line-feed byte, and the raw payload:

```text
frame   = length(u32, big-endian) header "\n" payload
header  = one UTF-8 JSON object, at most 16,384 bytes
payload = raw bytes, at most 65,536 bytes
```

The outer body length must be between 3 and 81,921 bytes, inclusive (16,384 header bytes, one separator byte, and
65,536 payload bytes). The separator is the first line feed. JSON whitespace is accepted in the header, but a line
feed cannot appear in the header because it terminates the header. Payload bytes are never interpreted as text.

A receiver checks the outer length before allocating the body, then rejects a missing separator, a header over
16,384 bytes, a payload over 65,536 bytes, invalid UTF-8 or JSON, a non-object header, or a missing, empty, or
non-string `t`. Header fields unknown to a receiver are ignored by its protocol layer. An unknown nonempty `t` value
is a protocol error handled above the frame codec.

## Storage and RCI calls

A guest request uses `t: "call"`, `id`, and `op`; the other request fields are in the header. An answer carries the
same `id` and uses `t: "ok"` or `t: "err"`. Error answers include `code` from the service error and its `message`
text. `payload` is the raw frame payload. A document may use `more` and `size` pieces, up to 1 MiB.

| Op | Guest call header | Call payload | `ok` answer | Errors |
| --- | --- | --- | --- | --- |
| `storage.get` | `name` | empty | document bytes | `not_found`, `bad_request` (name), `limit`, `not_permitted`, `permission`, `internal` |
| `storage.put` | `name` | document bytes, pieces allowed, at most 1 MiB | empty | `bad_request`, `limit`, `not_permitted`, `permission`, `internal` |
| `storage.remove` | `name` | empty | empty; a missing document is removed | `bad_request`, `not_permitted`, `permission`, `limit`, `internal` |
| `storage.list` | none | empty | JSON array of sorted names | `not_permitted`, `permission`, `limit`, `internal` |
| `rci.targets` | none | empty | JSON array of `{identity, name, mac}` objects | `not_permitted`, `not_found`, `closed`, `timeout`, `canceled`, `internal`, `unsupported` |
| `rci.request` | `target`, `method`, `path`, optional `timeoutMs` | JSON body or empty | `status`; response body in payload | `bad_request`, `target_unreachable`, `not_found`, `not_permitted`, `closed`, `timeout`, `canceled`, `internal`, `unsupported` |

Any call can be answered `busy` (spec 4.8: the calls in flight and the 4 MiB budget).

Lists are payloads rather than header fields, whose size is limited to 16 KiB. RCI request and response bodies use
the payload and may be split across frames as other call payloads are.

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

`hex` is the complete wire frame, including its length prefix. `header` must exactly match the header bytes in `hex`.
Use `payload` for UTF-8 text (including the empty string), or `payloadHex` for binary bytes; exactly one is required
per frame, and it must match the payload bytes in `hex`. Fixture headers use sorted keys for byte-for-byte checks;
this is a fixture convention, not a protocol requirement. Encoders do not escape `<`, `>`, or `&`.
`from` is descriptive and is not part of the frame. A transcript may include an explanatory `note` when it
intentionally records only part of an interaction. These fixtures cover the handshake, HTTP, WebSocket credits
and route limits, the `credit-flush` transcript from spec 4.8 rule 1, the `storage-calls` and `rci-calls` service
transcripts, process output, payload pieces, process capture, cancellation, `busy`, `ping`, host-clock timers, and
an unknown `t`.

## Service table

`host-services.json` is the host API version and the version of each host service in this release. Go owns it
(`daemon/mndwd/internal/pluginhost/services/table.go`): `go test ./internal/pluginhost/services -run
TestHostServicesGolden -update` from `daemon/mndwd` writes it, and `pnpm generate-contracts` copies it to
`tooling/cli/src/host-services.generated.json`, which `mndw validate` uses for its warnings. Do not edit it by hand.
