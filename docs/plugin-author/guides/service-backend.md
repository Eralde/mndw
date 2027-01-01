# Service backend (Go)

A service backend is your own program that `mndwd` starts and keeps running on the router, usually written in Go. It
answers the plugin's HTTP routes and WebSockets over a private Unix socket, and can keep state, poll or hold a device
session.

For the backend kinds, runtimes, and choice between languages, see [Choose a backend](/guides/backends). The rest
of this page defines the `service` contract.

## Declare the service in `manifest.json`

Declare one foreground command and one or more HTTP/WebSocket routes:

```json
{
  "manifestVersion": 1,
  "name": "service-example",
  "version": "1.0.0",
  "type": "page",
  "label": "Service example",
  "entry": "index.js",
  "route": "/service-example",
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "command": "backend/server",
    "args": [
      "--foreground"
    ],
    "packages": [
      "example-package"
    ],
    "routes": [
      {
        "id": "status",
        "transport": "http",
        "method": "GET",
        "path": "status"
      },
      {
        "id": "terminal",
        "transport": "websocket",
        "path": "terminal",
        "protocols": [
          "tty"
        ]
      }
    ]
  }
}
```

`command` is a safe relative path to an executable inside the plugin. `args`
are literal arguments. `packages` names device packages installed during approval. Route paths are
relative and do not include the public plugin prefix. Route IDs are what frontend code uses.

A route may set its own size limit: `maxBodyBytes` on an HTTP route (1 byte to 1 MiB) or `maxMessageBytes` on a
WebSocket route (1 byte to 4,194,240 bytes, the 4 MiB frame less the 64-byte cost of one message). A field on the
other transport is invalid. The daemon refuses an HTTP body above `maxBodyBytes` with 413 before the backend sees it;
without the field the limit is the daemon-wide request limit (`--max-request-bytes`, 1 MiB by default), which a route
can only lower. A WebSocket message above `maxMessageBytes` closes the connection with 1009: the plugin host closes
it for a `native-guest` or `embedded-lua` backend (default 64 KiB), and the daemon for a `native-standalone` one
(default 32 MiB, the gateway's read limit). A backend does not set these limits itself.

Routes use session access by default. A public HTTP route must be `GET` or
`HEAD`; public access never bypasses approval or enabled state. Service routes may use `http` or
`websocket`. The manifest model and validation rules are in
[`manifest.ts`](https://github.com/Eralde/mndw/blob/master/frontend/sdk-internal/src/manifest.ts), and the complete service fixture is
[`backend-service.json`](https://github.com/Eralde/mndw/blob/master/contracts/manifest/fixtures/valid/backend-service.json).

The gateway does not follow redirects: it returns 3xx and `Location` to the browser as-is, so `Location` must be a URL valid from the browser (for example, under `/api/plugins/<name>/...`) and the browser's follow-up request goes through normal route and access checks.

## Request flow

```mermaid
sequenceDiagram
    participant B as Plugin UI
    participant D as mndwd gateway
    participant S as Service process
    B ->> D: ctx.backend.fetch/socket(route-id)
    D ->> D: Resolve route, approval, enabled, session/CSRF/origin
    D ->> S: HTTP/1.1 or WebSocket over private Unix socket
    S -->> D: Response or stream
    D -->> B: Proxied response or stream
```

The SDK resolves route IDs from a descriptor snapshot. `mndwd` repeats authorization because
approval or enabled state can change after that snapshot was loaded.

## Query live backend status

Plugins with a backend client can query live daemon state without executing a
route:

```ts
const status = await ctx.backend.status({signal: ctx.signal});

if (status.state === 'blocked') {
  for (const blocker of status.blockers) {
    // Use blocker.reason and blocker.prerequisite as machine-readable codes.
  }
}
```

`status()` always performs an authenticated, live request to
`GET /api/plugins/<plugin-name>/_mndw/status`. It is passive, bound to the
client's plugin name, and never runs a command or returns management
diagnostics. A non-2xx response or malformed payload rejects with
`BackendStatusQueryError`; abort and network errors retain their original
errors. It does not replace `fetch()` or `socket()` request errors.

States are:

| State | Meaning |
| --- | --- |
| `ready` | Requests may be admitted; a later request can still fail. |
| `starting` | Service is starting or retrying; `retryAfterSeconds` may be present. |
| `unavailable` | Service is stopped or failed. |
| `incompatible` | Service protocol is unsupported; protocol fields are present. |
| `maintenance` | Platform or plugin maintenance is active. |
| `blocked` | Service activation capability or prerequisite is unavailable. |
| `disabled` | Plugin is disabled. |
| `not-approved` | Plugin approval is not complete. |

`blocked` includes non-empty `blockers` in manifest capability order. Reason
and prerequisite strings are open machine-readable codes; consumers must
preserve unknown values. `incompatible` includes `requiredProtocol` and
`supportedProtocols`. Future retry times round remaining duration up to whole
seconds. Missing, equal, or expired retry timestamps produce `null`.

Exec backends report `ready` after lifecycle and maintenance checks because
activation gates schedule resident services and do not gate the exec request
path. Exec `ready` does not guarantee command input, environment, or execution
success.

## `mndwd` <-> service contract

Contract details below link to their current implementation. The Go integration fixture is the
tested reference for startup, readiness, routing, and cleanup.

### Process startup and environment

`mndwd` validates the command path, starts it in the plugin directory, and keeps it in the
foreground. The child receives an allowlisted environment, not the daemon's complete environment.
The environment is assembled in
[`environment.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/environment.go):

| Variable                  | Meaning                                                                              |
|---------------------------|--------------------------------------------------------------------------------------|
| `MNDW_PLUGIN_ID`          | Manifest plugin name.                                                                |
| `MNDW_PLUGIN_DIR`         | Installed plugin directory and process working directory.                            |
| `MNDW_PLUGIN_DATA_DIR`    | Per-plugin persistent data directory. Removed on delete unless kept.                 |
| `MNDW_PLUGIN_RUNTIME_DIR` | Disposable per-plugin runtime directory.                                             |
| `MNDW_BACKEND_SOCKET`     | Daemon-selected Unix-socket path; required for services.                             |
| `MNDW_BACKEND_PROTOCOL`   | Manifest `protocolVersion`; readiness must echo it.                                  |
| `MNDW_RCI_SESSION_SOCKET` | Optional daemon-owned persistent-RCI socket when the plugin declares the capability. |
| `MNDW_HISTORY_SOCKET`     | Optional daemon-owned history socket when the manifest declares `history` series.    |
| `MNDW_EVENTS_SOCKET`      | Daemon-owned event socket. Every service backend gets it. See [Events](#events).     |

`PATH` is also supplied: Entware's directories only, `/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin`,
so a bare program name finds an Entware program and never a firmware one (firmware 6.0 ships its own
`traceroute` and `ping`, with other options). Call a firmware-only tool by its absolute path. Do not
daemonize, create a PID file, choose another socket, or bind a public TCP listener. The service
command must stay attached to the process group that `mndwd` supervises.

### Unix socket and readiness

The default device runtime root is
`/opt/tmp/mndw/plugin-runtime/<plugin-id>`, with `backend.sock` as the service socket. The daemon
creates runtime directories with mode `0700`, removes stale socket and lease evidence, and owns
process identity and cleanup. See
[`paths.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/paths.go) and
[`process.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/process.go) for cleanup and process mechanics, plus
[`supervisor_start.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor_start.go),
[`supervisor_stop.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor_stop.go), and
[`supervisor_exit.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor_exit.go) for lifecycle policy.

The child must:

1. Read `MNDW_BACKEND_SOCKET`.
2. Listen on that Unix socket and serve HTTP/1.1.
3. Register `GET /_mndw/ready`.
4. Return HTTP `200` with a JSON object whose `pluginId` equals
   `MNDW_PLUGIN_ID` and whose `protocolVersion` equals
   `MNDW_BACKEND_PROTOCOL`.
5. Keep serving after the readiness response.

`/_mndw/ready` is reserved for the daemon and is not a manifest route. The daemon retries connection
failures and uses a default 30-second readiness timeout. The exact probe is in
[`readiness.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/readiness.go); the tested fixture's handler is in
[`service-helper/main.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/testdata/service-helper/main.go).

### HTTP routes

For a manifest route such as `path: "status"`:

- browser URL: `/api/plugins/<plugin-name>/status`;
- child URL: `/status`, with the browser query string preserved.

Before proxying, the gateway resolves the route, checks approval and enabled state, authenticates
private routes, and requires CSRF for unsafe private HTTP methods. Management mutations use the
same fixed `X-Mndw-Csrf: 1` header in the session-gated management middleware. It then forwards the method,
query, bounded body, and selected request headers. It adds these daemon-owned headers:

```text
X-Mndw-Plugin-Id: <manifest plugin name>
X-Mndw-Route-Id: <manifest route id>
```

Selected representation and cache headers, range information, and
`User-Agent` may reach the child. The exhaustive request allowlist is in
[`proxy.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/proxy.go). Do not rely on cookies, `Authorization`,
`X-Mndw-Csrf`, arbitrary browser headers, or CORS headers reaching the child; pass application data
explicitly in the declared query or body when needed.

The default service HTTP timeout is 30 seconds and the default request-body limit is 1 MiB (a route's
`maxBodyBytes` can lower it). The
daemon filters CORS, hop-by-hop, `Set-Cookie`, and
`Content-Length` response headers and sets `Cache-Control: no-store`. See
[`gateway.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/gateway.go) and
[`proxy.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/proxy.go) for the current limits and filters.
Errors after a service response starts abort the downstream connection instead of returning a JSON error.

### WebSocket routes

For a WebSocket route such as `path: "terminal"`:

- browser URL: `/ws/plugins/<plugin-name>/terminal`;
- the query string is preserved;
- `mndwd` checks Origin, enabled/approval state, private session access when applicable, and
  declared subprotocols before connecting to the child;
- the same route path is proxied over the private Unix socket.

The gateway may split a message into several frames (currently those over 8 KiB). Backend WebSocket readers must
reassemble fragments as required by RFC 6455.

If the plugin's connection breaks exactly between two frames of one message, the browser can receive the first part
as a complete message, followed at once by a close with code `1011`. Treat a message that fails to parse just before
a `1011` close as part of that close.

If maintenance or an update closes an existing browser socket, the gateway uses close code `1012` and
reason `mndw updating`. Show an explicit reconnect action; do not silently recreate a session.
Origin and route proxy behavior are implemented in
[`origin.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/origin.go)
and [`gateway.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/gateway.go).

Close codes `4001`–`4009` are reserved for mndw; do not use them for application closes from the
service. When the daemon accepts a browser connection and then closes it because the backend cannot
serve, the close reason is the matching mndw error code. `4009 BACKEND_BUSY` is reserved but not
sent yet. The plugin can convert recognized closes with `backendSocketCloseError()` and query
`ctx.backend.status()` for current lifecycle details.

### Optional diagnostics endpoint

`GET /_mndw/diagnostics` is optional and daemon-invoked. It is not a manifest route and is not
exposed directly to plugin browser code. If you implement it, return:

```text
HTTP 200
Content-Type: application/json
body: one JSON object, no trailing JSON, at most 256 KiB
```

There are no required member names. Return bounded, non-sensitive diagnostic data, for example
counters or current application state. If your diagnostics report error codes, use the same
`UPPER_SNAKE` style. The daemon calls the endpoint only while the service is
ready, applies a two-second request bound, and rejects non-JSON, non-object, trailing, or oversized
responses. The child response validation is in
[`backend/diagnostics.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/diagnostics.go).

The daemon's aggregate diagnostics response wraps valid service data as
`live: {"status":"available","data":{...}}`. Unavailable or invalid data becomes
`live.status: "unavailable"` with a bounded reason. The aggregate response also bounds total data
and redacts sensitive keys and values. See
[`internal/diagnostics/diagnostics.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/diagnostics/diagnostics.go).

### Logs

The daemon keeps the last lines of the service's standard error, 4,096 bytes and 64 lines at most, and reports them
as `recentStderr`. Standard output is not kept. Each start of the service gets a new, empty log. The
[backend logs guide](./backend-logs.md) has the rules for what to write there, with examples in
Go, Lua, Nim and C++.

### Limits and timeouts

These are current defaults. Configuration fields can override several values. Runtime defaults live in
package constants; config objects fill zero-valued fields at construction boundaries.

| Scope                               |                Default | Go constant, field, or expression                                                 | Source                                                                                                                                         |
|-------------------------------------|-----------------------:|-----------------------------------------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------|
| Total concurrent exec requests      |                      8 | `backend.DefaultLimits().MaxConcurrentExecTotal`                                  | [`limits.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/limits.go)                                                                                     |
| Concurrent exec requests per plugin |                      4 | `backend.DefaultLimits().MaxConcurrentExecPerPlugin`                              | [`limits.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/limits.go)                                                                                     |
| Supervised services                 |                      8 | `backend.DefaultLimits().MaxSupervisedServices`                                   | [`limits.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/limits.go)                                                                                     |
| HTTP request body                   |                  1 MiB | `backend.DefaultMaxRequestBytes`; `GatewayConfig.withDefaults()`                  | [`defaults.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/defaults.go), [`gateway.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/gateway.go)                    |
| Backend request body read           |                   15 s | `backend.DefaultBackendBodyReadTimeout` (`httpx.DefaultBodyReadTimeout`)          | [`defaults.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/defaults.go), [`body.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/httpx/body.go)                             |
| Concurrent request body intake      |                     16 | `httpx.DefaultBodyIntakeLimit`                                                     | [`body.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/httpx/body.go)                                                                                           |
| HTTP keep-alive idle connection     |                  120 s | `defaultHTTPIdleTimeout`                                                          | [`config.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/cmd/mndwd/config.go), [`main.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/cmd/mndwd/main.go)                                            |
| Service HTTP request                |                   30 s | `backend.DefaultServiceHTTPTimeout`; `GatewayConfig.withDefaults()`               | [`defaults.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/defaults.go), [`gateway.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/gateway.go)                    |
| Readiness                           |                   30 s | `backend.DefaultServiceHTTPTimeout`; `SupervisorConfig.withDefaults()`            | [`defaults.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/defaults.go), [`supervisor.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor.go)              |
| Service diagnostics request         |                    2 s | `SupervisorConfig.DiagnosticsTimeout`; `SupervisorConfig.withDefaults()`          | [`supervisor.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor.go), [`backend/diagnostics.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/diagnostics.go) |
| Child diagnostics response          |                256 KiB | `defaultLiveDiagnosticsBytes = 256 * 1024`                                        | [`backend/diagnostics.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/diagnostics.go)                                                                    |
| Aggregate diagnostics per plugin    |                256 KiB | `defaultMaxPluginBytes = 256 * 1024`                                              | [`diagnostics.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/diagnostics/diagnostics.go)                                                                        |
| Aggregate diagnostics total         |                  1 MiB | `defaultMaxTotalPluginBytes = 1024 * 1024`                                        | [`diagnostics.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/diagnostics/diagnostics.go)                                                                        |
| WebSocket read buffer               |                 32 MiB | `SetReadLimit(32 << 20)`                                                          | [`gateway.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/gateway.go)                                                                                    |
| TERM grace before KILL              | 15 s normally; 25 s standalone or 27 s hosted on removal | `DefaultStandaloneRemovalStopTimeout`; `DefaultRemovalStopTimeout` | [`defaults.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/defaults.go), [`config.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/cmd/mndwd/config.go), [`supervisor_stop.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor_stop.go) |
| Final service reap                  |                    2 s | `backend.DefaultFinalReapTimeout`; `SupervisorConfig.withDefaults()`              | [`defaults.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/defaults.go), [`supervisor.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor.go)              |
| Daemon shutdown stop phase          | Up to 19 s (15 s + 2 × 2 s) | `StopTimeout + 2 * FinalReapTimeout`; one shared, context-bounded finalizer grace | [`supervisor_stop.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor_stop.go)                                                                   |
| Restart delay                       |      1 s, then doubles | `time.Second << (consecutiveFailures - 1)`                                        | [`supervisor_exit.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor_exit.go)                                                                    |
| Failure threshold                   | 5 consecutive failures | `maxConsecutiveFailures`                                                          | [`supervisor_exit.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor_exit.go)                                                                    |

The daemon reads management and plugin request bodies in full after route authentication and before
calling handlers. Routed `/auth`, `/rci`, and `/ci` device-proxy bodies also pass through intake before
proxying: `/auth` and `/ci` are limited to 16 KiB, `/rci` to 1 MiB, and each has a 15-second read
timeout. The proxy has its own `httpx.DefaultBodyIntakeLimit` slots, separate from management and plugin
intake.
Proxy paths, headers, and upstream responses remain transparent; request bodies are bounded.

Intake rejects oversized bodies with `413 BODY_TOO_LARGE`, timed-out reads with `408 REQUEST_TIMEOUT`,
and unreadable bodies with `400 BAD_REQUEST`. If all intake slots are occupied, it returns
`503 SERVER_BUSY` with `Retry-After: 1`. Intake failures and WebSocket body rejections set
`Connection: close`. Other early rejections, including auth, CSRF, routing, and exec `GET`/`HEAD`
requests with bodies, remain bounded by the root body read deadline. Successful body intake clears
the read deadline before handler work starts.

Exec `GET` and `HEAD` requests with a declared body receive `400 BAD_REQUEST`.

### Shutdown, restart, and failure states

The lifecycle state names come from
[`model.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/model.go); transitions and supervision are implemented in the
`supervisor*.go` files, starting with [`supervisor.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor.go), and exposed through
[`runtime.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/runtime.go).

| State              | Meaning                                                                                                          |
|--------------------|------------------------------------------------------------------------------------------------------------------|
| `stopped`          | No service process is running.                                                                                   |
| `capacity_blocked` | Service is enabled but the shared supervised-service limit is full.                                              |
| `starting`         | Process started; readiness has not completed.                                                                    |
| `ready`            | Readiness identity matched and routes can be proxied.                                                            |
| `backoff`          | Startup or unexpected exit failed; retry is scheduled.                                                           |
| `failed`           | Repeated failures reached the supervisor's failure threshold; inspect runtime diagnostics or restart explicitly. |

Unsupported `protocolVersion` values remain represented in management state but do not start;
requests receive `BACKEND_INCOMPATIBLE`. While a service is starting or backing off, requests
receive a service-unavailable response and may include `Retry-After`. Unexpected exits use bounded
exponential retry; repeated failures reach `failed`.

Disable, delete, update, maintenance, and daemon shutdown stop the supervised process group. Once
exact `Wait` confirms exit, the daemon removes any remaining socket and its lease. When the service
context is canceled, the generated Go starter stops accepting HTTP requests and waits up to 500 ms
for in-flight handlers to finish. After `SIGTERM`, the daemon gives the service 15 seconds to exit
before sending `SIGKILL`. The child should handle `SIGTERM` and persist only intentional application state.
Before sending `SIGTERM`, `mndwd` writes the stop reason to
the path in `MNDW_BACKEND_SHUTDOWN_REASON_FILE`. Read that file from the signal handler to distinguish `remove`,
`disable`, `restart`, `upgrade`, `stop` and `reconcile`; the daemon removes it after the process exits. The path is
provided in the service environment. On deletion, the reason is `remove` only when the person deletes plugin data;
when they keep it, the reason is `disable`. Undo device settings only for `remove`. Ordinary stop, update, restart and
daemon shutdown keep the 15-second TERM grace. Removal allows 25 seconds for a standalone service; hosted backends
have a 20-second hook and a 27-second host stop window. The daemon shutdown stop phase can last
up to 19 seconds at defaults: 15 seconds before KILL, up to two seconds for the initial reap, then
one shared two-second wait for pending finalizers. A process whose exact `Wait` remains pending
keeps its lease and slot until exit. It must not depend on a separate reaper.

On `remove`, finish undoing device settings before exiting. Exit with status 0 only after cleanup succeeds; use a
nonzero status when cleanup fails. mndwd reports `failed` but continues deleting the plugin.

Replacing a plugin version in Settings → Plugins sends `upgrade`; `remove` is sent only when the plugin is deleted.
The hook does not run when the plugin is off, crashed or blocked. A [removal script](/guides/removal-script) covers
these cases.

## Implement the service

### Tested Go reference

The complete tested reference is
[`service-helper/main.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/testdata/service-helper/main.go).
[`runtime_integration_test.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/runtime_integration_test.go)
builds that helper, waits for readiness, routes an HTTP request through the gateway, and verifies
socket/lease cleanup. Use it as the source-backed reference; its descendant process and diagnostics
payload are test fixtures, not requirements for production services.

The core pattern is:

```go
socketPath := os.Getenv("MNDW_BACKEND_SOCKET")
listener, err := net.Listen("unix", socketPath)
if err != nil {
    log.Fatal(err)
}
defer listener.Close()

mux := http.NewServeMux()
mux.HandleFunc("GET /_mndw/ready", ready)
mux.HandleFunc("GET /status", status)
server := &http.Server{Handler: mux}
log.Fatal(server.Serve(listener))
```

Production code should remove an old socket only when it has established that the path is its own
stale runtime evidence, restrict socket permissions, bound request bodies at endpoint boundaries,
and shut down on `SIGTERM`. The
[`ping-widget` service in mndw-examples](https://github.com/Eralde/mndw-examples/blob/master/plugins/ping-widget/backend/internal/httpapi/server.go)
shows JSON HTTP routes; the
[`terminal-page` service](https://github.com/Eralde/mndw/blob/master/plugins/builtin/terminal-page/backend/internal/server/server.go)
shows HTTP plus WebSocket proxying.

For JSON error responses from your service, use a body shape such as
`{"error": "BAD_REQUEST", "message": "..."}` and `UPPER_SNAKE` codes, for example `BAD_REQUEST` or
`NOT_FOUND`.

### Other languages

Go is used by current built-in and integration services, but the contract is language-neutral. Any
runtime that can execute the declared command, listen on the supplied Unix socket, serve HTTP/1.1,
implement readiness, and honor `SIGTERM` can implement a service.

## History

A service can record numbers and events over time, and its plugin's page reads them back. The
[History guide](/guides/history) explains what it is for, how to declare the series in the manifest and what the limits
are. A service needs nothing else in the manifest: no `hostServices` entry and no capability. When the manifest
declares `history.series`, `mndwd` serves the history over a Unix socket and gives its path in `MNDW_HISTORY_SOCKET`.
The variable is not set for a plugin that declares no series.

The socket speaks HTTP/1.1 and is for this plugin only. The calls:

| Call | Does |
| --- | --- |
| `POST /v1/samples` | Body `{"series": "wan", "samples": [{"key": "…", "values": {"up": 1}}]}`. At most 1,024 samples and 256 KiB. |
| `POST /v1/events` | Body `{"series": "outages", "type": "down", "agoMs": 0, "key": "…", "value": 1}`. `agoMs`, `key` and `value` are optional. |
| `GET /v1/series/{series}` | Query `from`, `to` (UTC milliseconds), `step`, `keys` and `fields` (comma lists). |
| `GET /v1/series/{series}/events` | Query `from`, `to`, `keys`, `types` and `limit`. |
| `GET /v1/status` | Whether the plugin may write now, the space it uses and what the store dropped. |

A failed call answers with a status of 300 or more and the body `{"error": {"code": "…", "message": "…"}}`. A hosted
backend gets the same failures under the codes of the [History guide](/guides/history#errors); a service gets the
daemon's own codes:

| Code of the daemon | Same as | What to do |
| --- | --- | --- |
| `BAD_REQUEST` | `bad_request` | Fix the code. Do not retry. |
| `HISTORY_DISABLED` | `not_permitted` | Background telemetry is off, or an older history of this plugin is being deleted. Write nothing, try again later, log it once. |
| `HISTORY_UNAVAILABLE`, `TOO_MANY_REQUESTS` | `busy` | Try again later. |
| `BODY_TOO_LARGE`, `HISTORY_FULL`, `HISTORY_RANGE_TOO_LARGE` | `limit` | Send or ask for less. |
| `INTERNAL` | `internal` | Try again later. |

This program is the connection monitor of the guide as a service. It makes one pass: it writes a sample, a lost probe
and an event, then reads the last hour. A real service does the same from a ticker, once a minute. Build the client
once at the start and send each write as soon as it has the value.

<!-- docs-check: file daemon/mndwd/internal/telemetry/history/api/testdata/history-client/main.go -->
```go
// Command history-client writes to and reads from the history of a plugin over the socket that mndwd gives to a
// service backend. It is the connection monitor of the History guide, written as a standalone program.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"time"
)

// historyError is a failure that the daemon reported. Code is the code of the daemon, so a caller can branch on it:
// HISTORY_DISABLED, BAD_REQUEST, TOO_MANY_REQUESTS, BODY_TOO_LARGE, HISTORY_FULL, HISTORY_RANGE_TOO_LARGE,
// HISTORY_UNAVAILABLE or INTERNAL.
type historyError struct {
	Code    string
	Message string
}

func (e *historyError) Error() string {
	return "history: " + e.Code + ": " + e.Message
}

// historyClient talks to the history socket of one plugin.
type historyClient struct {
	http *http.Client
}

func newHistoryClient(socketPath string) *historyClient {
	return &historyClient{http: &http.Client{
		Timeout: 30 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
			},
		},
	}}
}

// call sends one request and returns the body of the answer. A failure of the daemon is a *historyError.
func (c *historyClient) call(method, path string, body any) ([]byte, error) {
	var payload io.Reader

	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}

		payload = bytes.NewReader(data)
	}

	// The host name is not used: every connection goes to the socket.
	request, err := http.NewRequest(method, "http://history"+path, payload)
	if err != nil {
		return nil, err
	}

	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}

	response, err := c.http.Do(request)
	if err != nil {
		return nil, err
	}

	defer response.Body.Close()

	data, err := io.ReadAll(response.Body)
	if err != nil {
		return nil, err
	}

	if response.StatusCode >= 300 {
		var failure struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}

		_ = json.Unmarshal(data, &failure)

		return nil, &historyError{Code: failure.Error.Code, Message: failure.Error.Message}
	}

	return data, nil
}

// writeSample writes one sample of "wan". A nil round trip time is JSON null: no value, which is not 0.
func (c *historyClient) writeSample(rttMs *float64) error {
	up := 0

	if rttMs != nil {
		up = 1
	}

	_, err := c.call(http.MethodPost, "/v1/samples", map[string]any{
		"series":  "wan",
		"samples": []any{map[string]any{"values": map[string]any{"up": up, "rtt": rttMs}}},
	})

	return err
}

// writeEvent writes "down" or "up" to "outages".
func (c *historyClient) writeEvent(up bool) error {
	eventType := "down"

	if up {
		eventType = "up"
	}

	_, err := c.call(http.MethodPost, "/v1/events", map[string]any{"series": "outages", "type": eventType})

	return err
}

// minutesDown counts the minutes of the last hour in which at least one probe failed.
func (c *historyClient) minutesDown(now time.Time) (int, error) {
	query := url.Values{}

	query.Set("from", fmt.Sprint(now.Add(-time.Hour).UnixMilli()))
	query.Set("to", fmt.Sprint(now.UnixMilli()))
	query.Set("step", "1m")
	query.Set("fields", "up")

	data, err := c.call(http.MethodGet, "/v1/series/wan?"+query.Encode(), nil)
	if err != nil {
		return 0, err
	}

	var answer struct {
		Keys map[string]map[string]struct {
			Avg []*float64 `json:"avg"`
		} `json:"keys"`
	}

	if err := json.Unmarshal(data, &answer); err != nil {
		return 0, err
	}

	down := 0

	// A minute with no samples has null here, which decodes to nil. It is not counted.
	for _, avg := range answer.Keys[""]["up"].Avg {
		if avg != nil && *avg < 1 {
			down++
		}
	}

	return down, nil
}

func main() {
	socketPath := os.Getenv("MNDW_HISTORY_SOCKET")

	if socketPath == "" {
		log.Fatal("MNDW_HISTORY_SOCKET is not set: the manifest declares no history series")
	}

	client := newHistoryClient(socketPath)
	rtt := 12.5

	// A real service does this from a ticker, once a minute. Here it is one pass: an answer, a lost probe, an event.
	for _, step := range []func() error{
		func() error { return client.writeSample(&rtt) },
		func() error { return client.writeSample(nil) },
		func() error { return client.writeEvent(false) },
	} {
		if err := step(); err != nil {
			// Do not stop for a failed write: the next tick tries again.
			log.Print(err)
		}
	}

	down, err := client.minutesDown(time.Now())
	if err != nil {
		// With Background telemetry off every call fails with HISTORY_DISABLED. That is not a reason to stop.
		log.Print(err)

		return
	}

	fmt.Printf("minutes down in the last hour: %d\n", down)
}
```

## Events

A service can read the events of mndw (the connection went down, an extender came back, storage is low) and it can send
a notice to the person who runs the device. The [Events reference](/reference/events) lists every event: when it comes,
what it needs and what is in it. This section is the contract of the socket, and one program that uses it.

To read events the manifest needs one capability: `events:` and the roots, such as `events:wan,mws`, or `events:*` for
all. The person approves it with the plugin. A root grants every topic below it. To send a notice the manifest needs
nothing: no capability and no line in the approval window. The program below reads `wan` and sends a notice when the
device finds that it has no internet:

```json
{
  "capabilities": ["events:wan"]
}
```

`mndwd` gives the path of a Unix socket in `MNDW_EVENTS_SOCKET`. Every service backend gets it, also one without an
`events:` capability, because every service can send a notice. A plugin without a service backend, such as a page-only
plugin or one with an `exec` backend, has no socket. The socket is for this plugin only and needs no login. When the
service starts first, the socket can be missing for a moment: dial again.

The socket speaks WebSocket on the path `/ws/events`, as the dashboard does. Every message is a JSON text frame. The
`type` field says what it is:

| You send | The daemon answers |
| --- | --- |
| `{"type": "subscribe", "topics": ["wan"]}` | `hello` once, and then an `event` frame for each event of the roots. A later `subscribe` is answered with `subscribed`. |
| `{"type": "replay", "after": "<id>", "limit": 100}` | `replay`: the retained events after `after`, oldest first, and `hasMore`. |
| `{"type": "publish", "notice": {…}}` | `published`, or `error` with a code. |

The contract has a few more messages, such as `history`; see the
[event socket contract](https://github.com/Eralde/mndw/blob/master/contracts/events/BACKEND_SOCKET.md). A client skips
a frame type or a field that it does not know.

### Read events

1. Send `subscribe` with the roots you want. `mndwd` keeps the roots that the manifest grants. Wait for `hello`: it
   says that `mndwd` holds the subscription. Its `topics` list is what you get, and `dropped` lists the requested
   roots that have no grant. Events come only after the `hello`.
2. Keep the `id` of the last event that you dealt with: it is the cursor. Do not sort ids.
3. After a reconnect send `subscribe` again and wait for the `hello`. Then send `replay` with `after` set to the cursor
   and ask again, from the last event of the page, while `hasMore` is true. `mndwd` keeps the newest 1,024 events, and
   a page has at most 500; without `limit` it has 100.
4. Live events come while you replay. Hold them until the replay is over, so that the order stays. An event can come
   live and in the replay: deal with an `id` only once.

**Resync** is when you may have missed events, so you must read the state again, for example ask the device what
connections it has. It is needed in three cases, and after it the stream goes on:

- At the start of the service. The service has no cursor, and it does not replay what came before it started.
- After a reconnect when no event has come yet. There is no cursor to catch up from.
- When `replay` fails with `CURSOR_EXPIRED`. The event of the cursor is no longer in the memory of `mndwd`, or `mndwd`
  has restarted and forgotten all events. Clear the cursor, read the state, and go on with the live events.

The cursor of the program below is in memory only. A restart of the service is a resync, and the events of the gap are
lost. To catch up after a restart, write the cursor to a file in `MNDW_PLUGIN_DATA_DIR` and start with it; then an event
that you have dealt with before may come again.

### Send a notice

A notice is a short message from your plugin to the person who runs the device: "Backup failed: disk not found". `mndwd`
puts it in the event log, where the Notifier plugin can forward it. The rules of its fields are the same as for
[Lua](/guides/lua-backend#send-a-notice): a `key` for programs, a `level` (`info`, `warning` or `error`), a one-line
`text` of 1 to 240 characters, and optional `texts` in other languages. The whole notice is at most 4 KiB.

```json
{"type": "publish", "notice": {"key": "wan.lost", "level": "warning", "text": "The internet is lost"}}
```

`mndwd` adds the name and the label of your plugin. A notice that has a `plugin` or `label` field is refused. The
answer is `{"type": "published"}`, or an `error` frame. It comes in the same stream as the events, one answer for each
notice and in the order of the notices, so read frames of every type in one loop. If the connection fails after you
wrote the notice and before the answer, the notice may or may not be published. Send one notice for one event, never one
for each start or for each failed try.

### Limits and errors

| Limit | Value | When it is over |
| --- | --- | --- |
| Notices | 10 in a minute for one plugin. A reconnect or a restart of the service does not reset the count. | `LIMIT` |
| One message from you | 64 KiB | `mndwd` closes the connection |
| Open connections | 8 for one plugin | The connection is closed with code 4100 `SUBSCRIBER_LIMIT` |
| Subscribed connections | 2 for one plugin | The connection that sends the `subscribe` is closed with code 4100 |
| Queue of a subscription | 64 events | The connection is closed with code 4102 `SUBSCRIBER_OVERFLOW` |

An `error` frame has a `code` and a `message`; the connection stays open. A close code ends the connection.

| Code | Means | What to do |
| --- | --- | --- |
| `TOPIC_NOT_GRANTED` | The manifest grants none of the requested roots. | Add `events:<root>` to the manifest. A retry cannot help: stop the service, as the program does. |
| `CURSOR_EXPIRED` | The answer to `replay`: the cursor is no longer kept. | Resync, as above. |
| `INVALID_MESSAGE` | `mndwd` cannot use the message: it is not JSON, its `type` is unknown, a topic is not valid, or a notice breaks a rule. The `message` names the rule. | Fix the code. Do not send the same message again. |
| `LIMIT` | The notice was not published: 10 notices in a minute. | Wait a minute. Send fewer notices. |
| 4100 `SUBSCRIBER_LIMIT` | The plugin has too many connections. | Keep one connection. Wait before you dial again. |
| 4102 `SUBSCRIBER_OVERFLOW` | You read too slowly, and the queue of 64 events was full. | Reconnect and replay, as the program does. Do slow work outside the read loop. |
| 1001 `SERVER_SHUTDOWN` | `mndwd` closed the socket, for example because the plugin was turned off or updated. | Dial again. |

The program below does all of this with one library, [`github.com/coder/websocket`](https://github.com/coder/websocket).
Run `go get github.com/coder/websocket` in your module. It reads `wan` and keeps its cursor in memory. It sends a
notice in one place only: when it deals with an event `wan.internet_lost`, which needs **Background device access**
(see [the event](/reference/events#wan-internet-lost)). It does not send one at the start, and not for an event that
came before the start. The library's default limit for a message is 32 KiB, which a page of replayed
events can pass, so the program raises it. It writes one line for each thing to standard error, as the
[Backend logs](/guides/backend-logs) rules ask.

<!-- docs-check: file daemon/mndwd/internal/eventsocket/testdata/events-client/main.go -->
```go
// Command events-client is a service backend that reads the wan events of the device and sends one notice when the
// internet is lost. After a reconnect it catches up on what it missed, and it says when it must read the state again.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/coder/websocket"
)

// frame is a message of the daemon. A field that a message does not carry stays empty.
type frame struct {
	Type    string  `json:"type"`
	Event   event   `json:"event"`
	Events  []event `json:"events"`
	HasMore bool    `json:"hasMore"`
	Code    string  `json:"code"`
	Message string  `json:"message"`
}

type event struct {
	ID    string `json:"id"`
	Topic string `json:"topic"`
}

var errNotGranted = errors.New(`TOPIC_NOT_GRANTED: add "events:wan" to the capabilities of the manifest`)

func main() {
	log.SetFlags(0) // the log of a service is small: mndwd keeps its last lines, and a date costs bytes in each one

	socketPath := os.Getenv("MNDW_EVENTS_SOCKET")

	if socketPath == "" {
		log.Fatal("MNDW_EVENTS_SOCKET is not set: this is not a service backend")
	}

	cursor := "" // the id of the last event that was dealt with; it must outlive a connection

	for {
		err := session(socketPath, &cursor)

		// A retry cannot fix a manifest. The service exits, and mndwd shows why.
		if errors.Is(err, errNotGranted) {
			log.Fatal(err)
		}

		// The socket is not ready for a short time when the service starts first, so keep trying.
		log.Printf("event socket lost: %v", err)

		time.Sleep(500 * time.Millisecond)
	}
}

// session runs one connection until it fails.
func session(socketPath string, cursor *string) error {
	ctx := context.Background()
	conn, _, err := websocket.Dial(ctx, "http://events/ws/events", &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: &http.Transport{
			// The host name is not used: every connection goes to the socket.
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
			},
		}},
	})
	if err != nil {
		return err
	}

	defer conn.CloseNow()

	conn.SetReadLimit(1 << 20) // the default is 32 KiB, which a page of replayed events can pass

	send := func(message any) error {
		data, err := json.Marshal(message)
		if err != nil {
			return err
		}

		return conn.Write(ctx, websocket.MessageText, data)
	}
	replay := func() error {
		return send(map[string]any{"type": "replay", "after": *cursor, "limit": 100})
	}

	var (
		catchingUp bool
		held       []event
		replayed   = map[string]bool{}
	)

	// deliver handles one event and then moves the cursor, so a failed send is tried again after a reconnect.
	// The daemon can send an event live and in a replay: it is dealt with once.
	deliver := func(e event) error {
		if replayed[e.ID] {
			return nil
		}

		log.Printf("event %s %s", e.Topic, e.ID)

		if e.Topic == "wan.internet_lost" {
			// The only place that sends a notice: one notice for one event, never one for each start.
			notice := map[string]any{"key": "wan.lost", "level": "warning", "text": "The internet is lost"}

			if err := send(map[string]any{"type": "publish", "notice": notice}); err != nil {
				return err
			}
		}

		*cursor = e.ID

		return nil
	}
	// release ends a catch-up and deals with the live events that came meanwhile.
	release := func() error {
		catchingUp = false

		for _, e := range held {
			if err := deliver(e); err != nil {
				return err
			}
		}

		held = nil

		return nil
	}

	if err = send(map[string]any{"type": "subscribe", "topics": []string{"wan"}}); err != nil {
		return err
	}

	for {
		var in frame

		_, data, err := conn.Read(ctx)
		if err == nil {
			err = json.Unmarshal(data, &in)
		}

		switch {
		case err != nil:
			return err
		case in.Type == "hello" && *cursor == "":
			log.Print("resync: no cursor") // a new process, or no event yet: events may be missing
		case in.Type == "hello":
			catchingUp = true
			err = replay()
		case in.Type == "event" && catchingUp:
			held = append(held, in.Event) // keep the order: the replay comes first
		case in.Type == "event":
			err = deliver(in.Event)
		case in.Type == "replay":
			for _, e := range in.Events {
				if err = deliver(e); err != nil {
					return err
				}

				replayed[e.ID] = true
			}

			if in.HasMore {
				err = replay()
			} else {
				err = release()
			}
		case in.Type == "published":
			log.Print("notice published")
		case in.Code == "TOPIC_NOT_GRANTED":
			return errNotGranted
		case in.Code == "CURSOR_EXPIRED":
			// The daemon restarted, or the cursor fell out of its ring. Go on with live events, read the state again.
			*cursor = ""

			log.Print("resync: cursor expired")

			err = release()
		case in.Type == "error":
			log.Printf("daemon refused a request: %s: %s", in.Code, in.Message)
		}

		if err != nil {
			return err
		}
	}
}
```

## Call the service from a plugin

The browser API below is implemented by
[`backend-client.ts`](https://github.com/Eralde/mndw/blob/master/frontend/sdk/src/backend-client.ts). It resolves declared route IDs, builds
the `/api/plugins/...` or `/ws/plugins/...` URL, injects CSRF for unsafe HTTP methods, serializes
plain JSON bodies, and maps daemon approval errors to typed SDK errors. Do not assemble daemon URLs
by hand:

```ts
const status = await ctx.backend.fetch('status', {
  query: {detail: 'summary'},
})
const payload = await status.json()

const terminal = ctx.backend.socket('terminal')
terminal.addEventListener('message', (event) => {
  // Handle the declared WebSocket protocol.
})
```

The SDK reports `BackendUnknownId`, `BackendNotApproved`,
`BackendDisabled`, and transport mismatch errors. The daemon repeats its own checks if plugin state
changes after the host descriptor was loaded. Use
`isBackendMaintenanceClose(event)` from the same SDK module to recognize close code `1012` with
reason `mndw updating` and show explicit reconnect UX.

## Security and production checklist

### `mndwd` already enforces

| Guarantee                                                                | Source                                                                                                                                                 |
|--------------------------------------------------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------|
| Approval/enabled/session checks and route method/transport matching      | [`gateway.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/gateway.go), management/authz paths                                                                    |
| Private WebSocket Origin validation and declared subprotocol negotiation | [`origin.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/origin.go), [`gateway.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/gateway.go)                                 |
| Request-body, admission, and service-timeout limits                      | [`gateway.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/gateway.go), [`limits.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/limits.go)                                 |
| CORS, hop-by-hop, credential response filtering, and `no-store`          | [`gateway.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/gateway.go), [`proxy.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/proxy.go)                                   |
| Bounded stderr capture/redaction and aggregate diagnostics sanitization  | [`stderr_redaction.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/stderr_redaction.go), [`diagnostics.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/diagnostics/diagnostics.go) |
| Process groups, restart/backoff, and runtime socket/lease cleanup        | [`process.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/process.go), [`supervisor_exit.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor_exit.go), [`supervisor_stop.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/supervisor_stop.go), [`runtime.go`](https://github.com/Eralde/mndw/blob/master/daemon/mndwd/internal/backend/runtime.go) |

### The author must implement or review

| Area                         | Required action                                                                                                                                          |
|------------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------|
| Socket, readiness, lifecycle | Bind the supplied Unix socket, return matching readiness identity, stay foreground, and handle `SIGTERM`.                                                |
| Endpoint input/output        | Validate request data, apply tighter per-endpoint limits when needed, return intentional status/content types, and avoid secrets in bodies/logs.         |
| Manifest capability          | Review every command, package, route, method, public exposure, and capability before approval.                                                           |
| Application security         | Do not assume cookies, authorization, CSRF, or arbitrary browser headers reach the child; authenticate or authorize application-specific data as needed. |
| WebSocket UX                 | Handle `1012` / `mndw updating` with explicit reconnect UI; never silently resume a session.                                                             |

Daemon safeguards do not replace service-level input validation, domain authorization, or secret
hygiene.

## Verify locally

Run the normal author loop from the plugin directory:

```bash
mndw validate .
mndw pack .
mndw zip .
```

Then check service-specific behavior:

1. Confirm the packed command exists, is executable, and is declared by the manifest.
2. Start the service with the required environment variables and verify
   `GET /_mndw/ready` returns matching `pluginId` and `protocolVersion`.
3. Exercise every declared HTTP route through `ctx.backend.fetch`.
4. Exercise every declared WebSocket route through `ctx.backend.socket`, including its declared
   subprotocol.
5. Test SIGTERM, restart, and explicit reconnect behavior.
