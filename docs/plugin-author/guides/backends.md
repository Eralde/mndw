# Choose a backend

A plugin can bring a backend that runs on the router and answers its HTTP routes and WebSocket messages. The
manifest declares the backend's kind, routes, and runtime. A plugin without a backend can still call the router
through the host, for example with `ctx.device.rci`; see [Frontend lifecycle](/guides/frontend-lifecycle) and
[RCI API](/guides/rci-api).

Backend approval is a trust boundary: approved code runs with the same rights as `mndwd` on the router. Approve only
code you trust.

A plugin that changes device settings can also bring a script that undoes them when it is deleted, with or without
another backend. See [Removal script](/guides/removal-script).

## Kinds

An `exec` backend runs the route's command once for each HTTP request and waits for a CGI-style response. Each request
gets a new process, so the backend keeps no state between requests and has no WebSocket routes. Pick `exec` for
short, independent work such as a shell script. See the [Shell backend guide](/guides/shell-backend).

A `service` backend starts one program and keeps it running. It answers the plugin's HTTP and WebSocket routes, and
can keep state, poll, hold a device session, or start other programs. `mndwd` owns process startup, authorization,
readiness, routing, limits, restart, and shutdown; the program owns its routes and its own data. See the
[Go service backend guide](/guides/service-backend) for the service contract.

## Runtimes

A `service` backend declares its runtime. An `exec` backend has no `runtime` field.

<div class="runtime-table">

| `runtime` | The command is | Where it runs | Used by |
| --- | --- | --- | --- |
| `native-standalone` | A program that serves HTTP on a Unix socket that `mndwd` gives it | Its own process | Go, or any program that serves HTTP/1.1 on the socket |
| `native-guest` | A native program that speaks to the plugin host | A host process of its own, which `mndwd` starts | Nim, C and C++ backends |
| `embedded-lua` | A Lua script | A host process of its own, which `mndwd` starts | Lua backend |

</div>

When `runtime` is left out, it is `native-standalone`. A hosted backend (`native-guest` or `embedded-lua`) can get
its HTTP and WebSocket routes, timers, processes, storage, RCI and history from the plugin host. The
[manifest guide](/guides/manifest#runtime-and-host-services) lists these host services and how to declare them.

## Languages

All backend guides assume Node.js and the `mndw` CLI from [project setup](/guides/project-setup). On Windows, run
backend development commands from WSL; see the [Windows guide](/guides/windows).

| Language | Toolchain | Where it runs | Pick it when | Guide |
| --- | --- | --- | --- | --- |
| Shell | `/bin/sh` or another executable; no build step | One process per request (`exec`) | Each request is independent and needs no kept state or WebSocket | [Shell backend](/guides/shell-backend) |
| Lua | No build step; `mndwd` runs Lua 5.1 in the plugin host. Tests need Linux or macOS | Host process (`embedded-lua`) | You need a resident service, state, processes, or WebSockets without a compiled binary; one archive fits every router type | [Lua backend](/guides/lua-backend) and [Lua host API](/reference/host-api) |
| Go | Go 1.26.2 or later | Own process (`native-standalone`) | You need a resident service, polling, a device session, or WebSockets, and can ship a compiled binary | [Go service backend](/guides/service-backend) |
| Nim | Nim 2.4.2 and Zig 0.17.1, exactly these versions; Linux to build and test locally | Host process (`native-guest`) | You want a compiled static service in Nim and can build with these versions | [Nim backend](/guides/nim-backend) |
| C and C++ | Zig 0.17.1, no system C compiler; Linux to build and test locally | Host process (`native-guest`) | You want a small compiled static service in C or C++ | [C and C++ backend](/guides/cpp-backend) |

On macOS, a Nim or C and C++ backend builds for the router only with `--target`; see their guides.

A backend's log is the text it writes to standard error. The rules are the same for every language; see
[Backend logs](/guides/backend-logs).

## Limits

`mndwd` runs at most 4 `exec` requests at once for a plugin and 8 for the router; another request gets 429
`BACKEND_BUSY`. It runs at most 8 service backends on a router, all runtimes together. A request body is at most 1 MiB,
and a service request times out after 30 s. A WebSocket message may be 64 KiB by default for a hosted backend and
32 MiB for `native-standalone`; a route can set its own limit from 1 byte to 4,194,240 bytes with `maxMessageBytes`. A
hosted plugin also gets at most 16 programs, 128 descriptors and 4 MiB of message memory. The tables are in the
[Go service backend guide](/guides/service-backend#limits-and-timeouts), the
[Lua backend guide](/guides/lua-backend#caps-per-plugin) and the
[Nim backend guide](/guides/nim-backend#limits-per-plugin).
