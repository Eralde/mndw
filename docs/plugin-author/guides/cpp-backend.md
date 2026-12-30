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

The [C++ smoke plugin](https://github.com/Eralde/mndw/tree/master/plugins/tests/backend-cpp-smoke) is quoted below.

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

A C++ backend works with any framework; this guide uses a vanilla page. From the plugins project:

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
    index.ts
    l10n.test.ts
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
`demo-mipsel.zip`. Install the one that matches your device. The [install guide](/install) names the router types. To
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
`rci_request`, the `history_*` calls, and the process calls below. Each one takes a callback that runs exactly once, later, with the
`mndw::Result`. If the connection to the host ends first, the callback still runs, with `closed`.

Each call also returns a `Status` at once. When that `Status` is not `ok`, the call was not sent: its callback never
runs and is destroyed at once. A `Reply` moved into it then answers 500.

`result.code()` is `mndw::Code::ok` or one of 13 error codes: `bad_request`, `unsupported`, `not_permitted`,
`not_found`, `permission`, `limit`, `output_limit`, `timeout`, `canceled`, `closed`, `busy`, `target_unreachable` and
`internal`. Branch on the code. `result.message()` is text for people and may change. `result.payload()` is the
answer: the stored document, or the RCI answer's body, whose HTTP status is `result.status()`.

Storage, RCI, history and process calls need the service in the manifest's `hostServices`. Without it the call fails with
`not_permitted`:

```json
{"backend": {"hostServices": {"storage": 1, "rci": 1, "history": 1, "process": 1}}}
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

`plugin.websocket("stream", fn)` accepts each WebSocket on this route. The callback receives a `mndw::Socket`:

```cpp
plugin.websocket("stream", [&service](mndw::Socket socket) { serve_stream(service, std::move(socket)); });
```

The [C++ backend smoke plugin](https://github.com/Eralde/mndw/tree/master/plugins/tests/backend-cpp-smoke)
keeps its HTTP state and WebSocket lifecycle in `main.cpp`. The six checked parts below are the whole file, in order.
The smoke plugin's folder has no `lines.sh`: host checks keep it in
[`tooling/host-check/lines.sh`][host-lines], and the [archive packer][host-packer] adds it to `backend/`.

[host-lines]: https://github.com/Eralde/mndw/blob/master/tooling/host-check/lines.sh
[host-packer]: https://github.com/Eralde/mndw/blob/master/tooling/host-check/pack-check-plugin.js

### Session and argument setup

`Service` holds process and run state; each `Session` owns one socket, its child process, and its timer. The same
part parses the optional program path and timeout from host arguments.

<!-- docs-check: file plugins/tests/backend-cpp-smoke/backend/src/main.cpp -->
```cpp
#include "mndw.hpp"
#include "mndw_json.hpp"

#include <algorithm>
#include <cctype>
#include <charconv>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

namespace {

using Clock = std::chrono::steady_clock;
constexpr uint64_t default_run_timeout_ms = 90'000;
constexpr uint64_t max_run_timeout_seconds = 9'223'372'037;
constexpr size_t max_mode_bytes = 32;

struct Service {
  std::string program = "./lines.sh";
  uint64_t run_timeout_ms = default_run_timeout_ms;
  int active_runs = 0;
  int total_runs = 0;
  size_t event_count = 0;
  size_t event_resyncs = 0;
  bool events_closed = false;
  bool notice_started = false;
  bool notice_sent = false;
  std::string events_error;
  std::string last = "null";
  Clock::time_point started = Clock::now();
};

struct Session {
  mndw::Socket socket;
  bool running = false;
  bool stopping = false;
  std::string mode;
  std::vector<std::string> lines;
  Clock::time_point started{};
  mndw::Process process;
  mndw::Timer ticker;
};

int64_t elapsed_ms(Clock::time_point since) {
  return std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - since).count();
}

bool valid_mode(std::string_view mode) {
  if (mode.empty() || mode.size() > max_mode_bytes || mode.front() == '-') { return false; }
  for (const unsigned char character : mode) {
    if ((character >= 'a' && character <= 'z') || (character >= '0' && character <= '9') || character == '-') {
      continue;
    }
    return false;
  }
  return true;
}

bool parse_arguments(const std::vector<std::string> &arguments, std::string_view plugin_dir, Service &service,
                     std::string &error) {
  for (size_t index = 0; index < arguments.size(); ++index) {
    const std::string &argument = arguments[index];
    const std::string_view view(argument);
    const size_t equals = argument.find('=');
    const std::string_view name = view.substr(0, equals);
    std::string_view value;

    if (equals != std::string::npos) {
      value = view.substr(equals + 1);
    } else if (name == "--program" || name == "--run-timeout") {
      if (++index >= arguments.size()) {
        error = std::string(name) + " requires a value";
        return false;
      }
      value = arguments[index];
    }

    if (name == "--program") {
      if (value.empty()) {
        error = "--program requires a non-empty path";
        return false;
      }
      service.program.assign(value);
      if (value.find('/') != std::string_view::npos && value.front() != '/' && !plugin_dir.empty()) {
        service.program = std::string(plugin_dir) + "/" + service.program;
      }
    } else if (name == "--run-timeout") {
      uint64_t seconds = 0;
      if (value.empty() ||
          !std::all_of(value.begin(), value.end(), [](unsigned char ch) { return ch >= '0' && ch <= '9'; })) {
        error = "--run-timeout requires whole seconds above zero";
        return false;
      }
      const auto [end, parse_error] = std::from_chars(value.data(), value.data() + value.size(), seconds);
      if (parse_error != std::errc{} || end != value.data() + value.size() || seconds == 0 ||
          seconds >= max_run_timeout_seconds) {
        error = "--run-timeout requires whole seconds above zero";
        return false;
      }
      service.run_timeout_ms = seconds * 1000;
    } else {
      error = "unknown argument: " + argument;
      return false;
    }
  }
  return true;
}
```

### Process errors and memory

`rss_kb()` reads `VmRSS` from `/proc/self/status` for `GET /state`. `failure_message` limits stderr text and repairs
invalid UTF-8 before it can be sent to a browser. It cuts between whole characters and replaces bad bytes with U+FFFD:
the host does not validate text messages, and a browser closes the socket on invalid UTF-8. Apply the same rule to text
from any program.

<!-- docs-check: file plugins/tests/backend-cpp-smoke/backend/src/main.cpp -->
```cpp
std::optional<int64_t> rss_kb() {
  FILE *status = std::fopen("/proc/self/status", "r");
  if (status == nullptr) { return std::nullopt; }

  char line[256];
  std::optional<int64_t> result;
  while (std::fgets(line, sizeof(line), status) != nullptr) {
    if (std::strncmp(line, "VmRSS:", 6) != 0) { continue; }
    long long value = 0;
    if (std::sscanf(line + 6, "%lld", &value) == 1 && value >= 0) { result = static_cast<int64_t>(value); }
    break;
  }
  std::fclose(status);
  return result;
}

size_t utf8_width(std::string_view text, size_t offset) {
  const auto byte = [&](size_t index) { return static_cast<unsigned char>(text[index]); };
  const unsigned char first = byte(offset);
  const size_t remaining = text.size() - offset;
  if (first < 0x80) { return 1; }
  if (first >= 0xc2 && first <= 0xdf && remaining >= 2 && (byte(offset + 1) & 0xc0) == 0x80) { return 2; }
  if (first >= 0xe0 && first <= 0xef && remaining >= 3 && (byte(offset + 1) & 0xc0) == 0x80 &&
      (byte(offset + 2) & 0xc0) == 0x80 && (first != 0xe0 || byte(offset + 1) >= 0xa0) &&
      (first != 0xed || byte(offset + 1) < 0xa0)) {
    return 3;
  }
  if (first >= 0xf0 && first <= 0xf4 && remaining >= 4 && (byte(offset + 1) & 0xc0) == 0x80 &&
      (byte(offset + 2) & 0xc0) == 0x80 && (byte(offset + 3) & 0xc0) == 0x80 &&
      (first != 0xf0 || byte(offset + 1) >= 0x90) && (first != 0xf4 || byte(offset + 1) <= 0x8f)) {
    return 4;
  }
  return 0;
}

std::string failure_message(std::string_view stderr_tail, int64_t signal, int64_t exit_code) {
  std::string_view last_line;
  size_t start = 0;
  while (start <= stderr_tail.size()) {
    const size_t end = stderr_tail.find('\n', start);
    std::string_view line = stderr_tail.substr(start, end == std::string_view::npos ? end : end - start);
    while (!line.empty() && std::isspace(static_cast<unsigned char>(line.front())) != 0) {
      line.remove_prefix(1);
    }
    while (!line.empty() && std::isspace(static_cast<unsigned char>(line.back())) != 0) {
      line.remove_suffix(1);
    }
    if (!line.empty()) { last_line = line; }
    if (end == std::string_view::npos) { break; }
    start = end + 1;
  }
  if (!last_line.empty()) {
    std::string message;
    for (size_t offset = 0; offset < last_line.size();) {
      const size_t width = utf8_width(last_line, offset);
      const std::string_view replacement = "\xef\xbf\xbd";
      const size_t count = width == 0 ? replacement.size() : width;
      if (message.size() + count > 200) { break; }
      if (width == 0) {
        message.append(replacement);
        ++offset;
      } else {
        message.append(last_line.substr(offset, width));
        offset += width;
      }
    }
    if (!message.empty()) { return message; }
  }
  if (signal > 0) { return "exit code " + std::to_string(128 + signal); }
  return "exit code " + std::to_string(exit_code);
}
```

### JSON messages and run state

The helpers encode messages, ignore expected socket-close races, and release a run slot only once.

<!-- docs-check: file plugins/tests/backend-cpp-smoke/backend/src/main.cpp -->
```cpp
void send_json(mndw::Socket &socket, mndw::json::Object value) {
  const std::string text = value.text();
  if (text.empty()) {
    std::fprintf(stderr, "could not encode a WebSocket message\n");
    return;
  }
  const mndw::Status status = socket.send_text(text);
  const mndw::Code code = static_cast<mndw::Code>(status.code());
  if (!status.ok() && code != mndw::Code::closed && code != mndw::Code::canceled) {
    std::fprintf(stderr, "send WebSocket message: %s\n", status.name());
  }
}

void send_error(mndw::Socket &socket, std::string_view code, std::string_view message) {
  mndw::json::Object value;
  value.set("type", "error").set("code", code).set("message", message);
  send_json(socket, std::move(value));
}

void release_slot(Service &service, Session &session) {
  if (session.running) {
    session.running = false;
    session.stopping = false;
    --service.active_runs;
  }
}

mndw::json::Array line_values(const Session &session) {
  mndw::json::Array values;
  for (size_t index = 0; index < session.lines.size(); ++index) {
    mndw::json::Object line;
    line.set("n", index + 1).set("text", session.lines[index]);
    values.add(std::move(line));
  }
  return values;
}
```

When a child exits, `finish_run` cancels its timer, records the last result, sends `done`, and releases its process.

<!-- docs-check: file plugins/tests/backend-cpp-smoke/backend/src/main.cpp -->
```cpp
void finish_run(Service &service, const std::shared_ptr<Session> &session, const mndw::Exit &exit) {
  const bool was_stopping = session->stopping;
  session->ticker.cancel();
  const int64_t duration = !was_stopping && exit.reason() == mndw::Exit::Reason::timeout
                               ? static_cast<int64_t>(service.run_timeout_ms)
                               : elapsed_ms(session->started);
  std::string_view status = "stopped";
  std::string message;
  if (!was_stopping && exit.reason() == mndw::Exit::Reason::timeout) {
    status = "timeout";
  } else if (!was_stopping && exit.reason() == mndw::Exit::Reason::exit) {
    if (exit.exit_code() == 0) {
      status = "completed";
    } else {
      status = "failed";
      message = failure_message(exit.stderr_tail(), exit.signal(), exit.exit_code());
    }
  }

  mndw::json::Object state;
  state.set("mode", session->mode)
      .set("status", status)
      .set("durationMs", duration)
      .set("lines", line_values(*session));
  if (!message.empty()) { state.set("message", message); }
  service.last = state.text();

  mndw::json::Object done;
  done.set("type", "done").set("status", status).set("lines", session->lines.size()).set("durationMs", duration);
  if (!message.empty()) { done.set("message", message); }
  release_slot(service, *session);
  send_json(session->socket, std::move(done));
  session->process = {};
}

void send_start_failure(Session &session, mndw::Code code) {
  if (code == mndw::Code::canceled || code == mndw::Code::closed) { return; }
  if (code == mndw::Code::busy || code == mndw::Code::limit) {
    send_error(session.socket, "BUSY", "A run is already active");
  } else {
    send_error(session.socket, "MISSING_TOOL", "The line program was not found");
  }
}
```

`exit.reason()` is `exit` (the program ended), `timeout` (its deadline elapsed), `canceled` (its scope ended), or
`ended` (the host connection ended). `exit.stderr_tail()` holds the last 4 KiB of stderr. `finish_run` treats
`canceled` and `ended` as stopped, and reports timeout duration using the configured deadline.

### WebSocket process lifecycle

`serve_stream` validates start and stop messages, starts the line program in the socket scope, streams each line,
and stops the child when the socket closes. The process callback also starts a one-second timer.

<!-- docs-check: file plugins/tests/backend-cpp-smoke/backend/src/main.cpp -->
```cpp
mndw::json::Doc read_message(const mndw::Message &message) {
  return message.is_text() ? mndw::json::Doc::parse(message.data()) : mndw::json::Doc{};
}

void read_events(Service &service, mndw::EventsSubscription subscription) {
  const mndw::Status status = subscription.next([&service, subscription](const mndw::EventsItem &item) mutable {
    switch (item.kind()) {
      case mndw::EventsItem::Kind::event: ++service.event_count; break;
      case mndw::EventsItem::Kind::resync: ++service.event_resyncs; break;
      case mndw::EventsItem::Kind::closed:
      case mndw::EventsItem::Kind::canceled:
        service.events_closed = true;
        return;
    }

    read_events(service, subscription);
  });
  if (!status.ok()) {
    service.events_error = status.name();
    std::fprintf(stderr, "events next failed: %s\n", status.name());
  }
}

void subscribe_events(mndw::Plugin &plugin, Service &service) {
  mndw::EventsSpec spec;
  spec.topics = {"wan"};
  spec.after = std::string("smoke-before");
  const mndw::Status status = plugin.events_subscribe(
      spec, [&plugin, &service](const mndw::Result &result, const mndw::EventsSubscription &subscription) {
        if (!result.ok()) {
          service.events_error = result.message();
          std::fprintf(stderr, "events subscribe failed: %.*s\n", static_cast<int>(result.message().size()),
                       result.message().data());
          return;
        }
        if (!service.notice_started) {
          service.notice_started = true;
          const mndw::NoticeSpec notice{
              .key = "smoke.cpp",
              .level = mndw::NoticeLevel::warning,
              .text = "Test notice from the plugin",
              .texts = {{"ru", "Проверочное сообщение от плагина"}},
          };
          const mndw::Status publish_status = plugin.events_publish(notice, [&service](const mndw::Result &published) {
            if (published.ok()) {
              service.notice_sent = true;
            } else {
              service.events_error = std::string(published.message());
            }
          });
          if (!publish_status.ok()) { service.events_error = publish_status.name(); }
        }
        read_events(service, subscription);
      });
  if (!status.ok()) {
    service.events_error = status.name();
    std::fprintf(stderr, "events subscribe failed: %s\n", status.name());
  }
}

void serve_stream(Service &service, mndw::Socket socket) {
  auto session = std::make_shared<Session>();
  session->socket = std::move(socket);
  session->socket.on_close([&service, session](const mndw::Closed &) {
    if (session->running) {
      session->stopping = true;
      const mndw::Status status = session->process.stop(0);
      const mndw::Code code = static_cast<mndw::Code>(status.code());
      if (!status.ok() && code != mndw::Code::closed && code != mndw::Code::canceled) {
        std::fprintf(stderr, "stop process after WebSocket close: %s\n", status.name());
      }
    }
  });
  session->socket.on_message([&service, session](const mndw::Message &message) {
    const mndw::json::Doc document = read_message(message);
    if (!document.ok() || !document.root().is_object()) {
      send_error(session->socket, "INVALID_INPUT", "Invalid message");
      return;
    }
    const mndw::json::Value root = document.root();
    const std::optional<std::string_view> type = root["type"].string();
    if (!type.has_value()) {
      send_error(session->socket, "INVALID_INPUT", "Invalid message");
      return;
    }
    if (*type == "stop") {
      if (session->running) {
        session->stopping = true;
        const mndw::Status status = session->process.stop(0);
        const mndw::Code code = static_cast<mndw::Code>(status.code());
        if (!status.ok() && code != mndw::Code::closed && code != mndw::Code::canceled) {
          std::fprintf(stderr, "stop process: %s\n", status.name());
        }
      }
      return;
    }
    const std::optional<std::string_view> mode = root["mode"].string();
    if (*type != "start" || !mode.has_value() || !valid_mode(*mode)) {
      send_error(session->socket, "INVALID_INPUT", "Invalid message");
      return;
    }
    if (session->running || service.active_runs >= 2) {
      send_error(session->socket, "BUSY", "A run is already active");
      return;
    }

    session->mode.assign(*mode);
    session->lines.clear();
    session->running = true;
    session->stopping = false;
    ++service.active_runs;
    mndw::ProcessSpec spec;
    spec.path = service.program;
    spec.args = {session->mode};
    spec.stdout_mode = mndw::ProcessSpec::Stdout::lines;
    spec.timeout_ms = service.run_timeout_ms;
    spec.max_line_bytes = 4096;
    spec.window = 4096;
    spec.max_stderr_bytes = 4096;
    const mndw::Status status =
        session->socket.start(spec, [&service, session](const mndw::Result &result, mndw::Process process) {
          if (!result.ok()) {
            release_slot(service, *session);
            send_start_failure(*session, result.code());
            return;
          }
          session->process = process;
          session->started = Clock::now();
          ++service.total_runs;
          session->process.on_output([session](std::string_view line) {
            if (session->stopping) { return; }
            session->lines.emplace_back(line);
            mndw::json::Object value;
            value.set("type", "line").set("n", session->lines.size()).set("text", line);
            send_json(session->socket, std::move(value));
          });
          session->process.on_exit([&service, session](const mndw::Exit &exit) { finish_run(service, session, exit); });
          mndw::json::Object started;
          started.set("type", "started").set("mode", session->mode);
          send_json(session->socket, std::move(started));
          session->ticker = session->socket.every(1000, [session]() {
            mndw::json::Object tick;
            tick.set("type", "tick").set("elapsedMs", elapsed_ms(session->started));
            send_json(session->socket, std::move(tick));
          });
          if (session->stopping) { (void)session->process.stop(0); }
        });
    if (!status.ok()) {
      release_slot(service, *session);
      send_start_failure(*session, static_cast<mndw::Code>(status.code()));
    }
  });
}
```

`session->socket.start()` runs the program in the socket's scope. Its callback runs once: success supplies the
`Process`, while failure supplies an empty handle and `result.code()`. If `start()` itself returns a bad `Status`, the
callback never runs, so the code after the call releases the slot and reports the failure. `start()` returns
immediately, and its result arrives later through the callback. Until then, the host can handle other messages and
sockets, so the active-run count must already include this run. `session->running` prevents another start on this
socket. `on_output` and `on_exit` are registered inside the callback because only a started process has them.

`session->socket.every(1000, ...)` sends its first tick after one second and is canceled when the socket closes. The
last `if (session->stopping)` handles a stop message that arrived while the process was starting.

### HTTP and WebSocket routes

`main` validates host arguments, registers `GET /state` and `/stream`, and runs the plugin.

<!-- docs-check: file plugins/tests/backend-cpp-smoke/backend/src/main.cpp -->
```cpp
}  // namespace

int main() {
  Service service;
  mndw::Plugin plugin;
  plugin.on_ready([&plugin, &service]() { subscribe_events(plugin, service); });
  plugin.on_hello([&service](const mndw::Hello &hello) {
    std::string error;
    if (!parse_arguments(hello.args(), hello.plugin_dir(), service, error)) {
      std::fprintf(stderr, "%s\n", error.c_str());
      return false;
    }
    return true;
  });
  plugin.http("state", [&service](mndw::Request &request) {
    mndw::json::Object body;
    body.set("uptimeSeconds", std::chrono::duration_cast<std::chrono::seconds>(Clock::now() - service.started).count())
        .set("activeRuns", service.active_runs)
        .set("totalRuns", service.total_runs)
        .set("eventCount", service.event_count)
        .set("eventResyncs", service.event_resyncs)
        .set("eventClosed", service.events_closed)
        .set("noticeSent", service.notice_sent)
        .set("eventsError", service.events_error);
    const auto rss = rss_kb();
    if (rss.has_value()) {
      body.set("rssKb", *rss);
    } else {
      body.set("rssKb", nullptr);
    }
    body.set_raw("last", service.last);
    const std::string text = body.text();
    const mndw::Status status =
        request.respond(200, {{"cache-control", "no-store"}, {"content-type", "application/json"}}, text);
    if (!status.ok()) { std::fprintf(stderr, "GET /state: %s\n", status.name()); }
  });
  plugin.websocket("stream", [&service](mndw::Socket socket) { serve_stream(service, std::move(socket)); });
  return plugin.run();
}
```

### Why the session is freed

The open handler returns after registering callbacks, so `Session` must live while the socket or process can still
call back. The callbacks and `on_close` capture its `shared_ptr`; the session holds handles to the same socket,
process, and timer. Those handles are cheap to copy: each copy refers to the same underlying resource. This cycle is
on purpose, and each part of it ends by itself:

- when the socket closes, `on_close` runs and the plugin drops `on_message` and `on_close`, and cancels its timers;
- when the process ends, the plugin runs `on_exit` once and then drops `on_output` and `on_exit`;
- the start callback is dropped after it ran.

When the last callback is gone, the last `shared_ptr` goes with it, and the session is freed. The process is in the
socket's scope, so a closed socket also ends the process, and with it the last part of the cycle.

The host already stops a socket-scoped process with TERM and then KILL after two seconds. This smoke plugin's `on_close`
calls `process.stop(0)` to stop it immediately instead of waiting through that grace period.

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
{"capabilities": ["exec:./lines.sh"]}
```

The smoke plugin grants its local `backend/lines.sh` runner. A bare name such as `traceroute` is a system program;
`./tool` is another file in the plugin's `backend/` folder. `*` allows any program outside the plugin. A program that
is not granted fails with `not_permitted`. Process calls also need `"process": 1` in `hostServices`.

A bare name is an Entware program, from `/opt/sbin`, `/opt/bin`, `/opt/usr/sbin` or `/opt/usr/bin`; install a missing
one with opkg. Firmware programs are not used, even where the firmware has one of the same name; for a firmware-only
tool such as `ndmc`, see [Programs](/reference/host-api#programs).

## History

History records numbers and events over time, and the plugin's page reads them back. The
[History guide](/guides/history) explains what it is for, how to declare the series and what the limits are. The
manifest needs `"history": 1` in `hostServices` and a top-level `history.series`.

`Plugin` has five calls. They take the series and the payload as `std::string_view`, and a callback that runs once
with the `mndw::Result`:

| Call | Payload |
| --- | --- |
| `history_write_samples(series, samples_json, fn)` | A JSON array of samples: `[{"key": "…", "values": {"up": 1}}]`. `key` is for a keyed series. |
| `history_write_event(series, event_json, fn)` | One JSON event: `{"type": "down", "agoMs": 0}`. `key` and `value` are optional. |
| `history_query(series, query, fn)` | A URL-encoded query: `from=…&to=…&step=1m&keys=…&fields=…`. The times are UTC milliseconds. |
| `history_events(series, query, fn)` | A URL-encoded query: `from=…&to=…&types=…&limit=…`. |
| `history_status(fn)` | None. |

The core passes the bytes on as they are. It has no table or null type, so you write JSON text yourself, and a gauge
field with no value is the JSON `null`, not `0`. The daemon checks series, ranges and rates. The answer of a read is
JSON text in `result.payload()`; like every view, it is valid only until the callback returns (see
[Three rules](#three-rules)). A failed call has `result.code()` and `result.message()`, as with the other calls. The example logs every failure; a
service should log a code once, as the [History guide](/guides/history#errors) says.

<!-- docs-check: file packages/mndw-core/tests/wrapper/docs_history_example.cpp -->
```cpp
#include "mndw.hpp"
#include "mndw_json.hpp"

#include <cstdint>
#include <cstdio>
#include <optional>
#include <string_view>
#include <utility>

namespace monitor {

void log_failure(const mndw::Result &result) {
  if (!result.ok()) {
    const std::string_view message = result.message();

    std::fprintf(stderr, "history: %.*s\n", static_cast<int>(message.size()), message.data());
  }
}

// Writes one sample of "wan". With no answer from the host, up is 0 and rtt is null: no value, not zero.
mndw::Status write_sample(mndw::Plugin &plugin, std::optional<double> rtt_ms) {
  mndw::json::Object values;
  mndw::json::Object sample;
  mndw::json::Array samples;

  values.set("up", rtt_ms.has_value() ? 1 : 0);

  if (rtt_ms.has_value()) {
    values.set("rtt", *rtt_ms, 1);
  } else {
    values.set("rtt", nullptr);
  }

  sample.set("values", std::move(values));
  samples.add(std::move(sample));

  return plugin.history_write_samples("wan", samples.text(), log_failure);
}

// Writes "down" or "up" to "outages" when the state changes.
mndw::Status write_event(mndw::Plugin &plugin, bool up) {
  mndw::json::Object event;

  event.set("type", up ? "up" : "down");

  return plugin.history_write_event("outages", event.text(), log_failure);
}

// Counts the minutes of the last hour in which at least one probe failed. `down` must stay alive until the callback
// has run: the call answers later.
mndw::Status count_minutes_down(mndw::Plugin &plugin, int64_t now_ms, int &down) {
  char query[128];

  std::snprintf(query, sizeof query, "from=%lld&to=%lld&step=1m&fields=up", static_cast<long long>(now_ms - 3600000),
                static_cast<long long>(now_ms));

  return plugin.history_query("wan", query, [&down](const mndw::Result &result) {
    if (!result.ok()) {
      log_failure(result);
      return;
    }

    const mndw::json::Doc answer = mndw::json::Doc::parse(result.payload());

    down = 0;

    // A bucket with no samples has null here; it is not a number, so it is not counted.
    answer.root()["keys"][""]["up"]["avg"].each([&down](mndw::json::Value avg) {
      if (avg.is_number() && *avg.number() < 1.0) { down += 1; }
    });
  });
}

}  // namespace monitor
```

A C plugin calls `mndw_core_history_write_samples`, `mndw_core_history_write_event`, `mndw_core_history_query`,
`mndw_core_history_events` and `mndw_core_history_status`. They take the same series and payload as the C++ calls, then
a `tag` and a `call_id`. The result arrives as a `CALL_RESULT` event: the answer is in `event.payload` and an error in
`event.code`. A request payload over 1 MiB fails before it is sent. A read answer is at most 256 KiB, and a larger
one fails with `limit`.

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
The hook does not run when the plugin is off, crashed or blocked. A [removal script](/guides/removal-script) covers
these cases.
The host gives `on_shutdown` up to 20 seconds for `remove` and 5 seconds for other reasons. If the person keeps the
plugin data during deletion, the reason is `disable`; save state and leave device settings in place.

If an `on_shutdown` callback throws during `remove`, `run()` returns a nonzero status and mndwd reports `failed` after
deleting the plugin. Exceptions on other shutdown reasons are logged and do not change the process status.

Storage and RCI calls still work here, and programs that are already running still send their output and `on_exit`.
A new `start` or `capture` may fail with `closed`. Save what you need. The plugin ends as soon as no call of its own
waits for an answer; `run()` then returns. A timer does not keep it running: the host confirms a new timer at once,
so a timer set in `on_shutdown` never fires. The plugin does not wait for running programs: the host stops them. The
programs of the closed sockets are not stopped early; they run until the host stops every program at the end of
shutdown. The host waits at most `deadline_ms` (5,000 ms normally and 20,000 ms for `remove`) and then kills the
plugin.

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
| The C++ backend smoke plugin | 343,952 B | 455,900 B | 456,076 B |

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
`build-backend` first, so that the test runs the sanitizer build. The smoke plugin's
[`check/sanitize.sh`](https://github.com/Eralde/mndw/blob/master/plugins/tests/backend-cpp-smoke/check/sanitize.sh)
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

## Events in C++

Declare `"events": 1` in `hostServices` and an `events:` capability such as `events:wan`. Add `"storage": 1` to
`hostServices` too, because this example saves its cursor. This needs mndw 0.9; an older mndw does not start the plugin.
The person approves the topics. The SDK asks for one event at a time. `EventsSpec::topics` asks for topics, and
`EventsSpec::after` is the id of the last event handled. An empty `after` acts like no cursor. Save that id in storage
and pass it after a plugin restart. `EventsSubscription::topics()` and `dropped()` tell which topics the host granted.

`Plugin::events_subscribe` reports a call result and gives an `EventsSubscription`. Call `next` once to wait for an
item. After an event or `resync`, call `next` again. `EventsItem::Kind` is `event`, `resync`, `closed` or `canceled`;
`reason()` is `started` or `cursor_expired` for a resync. On `cursor_expired`, read the device state again before
continuing. For an event, `json()` is the event object, with unknown fields kept, and `id()` gives its cursor. For
`resync`, `json()` is empty and `reason()` gives the reason. Only one `next` may wait at a time; another call returns
`busy`.

A failed call or a `closed` item can mean that the host ended the subscription and freed its slot. Pause 60 seconds
before trying again. An event already queued before `close()` can arrive before the final `closed` item. Call `close()`
to end a subscription yourself; the overload can take a callback for the unsubscribe answer. `canceled` means the plugin
stopped or the connection ended; stop the reader.

The program reads the saved cursor at startup, saves changed ids at most once a minute and on shutdown, and waits 60
seconds after a closed stream or a refused call:

<!-- docs-check: file packages/mndw-core/tests/wrapper/docs_events_example.cpp -->
```cpp
#include "mndw.hpp"
#include "mndw_json.hpp"

#include <chrono>
#include <cstdio>
#include <string>
#include <string_view>

namespace events_guide {

class Reader {
 public:
  void install(mndw::Plugin &plugin) {
    plugin_ = &plugin;
    plugin.on_ready([this]() { load_cursor(); });
    plugin.on_shutdown([this](int64_t, std::string_view) {
      stopping_ = true;
      save_cursor(true);
    });
  }

 private:
  void report(std::string_view action, const mndw::Status &status) const {
    std::fprintf(stderr, "events %.*s: %s\n", static_cast<int>(action.size()), action.data(), status.name());
  }

  void start_save_timer() {
    save_timer_ = plugin_->every(60'000, [this]() { save_cursor(false); });
    if (!save_timer_.active()) { std::fprintf(stderr, "events save timer: could not be set\n"); }
  }

  void load_cursor() {
    const mndw::Status status = plugin_->storage_get("last-event-id.json", [this](const mndw::Result &result) {
      if (result.ok()) {
        const mndw::json::Doc document = mndw::json::Doc::parse(result.payload());
        const auto id = document.root()["id"].string();
        if (id.has_value()) {
          last_event_id_.assign(*id);
          saved_event_id_ = last_event_id_;
        }
        last_saved_at_ = std::chrono::steady_clock::now();
        subscribe();
        start_save_timer();
      } else if (result.code() == mndw::Code::not_found) {
        last_saved_at_ = std::chrono::steady_clock::now();
        subscribe();
        start_save_timer();
      } else {
        std::fprintf(stderr, "events storage_get: %.*s\n", static_cast<int>(result.message().size()),
                     result.message().data());
        retry(true);
      }
    });
    if (!status.ok()) {
      report("storage_get", status);
      retry(true);
    }
  }

  void subscribe() {
    if (stopping_) { return; }
    mndw::EventsSpec spec;
    spec.topics = {"wan"};
    if (!last_event_id_.empty()) { spec.after = last_event_id_; }
    const mndw::Status status = plugin_->events_subscribe(
        spec, [this](const mndw::Result &result, const mndw::EventsSubscription &subscription) {
          if (!result.ok()) {
            std::fprintf(stderr, "events subscribe: %.*s\n", static_cast<int>(result.message().size()),
                         result.message().data());
            retry(false);
            return;
          }
          read_next(subscription);
        });
    if (!status.ok()) {
      report("subscribe", status);
      retry(false);
    }
  }

  void read_next(mndw::EventsSubscription subscription) {
    const mndw::Status status = subscription.next([this, subscription](const mndw::EventsItem &item) mutable {
      if (item.kind() == mndw::EventsItem::Kind::event) {
        std::fprintf(stderr, "event: %.*s\n", static_cast<int>(item.json().size()), item.json().data());
        if (!item.id().empty()) {
          last_event_id_.assign(item.id());
          save_cursor(false);
        }
        read_next(subscription);
      } else if (item.kind() == mndw::EventsItem::Kind::resync) {
        if (item.reason() == "cursor_expired") {
          std::fprintf(stderr, "events cursor expired; read current WAN state\n");
        }
        read_next(subscription);
      } else if (item.kind() == mndw::EventsItem::Kind::closed) {
        retry(false);
      } else {
        stopping_ = true;
      }
    });
    if (!status.ok()) {
      report("next", status);
      retry(false);
    }
  }

  void retry(bool load_first) {
    if (stopping_) { return; }
    retry_timer_ = plugin_->after(60'000, [this, load_first]() {
      if (load_first) {
        load_cursor();
      } else {
        subscribe();
      }
    });
  }

  void save_cursor(bool force) {
    if (last_event_id_.empty() || last_event_id_ == saved_event_id_) { return; }
    const auto now = std::chrono::steady_clock::now();
    if (!force && now - last_saved_at_ < std::chrono::minutes(1)) { return; }
    if (save_in_flight_) {
      save_again_ = true;
      return;
    }

    const std::string snapshot = last_event_id_;
    mndw::json::Object document;
    document.set("id", snapshot);
    const std::string text = document.text();
    save_in_flight_ = true;
    save_again_ = false;
    const mndw::Status status =
        plugin_->storage_put("last-event-id.json", text, [this, snapshot](const mndw::Result &result) {
          save_in_flight_ = false;
          if (result.ok()) {
            saved_event_id_ = snapshot;
            last_saved_at_ = std::chrono::steady_clock::now();
          } else {
            std::fprintf(stderr, "events storage_put: %.*s\n", static_cast<int>(result.message().size()),
                         result.message().data());
          }
          if (result.ok() && (save_again_ || (stopping_ && last_event_id_ != saved_event_id_))) { save_cursor(true); }
        });
    if (!status.ok()) {
      save_in_flight_ = false;
      report("storage_put", status);
    }
  }

  mndw::Plugin *plugin_ = nullptr;
  mndw::Timer retry_timer_;
  mndw::Timer save_timer_;
  std::string last_event_id_;
  std::string saved_event_id_;
  std::chrono::steady_clock::time_point last_saved_at_{};
  bool save_in_flight_ = false;
  bool save_again_ = false;
  bool stopping_ = false;
};

}  // namespace events_guide

#ifndef MNDW_DOCS_EVENTS_TEST
int main() {
  events_guide::Reader reader;
  mndw::Plugin plugin;
  reader.install(plugin);
  return plugin.run();
}
#endif
```

### Send a notice

Declare `"events": 1` in `hostServices`. Sending needs no `events:` capability or subscription. `events_publish` returns
an immediate `Status`; its callback receives the host result. Do not send at plugin startup; mndw's event socket might
not be ready yet. The [Notices reference](/reference/host-api#notices) explains what each code means.

<!-- docs-check: file packages/mndw-core/tests/wrapper/docs_notice_example.cpp -->
```cpp
#include "mndw.hpp"

#include <cstdio>

void send_test_notice(mndw::Plugin &plugin) {
  const mndw::NoticeSpec notice{
      .key = "test",
      .level = mndw::NoticeLevel::info,
      .text = "Test notice from the plugin",
      .texts = {{"ru", "Проверочное сообщение от плагина"}},
  };
  const mndw::Status status = plugin.events_publish(notice, [](const mndw::Result &result) {
    if (!result.ok()) {
      std::fprintf(stderr, "notice failed (%s): %.*s\n", mndw_status_name(static_cast<mndw_status>(result.code())),
                   static_cast<int>(result.message().size()), result.message().data());
    }
  });
  if (!status.ok()) { std::fprintf(stderr, "notice failed (%s): notice was not queued\n", status.name()); }
}
```

## C

`mndw_core.h` is the C interface to the core, and `mndw_run` is its loop; `mndw.hpp` is built on them. A C plugin uses
`"language": "c"`, and `npx mndw create demo --type page --framework vanilla --backend c` creates one with a
`backend/src/main.c`. A longer sample is the [C smoke plugin](https://github.com/Eralde/mndw/tree/master/plugins/tests/backend-c-smoke).

Declare `"events": 1` in `hostServices` and an `events:` capability such as `events:wan`. Add `"storage": 1` to
`hostServices` too, because this example saves its cursor. This needs mndw 0.9; an older mndw does not start the plugin.
Call `mndw_core_events_subscribe` with topics, the saved cursor, and `window = 1`; the low-level C call keeps its window
argument. The call result has the subscription id and the granted and dropped topics. Save the last handled event id in
storage and pass it as `after` at the next start.

For `MNDW_EV_STREAM_DATA` with `MNDW_STREAM_EVENTS`, `MNDW_DATA_EVENT` carries the raw envelope
`{"type":"event","event":{...}}`; the event id is at `/event/id`. `MNDW_DATA_RESYNC` carries a resync envelope and
`event.reason` is `MNDW_RESYNC_STARTED` or `MNDW_RESYNC_CURSOR_EXPIRED`. Keep unknown event fields. Call
`mndw_core_stream_consumed` after your code has taken each item. With window 1, the host sends no next event until this
credit returns.

Call `mndw_core_events_unsubscribe` to end a stream yourself, then read the close event. A host or plugin close uses
`MNDW_EV_STREAM_CLOSED` with `MNDW_OK`; a plugin stop first gives `MNDW_EV_SHUTDOWN`, and a later connection end gives
`MNDW_EV_STREAM_CLOSED` with `MNDW_E_CLOSED`. Check immediate statuses and pause 60 seconds after a refused subscribe or
host close. Do not retry in a tight loop.

This whole program reads its cursor at startup, saves a changed cursor once a minute and on shutdown, and waits 60
seconds before subscribing after close or refusal:

<!-- docs-check: file packages/mndw-core/tests/docs_events_example.c -->
```c
#include <yyjson.h>
#include "mndw_core.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum {
  TAG_LOAD = 1,
  TAG_SAVE,
  TAG_SUBSCRIBE,
  TAG_UNSUBSCRIBE,
  TAG_SAVE_TIMER,
  TAG_RETRY_TIMER,
  TIMER_SAVE = 1,
  TIMER_RETRY,
};

typedef struct events_app {
  char last_event_id[128];
  char saved_event_id[128];
  char save_snapshot[128];
  uint64_t sid;
  uint64_t pending_calls;
  int save_pending;
  int save_again;
  int retry_armed;
  int retry_load;
  int stopping;
  int failed;
} events_app;

static void report_status(mndw_core *core, const char *action, mndw_status status) {
  fprintf(stderr, "events %s: %s: %s\n", action, mndw_status_name(status), mndw_core_error_text(core));
}

static int copy_id(char *destination, size_t capacity, const char *source, size_t length) {
  if (length >= capacity) { return 0; }
  memcpy(destination, source, length);
  destination[length] = '\0';
  return 1;
}

static mndw_status subscribe_events(mndw_core *core, events_app *app) {
  static const mndw_str topics[] = {MNDW_STR_INIT("wan")};
  uint64_t call_id = 0;
  const char *after = app->last_event_id[0] == '\0' ? NULL : app->last_event_id;
  const size_t after_len = after == NULL ? 0 : strlen(after);
  const mndw_status status = mndw_core_events_subscribe(core, topics, 1, after, after_len, 1, TAG_SUBSCRIBE, &call_id);
  if (status == MNDW_OK) { app->pending_calls += 1; }
  return status;
}

static mndw_status schedule_retry(mndw_core *core, events_app *app, int load_first) {
  if (app->stopping || app->retry_armed) {
    app->retry_load = load_first;
    return MNDW_OK;
  }
  uint64_t call_id = 0;
  const mndw_status status = mndw_core_timer_set(core, TIMER_RETRY, 60000, 0, TAG_RETRY_TIMER, &call_id);
  if (status == MNDW_OK) {
    app->pending_calls += 1;
    app->retry_armed = 1;
    app->retry_load = load_first;
  }
  return status;
}

static mndw_status save_cursor(mndw_core *core, events_app *app, int force) {
  if (app->last_event_id[0] == '\0' || strcmp(app->last_event_id, app->saved_event_id) == 0) { return MNDW_OK; }
  if (app->save_pending) {
    app->save_again = 1;
    return MNDW_OK;
  }
  if (!force) { return MNDW_OK; }

  yyjson_mut_doc *document = yyjson_mut_doc_new(NULL);
  if (document == NULL) { return MNDW_E_MEMORY; }
  yyjson_mut_val *root = yyjson_mut_obj(document);
  yyjson_mut_doc_set_root(document, root);
  if (root == NULL || !yyjson_mut_obj_add_str(document, root, "id", app->last_event_id)) {
    yyjson_mut_doc_free(document);
    return MNDW_E_MEMORY;
  }
  size_t payload_len = 0;
  char *payload = yyjson_mut_write(document, YYJSON_WRITE_NOFLAG, &payload_len);
  yyjson_mut_doc_free(document);
  if (payload == NULL) { return MNDW_E_MEMORY; }

  memcpy(app->save_snapshot, app->last_event_id, strlen(app->last_event_id) + 1);
  uint64_t call_id = 0;
  const mndw_status status = mndw_core_storage_put(core, "last-event-id.json", sizeof("last-event-id.json") - 1,
                                                   payload, payload_len, TAG_SAVE, &call_id);
  free(payload);
  if (status == MNDW_OK) {
    app->pending_calls += 1;
    app->save_pending = 1;
    app->save_again = 0;
  }
  return status;
}

static mndw_status load_cursor(mndw_core *core, events_app *app) {
  uint64_t call_id = 0;
  const mndw_status status =
      mndw_core_storage_get(core, "last-event-id.json", sizeof("last-event-id.json") - 1, TAG_LOAD, &call_id);
  if (status == MNDW_OK) { app->pending_calls += 1; }
  return status;
}

static void schedule_or_fail(mndw_core *core, events_app *app, const char *action, mndw_status status, int load_first) {
  if (status == MNDW_OK) { return; }
  report_status(core, action, status);
  if (status == MNDW_E_CLOSED) {
    app->stopping = 1;
    return;
  }
  const mndw_status retry_status = schedule_retry(core, app, load_first);
  if (retry_status != MNDW_OK) {
    report_status(core, "retry timer", retry_status);
    app->failed = 1;
  }
}

static int on_event(mndw_core *core, const mndw_event *event, void *user) {
  events_app *app = user;
  if (event->kind == MNDW_EV_HELLO) {
    mndw_status status = mndw_core_ready(core);
    if (status != MNDW_OK) {
      report_status(core, "ready", status);
      app->failed = 1;
      return 1;
    }
    status = load_cursor(core, app);
    schedule_or_fail(core, app, "storage_get", status, 1);
    uint64_t timer_call = 0;
    status = mndw_core_timer_set(core, TIMER_SAVE, 60000, 60000, TAG_SAVE_TIMER, &timer_call);
    if (status == MNDW_OK) {
      app->pending_calls += 1;
    } else {
      report_status(core, "save timer", status);
    }
  } else if (event->kind == MNDW_EV_CALL_RESULT) {
    if (app->pending_calls > 0) { app->pending_calls -= 1; }
    if (event->tag == TAG_LOAD) {
      if (event->code == MNDW_OK) {
        yyjson_doc *document = yyjson_read(event->payload.ptr, event->payload.len, YYJSON_READ_NOFLAG);
        yyjson_val *id = document == NULL ? NULL : yyjson_obj_get(yyjson_doc_get_root(document), "id");
        if (yyjson_is_str(id) &&
            !copy_id(app->last_event_id, sizeof(app->last_event_id), yyjson_get_str(id), yyjson_get_len(id))) {
          fprintf(stderr, "events cursor is too long\n");
          app->failed = 1;
        }
        if (yyjson_is_str(id)) { memcpy(app->saved_event_id, app->last_event_id, strlen(app->last_event_id) + 1); }
        yyjson_doc_free(document);
        if (!app->stopping) { schedule_or_fail(core, app, "subscribe", subscribe_events(core, app), 0); }
      } else if (event->code == MNDW_E_NOT_FOUND) {
        if (!app->stopping) { schedule_or_fail(core, app, "subscribe", subscribe_events(core, app), 0); }
      } else {
        report_status(core, "storage_get result", event->code);
        if (!app->stopping) { schedule_or_fail(core, app, "retry timer", schedule_retry(core, app, 1), 1); }
      }
    } else if (event->tag == TAG_SUBSCRIBE) {
      if (event->code == MNDW_OK && event->sid > 0) {
        app->sid = event->sid;
        if (app->stopping) {
          uint64_t call_id = 0;
          const mndw_status status = mndw_core_events_unsubscribe(core, app->sid, TAG_UNSUBSCRIBE, &call_id);
          if (status == MNDW_OK) {
            app->pending_calls += 1;
          } else if (status != MNDW_E_STATE && status != MNDW_E_CLOSED) {
            report_status(core, "late unsubscribe", status);
            app->failed = 1;
          }
        }
      } else if (!app->stopping) {
        report_status(core, "events.subscribe result", event->code);
        schedule_or_fail(core, app, "retry timer", schedule_retry(core, app, 0), 0);
      }
    } else if (event->tag == TAG_SAVE) {
      app->save_pending = 0;
      if (event->code == MNDW_OK) {
        memcpy(app->saved_event_id, app->save_snapshot, strlen(app->save_snapshot) + 1);
      } else {
        report_status(core, "storage_put result", event->code);
      }
      if (event->code == MNDW_OK &&
          (app->save_again || (app->stopping && strcmp(app->last_event_id, app->saved_event_id) != 0))) {
        const mndw_status status = save_cursor(core, app, 1);
        if (status != MNDW_OK) { report_status(core, "storage_put", status); }
      }
    } else if (event->tag == TAG_SAVE_TIMER) {
      if (event->code != MNDW_OK) { report_status(core, "save timer", event->code); }
    } else if (event->tag == TAG_RETRY_TIMER) {
      if (event->code != MNDW_OK) {
        app->retry_armed = 0;
        report_status(core, "retry timer", event->code);
      }
    } else if (event->code != MNDW_OK && event->tag != TAG_UNSUBSCRIBE) {
      report_status(core, "host call", event->code);
    }
    if (app->stopping && app->pending_calls == 0) { return 1; }
  } else if (event->kind == MNDW_EV_TIMER) {
    if (event->id == TIMER_SAVE && !app->stopping) {
      const mndw_status status = save_cursor(core, app, 1);
      if (status != MNDW_OK) { report_status(core, "storage_put", status); }
    } else if (event->id == TIMER_RETRY) {
      app->retry_armed = 0;
      if (!app->stopping) {
        const mndw_status status = app->retry_load ? load_cursor(core, app) : subscribe_events(core, app);
        schedule_or_fail(core, app, app->retry_load ? "storage_get" : "subscribe", status, app->retry_load);
      }
    }
  } else if (event->kind == MNDW_EV_STREAM_DATA && event->stream_kind == MNDW_STREAM_EVENTS && event->sid == app->sid) {
    if (event->data_kind == MNDW_DATA_RESYNC) {
      if (event->reason == MNDW_RESYNC_CURSOR_EXPIRED) {
        fprintf(stderr, "events cursor expired; read current WAN state\n");
      }
    } else if (event->data_kind == MNDW_DATA_EVENT) {
      yyjson_doc *document = yyjson_read(event->payload.ptr, event->payload.len, YYJSON_READ_NOFLAG);
      yyjson_val *item = document == NULL ? NULL : yyjson_obj_get(yyjson_doc_get_root(document), "event");
      yyjson_val *id = yyjson_is_obj(item) ? yyjson_obj_get(item, "id") : NULL;
      if (yyjson_is_str(id) &&
          !copy_id(app->last_event_id, sizeof(app->last_event_id), yyjson_get_str(id), yyjson_get_len(id))) {
        fprintf(stderr, "events cursor is too long\n");
        app->failed = 1;
      }
      yyjson_doc_free(document);
    }
    const mndw_status status = mndw_core_stream_consumed(core, event->sid);
    if (status != MNDW_OK) {
      report_status(core, "stream credit", status);
      app->failed = 1;
      return 1;
    }
  } else if (event->kind == MNDW_EV_STREAM_CLOSED && event->stream_kind == MNDW_STREAM_EVENTS &&
             event->sid == app->sid) {
    app->sid = 0;
    if (event->code == MNDW_E_CLOSED) {
      app->stopping = 1;
    } else if (!app->stopping) {
      schedule_or_fail(core, app, "retry timer", schedule_retry(core, app, 0), 0);
    }
  } else if (event->kind == MNDW_EV_SHUTDOWN) {
    app->stopping = 1;
    const mndw_status status = save_cursor(core, app, 1);
    if (status != MNDW_OK) { report_status(core, "storage_put", status); }
    if (app->pending_calls == 0) { return 1; }
  } else if (event->kind == MNDW_EV_END) {
    return 1;
  }
  return app->failed;
}

#ifndef MNDW_DOCS_EVENTS_TEST
int main(void) {
  mndw_core *core = NULL;
  events_app app = {0};
  const mndw_status created = mndw_core_create(MNDW_CORE_ABI, &core);
  if (created != MNDW_OK) {
    fprintf(stderr, "mndw core: %s\n", mndw_status_name(created));
    return 1;
  }
  const mndw_status status = mndw_run(core, 3, on_event, &app);
  mndw_core_destroy(core);
  return status == MNDW_OK && !app.failed ? 0 : 1;
}
#endif
```

### Send a notice {#send-a-notice-in-c}

Declare `"events": 1` in `hostServices`. Sending needs no `events:` capability or subscription. The call returns
immediately; read `MNDW_EV_CALL_RESULT` for the host's code and message. Do not send at plugin startup; mndw's event
socket might not be ready yet. The [Notices reference](/reference/host-api#notices) explains what each code means.

<!-- docs-check: file packages/mndw-core/tests/docs_notice_example.c -->
```c
#include "mndw_core.h"

#include <stdio.h>

enum { TAG_NOTICE = 1 };

void send_test_notice(mndw_core *core) {
  static const mndw_translation texts[] = {
      {MNDW_STR_INIT("ru"), MNDW_STR_INIT("Проверочное сообщение от плагина")},
  };
  uint64_t call_id = 0;
  const mndw_status status =
      mndw_core_events_publish(core, MNDW_LIT("test"), MNDW_LIT("info"), MNDW_LIT("Test notice from the plugin"), texts,
                               1, TAG_NOTICE, &call_id);
  if (status != MNDW_OK) {
    fprintf(stderr, "notice failed (%s): %s\n", mndw_status_name(status), mndw_core_error_text(core));
  }
}

void report_notice_result(FILE *output, const mndw_event *event) {
  if (event->kind != MNDW_EV_CALL_RESULT || event->tag != TAG_NOTICE || event->code == MNDW_OK) { return; }
  const char *message = event->message.ptr == NULL ? "" : event->message.ptr;
  fprintf(output, "notice failed (%s): %.*s\n", mndw_status_name(event->code), (int)event->message.len, message);
}
```
