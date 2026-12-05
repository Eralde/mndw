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
and route limits, the `credit-flush` transcript from spec 4.8 rule 1, process output, payload pieces, process
capture, cancellation, `busy`, `ping`, host-clock timers, and an unknown `t`.

## Service table

`host-services.json` is the host API version and the version of each host service in this release. Go owns it
(`daemon/mndwd/internal/pluginhost/services/table.go`): `go test ./internal/pluginhost/services -run
TestHostServicesGolden -update` from `daemon/mndwd` writes it, and `pnpm generate-contracts` copies it to
`tooling/cli/src/host-services.generated.json`, which `mndw validate` uses for its warnings. Do not edit it by hand.
