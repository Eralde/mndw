# Backend logs

A backend's log is the text it writes to standard error. `mndwd` keeps the last lines of it for each plugin and shows
them when the backend fails. The space is small: 4,096 bytes and 64 lines. This page says what is kept, where to read
it, and how to write lines that are still useful when the space is full.

The rules are the same for every language: Go, Lua, Nim, C++ and C.

## The rules

1. **Write to standard error only.** Standard output is not a log. See [Standard output](#standard-output).
2. **One line per event.** A newline inside a message makes two lines out of it. Do not write a stack trace or
   another program's error output as it is. Write one line that says what failed and why.
3. **A timestamp is allowed, not required.** The log has no time of its own, so a date can help. It also costs about
   20 of the 4,096 bytes on every line.
4. **No plugin name at the start of a line.** The log belongs to one plugin, so the name says nothing. A line that
   passes on the output of another program may start with that program's name, such as `ttyd: ...`.
5. **No secrets.** `mndwd` hides some of them, but not all. See [What is hidden](#what-is-hidden).

## Where to read the log

- **Settings → Plugins.** When an enabled plugin's backend is not running (it failed, or it waits for the next
  attempt to start), open the plugin's row: its details show **Recent error output**. While the backend is starting
  or ready, the row does not show it.
- **Settings → Diagnostics → Download diagnostics.** The file lists every plugin with a `service` backend. The lines
  are in `supervisor.recentStderr` of the plugin's entry, in any state of the backend.
- **`mndw dev`.** The local `mndwd` keeps the log in the same way. Read it in the local dashboard, in the same
  two places.
- **`npx mndw test-backend`.** There is no kept log here. The lines of a Lua, Nim, C++ or C backend go straight to
  the terminal, as part of the standard error of `mndw test-backend`.

## What is kept

`mndwd` keeps the log of a `service` backend in memory, one log per plugin.

- **The size is 4,096 bytes and 64 lines**, whichever is reached first. When the log is full, the oldest text goes
  first. If the byte limit is reached in the middle of a line, the rest of that line goes too, so every line kept is
  whole. A line of 4,096 bytes or more is never kept.
- **It fills fast.** About 50 lines of 80 bytes fill it. One stack trace can push out everything before it.
- **Blank lines are dropped**, and spaces at the start and the end of a line are removed.
- **Each start of the backend gets a new, empty log.** After a crash, the log still shows the run that failed. It
  stays until `mndwd` starts the backend again. So the lines that explain a failure must be the last ones the backend
  writes before it exits.
- **The log is lost when `mndwd` restarts.** It is not written to a file.

### What is hidden

Before `mndwd` shows a line, it replaces some text with `[redacted]`:

- **the rest of the line** after `authorization`, `cookie` or `x-ndma-tkn` (the router's session token) and a `=` or
  `:`. `Authorization: Bearer abc123` becomes `Authorization: [redacted]`, and `Cookie: a=b; c=d` becomes
  `Cookie: [redacted]`;
- **one value** after `password`, `passwd`, `token` or `secret` and a `=` or `:`. A value ends at the next space. A
  value that starts with a quote ends at the closing quote. The word `Bearer` or `Basic` before a value goes with it.
  `token=abc123` becomes `token=[redacted]`, `"password": "two words"` becomes `"password": [redacted]`, and
  `access_token: Bearer abc123` becomes `access_token: [redacted]`;
- every NUL byte.

The seven names are found in upper or lower case, and at the end of a longer name: `Set-Cookie`,
`Proxy-Authorization` and `client_secret` are covered. There may be spaces around the `=` or `:`, and a quote
between the name and the sign.

Harmless lines change too. `authorization: denied for user bob` becomes `authorization: [redacted]`, and
`bad token: abc at line 3` becomes `bad token: [redacted] at line 3`. There is one exception: after `token`, a value
with no letter and no digit stays, so `bad token: } at line 3` is not changed.

Secrets still get through:

- a token with none of these names before it;
- a name with no `=` or `:` right after it, such as `secret_key=abc123` or `cookies: sid=abc123`;
- a value with spaces inside text that is itself quoted: `\"password\":\"two words\"` keeps `words`.

So do not rely on it. Do not write passwords, tokens or cookies to the log at all.

### Standard output

- **Go and other backends that listen on the socket themselves:** `mndwd` does not keep standard output. Text written
  there is lost.
- **Nim, C++ and C backends** (the `native-guest` runtime): standard output does reach the log, together with
  standard error. Do not use it for logging. Libraries print there, and C holds that text back until its buffer is
  full, so the lines arrive late and out of order.
- **Lua backends** (the `embedded-lua` runtime) have no standard output. `print` writes to the log.
- **`exec` routes:** standard output is the response. See [Exec routes](#exec-routes).

## A program your backend starts

If your backend starts another program and passes its error output on to the log, that program can fill the log on
its own. A program that fails in a loop pushes out all of your backend's lines.

- Start each line with the program's name, so the reader knows who wrote it.
- Pass on few lines, and cut long ones. The built-in terminal plugin passes on at most 8 lines of `ttyd` in 10
  minutes, each cut to 120 bytes. When it has left lines out, it writes one line that says how many.
- When the program fails, write one line with the last line of its error output. Do not write the whole output.

## Go

Go's `log` package writes to standard error, one line per call, and adds a date and a time to each line:
`2026/12/10 14:03:07 `, 20 bytes. Keep them, or call `log.SetFlags(0)` at the start of `main` to save the space.

Good: a failed start as one line.

```go
if err := httpapi.Run(ctx); err != nil {
	log.Fatalf("start failed: %v", err)
}
```

Bad: the same failure with a stack trace. The trace takes many lines, and it says less than the error does.

```go
if err := httpapi.Run(ctx); err != nil {
	fmt.Fprintf(os.Stderr, "start failed: %v\n%s", err, debug.Stack())
	os.Exit(1)
}
```

A panic that nothing recovers writes a long trace too, one block for each goroutine. Return an error from the code
that can fail, and log it in one place.

## Lua

A Lua backend has two ways to write a line. Both write one line per call.

- `mndw.log(text)` writes `text`.
- `print(...)` writes its arguments with a tab between them.

When a handler fails with an error, `mndwd` writes one line for you. It holds the kind of the handler, the route's
number, the message and, when the error came through other functions, those functions:

```text
lua http route=1: /path/to/demo/backend/main.lua:3: no such host | main.lua:3 in load <- main.lua:6 in <main>
```

The message starts with the full path of the script. On a router that path is long, and it comes out of the 4,096
bytes on every such line.

You do not need to catch an error only to log it.

Good: a program that did not start, as one line.

```lua
local proc, code, message = mndw.process.start({path = "iperf3", args = {"-s"}})

if proc == nil then
  mndw.log("start iperf3: " .. code .. ": " .. message)
end
```

Bad: all the error output of a program that ended. `exit` is the value that `proc:wait()` returned. The text can be
many lines long.

```lua
print(exit.stderr)
```

### Lines that are dropped

A Lua backend's lines wait in a queue of 64 lines before they are written. A line that finds the queue full is
dropped. This happens when the code writes many lines at once, for example one line for each item of a long list.

`mndwd` counts the dropped lines. To read the count, download the diagnostics (**Settings → Diagnostics → Download
diagnostics**) while the backend is ready, find the plugin's entry, and read `live.data.counters.log_lines_dropped`.
If it is not 0, write fewer lines: one line with a count instead of one line per item.

See the [Lua backend guide](/guides/lua-backend) for the rest of the Lua API.

## Nim

The Nim SDK has no logging function of its own. Use `stderr.writeLine` from Nim's standard library. It writes one
line per call.

Good: a program that did not start, as one line. `service` is the value that `newBackend()` returned.

```nim
try:
  server = await service.startProcess(ProcessSpec(path: "iperf3", args: @["-s"]))
except HostError as error:
  stderr.writeLine("start iperf3: " & error.msg)
```

Bad: all the error output of a program that ended.

```nim
let exit = await server.wait()
stderr.write(exit.stderr)
```

Do not use `echo` for logging: it writes to standard output.

See the [Nim backend guide](/guides/nim-backend) for the rest of the Nim SDK.

## C++

Use `std::fprintf(stderr, ...)` and end each call with `\n`. Do not include `<iostream>`: it makes the binary much
larger. See [Size and memory](/guides/cpp-backend#size-and-memory).

Good: a program that did not start, as one line.

```cpp
plugin.start(spec, [](const mndw::Result &result, mndw::Process) {
  if (!result.ok()) {
    const std::string_view why = result.message();
    std::fprintf(stderr, "start iperf3: %.*s\n", static_cast<int>(why.size()), why.data());
  }
});
```

Bad: all the error output of a program that ended. `exit.stderr_tail()` can hold many lines.

```cpp
process.on_exit([](const mndw::Exit &exit) {
  const std::string_view tail = exit.stderr_tail();
  std::fprintf(stderr, "%.*s", static_cast<int>(tail.size()), tail.data());
});
```

`mndw.hpp` writes some lines itself. They start with `mndw:`.

- One line for an exception that leaves a callback, with the exception's text.
- One line for each of the first eight mistakes in a call (`state`, `argument` or `limit`), and then one line that
  says that the next ones are not written.

See [Errors](/guides/cpp-backend#errors) in the C and C++ backend guide.

## Exec routes

An `exec` route has no kept log. Its command runs once for each request, and its standard output is the response.

`mndwd` reads the first 4,096 bytes of the command's standard error. It uses them only when the command fails (ends
with a code other than 0), and only under `mndw dev`: there the error that the page gets has the text in
`details.stderr`, with the same words [hidden](#what-is-hidden). On a router the text is thrown away.

So an `exec` command writes its error to standard error, in one line, and ends with a code other than 0:

```sh
echo "read /proc/uptime: no such file" >&2
exit 1
```

See the [shell backend guide](/guides/shell-backend).
