# Host check

`@mndw/host-check` is a private contract checker shared by the test plugins under `plugins/tests/`. It is copied from
the former traceroute checks and adapted for the toy backend contract. The toy backend
removes DNS and traceroute behavior while keeping process, WebSocket, state, timeout, and cleanup rules.

## Contract

Each backend provides:

- `GET /state`, returning `uptimeSeconds`, `activeRuns`, `totalRuns`, `rssKb`, and `last`;
- a WebSocket route named `stream` by default, with a 4096-byte message limit;
- a process started from `--program <path>` with one argument: the requested `mode`;
- two service-wide run slots and one active run per WebSocket connection.

A client sends `{"type":"start","mode":"slow"}` or `{"type":"stop"}`. A valid mode has 1–32 ASCII bytes from
`a-z`, `0-9`, and `-`, and cannot start with `-`. Unknown fields are ignored. Invalid JSON, binary frames, missing or
invalid modes receive `INVALID_INPUT`; a full slot receives `BUSY`; an unstartable program receives `MISSING_TOOL`.

Successful starts emit `started`. Each complete stdout line emits `line` with its 1-based `n` and `text`; periodic
`tick` messages carry increasing `elapsedMs`. A run ends with `done` and status `completed`, `stopped`, `timeout`, or
`failed`. Its `lines` count and `durationMs` accompany the result. `GET /state` stores the last mode, status, duration,
all line objects, and a failure message when present. Output lines precede `done`.

`--run-timeout <seconds>` sets the per-run timeout (90 seconds by default). Stopping a run, closing its socket, and
terminating the service stop and reap the child process. Error messages use the last non-empty stderr line, valid
UTF-8, capped at 200 bytes.

The shared `lines.sh` cases are:

| Mode | Behavior |
| --- | --- |
| `slow` | Four lines, one per second |
| `hang` | One line, then a long sleep |
| `fail` | One line, stderr message, exit status 1 |
| `utf8` | Fails with a multibyte stderr character at the 200-byte truncation boundary |
| `invalid-utf8` | Fails with invalid UTF-8 in stderr |
| any other valid mode | One line containing the mode |

## Run checks

Run all 17 checks directly against an executable service or the Lua host wrapper:

```sh
node tooling/host-check/check.js --backend <executable> --plugin-id <id> --route stream
node tooling/host-check/check.js --backend tooling/host-check/host-lua.sh --plugin-id backend-lua-smoke
```

Direct mode needs a working `mndwd` on `PATH` or the packaged binary from `@mndw/cli`. It runs all 17 checks.
`--url <url> --plugin <plugin-id> --route <route-id>` runs through an existing mndwd and skips five checks that need
direct process access.

`pack-check-plugin.js` adds `backend/lines.sh` to an archive and marks it executable. The device runbook is in
[`device/README.md`](device/README.md). It builds each variant with `mndw zip <plugin-dir> --target <arch>`, then
runs `node tooling/host-check/pack-check-plugin.js --zip <input> --out <output>` to include the line program.
