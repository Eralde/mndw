# Local development

Run a plugin from source with the public CLI. Start in the plugins project that contains the plugin folder.

```sh
npx mndw dev hello-widget
```

`mndw dev` builds Go, Nim, C, and C++ backends when it starts and rebuilds them after backend source changes. Native
dev rebuilds omit LTO; `mndw build-backend` and `mndw zip` keep LTO enabled. Go backends need Go, C/C++ need Zig
0.17.1, and Nim needs Nim 2.4.2 plus Zig 0.17.1. Native backend builds need Linux. On another host, `mndw dev`
warns once, skips the native build, and still starts the frontend.

To build a backend explicitly or for a different plugin, use `mndw build-backend` from its directory or pass that
directory:

```sh
npx mndw build-backend
npx mndw build-backend ../other-plugin
```

The CLI starts a local `mndwd` daemon, the packaged host UI, and Vite serving your plugin source. Vite provides HMR
(hot module replacement) while you edit the frontend. A plugin remount resets its in-memory state.

Without a device address, the host uses a stub device. To use a router, pass its IP address, `host[:port]`, or HTTP(S)
URL with `--addr <device>`. The address overrides `MNDW_HOST_DEVICE` from your environment.

```sh
npx mndw dev hello-widget --addr 192.168.1.1
```

The local daemon listens on port `9090` by default. Vite serves the local UI on port `5173`. Set `--port` or
`--ui-port` if either port is already in use. The local host proxies device RCI and authentication requests through
the daemon, so use an address reachable from your computer.

## Content security policy

The host that `mndw dev` serves sends the same content security policy as `mndwd` on a device, so code that the browser
would block there is blocked while you work: `eval`, scripts from other sites and `onclick="…"` attributes. The page may
be opened as `localhost` or as `127.0.0.1`. There is no switch to turn the policy off. The browser console names each
violation; the [content security policy guide](/guides/content-security-policy) lists what is blocked and what to write
instead.

## Run system programs on the router

A hosted backend (Lua or Nim) often starts system programs such as `traceroute`. Your computer may not have them, or
may have a different version. With `--ssh`, the local backend runs those programs on the router and everything else on
your computer:

```sh
npx mndw dev my-plugin --addr 192.168.1.1 --ssh root@192.168.1.1
npx mndw dev my-plugin --addr 192.168.1.1 --ssh root@192.168.1.1:2222
```

What runs where:

- A program named in `exec:` (and, under `exec:*`, any path outside `backend/`) runs on the router. The `exec:`
  check is the same as on a device.
- Files in the plugin's own `backend/`, such as `./run.sh`, run on your computer, like the backend itself, the host
  and the local daemon.
- RCI requests go to the router named by `--addr`, with or without `--ssh`.

`--ssh` needs an OpenSSH client and key-based SSH access to the router's Entware: `ssh root@192.168.1.1 true` must
work without a password prompt. The router's login shell must run POSIX `sh` scripts, as Keenetic's does.

The CLI opens one SSH connection when it starts and runs `true` through it. If that fails, the CLI stops before it
starts anything else and prints ssh's own message. Every program then runs over this connection, and the CLI closes
it when you stop `mndw dev`. It does not reconnect: if the connection drops, the next program start fails with "the
SSH connection is gone; restart `mndw dev`".

The connection's control socket is in its own short directory under `TMPDIR`. A Unix socket path has a length limit.
If your `TMPDIR` is too long, the CLI stops and names `TMPDIR`; start it with `TMPDIR=/tmp`.

### Limits

- At most 8 programs run on the router at once. A ninth start fails with `limit`: one SSH connection holds 10
  sessions, and the stop calls need one more.
- A start waits for the router for at most 10 s, after a connection check of up to 3 s. After that, the start fails
  with `internal`, and the terminal prints the run's token, so you can find the program on the router.
- Programs are found only in Entware's `/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin`, as on a device, so a bare
  name runs the same program as the installed plugin. A missing program fails with `not_found`, and the message names
  the program and these directories.
- A program runs as the SSH user, and its timing includes the network. `--ssh` shows real output; it does not replace
  a test on the device.
- If the connection drops, the CLI cannot stop the program on the router. A program that writes output stops at its
  next write; a silent one keeps running. The terminal prints its process group, so you can stop it yourself.
- `process.signal` reaches the program's whole process group, as for a local run. Sending a signal to the program's
  process alone is not supported under `--ssh` yet.

### Differences from a device

- A program that exits by itself with a code from 129 to 192 is reported as stopped by a signal (code − 128). The
  shell on the router cannot tell the two apart.
- If the program file exists but cannot start (its loader or `#!` interpreter is missing), the start succeeds. The
  program then exits with code 127 or 126. On a device the start itself fails with `not_found` or `permission`.
- A run whose connection drops ends as an exit with code -1 and no signal. The terminal says why.
- A cancel that arrives while a start waits for the router takes effect when the start answers.

### Record a run as a test scenario

With `--ssh`, `--record <program>` also saves every run of that program as a scenario file. `mndw test-backend` can
replay the file without a router:

```sh
npx mndw dev my-plugin --addr 192.168.1.1 --ssh root@192.168.1.1 --record traceroute
```

Use the plugin to start the program. Each run goes to `test/scenarios/traceroute-1.json`, `traceroute-2.json` and so
on in the plugin folder; an existing file is never replaced. The terminal prints each saved path. Rename the files
to describe the case, for example `normal.json` or `unreachable.json`.

A scenario holds each output line with the delay before it and its stream, then the exit code:

- A run that the plugin stops is saved without an exit, so its replay runs until the test stops it.
- A program that is missing on the router is saved with `"notFound": true`.
- A run whose connection drops is not saved.
- A run with more than 10,000 lines or 4 MiB of output is not saved; the plugin still gets all of it, and the
  terminal says so. Record a bounded run, such as `ping -c 3`, instead of an endless one.
- A scenario holds text: bytes that are not valid UTF-8 are saved as U+FFFD, and the terminal says so.

Delays include the network, so a recording carries a few milliseconds of jitter. A program outside `exec:` fails
with `not_permitted` and is never started, so you cannot record "not found" with an undeclared name. To record it,
declare a second name that does not exist on the router, record that name, then set `"program"` in the saved file.

## Data between runs

`mndw dev` keeps its data in the `.dev-data` folder inside the plugin folder: what the backend saved, what the plugin
keeps in `ctx.storage.shared`, the history and the samples of Background telemetry, the menu, the palette, which plugins
are on, the access you granted, and plugins you uploaded. The next run continues with it. To delete it and start clean:

```sh
npx mndw dev hello-widget --fresh
```

Git ignores the folder, and `mndw zip` does not pack it. Do not send it to others: it holds everything your backend
saved and can hold the hardware addresses of devices in your network. The sign-in for background router access is
not kept.

The history and the samples of Background telemetry are in `.dev-data/rrd`, and `--fresh` deletes them too. If you set
`MNDW_RRD_DIR`, they are in that folder instead, and `--fresh` leaves it.

Only one `mndw dev` can run for a plugin at a time.

`ctx.storage.instance` is not in this folder. The browser keeps it for each address, so `localhost:5173` and
`127.0.0.1:5173` have separate data, and `--fresh` does not delete it. `ctx.storage.shared` is in the folder, so it is
the same on both addresses and `--fresh` deletes it.

`--fresh` does not clear the values that the browser itself still holds from before mndw 0.9, when `ctx.storage.shared`
lived in the browser (`localStorage` keys that start with `mndw:plugin:<name>:shared:`). The first time the host finds
the device without shared data, it copies those values to the device, so after `--fresh` they can come back. To start
with nothing, also clear the site data of the address in the browser.

## Reload behavior

Vite watches plugin frontend files and refreshes the running page as you edit. The plugin may remount, so its
in-memory state resets. The CLI watches backend sources and declared command files. It rebuilds Go, Nim, C, and C++
backends when needed, restarts a service after a successful build, then reloads the host. Native dev rebuilds call the
CLI builder directly and do not run custom `backendBuildScript` hooks. A failed build does not trigger a reload; fix
the error and save again.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| RCI requests use a stub response | Pass the router address with `--addr`, or set `MNDW_HOST_DEVICE`. Check that the address is reachable from your computer. |
| The local page does not load | Check the CLI output and try another `--ui-port` if port `5173` is busy. |
| The daemon does not start because its platform package is missing | Reinstall `@mndw/cli` with optional packages enabled. If npm reused a lockfile from another OS, follow the [platform package fix](/guides/project-setup). |
| A backend plugin fails on Windows | Run backend development in WSL. See the [Windows guide](/guides/windows). |
| A Go backend does not rebuild | Check the Go error in the terminal, fix it, and save the source again. |

The daemon port defaults to `9090`; set `--port` if another process is using it.
