# Choose a backend

A plugin can bring a backend that runs on the router and answers its HTTP routes and WebSocket messages. The
manifest declares the backend's kind, routes, and runtime. A plugin without a backend can still use host services
such as `ctx.device.rci`; see [Frontend lifecycle](/guides/frontend-lifecycle) and [RCI API](/guides/rci-api).

Backend approval is a trust boundary: approved code runs with daemon/device privileges. Approve only code you trust.

## Kinds

An `exec` backend runs one declared command for each HTTP request and waits for a CGI-style response. Each request
gets a new process, so the backend keeps no state between requests and has no WebSocket routes. Pick `exec` for
short, independent work such as a shell script. See the [Shell backend guide](/guides/shell-backend).

A `service` backend starts one program and keeps it running. It answers the plugin's HTTP and WebSocket routes, and
can keep state, poll, hold a device session, or start other programs. `mndwd` owns process startup, authorization,
readiness, routing, limits, restart, and shutdown; the program owns its routes and domain state. See the
[Go service backend guide](/guides/service-backend) for the service contract.

## Runtimes

A `service` backend declares its runtime. An `exec` backend has no `runtime` field.

| `runtime` | The command is | Where it runs | Used by |
| --- | --- | --- | --- |
| `native-standalone` | A program that connects to `mndwd` over a private Unix socket | In its own process | Go service backend |
| `native-guest` | A native program that speaks to the plugin host | In the plugin host | Nim, C and C++ backends |
| `embedded-lua` | A Lua script | In the plugin host | Lua backend |

When `runtime` is left out, it is `native-standalone`. A hosted backend (`native-guest` or `embedded-lua`) can get
its HTTP and WebSocket routes, timers, processes, storage and RCI from the plugin host. The
[manifest guide](/guides/manifest#runtime-and-host-services) lists these host services and how to declare them.

## Languages

All backend guides assume Node.js and the `mndw` CLI from [project setup](/guides/project-setup). On Windows, run
backend development commands from WSL; see the [Windows guide](/guides/windows).

| Language | Toolchain | Where it runs | Pick it when | Guide |
| --- | --- | --- | --- | --- |
| Shell | `/bin/sh` or another executable; no build step | Router, one process per request (`exec`) | Each request is independent and needs no kept state or WebSocket | [Shell backend](/guides/shell-backend) |
| Lua | No build step; `mndwd` runs Lua 5.1 in the plugin host. Tests need Linux or macOS | Plugin host (`embedded-lua`) | You need a resident service, state, processes, or WebSockets without a compiled binary; one archive fits every router type | [Lua backend](/guides/lua-backend) and [Lua host API](/reference/host-api) |
| Go | Go 1.26.2 or later | Own process (`native-standalone`) | You need a resident service, polling, a device session, or WebSockets, and can ship a compiled binary | [Go service backend](/guides/service-backend) |
| Nim | Nim 2.4.2 and Zig 0.17.1, exactly these versions | Plugin host (`native-guest`) | You want a compiled static service in Nim and can build with these versions | [Nim backend](/guides/nim-backend) |
| C and C++ | Zig 0.17.1 only; no system C compiler | Plugin host (`native-guest`) | You want a small compiled static service in C or C++ | [C and C++ backend](/guides/cpp-backend) |

A backend's log is the text it writes to standard error. The rules are the same for every language; see
[Backend logs](/guides/backend-logs).
