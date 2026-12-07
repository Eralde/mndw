# traceroute-widget

An example widget that traces the route from the router to a host. The tile has a host field and a Start/Stop
button and shows each hop as soon as the router reports it. After a reload it shows the last finished run.

The backend is a foreground Go service (`backend/`) that runs BusyBox `traceroute`, parses its output line by line
and streams the hops over a WebSocket. Its contract is written down below so that a backend in another language
can implement it, and `check/` holds a script that tests any such backend without a device.

## Layout

| Path | What |
| --- | --- |
| `src/` | the Svelte tile: `model/` (wire types, reducer, row formatting), `services/trace-client.ts`, components |
| `backend/internal/trace` | output parser, host rule, run manager (slots, timeout, kill, result) |
| `backend/internal/httpapi` | `/_mndw/ready`, `GET /state`, WebSocket `/trace` |
| `backend/cmd/traceroute-widget` | flags, signals, start of the service |
| `check/` | contract check script, the fake `traceroute`, the packer for a check archive |

## Build and test

```sh
pnpm --filter @mndw/example-traceroute-widget test        # tile and model tests
cd plugins/examples/traceroute-widget/backend
GOWORK=off go test -race ./...                            # backend tests
cd .. && pnpm run build-backend                           # host binary at backend/traceroute-widget
pnpm exec mndw zip . --target all                         # one archive per device target
```

## Backend contract

**Arguments** (all optional):

| Argument | Default | Meaning |
| --- | --- | --- |
| `--traceroute <path>` | `traceroute` from `PATH` | Program to run. A relative path is resolved against `MNDW_PLUGIN_DIR`. |
| `--run-timeout <seconds>` | `90` | A run that lasts longer is killed and reported as `timeout`. |

**The program is started as** `<traceroute> -n -q 2 -w 1 -m <maxHops> <host>`, with the service's environment. Two
probes and a one-second wait bound a run by 60 seconds at 30 hops, below the default timeout: a target that answers no
probes shows hops of `*` up to `maxHops` and still ends as `completed`. The price of `-w 1`: a probe that takes
longer than a second (LTE, satellite) shows as `*`.

**Start of the service.** The service starts and answers `ready` whether or not the program exists. A missing
program is reported only when a run is requested.

**`GET /_mndw/ready`** returns `{"pluginId": "<MNDW_PLUGIN_ID>", "protocolVersion": 1}`.

**`GET /state`** returns:

```json
{
  "uptimeSeconds": 123,
  "activeRuns": 1,
  "totalRuns": 4,
  "rssKb": 1840,
  "last": {
    "host": "example.com",
    "status": "completed",
    "durationMs": 6200,
    "hops": [{"ttl": 1, "probes": [{"address": "192.168.1.1", "rttMs": 0.4}]}]
  }
}
```

- `last` is `null` until a run has ended. It is replaced when any run ends, whatever its status. With the status
  `failed` it also has `message`.
- `totalRuns` counts runs whose program was started.
- `rssKb` is `VmRSS` from `/proc/self/status`, or `null` where that file does not exist (macOS). It lets the check
  script report the memory a backend uses.
- The route must answer while runs are active.

**WebSocket `/trace`**, JSON text messages.

Client to server:

| Message | Meaning |
| --- | --- |
| `{"type": "start", "host": "example.com", "maxHops": 30}` | Start a run. |
| `{"type": "stop"}` | Stop the run of this connection. With no active run nothing happens and nothing is sent. |

Server to client:

| Message | When |
| --- | --- |
| `{"type": "started", "host": "example.com", "maxHops": 30}` | The program has started. |
| `{"type": "hop", "ttl": 2, "probes": [...]}` | One per parsed output line, as soon as the line is read. |
| `{"type": "tick", "elapsedMs": 1000}` | Once a second while the run is active, the first one a second after `started`. |
| `{"type": "done", "status": "completed", "hops": 4, "durationMs": 6200}` | The run ended. `status` is `completed`, `stopped`, `timeout` or `failed`. |
| `{"type": "error", "code": "INVALID_INPUT", "message": "..."}` | The message was refused. |

A probe is `{"address": "10.20.0.1", "rttMs": 1.2}` or `{"timeout": true}`. `rttMs` is a JSON number; any notation
is fine.

**Incoming messages.**

- A message must be a text frame holding a JSON object with a string `type` of `start` or `stop`. Anything else,
  including a binary frame, answers `INVALID_INPUT`. Unknown fields are ignored.
- `host` must be a string of 1 to 253 characters made of labels separated by dots, with an optional dot at the end.
  A label is 1 to 63 characters from `A-Z`, `a-z`, `0-9` and `-`, and does not start or end with `-`. An IPv4 address
  fits this rule; an IPv6 literal does not; a string that starts with `-` does not, so the host cannot be read as an
  option. Strings like `999.1.1.1` or `1.2.3` pass as names; the program then refuses them and the run ends as
  `failed`, which is fine.
- `maxHops` may be absent or `null`, which means 30. Otherwise it must be a JSON number with a whole value from 1 to 30.
- A message longer than 4096 bytes: the server closes the connection with code 1009.
- `start` is checked in this order: the message (`INVALID_INPUT`), a run already active on this connection (`BUSY`),
  two runs already active in the service (`BUSY`), starting the program (`MISSING_TOOL` when it cannot be started).
- The slot of a run is taken before the program is started, in one step with the count of active runs, so two
  `start` messages that arrive together cannot both take the last slot. It is freed again on `MISSING_TOOL`.
- `MISSING_TOOL` must come instead of `started`. Where the runtime reports a missing program only as a child that
  exits with code 127, the backend checks before starting that the file exists and is executable.
- An `error` changes nothing: the active run of the connection goes on, `last` stays as it was.

**Runs.**

- **One run per connection, two in the whole service.** Two is enough to prove parallel work and keeps the router
  calm.
- **Ending a run.** `stop`, a closed socket and the run timeout send KILL to the program and wait for it. The
  statuses are `stopped` and `timeout`. A closed socket has nobody to send `done` to, but the run still goes to
  `last` with the status `stopped`: a page reload closes the socket, and the tile then shows `last`.
- **Program exit.** Exit code 0 gives `completed`. Any other exit the service did not cause gives `failed`, and
  `done` carries `message`: the last non-empty line of the program's stderr, cut to 200 bytes, or `exit code N` when
  stderr was empty.
- **stderr** is always read to the end, so the program never blocks on it.
- **Order.** Before `done` is sent, the program has been waited for, the run is no longer counted in `activeRuns`,
  and `last` holds its result. So a `start` or a `GET /state` right after `done` sees the new state. After a closed
  socket `activeRuns` drops within a second.
- **Nothing after `done`.** No `hop` or `tick` of a run is sent after its `done`. `done.hops` is the number of `hop`
  messages sent in the run.
- **After `done` or `error`** the connection stays open and accepts a new `start`.
- **TERM.** The service sends KILL to its child programs, waits for them, closes the listener and exits with code 0
  within two seconds. It does not have to send `done`; clients see the socket close.

**Parsing the program's output.** Only complete lines (ended by a newline) are parsed. Split a line by whitespace.

- A line whose first token is not a string of decimal digits is ignored (the `traceroute to ...` header, warnings).
- The first token is `ttl`. Then, token by token: `*` adds a timeout probe; four decimal numbers joined by dots
  become the current address; a number followed by the token `ms` adds a probe with the current address, or is
  ignored when the line has had no address yet; anything else (`!H`, `!N`) is ignored.
- A line that gave no probes sends no `hop`.

Examples:

| Line | Probes |
| --- | --- |
| ` 1  192.168.1.1  0.412 ms  0.301 ms` | two probes from `192.168.1.1` |
| ` 2  10.20.0.1  1.2 ms  *` | probe, timeout |
| ` 3  *  *` | two timeouts |
| ` 4  203.0.113.7  8.1 ms  203.0.113.9  8.0 ms` | one probe from `.7`, one from `.9` |

## Fake traceroute

`check/fake-traceroute.sh` is a POSIX shell script that ignores the options and picks its behavior by the host:

| Host | Behavior |
| --- | --- |
| `slow.test` | prints a header line, then the four example lines above, sleeping a second before each; exits 0 |
| `hang.test` | prints one hop, then `exec sleep 3600` |
| `fail.test` | prints one hop, writes `traceroute: bad address 'fail.test'` to stderr, exits 1 |
| anything else | prints one hop at once, exits 0 |

The fake writes its pid to `FAKE_TRACEROUTE_PID_FILE` when set, or to
`$MNDW_PLUGIN_RUNTIME_DIR/fake-traceroute.pid` otherwise. `hang.test` ends in `exec`, so killing the program the
service started leaves nothing behind.

## Checking a backend

The script has two modes and prints one line per check (16 in all), the `rssKb` it saw and a summary. It exits
with 0 when every check passed, 1 when one failed, 2 on bad arguments.

**Direct** (no mndwd, no device; macOS or Linux). The script starts the backend itself on a Unix socket, with
`--traceroute` pointing at the fake:

```sh
cd plugins/examples/traceroute-widget
pnpm run build-backend
node check/check.js --backend backend/traceroute-widget
```

Any executable that implements the contract can be passed as `--backend`.

**Through mndwd** (on a device). Pack the plugin with the fake, upload the archive in the plugin manager and
approve it, then point the script at the device:

```sh
pnpm exec mndw zip . --target aarch64
node check/pack-check-plugin.js --zip traceroute-widget-aarch64.zip --out traceroute-widget-aarch64-check.zip
MNDW_CHECK_PASSWORD=… node check/check.js --url http://<device address> --plugin traceroute-widget --login <user>
```

With `--login`, the script logs in the way the host does, through `@rci-tools/core`: NDW4 or NDW2, whichever the
device offers. The whole login has 30 s.

The packer adds `backend/fake-traceroute.sh` and a wrapper `backend/check-entry.sh`, and makes the wrapper the
manifest's `backend.command`. mndwd stores uploaded files without the exec bit and adds it only to `backend.command`
on approval, so the wrapper marks the fake and the real binary executable and then `exec`s the binary with
`--traceroute backend/fake-traceroute.sh` (the binary keeps the wrapper's pid, so TERM reaches it). Any backend
binary works this way, whatever its language. Checks 12 and 14 to 16 need other arguments or a signal, so they are
skipped in this mode. Before you install the plain archive, delete the check plugin: an upload under an installed
name is refused.
