# CLI commands

Install `@mndw/cli` in your plugins project as described in [project setup](/guides/project-setup). Run commands with
`npx mndw` from that project, passing the plugin folder as `<plugin-dir>`.

| Command | Purpose | Guide |
| --- | --- | --- |
| `create` | `npx mndw create <name>` scaffolds a widget or page. | [Project setup](/guides/project-setup) |
| `dev` | `npx mndw dev <plugin-dir>` runs a plugin with the development host. | [Local development](/guides/local-development) |
| `test-backend` | `npx mndw test-backend <plugin-dir> --scenario <file> [-- <command>...]` runs a hosted backend under the test host. | [`mndw test-backend`](#mndw-test-backend) |
| `validate` | `npx mndw validate <plugin-dir>` checks its manifest, entry, and locale catalogs. | [Validation and packaging](/guides/validation-and-packaging) |
| `pack` | `npx mndw pack <plugin-dir>` builds the frontend and stages runtime files in `dist/`. | [Validation and packaging](/guides/validation-and-packaging) |
| `zip` | `npx mndw zip <plugin-dir> [--target <target>]` creates an upload archive; a Go backend needs `--target mipsel\|mips\|aarch64\|all`. | [Validation and packaging](/guides/validation-and-packaging) |

For example, validate and package the `hello-widget` plugin folder from the plugins project:

```sh
npx mndw validate hello-widget
npx mndw pack hello-widget
npx mndw zip hello-widget
```

## `mndw test-backend`

```sh
npx mndw test-backend <plugin-dir> --scenario <file> [--daemon <path>] [-- <command> [args...]]
```

Runs the plugin's hosted backend under the test host: the real `mndwd` host with scripted programs and a fake clock,
and no router. The test host is a mode of `mndwd backend host`; the command starts it, waits until it listens, runs
your test against it and stops it. Linux and macOS only; on Windows the host prints one line and exits, and the
command exits with its code.

The backend must be a hosted one: `backend.kind` is `"service"` and `backend.runtime` is `"native-guest"` or `"embedded-lua"`.
Any other backend is refused with an error that names the field.

| Option | Meaning |
| --- | --- |
| `--scenario <file>` | Required. The scenario file: what each program prints and when, and how it exits. |
| `--daemon <path>` | The `mndwd` binary to run. |
| `-- <command> [args...]` | A test to run against the host. `--` is required; everything after it is the command. A command given without `--` is refused. |

**Which `mndwd`.** The first that applies:

1. `--daemon <path>`;
2. the `MNDW_DAEMON_BINARY` environment variable;
3. the binary shipped with `@mndw/cli` for your platform.

A path that does not exist or is not a regular file is an error that names the path and which of the three it came from.

**With a command.** The command runs with your environment plus `MNDW_TEST_BACKEND_SOCKET`, the Unix socket of the
test host. The test sends HTTP and WebSocket requests for the plugin's routes to that socket. When the command
ends, the host is stopped and `mndw test-backend` exits with the command's exit code (1 if a signal killed it).

```sh
npx mndw test-backend my-plugin --scenario test/scenario.json -- node test/check.js
```

**Without a command.** It prints `test host ready on <socket>` and runs until SIGINT or SIGTERM, then stops the host.
Use the printed socket from another terminal.

The host is stopped with SIGTERM, and with SIGKILL if it is still running after 5 s. A second SIGINT or SIGTERM
makes it SIGKILL at once. The host also exits when `mndw test-backend` dies
without cleaning up (for example, killed with SIGKILL by a CI timeout); the temp directories stay in that case.

**Exit codes.**

| Code | When |
| --- | --- |
| the command's | A command was given and it ended on its own. |
| 0 | No command was given and you stopped it with SIGINT or SIGTERM. |
| the host's | The host exited before it was ready (a non-zero code; 1 for code 0 or a signal). |
| 1 | The command was killed by a signal; you stopped it with SIGINT or SIGTERM while the command ran or before the host was ready; the host died while the command ran; the host was not ready after 10 s; or any usage error (not a hosted backend, missing binary or scenario, a socket path of 100 bytes or more, `--daemon` or the scenario not being a regular file). |

The host's own messages go to the standard error of `mndw test-backend`. The socket lives in a temporary directory
that is removed when the command ends; when its path is too long, set `TMPDIR` to a shorter directory.

### The test host

The test host exposes `POST /_mndw/test/clock` on the same Unix socket as the plugin routes. Send a JSON body with a
non-negative `advanceMs` value; a successful step answers with the new time, for example
`{"nowMs":5000}`. Other methods return 405, and a missing field or invalid body returns 400. The fake clock starts
at the Unix epoch, so `mndw.time()` returns epoch time plus the steps you send.

```sh
curl --unix-socket "$MNDW_TEST_BACKEND_SOCKET" -H 'content-type: application/json' \
  -d '{"advanceMs":5000}' http://localhost/_mndw/test/clock
```

The host fires timers due at the new time before it answers. The plugin's timer handlers run just after the
response, so poll the route or state your test is checking until it reflects the step.

Each scenario file describes one program by name. Output delays are relative to the preceding output line; the
optional exit delay is relative to the last output. For example:

```json
{
  "program": "traceroute",
  "output": [
    { "afterMs": 1000, "stdout": "hop 1\n" },
    { "afterMs": 1000, "stdout": "hop 2\n" }
  ],
  "exit": { "afterMs": 0, "code": 0 }
}
```

`"notFound": true` makes the named program fail to start as if it were missing.
`startDelayMs` uses real time and counts against the host's real start timeout.
Each output entry may write `stdout` or `stderr`; without an `exit` entry, the program runs until it is stopped.
The plugin's own `backend/` paths run locally; bare program names match the scenario file and run scripted.

When running `mndwd backend host --test` by hand, keep its stdin open so the host stays alive; for example, pipe
from `tail -f /dev/null`. `mndw test-backend` holds that pipe for you.
