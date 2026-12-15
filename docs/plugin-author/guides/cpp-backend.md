# C and C++ backends

A C++ backend is a program that `mndwd` starts on the router and keeps running. It answers your plugin's HTTP routes
and WebSockets, starts other programs, sets timers and keeps state between requests. You write it against two headers
that come with `@mndw/cli`: `mndw.hpp` for the plugin API and `mndw_json.hpp` for JSON. The CLI compiles them, together
with the mndw core, into one static binary for each router type. A C backend uses the same core through a C
interface; see [C](#c). Backend approval is a trust boundary: an approved backend runs with daemon/device privileges.
Approve only code you trust.

Every callback follows three rules: copy what you keep, never block, one thread. Read [Three rules](#three-rules)
before you write code.

On Windows, build and test C++ backends from WSL. See the [Windows setup guide](/guides/windows) before continuing.

The full example is the [traceroute widget in C++](https://github.com/Eralde/mndw/tree/master/plugins/examples/traceroute-widget-cpp).
Parts of it are quoted below.

## What you need

- mndw and `@mndw/cli` 0.5.0 or later. Older versions have neither `--backend cpp` nor the `native-guest` runtime.
- Node.js and the `mndw` CLI, as in [project setup](/guides/project-setup).
- Zig 0.17.1, and nothing else. The CLI uses no system C compiler. Set `ZIG` to use a Zig binary that is not on your
  `PATH`.
- Linux to build for your own machine and to test there. On macOS, build for the router with `--target` and test on
  the router.

`package.json` names the language and where the sources are:

```json
{
  "mndw": {
    "backendBuildScript": "build-backend",
    "backend": {
      "language": "cpp",
      "binaryName": "demo",
      "entryPackage": "src"
    }
  }
}
```

The build compiles every `.cpp` file under `backend/src/` as C++20, and every `.c` file there as C11. Use `"c"` as the
language for a plugin written in C; it builds the same way.

The manifest declares a `service` backend with the `native-guest` runtime. Its routes have no command, because the
one program serves all of them:

```json
{
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "runtime": "native-guest",
    "command": "backend/demo",
    "routes": [
      {"id": "hello", "transport": "http", "method": "GET", "path": "hello"}
    ]
  }
}
```

`compile_flags.txt` is for your editor (clangd reads it): the C++ standard, the two include paths and the three
defines the build uses. The build itself does not read it.

## Create, build, test

A C++ backend comes with a vanilla page. From the plugins project:

```sh
npx mndw create demo --type page --framework vanilla --backend cpp
```

This creates:

<!-- docs-check: scaffold demo --type page --framework vanilla --backend cpp -->
```text
demo/
  .gitignore
  backend/
    src/
      main.cpp      # the backend
  check/
    hello.js        # a test of GET /hello
    scenario.json
  compile_flags.txt
  i18n/
    en.json
    ru.json
  manifest.json
  package.json
  src/
    index.css
    index.test.ts
    index.ts
    l10n.test.ts
    test-helpers.ts
```

Build the backend for your machine and test it:

```sh
cd demo
npm run check-backend
```

The script runs two commands. `npx mndw build-backend` writes the binary to `backend/demo`. Then this command starts
the test host, a real `mndwd` host with a fake clock and no router, and runs `check/hello.js` against it:

```sh
npx mndw test-backend . --scenario check/scenario.json -- node --test check/hello.js
```

The test sends `GET /hello` and checks the JSON answer. `test-backend` always needs a scenario file; the template's
file names a program that the backend never starts. See [`mndw test-backend`](/reference/cli#mndw-test-backend) for
scenario files and the fake clock.

Then build the upload archives for the router:

```sh
npx mndw zip . --target all
```

This builds the backend for `aarch64`, `mips` and `mipsel` and writes `demo-aarch64.zip`, `demo-mips.zip` and
`demo-mipsel.zip`. Upload the one that matches your router. The [install guide](/install) names the router types. To
build one binary for a router without an archive, pass the target and a folder:

```sh
npx mndw build-backend . --target mips --out-dir out/mips
```

The first build for a target takes about half a minute, because Zig builds the C and C++ libraries for it. Later
builds take a few seconds. See [`mndw build-backend`](/reference/cli#mndw-build-backend) for the exact flags.

### Develop with `mndw dev`

`mndw dev` builds the C++ backend on startup and rebuilds it when backend source files change. Dev rebuilds omit LTO
to shorten iteration time. The native build needs Linux and Zig 0.17.1. On another host, `mndw dev` warns once,
skips the backend build, and still starts the frontend. From the plugins project:

```sh
npx mndw dev demo --addr 192.168.1.1
```

You do not need to run `mndw build-backend` first. Release builds through `mndw build-backend` and `mndw zip` use
LTO. For programs that must run on the router, use `--ssh`; see
[Run system programs on the router](/guides/local-development#run-system-programs-on-the-router).

## The smallest backend

This is the template's `backend/src/main.cpp`:

<!-- docs-check: file tooling/cli/templates/cpp/backend/src/main.cpp -->
```cpp
#include "mndw.hpp"
#include "mndw_json.hpp"

#include <cstdio>
#include <string>

int main() {
  mndw::Plugin plugin;

  plugin.http("hello", [](mndw::Request &request) {
    const std::string body = mndw::json::Object{}.set("message", "Hello from C++").text();
    const mndw::Status status = request.respond(200, {{"content-type", "application/json"}}, body);

    if (!status.ok()) { std::fprintf(stderr, "GET /hello: %s\n", status.name()); }
  });

  return plugin.run();
}
```

- `mndw::Plugin` is the plugin. Make one, in `main`.
- `plugin.http("hello", ...)` handles the route whose `id` is `hello` in the manifest.
- `request.respond(...)` sends the status, the headers and the body.
- `plugin.run()` talks to `mndwd` until it ends, and returns the exit code: 0 for a normal end, 1 for a failure.
  Return it from `main`.

Everything else in this guide is a callback that `run()` calls: a request, a WebSocket message, the result of a call,
a timer, a line of a program's output.

### Three rules

1. **A view is valid only until its callback returns.** A `Request`, a `Message`, a `Result` and every
   `std::string_view` they give you point into memory that is reused after the callback. Copy into a `std::string`
   what you keep.
2. **Never block in a callback.** Do not sleep, wait for a program, or read a slow file or socket. The plugin answers
   the host's checks only between callbacks. While the host waits for the plugin, it sends a check after 5 seconds of
   silence and stops the plugin after 10 more seconds without an answer. Use timers and process calls instead.
3. **One thread.** Only the thread that runs `plugin.run()` may touch the `Plugin` and its handles. Do not start a
   thread that calls them.

One more rule: the `Plugin` must outlive every callback and handle, and what a callback uses by
reference must outlive the `Plugin`. In `main`, declare those objects before the `Plugin`: C++ destroys local objects
in reverse order, so the `Plugin` goes first.

## Answering a request

Answer in the handler with `request.respond(status, headers, body)`. The body may be at most 1 MiB.

When the answer needs a call first, take a `Reply` with `request.defer()` and answer later with `reply.respond(...)`.
A `Reply` can only be moved, not copied. Move it into the callback that answers:

```cpp
plugin.http("settings", [&plugin](mndw::Request &request) {
  mndw::Reply reply = request.defer();

  const mndw::Status status =
      plugin.storage_get("settings.json", [reply = std::move(reply)](const mndw::Result &result) mutable {
        if (result.ok()) {
          (void)reply.respond(200, {{"content-type", "application/json"}}, result.payload());
        } else {
          (void)reply.respond(result.code() == mndw::Code::not_found ? 404 : 500);
        }
      });

  if (!status.ok()) { std::fprintf(stderr, "settings: %s\n", status.name()); }
});
```

Do not move the `Reply` into a callback of its own `reply.start(...)` or `reply.capture(...)`: the move happens
before the call, and the call then finds an empty `Reply`. Hold it in a `std::shared_ptr<mndw::Reply>` instead.

A request nobody answers gets 500. That happens when a handler returns without `respond` and without `defer`, and when
a `Reply` is destroyed before it answered. Both write a line to standard error, which `mndwd` keeps in the plugin's
[log](/guides/backend-logs).

The browser can leave, or the request can time out after 30 seconds. The host then cancels the request.
`reply.on_cancel(fn)` runs `fn` once when that happens. After it, `reply.respond(...)` returns `canceled` and sends
nothing. `reply.canceled()` tells you the same.

## Calls to the host

A call asks the host for something: `storage_get`, `storage_put`, `storage_remove`, `storage_list`, `rci_targets`,
`rci_request`, and the process calls below. Each one takes a callback that runs exactly once, later, with the
`mndw::Result`. If the connection to the host ends first, the callback still runs, with `closed`.

Each call also returns a `Status` at once. When that `Status` is not `ok`, the call was not sent: its callback never
runs and is destroyed at once. A `Reply` moved into it then answers 500.

`result.code()` is `mndw::Code::ok` or one of 13 error codes: `bad_request`, `unsupported`, `not_permitted`,
`not_found`, `permission`, `limit`, `output_limit`, `timeout`, `canceled`, `closed`, `busy`, `target_unreachable` and
`internal`. Branch on the code. `result.message()` is text for people and may change. `result.payload()` is the
answer: the stored document, or the RCI answer's body, whose HTTP status is `result.status()`.

Storage, RCI and process calls need the service in the manifest's `hostServices`. Without it the call fails with
`not_permitted`:

```json
{"backend": {"hostServices": {"storage": 1, "rci": 1, "process": 1}}}
```

At most 16 storage, RCI and capture calls can wait for their answer at once. The next one gets `busy`.

## Startup

Two callbacks run once at startup, before any request:

```cpp
plugin.on_hello([&settings](const mndw::Hello &hello) {
  // hello.args(), hello.plugin_dir(), hello.data_dir(), hello.service("storage"), hello.capability("...")
  return load_settings(std::string(hello.data_dir()), settings);
});

plugin.on_ready([&plugin]() {
  // The first timers and calls go here.
});
```

`on_hello` gets the arguments from the manifest's `backend.args`, the plugin's folders, the services the host serves
and the plugin's capabilities. Return `false` to stop: `run()` then returns 1. No call can be made yet, so state that
the plugin needs this early comes from files in `hello.data_dir()`, not from storage. The host waits at most 5 seconds
for the plugin to be ready.

`on_ready` runs right after. Calls and timers work from here on.

## WebSockets and per-socket state

`plugin.websocket("trace", fn)` accepts every WebSocket on the route and gives `fn` the new `mndw::Socket`. The
example's `main.cpp` passes it on:

```cpp
plugin.websocket("trace", [&service](mndw::Socket socket) { traceroute::serve_trace(service, std::move(socket)); });
```

The rest of the socket's life is in `trace_session.cpp`, quoted here whole. The entry point, `serve_trace`, is at the
end of the file.

### The state of one socket

<!-- docs-check: file plugins/examples/traceroute-widget-cpp/backend/src/trace_session.cpp -->
```cpp
#include "trace_session.hpp"

#include "mndw_json.hpp"

#include <cstdio>
#include <memory>
#include <string>
#include <string_view>
#include <utility>

namespace traceroute {
namespace {

struct Session {
  mndw::Socket socket;
  bool running = false;
  bool stopping = false;
  std::string host;
  std::vector<Hop> hops;
  Service::Clock::time_point started{};
  mndw::Process process;
  mndw::Timer ticker;
};
```

A `Session` holds what one socket needs: the socket, the current run, the traceroute process and a timer.
`serve_trace` keeps it in a `std::shared_ptr`, not on the stack. The open handler returns at once, and the session
must live as long as the socket can get a message or the process can print a line. The handles `mndw::Socket`,
`mndw::Process` and `mndw::Timer` are cheap to copy; a copy names the same socket, process or timer.

### Sending

<!-- docs-check: file plugins/examples/traceroute-widget-cpp/backend/src/trace_session.cpp -->
```cpp
int64_t elapsed_ms(Service::Clock::time_point since) {
  return std::chrono::duration_cast<std::chrono::milliseconds>(Service::Clock::now() - since).count();
}

void report_status(const char *action, mndw::Status status) {
  const mndw::Code code = static_cast<mndw::Code>(status.code());

  if (!status.ok() && code != mndw::Code::closed && code != mndw::Code::canceled) {
    std::fprintf(stderr, "%s: %s\n", action, status.name());
  }
}

void send_json(mndw::Socket &socket, mndw::json::Object value) {
  const std::string text = value.text();

  if (text.empty()) {
    std::fprintf(stderr, "could not encode a WebSocket message\n");
    return;
  }

  report_status("send WebSocket message", socket.send_text(text));
}

void send_error(mndw::Socket &socket, std::string_view code, std::string_view message) {
  mndw::json::Object value;
  value.set("type", "error").set("code", code).set("message", message);
  send_json(socket, std::move(value));
}

void release_slot(Service &service) { --service.active_runs; }
```

Every send returns a `Status`. `closed` and `canceled` mean that the socket or the request ended while the plugin was
still working. That is a race, not a mistake, and `report_status` ignores those two. Any other code is a mistake in
the plugin, so it goes to standard error.

### The end of a run

<!-- docs-check: file plugins/examples/traceroute-widget-cpp/backend/src/trace_session.cpp -->
```cpp
void finish_run(Service &service, const std::shared_ptr<Session> &session, const mndw::Exit &exit) {
  const bool was_stopping = session->stopping;
  session->ticker.cancel();
  release_slot(service);
  session->running = false;
  session->stopping = false;

  std::string_view status = "stopped";
  int64_t duration = elapsed_ms(session->started);
  std::string message;

  // A stop that races a natural exit or the deadline still reports stopped.
  if (!was_stopping && exit.reason() == mndw::Exit::Reason::timeout) {
    status = "timeout";
    // The test host's clock does not advance the guest's monotonic clock; report the process deadline.
    duration = static_cast<int64_t>(service.run_timeout_ms);
  } else if (!was_stopping && exit.reason() == mndw::Exit::Reason::exit) {
    if (exit.exit_code() == 0) {
      status = "completed";
    } else {
      status = "failed";
      message = failure_message(exit.stderr_tail(), exit.signal(), exit.exit_code());
    }
  }

  mndw::json::Object state;
  state.set("host", session->host)
      .set("status", status)
      .set("durationMs", duration)
      .set("hops", hops_json(session->hops));
  if (!message.empty()) { state.set("message", message); }
  const std::string state_json = state.text();

  if (state_json.empty()) {
    std::fprintf(stderr, "could not encode last run state\n");
  } else {
    service.last = state_json;
  }

  mndw::json::Object done;
  done.set("type", "done").set("status", status).set("hops", session->hops.size()).set("durationMs", duration);
  if (!message.empty()) { done.set("message", message); }
  send_json(session->socket, std::move(done));
  session->process = {};
}
```

`finish_run` is the process's `on_exit`. `exit.reason()` says why the process ended: `exit` (it exited on its own),
`timeout` (its `timeout_ms` ran out), `canceled` (its scope ended, here the socket), or `ended` (the connection to the
host ended). `exit.stderr_tail()` holds the last 4 KiB of its standard error.

`failure_message` (in `trace_logic.cpp`) puts that text into the `done` message. It keeps the text valid UTF-8: it
cuts only between whole characters and replaces bad bytes with U+FFFD. Do the same with any text from a program. The
host does not check the text messages a plugin sends, and the browser closes the connection on a text message that
is not valid UTF-8.

### Starting the process

<!-- docs-check: file plugins/examples/traceroute-widget-cpp/backend/src/trace_session.cpp -->
```cpp
void send_start_failure(Session &session, mndw::Code code) {
  if (code == mndw::Code::canceled || code == mndw::Code::closed) { return; }

  if (code == mndw::Code::busy || code == mndw::Code::limit) {
    send_error(session.socket, "BUSY", "Two traceroute runs are already active");
  } else {
    send_error(session.socket, "MISSING_TOOL", "The traceroute program cannot be started");
  }
}
```

<!-- docs-check: file plugins/examples/traceroute-widget-cpp/backend/src/trace_session.cpp -->
```cpp
void begin_run(Service &service, const std::shared_ptr<Session> &session, const TraceRequest &request) {
  session->host = request.host;
  session->hops.clear();
  session->running = true;
  session->stopping = false;
  ++service.active_runs;

  mndw::ProcessSpec spec;
  spec.path = service.program;
  spec.args = {"-n", "-q", "2", "-w", "1", "-m", std::to_string(request.max_hops), request.host};
  spec.stdout_mode = mndw::ProcessSpec::Stdout::lines;
  spec.timeout_ms = service.run_timeout_ms;
  spec.max_line_bytes = 64 * 1024;
  spec.max_stderr_bytes = 4096;
  const int max_hops = request.max_hops;

  const mndw::Status status =
      session->socket.start(spec, [&service, session, max_hops](const mndw::Result &result, mndw::Process process) {
        if (!result.ok()) {
          session->running = false;
          session->stopping = false;
          release_slot(service);
          send_start_failure(*session, result.code());
          return;
        }

        session->process = process;
        session->started = Service::Clock::now();
        ++service.total_runs;
        session->process.on_output([session](std::string_view line) {
          if (session->stopping) { return; }

          const auto hop = parse_line(line);
          if (!hop.has_value()) { return; }

          session->hops.push_back(*hop);
          send_json(session->socket, hop_event_json(*hop));
        });
        session->process.on_exit([&service, session](const mndw::Exit &exit) { finish_run(service, session, exit); });

        mndw::json::Object started;
        started.set("type", "started").set("host", session->host).set("maxHops", max_hops);
        send_json(session->socket, std::move(started));

        session->ticker = session->socket.every(1000, [session]() {
          mndw::json::Object tick;
          tick.set("type", "tick").set("elapsedMs", elapsed_ms(session->started));
          send_json(session->socket, std::move(tick));
        });

        if (session->stopping) { report_status("stop process", session->process.stop(0)); }
      });

  if (!status.ok()) {
    session->running = false;
    session->stopping = false;
    release_slot(service);
    send_start_failure(*session, static_cast<mndw::Code>(status.code()));
  }
}
```

`session->socket.start(...)` starts the program in the socket's scope: when the socket closes, the host stops the
program. The start callback runs exactly once. On success it gets the `mndw::Process`; on failure the `Process` is
empty and `result.code()` says why. When `start` itself returns a bad `Status`, the callback never runs, so the code
after the call undoes the same state as the failure branch.

`on_output` and `on_exit` are set inside the start callback, because only a started process has them.
`session->socket.every(1000, ...)` sends a tick every second; the first tick comes one second after the start. The
timer belongs to the socket and is canceled when the socket closes.

If a `stop` message came while the process was starting, `stopping` is already set, and the start callback stops the
process at once.

### Messages from the browser

<!-- docs-check: file plugins/examples/traceroute-widget-cpp/backend/src/trace_session.cpp -->
```cpp
}  // namespace

void serve_trace(Service &service, mndw::Socket socket) {
  auto session = std::make_shared<Session>();
  session->socket = std::move(socket);

  session->socket.on_message([&service, session](const mndw::Message &message) {
    const TraceRequest request = read_request(message.is_text(), message.data());

    if (request.kind == TraceRequest::Kind::invalid) {
      send_error(session->socket, "INVALID_INPUT", "Invalid message");
      return;
    }

    if (request.kind == TraceRequest::Kind::stop) {
      if (session->running) {
        session->stopping = true;
        report_status("stop process", session->process.stop(0));
      }
      return;
    }

    if (session->running) {
      send_error(session->socket, "BUSY", "This connection already has a running trace");
      return;
    }

    if (service.active_runs >= 2) {
      send_error(session->socket, "BUSY", "Two traceroute runs are already active");
      return;
    }

    begin_run(service, session, request);
  });
}

}  // namespace traceroute
```

Set `on_message` (and `on_close`, if you need it) in the open handler. A message that comes while no `on_message` is
set is dropped. `message.data()` is a view: `read_request` copies the host name into a `std::string`.

### Why the session is freed

The callbacks hold the `shared_ptr<Session>`, and the session holds the handles that hold the callbacks. This cycle is
on purpose: it keeps the session alive while any callback can still run. Each part of it ends by itself:

- when the socket closes, the plugin drops its `on_message` and cancels its timers;
- when the process ends, the plugin runs `on_exit` once and then drops `on_output` and `on_exit`;
- the start callback is dropped after it ran.

When the last callback is gone, the last `shared_ptr` goes with it, and the session is freed. The process is in the
socket's scope, so a closed socket also ends the process, and with it the last part of the cycle.

### Closing

`on_close` runs exactly once for each accepted socket: when the browser or the host closes it, and also after the
plugin's own `socket.close(...)`. It can run right after the open handler, when the browser left during the open or
the handler closed the socket. `closed.by()` says who ended it, and `mndw::name(closed.by())` gives that as text:

| `Closed::By` | When |
| --- | --- |
| `host` | The browser closed it, or the host did: 1009 for a message above the route's limit, 1013 for a full queue or budget. |
| `self` | The plugin called `close()`, or a callback of the socket threw (code 1011). |
| `canceled` | The browser left before the open finished. |
| `shutdown` | The host is stopping (code 1012). |
| `ended` | The connection to the host ended. |

```cpp
plugin.websocket("echo", [](mndw::Socket socket) {
  socket.on_message([socket](const mndw::Message &message) mutable {
    (void)(message.is_text() ? socket.send_text(message.data()) : socket.send_binary(message.data()));
  });
  socket.on_close([](const mndw::Closed &closed) {
    const unsigned code = closed.code();
    std::fprintf(stderr, "echo: closed by %s, code %u\n", mndw::name(closed.by()), code);
  });
});
```

To refuse some sockets, use `plugin.websocket_offer(route, fn)` instead. `fn` gets an `mndw::Offer` and must answer
it before it returns: `offer.accept()` gives the `Socket`, `offer.refuse(403, "message")` sends the browser an
error. An offer that is not answered is refused with 503.

### Limits

- A message the plugin sends may be at most 4 MiB; a bigger one returns `limit` and is not sent. A message from the
  browser is limited by the route's `maxMessageBytes` in the manifest (64 KiB by default).
- `mndwd` keeps a queue for each browser socket. Each message counts as its length plus 64 bytes, and `mndwd` takes a
  new message while the queue holds less than 256 KiB. When a message comes and the queue already holds 256 KiB or
  more, `mndwd` closes that socket with 1013. Each message has 2 seconds to go out to the browser; if it does not,
  `mndwd` closes the socket with 1006. The plugin's other sockets go on as before.
- All queues of the plugin together hold at most 4 MiB, counted the same way. When they are full, the socket that sends
  next is closed with 1013, even if its own browser keeps up.
- `plugin.queued_bytes()` is the number of bytes the plugin has not yet written into the pipe to `mndwd`, for all
  sockets and calls together. It says nothing about a browser: `mndwd` reads the pipe at its own speed, and a slow
  browser does not make the number grow. Use it to avoid building up a large amount in the plugin itself.

### Sending to several browsers

When several pages watch the same data, keep the open sockets in a list and send to each of them from one timer:

```cpp
std::string read_counters();  // your own code: the whole state as one JSON text

int main() {
  mndw::Plugin plugin;
  std::vector<mndw::Socket> watchers;
  std::string state = read_counters();

  plugin.websocket("status", [&watchers, &state](mndw::Socket socket) {
    (void)socket.send_text(state);
    socket.on_close([&watchers, socket](const mndw::Closed &) { std::erase(watchers, socket); });
    watchers.push_back(socket);
  });

  mndw::Timer ticker = plugin.every(1000, [&watchers, &state]() {
    state = read_counters();
    for (mndw::Socket &socket : watchers) { (void)socket.send_text(state); }
  });

  return plugin.run();
}
```

- Send one message per socket per tick. To send many log lines, join them into one message: each message costs 64
  bytes on top of its text, and a burst of thousands of tiny messages fills the socket's 256 KiB queue.
- Remove the socket in `on_close`. A closed socket's `send_text` returns `closed`; the list should not keep it.
- Let the page connect again after a close. Send the whole state on connect, as above, so a page that was closed for
  being slow catches up at once. For a log, keep the last lines with their numbers, and let the page say in its first
  message from which number it wants them.
- When a plugin must treat a slow page differently, for example send it less, let the page acknowledge: it sends
  "handled up to message n" on the same socket, and the backend keeps per socket how many it sent and how many came
  back. A socket too far behind skips a tick. This measures what the page really handled, which `mndwd` cannot see.

## Processes

A program can run in one of three scopes. The scope decides when the host stops it:

| Start with | Scope | The host stops the program when |
| --- | --- | --- |
| `plugin.start(...)`, `plugin.capture(...)` | the plugin | the plugin stops |
| `reply.start(...)`, `reply.capture(...)` | one request | the request is answered or canceled |
| `socket.start(...)`, `socket.capture(...)` | one socket | the socket closes |

When a scope ends, the host sends the program TERM, then KILL after 2 seconds, and drops its output. `on_exit` then
runs with `canceled`. You can stop a program yourself with `process.stop(grace_ms)` (TERM, then KILL after the grace
time, 2 seconds by default) or `process.signal(mndw::Signal::kill)`.

`start` runs a program and gives you its output while it runs. `capture` runs it to the end and gives you all of its
output in one `mndw::Capture`: `out()`, `err()`, `exit_code()` and `signal()`. A capture stops after 30 seconds and
keeps 64 KiB of standard output and 4 KiB of standard error by default, at most 1 MiB together.

`mndw::ProcessSpec` describes the program: `path`, `args`, `env` (`NAME=value` strings), `timeout_ms`, and how
standard output comes back for `start`:

- `Stdout::lines` (the default): one `on_output` call per line, without the line ending. A line above
  `max_line_bytes` (64 KiB by default, at most 1 MiB) is dropped; `exit.dropped()` counts the dropped lines.
- `Stdout::bytes`: pieces of at most 32 KiB, cut anywhere, also inside a line or a UTF-8 character.
- `Stdout::discard`: no output.

`on_exit` runs exactly once for each program that started.

The plugin may start only the programs that its manifest grants with an `exec:` capability:

```json
{"capabilities": ["exec:traceroute"]}
```

A bare name (`traceroute`) is a system program. `./tool` is a file in the plugin's `backend/` folder. `*` allows any
program outside the plugin. A program that is not granted fails with `not_permitted`. Process calls also need
`"process": 1` in `hostServices`.

A bare name is an Entware program, from `/opt/sbin`, `/opt/bin`, `/opt/usr/sbin` or `/opt/usr/bin`; install a missing
one with opkg. Firmware programs are not used, even where the firmware has one of the same name; for a firmware-only
tool such as `ndmc`, see [Programs](/reference/host-api#programs).

## Timers

All timers are host timers. On the router they follow the router's clock. Under the test host they follow its fake
clock, which moves only when a test steps it. So do not wait for time yourself; set a timer.

- `after(delay_ms, fn)` calls `fn` once, after the delay. `after(0, fn)` calls it at once, in a later callback.
- `every(period_ms, fn)` calls `fn` once per period. The first call comes one period after `every`. To run `fn` now
  and then every period, call `fn()` yourself first.
- The period is at least 100 ms. A plugin has at most 64 active timers. Timers need no `hostServices` entry.

`plugin`, `reply` and `socket` each have `after` and `every`, and they work the same. A timer of a `Reply` ends when
the request is answered or canceled; a timer of a `Socket` ends when the socket closes. Each returns an `mndw::Timer`:
`timer.cancel()` stops it, and `timer.active()` tells whether it can still fire. A timer the host refuses (a period
below 100 ms, a 65th timer) never fires and turns inactive.

## JSON

`mndw_json.hpp` reads and writes JSON with yyjson, which the core already contains. Do not add your own `yyjson.c`:
the build refuses it.

```cpp
const mndw::json::Doc document = mndw::json::Doc::parse(message.data());
const mndw::json::Value root = document.root();
const std::optional<std::string_view> host = root["host"].string();
const std::optional<int64_t> hops = root["maxHops"].integer();

if (!host || !hops) { return; }

mndw::json::Object reply;
reply.set("host", *host).set("hops", *hops).set("rttMs", 1.25, 3).set("done", true);
const std::string text = reply.text();
```

- A lookup that does not match gives an empty `std::optional`; no lookup throws. A `Doc` that did not parse has
  `ok()` false and an empty root.
- `set` with a `double` takes a third argument: at most how many digits to write after the point, 1 to 15.
  `set("rttMs", 1.25, 3)` writes `1.25`. A `set` without the digits does not compile.
- `set_raw(key, json)` keeps every number in the text exactly as written, including the digits that `set` wrote
  after the point.
- `text()` returns an empty string when the value cannot be written, for example a NaN.
- Do not call `setlocale`. The build leaves out yyjson's own number code, so numbers are read and written by the C
  library, whose decimal point depends on the locale.

## Shutdown

When `mndwd` stops the plugin, the host first closes every WebSocket: each `on_close` runs with `shutdown`. Then
`on_shutdown` runs with the shutdown deadline and reason:

```cpp
plugin.on_shutdown([&plugin](int64_t deadline_ms, std::string_view reason) {
  (void)deadline_ms;
  (void)reason;  // remove, disable, restart, upgrade, stop or reconcile
  (void)plugin.storage_put("state.json", state_json(), [](const mndw::Result &) {});
});
```

The values mean plugin deletion, operator disable, explicit restart, update, daemon stop or platform maintenance, and
host-side correction after a configuration, approval, or activation-gate change. A later disable or removal may
supersede a restart before another start. Existing callbacks that accept only `deadline_ms` continue to work. A missing
or unknown reason is exposed as `stop`.

Replacing a plugin version in Settings → Plugins sends `upgrade`; `remove` is sent only when the plugin is deleted.

Storage and RCI calls still work here, and programs that are already running still send their output and `on_exit`.
A new `start` or `capture` may fail with `closed`. Save what you need. The plugin ends as soon as no call of its own
waits for an answer; `run()` then returns. A timer does not keep it running: the host confirms a new timer at once,
so a timer set in `on_shutdown` never fires. The plugin does not wait for running programs: the host stops them. The
programs of the closed sockets are not stopped early; they run until the host stops every program at the end of
shutdown. The host waits at most `deadline_ms` (5,000 ms) and then kills the plugin.

## Errors

- **Races** return `closed` or `canceled` in a `Status`: the socket or request ended meanwhile. Ignore them.
- **Mistakes** return a `Status` whose `name()` is `state` (the wrong moment, such as a second answer), `argument` (a
  bad value) or `limit` (too big). The plugin also writes the first eight of them to standard error, and then one
  line saying that it stops writing them.
- **An exception** out of a callback is caught and written to standard error. In an HTTP handler, the request gets
  500. In a WebSocket handler, the socket is closed with 1011. In a `websocket_offer` handler, the offer is refused
  with 503. In a timer, the timer is canceled. In `on_output` or in the start callback, the program is stopped. In any
  other callback, the exception is only written to standard error. The plugin keeps running.
- **Out of memory** (`std::bad_alloc`), or an exception out of `on_hello` or `on_ready`, stops the plugin, and `run()`
  returns 1.

`run()` returns 1 as well when `on_hello` returned `false`, or when the core stops for good: the host broke the
protocol, or memory ran out. `run()` returns 0 when the host ends the connection.

Everything the plugin writes to standard error goes to the plugin's log. `mndwd` keeps only the last 4,096 bytes and
64 lines of it. [Backend logs](/guides/backend-logs) says where to read the log and how to write lines for it: one
line per event, and no plugin name at the start.

## Size and memory

A C++ backend is one static binary. These are the sizes of two of them:

| Binary | aarch64 | mips | mipsel |
| --- | --- | --- | --- |
| The template above | 293,256 B | 389,004 B | 388,572 B |
| The traceroute example | 348,792 B | 461,308 B | 461,532 B |

Release builds through `mndw build-backend` and `mndw zip` use LTO. MIPS and MIPSel builds discard the `.pdr`
procedure-descriptor section in every mode.
One `std::ostringstream` in a copy of the template makes it 597,788 B on mips with LTO; the stream code accounts for
about a third of that binary. Do not include `<iostream>` or `<sstream>`. Use `std::to_string`, `std::snprintf` and
`std::fprintf(stderr, ...)` instead.

While a message is handled, it can be in memory two or three times: in the core's read buffer, in the event your
callback gets, and in any copy you make. Keep that in mind for messages near the 4 MiB limit.

Zig has no AddressSanitizer. To check your code for memory errors, build a second binary with `g++` or `clang++`
(`gcc` or `clang` for the C files) and `-fsanitize=address,undefined`:

- your own sources, as C++20;
- from `node_modules/@mndw/cli/dist/mndw-core/`: `src/mndw_core.cpp` (as C++17), `src/mndw_run.c` and
  `third_party/yyjson/yyjson.c` (as C11);
- for every file, the two include paths and the three defines from `compile_flags.txt`.

Write that binary to `backend/demo`, where the manifest's `command` points, and run `npx mndw test-backend` without
`build-backend` first, so that the test runs the sanitizer build. The example's
[`check/sanitize.sh`](https://github.com/Eralde/mndw/blob/master/plugins/examples/traceroute-widget-cpp/check/sanitize.sh)
is a worked example; it uses the paths of the mndw repository.

## Your own loop

`plugin.run()` is the usual loop. If you need your own, for example to wait on another file descriptor too, drive the
core yourself:

1. Read from descriptor 3 and pass the bytes to `mndw_core_received(plugin.core(), ...)`. When the read returns 0 or
   fails, call `mndw_core_end`.
2. Write what `mndw_core_pending_output` gives you, then report the written count with `mndw_core_written`.
3. Take each event with `mndw_core_next_event` and pass it to `plugin.dispatch(event)`.
4. After each `dispatch`, check `plugin.stopped()`. When it returns `true`, write what is still queued (step 2) and
   end the loop; `run()` does the same. End the loop also after the `MNDW_EV_END` event.

`plugin.stopped()` turns `true` after `on_shutdown` returns, but only once no call of the plugin's own waits for an
answer; until then, keep the loop going so that the answers arrive. It also turns `true` when `on_hello` returns
`false` and when a callback throws `std::bad_alloc`. This is the same decision that ends `run()`. A loop that ignores
it runs until the host kills the plugin at the shutdown deadline.

Step 3 can look like this. It returns `false` when the loop must end:

```cpp
bool dispatch_events(mndw::Plugin &plugin) {
  while (!plugin.stopped()) {
    mndw_event event{};
    if (mndw_core_next_event(plugin.core(), &event) != MNDW_OK) { return false; }
    if (event.kind == MNDW_EV_NONE) { return true; }
    plugin.dispatch(event);
    if (event.kind == MNDW_EV_END) { return false; }
  }
  return false;
}
```

The rules stay the same. The core answers the host's checks only when the loop feeds it bytes, so the loop must never
block for long. If you also call `mndw_core_*` functions yourself, use tag 0 for your calls and timer ids from 2^63
up, so they do not mix with the plugin's. A socket that you close outside `dispatch` gets its `on_close` at the start
of the next `dispatch`.

## C

`mndw_core.h` is the C interface to the core, and `mndw_run` is its loop; `mndw.hpp` is built on them. A C plugin uses
`"language": "c"`, and `npx mndw create demo --type page --framework vanilla --backend c` creates one with a
`backend/src/main.c`. A longer sample is the [C smoke plugin](https://github.com/Eralde/mndw/tree/master/plugins/tests/backend-c-smoke).
