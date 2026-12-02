# Host prototype (TASK-183, phase 1)

The frame-only host of TASK-183's phase 1, its empty Nim guest, the plugin that wraps both, and the scripts for
the measurements M1-M4 (spec `docs/superpowers/specs/2026-12-01-mndwd-backend-interface-design.md`, section 10,
"The measurement plan"). Everything here except `measure.sh` is deleted when phase 2 starts.

| Path | What |
| --- | --- |
| `guest/guest.nim` | the empty guest: `hello`, `ready`, a fixed JSON body for `GET state`, check 11's error for every WebSocket message |
| `build-guest.sh` | builds the guest for aarch64, mips and mipsel into `out/host-proto/guest-<arch>` |
| `plugin/` | the plugin `host-proto`: an empty widget and `backend/run.sh`, which starts the installed mndwd as `backend host --guest backend/guest` |
| `measure.sh` | memory, CPU ticks, context switches and descriptors of every process involved, one line each (BusyBox `ash`) |
| `m4.sh` | ten starts of a plugin's backend on fresh sockets: the time from the start to the socket |

From the example `plugins/examples/traceroute-widget/check/`:

| Path | What |
| --- | --- |
| `bench.js` | latency from the development machine: `GET state` and echo round trips, start to `started`, hop delays; `--echo-only`, `--count N`, `--rate R --seconds T`. One JSON line |
| `pack-copies.js` | `(--zip <in.zip> \| --dir <plugin dir>) --count <n> --out <dir>`: the same plugin under the ids `<name>-1` … `<name>-<n>` |
| `pack-check-plugin.js` | the check archive of a plugin, with the fake `traceroute` |

`run.sh` takes the daemon's path from `/proc/$PPID/exe`: mndwd execs the command directly, so the script's parent
is the daemon. The `chmod` is there because approval makes only `backend.command` executable; the guest is stored
as `0644`. `exec` keeps the pid the daemon leased.

On the router a host process shows as `host` in `ps` and `top` (the daemon writes the entry name to
`/proc/self/comm`). `pidof mndwd` still finds it through its executable, and `measure.sh` tells the daemon and the
hosts apart by `cmd`.

## The device runs (O1)

Per device: KN-3811 (aarch64) and the big-endian mips router. The mips numbers decide. `$R` is the router's SSH
address, `$D` its dashboard address, `<arch>` is `aarch64` or `mips`, and `<ipk arch>` the IPK's architecture,
`aarch64-3.10` or `mips-3.4`. The password for `--login` comes from the `MNDW_CHECK_PASSWORD` variable.

`o1.sh` runs the sections below in order for one router: `bash tooling/host-prototype/o1.sh --arch mips --router
<ssh address> --dashboard <host[:port]>`. It asks the password once with input hidden and passes it only to the
`node` commands, stops for every plugin-manager action, and logs to `out/host-proto/o1-<arch>-<time>/`.
`--from <step>` resumes (`build`, `install`, `m1`, `m2`, `m3`, `m4`, `collect`, `restore`); `--only <step>` runs
one.

`--password-file <path>` reads the password from a file instead of asking: the value of its `Password:` line, or
its only line. The value goes only to the `node` commands, as an asked one does.

`--auto` replaces every plugin-manager pause with `check/mgmt.js` calls: it installs the archives (upload, approve,
enable), enables and disables plugins, and waits for the runtime state `ready` or `stopped`. The "close the
dashboard" pauses become a printed note: keep the dashboard closed. In addition:

- `m1` first disables every enabled plugin with a service backend, built-in ones such as `mws-page` and
  `terminal-page` included, so they do not run during the measurements. Their names are added to
  `out/host-proto/services-off-<arch>.txt`, outside the run directory, so a run resumed with `--from` still finds
  them; `restore` enables them again and moves the file into its run directory.
- `m3` starts with a daemon restart (`/opt/etc/init.d/S70mndwd restart`): after M2 the daemon sometimes answers
  enable with `BACKEND_MAINTENANCE`.
- `m4` deletes an installed `traceroute-widget` before it installs the check archive of the same name.
- `restore` deletes the test plugins: `host-proto-1` … `host-proto-8`, the Nim plugin, `traceroute-lua-mndwd` and
  `traceroute-widget`. Without a kept release IPK it falls back to the feed, which fails: the router's `wget` has
  no HTTPS. Build the release IPK then, as the "Restore" section shows, and run `--only restore` again.
- A call refused with `BACKEND_MAINTENANCE` saves `GET /api/mgmt/list`, `GET /api/mgmt/runtime` and the last 80
  lines of `/tmp/mndwd.log` into `busy-<step>-<n>/` of the run directory, restarts the daemon once and retries.

In either mode the script stops M3's load loop on the router when it exits early. `mgmt.js` also works on its
own, with the password in `MNDW_CHECK_PASSWORD` (`--help` lists the commands):

```sh
node plugins/examples/traceroute-widget/check/mgmt.js --url http://$D --login admin list
node plugins/examples/traceroute-widget/check/mgmt.js --url http://$D --login admin install <zip>
node plugins/examples/traceroute-widget/check/mgmt.js --url http://$D --login admin wait <name> ready
```

### Build and install

The IPK is a test build: do not pass `--repo`, and do not publish it. Never build a release in a shell that still
exports `MNDW_EXTRA_GO_TAGS`; the build prints `extra Go tags: …` when it is set. The test IPK carries the release
version and lands on the release IPK's file name in `out/`, so it is moved aside at once, and the router gets the
release daemon back at the end ("Restore").

```sh
# on the development machine
V=$(node -p "require('./package.json').version")
mkdir -p out/host-proto/release
cp out/mndw_${V}_<ipk arch>.ipk out/host-proto/release/ 2>/dev/null   # keep the release IPK, if built here
MNDW_EXTRA_GO_TAGS=hostproto pnpm build-ipk --arch <arch>
mv out/mndw_${V}_<ipk arch>.ipk out/host-proto/                 # the test IPK, out of the release file's place
NIM_BIN=/path/to/nim sh tooling/host-prototype/build-guest.sh     # optional compiler override; outputs out/host-proto/guest-<arch>
mkdir -p out/host-proto/<arch>/backend
cp -r tooling/host-prototype/plugin/. out/host-proto/<arch>/
cp out/host-proto/guest-<arch> out/host-proto/<arch>/backend/guest
node plugins/examples/traceroute-widget/check/pack-copies.js --dir out/host-proto/<arch> --count 8 \
  --out out/host-proto/zips-<arch>                               # host-proto-1.zip … host-proto-8.zip

# install the test daemon and the scripts (the usual IPK install), by the IPK's full name
scp out/host-proto/mndw_${V}_<ipk arch>.ipk tooling/host-prototype/measure.sh tooling/host-prototype/m4.sh $R:/tmp/
ssh $R "opkg install --force-reinstall /tmp/mndw_${V}_<ipk arch>.ipk"
```

### M1, one host

Dashboard closed while sampling.

```sh
ssh $R 'sh /tmp/measure.sh idle0'                       # 60 s after the daemon started
# upload and approve host-proto-1 in the plugin manager, wait 60 s
ssh $R 'sh /tmp/measure.sh idle1 guest'
node plugins/examples/traceroute-widget/check/bench.js --url http://$D --plugin host-proto-1 \
  --login admin --count 1000
ssh $R 'sh /tmp/measure.sh after1000 guest'
```

### M2, eight separate hosts against one shared

```sh
# upload and approve host-proto-2 and -3, wait 60 s
ssh $R 'sh /tmp/measure.sh idle3 guest'
# upload and approve host-proto-4 … -8, wait 60 s
ssh $R 'sh /tmp/measure.sh idle8 guest'
# disable all eight in the plugin manager, then the shared variant, by hand:
ssh $R 'M=$(readlink /proc/$(pidof mndwd | tr " " "\n" | tail -1)/exe)
  G=/opt/var/lib/mndw/user-plugins/host-proto-1/backend/guest
  for n in 1 8; do
    mkdir -p /tmp/hp$n; $M backend host --guest $G --guests $n --socket-dir /tmp/hp$n & sleep 60
    sh /tmp/measure.sh shared$n guest; kill $!; sleep 2
  done'
```

### M3, the second hop

Two rounds with the same lines: the prototype (two hops), then the Nim spike's plugin (one hop). One plugin is
enabled at a time. The prototype's guest runs no trace, so the round trips use `--echo-only` on both sides.

| Round | `P` (plugin id) | `G` (process name for `measure.sh`) | `L` (log) | Archive |
| --- | --- | --- | --- | --- |
| prototype | `host-proto-1` | `guest` | `proto` | installed in M1 |
| Nim | `<nim name>` | `<nim name>` | `nim` | `out/traceroute-nim-<arch>.zip` (TASK-182's) |

`<nim name>` is the plugin name in the archive's manifest: `traceroute-nim` on aarch64, `traceroute-nim-mips` on
mips. `pidof` finds `traceroute-nim-mips` by its command line, although `ps` cuts the name to 15 characters. If the
Nim archive is gone from `out/`, rebuild it as the TASK-183 plan's M3 section shows
(`docs/superpowers/spikes/task-162/nim/build-backend.sh`, then `pack-candidate.mjs`).

```sh
# enable the round's plugin, disable the other; then, with the round's values:
P=host-proto-1 G=guest L=proto
bench() { node plugins/examples/traceroute-widget/check/bench.js --url "http://$D" --plugin "$P" --login admin "$@"; }

# a sample every 2 s, labeled with the router's uptime; the loop writes its pid so it can be stopped
ssh -n $R "echo \$\$ >/tmp/load.pid; while :; do read u _ </proc/uptime; sh /tmp/measure.sh load@\$u $G; sleep 2; done >/tmp/load-$L.log" &
bench --echo-only                                                 # round trips
ssh $R "read u _ </proc/uptime; sh /tmp/measure.sh rate-start@\$u $G"
bench --rate 100 --seconds 30                                     # the loaded round trips
ssh $R "read u _ </proc/uptime; sh /tmp/measure.sh rate-end@\$u $G"
ssh $R 'kill $(cat /tmp/load.pid)'
```

**The CPU share at 100 messages a second,** per process (the same `pid` in both lines):
`(cpuTicks at rate-end − cpuTicks at rate-start) / 3000`, that is 30 s at 100 ticks a second. The window between
the two samples also holds the login and the `ssh` calls, so this is an upper bound; the `@` stamps give the
window's real length in seconds. For the prototype, add the host line (`cmd=… backend host …`) and the `guest`
line; decision 1's limit is 10% of one core for the two together.

### M4, Lua's check time

With two check archives approved: the Lua spike's
(`docs/superpowers/spikes/task-162/out/traceroute-lua-mndwd-<arch>-check.zip`, plugin id `traceroute-lua-mndwd`)
and the Go example's (plugin id `traceroute-widget`: `pack-check-plugin.js` keeps the name, so it replaces an
installed Traceroute example). The spike's directory has no Go check archive for aarch64, so build the Go one for
either device:

```sh
pnpm build-example-plugins                                # out/example-plugins/traceroute-widget-<arch>.zip
node plugins/examples/traceroute-widget/check/pack-check-plugin.js \
  --zip out/example-plugins/traceroute-widget-<arch>.zip --out out/traceroute-widget-<arch>-check.zip

ssh $R 'sh /tmp/m4.sh /opt/var/lib/mndw/user-plugins/traceroute-lua-mndwd'    # ten start-to-socket times
time node plugins/examples/traceroute-widget/check/check.js --url http://$D --plugin traceroute-lua-mndwd \
  --login admin
time node plugins/examples/traceroute-widget/check/check.js --url http://$D --plugin traceroute-widget --login admin
```

Run each `check.js` line twice; the second counts. `m4.sh` runs `backend.command` of the plugin's manifest with
the environment mndwd gives a service; a second argument names another command. Its times come from
`/proc/uptime` and so are in steps of 10 ms. The Lua check archive's command is `backend/check-entry.sh`, which
execs `backend/traceroute-lua`, which execs `mndwd-lua backend lua`: two `sh` starts and the runner, the same
chain the daemon starts. A reading of "interpreter against binary start" includes those two shells.

### What to send back

The output of every `measure.sh` line, the `bench.js` JSON lines, the two load logs
(`scp $R:/tmp/load-proto.log $R:/tmp/load-nim.log .`), the `m4.sh` output and the `time` results.

### Restore

```sh
# in the plugin manager: remove host-proto-1 … host-proto-8, the Nim plugin, traceroute-lua-mndwd and
# traceroute-widget (the check archive; reinstall the Traceroute example afterwards if it was there before)
ssh $R "rm -r /tmp/hp1 /tmp/hp8; rm /tmp/load.pid /tmp/load-*.log /tmp/measure.sh /tmp/m4.sh /tmp/mndw_${V}_<ipk arch>.ipk"

# the release daemon back: the copy kept before the build, if there is one
scp out/host-proto/release/mndw_${V}_<ipk arch>.ipk $R:/tmp/
ssh $R "opkg install --force-reinstall /tmp/mndw_${V}_<ipk arch>.ipk && rm /tmp/mndw_${V}_<ipk arch>.ipk"
# or from the feed
ssh $R 'opkg update && opkg install --force-reinstall mndw'
# or, without the feed: a build in a shell without MNDW_EXTRA_GO_TAGS (from the release tag for the exact release)
pnpm build-ipk --arch <arch>
scp out/mndw_${V}_<ipk arch>.ipk $R:/tmp/
ssh $R "opkg install --force-reinstall /tmp/mndw_${V}_<ipk arch>.ipk && rm /tmp/mndw_${V}_<ipk arch>.ipk"
```
