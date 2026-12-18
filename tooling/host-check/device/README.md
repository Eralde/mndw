# Device kit: toy backend plugins on a router

This runbook runs `backend-lua-smoke`, `backend-go-smoke`, `backend-c-smoke`, `backend-nim-smoke`, and
`backend-cpp-smoke` through mndwd on the two test routers. It covers the contract check, cold start, stop, process
cleanup, memory for 1, 3, and 8 copies, the Lua host's low-memory-limit run, and the cost of the host hop. Lua runs
inside a host, Go runs as a service on its Unix socket, and C, Nim, and C++ run as native guests inside a host.

| File | Runs on | What |
| --- | --- | --- |
| `procs.sh` | router, piped over SSH | Daemon and plugin process tree with roles; `--alive <pid>...` checks which pids are gone |
| `measure.sh` | router, copied | `RssAnon`, CPU ticks, context switches, descriptors, and descriptor limit for each process |
| `negative.sh` | development machine | Disconnect, guest kill, and host/service kill cases, with evidence |
| `trace.js` | development machine | Holds or runs a selected mode through a named WebSocket route |
| `hop.js` | development machine | Echoes invalid input at a fixed rate and compares plugin CPU and latency with a baseline |

`negative.sh` and `hop.js` run on the development machine because the WebSocket client and login need Node; the
router has neither. They read and signal router processes over SSH, with `procs.sh` piped to `/opt/bin/sh`.

**Entware's shell by its absolute path.** An SSH session on the router has firmware paths before `/opt/bin`, so a
bare `sh` is the firmware shell, which does not accept `-s`. Every command here that runs a script on the router
uses `/opt/bin/sh`.

**How the plugin processes appear on the router.** BusyBox `ps` shows a Lua host with `--lua <script>` or a native
host with `--guest <path>`; its `comm` is `host`. `pidof mndwd` finds the daemon and each host.
The Go service is a daemon child without a host, and appears as `backend-go-smoke`. Native guests appear below their
host as `backend-c-smoke`, `backend-nim-smoke`, or `backend-cpp-smoke`. Every variant starts a `lines.sh` child
during a run.

## Setup

Run commands from the repository root on the development machine, in `bash` (the blocks rely on its word splitting;
zsh does not split `$pids` and similar variables). The two routers:

| Router | SSH | Dashboard | Arch |
| --- | --- | --- | --- |
| KN-3811 | `dev_3811` | `192.168.38.11:1189` | `aarch64` |
| KN-2410 (big-endian MIPS, the slow one) | `dev_2410` | `192.168.1.1:1189` | `mips` |

```sh
R=dev_2410 D=192.168.1.1:1189 A=mips     # or R=dev_3811 D=192.168.38.11:1189 A=aarch64
export MNDW_CHECK_PASSWORD=…             # the router's admin password
K=tooling/host-check
mkdir -p .cache/host-check out/host-check-$A
export MNDW_MGMT_COOKIE_FILE=$PWD/.cache/host-check/cookie-$R
mg() { node $K/mgmt.js --url http://$D --login admin "$@"; }
procs() { ssh $R /opt/bin/sh -s -- "$@" < $K/device/procs.sh; }
```

## Build the archives

`mndw zip` builds each backend for the selected router architecture. `pack-check-plugin.js` then adds executable
`backend/lines.sh`, which the contract checks and process-cleanup cases need.

```sh
for P in backend-lua-smoke backend-go-smoke backend-c-smoke backend-nim-smoke backend-cpp-smoke; do
  pnpm --filter @mndw/cli exec mndw zip "../../plugins/tests/$P" --target "$A"
  node $K/pack-check-plugin.js --zip "plugins/tests/$P/$P-$A.zip" --out "out/host-check-$A/$P-check.zip"
done
scp -O -q $K/device/measure.sh $R:/opt/tmp/measure.sh
```

## Make room and install

Eight copies and other enabled plugins do not fit the default limit of eight supervised services. The init script
passes `MNDWD_MAX_SUPERVISED_SERVICES` from `mndw.conf`, and that flag takes precedence over a shell variable. Save
the old file and restore it at the end of the session.

```sh
ssh $R 'test -e /opt/etc/mndw.conf.host-check || cp /opt/etc/mndw.conf /opt/etc/mndw.conf.host-check
  grep -v "^MNDWD_MAX_SUPERVISED_SERVICES=" /opt/etc/mndw.conf.host-check > /opt/etc/mndw.conf &&
  echo MNDWD_MAX_SUPERVISED_SERVICES=12 >> /opt/etc/mndw.conf &&
  /opt/etc/init.d/S70mndwd restart'
mg services-off --save .cache/host-check/services-$R.txt
for P in backend-lua-smoke backend-go-smoke backend-c-smoke backend-nim-smoke backend-cpp-smoke; do
  mg install out/host-check-$A/$P-check.zip --replace
done
mg list
for P in backend-lua-smoke backend-go-smoke backend-c-smoke backend-nim-smoke backend-cpp-smoke; do
  mg wait "$P" ready
done
```

## Four rules for every run

- **Sample memory twice after a load:** `after1` immediately after it and `after1-6` at least six minutes later.
  Go keeps a burst for minutes; the settled `after1-6` figure counts.
- **Use `RssAnon`.** Neither router has `smaps`, so `measure.sh` prints `Pss:-`. A Lua host's `RssFile` is the
  shared mndwd binary and is not summed.
- **Record descriptor limits with every run.** `measure.sh` prints `nofile=<soft>/<hard>` for each process. Read it
  for the daemon, Lua host, and Go service.
- **Keep the service limit at 12** for the session, then restore the old `mndw.conf` at the end.

## Per runtime

Set `P` to the plugin under test and `G` to the process name for `measure.sh` (empty for Lua, whose host is mndwd):

```sh
P=backend-lua-smoke G=                         # Lua
P=backend-go-smoke G=backend-go-smoke           # Go service
P=backend-c-smoke G=backend-c-smoke             # C native guest
P=backend-nim-smoke G=backend-nim-smoke         # Nim native guest
P=backend-cpp-smoke G=backend-cpp-smoke         # C++ native guest
```

### Contract check through mndwd

```sh
node $K/check.js --url http://$D --plugin $P --route stream --login admin
procs $P
```

Expected: `12 passed, 0 failed, 5 skipped`. The five skipped checks need direct process access.

### Cold start

This checks readiness on the slow router: stop mndwd, drop the page cache, then time startup through the first ready
response.

```sh
ssh $R '/opt/etc/init.d/S70mndwd stop; sync; echo 3 > /proc/sys/vm/drop_caches'
time { ssh $R /opt/etc/init.d/S70mndwd start; mg wait $P ready --timeout-ms 120000; }
node $K/check.js --url http://$D --plugin $P --route stream --login admin
```

### Stop

No process in the daemon's tree may remain after `SIGTERM`. `procs.sh --alive` exits 0 when every pid is gone and 2
when given no pids, so a missing daemon cannot pass. The init script waits 60 seconds and then sends `kill -KILL`,
while still exiting 0; a stop taking 60 seconds or more is a failure.

```sh
procs > .cache/host-check/stop-before-$R.txt
t0=$(date +%s); ssh $R /opt/etc/init.d/S70mndwd stop; st=$?; took=$(($(date +%s) - t0))
if procs --alive $(sed -n 's/^role=[a-z]* pid=\([0-9]*\) .*/\1/p' .cache/host-check/stop-before-$R.txt) \
  && [ $st -eq 0 ] && [ $took -lt 60 ]; then echo "PASS stop in $took s"; else echo "FAIL stop: status $st, $took s"; fi
ssh $R /opt/etc/init.d/S70mndwd start && mg wait $P ready --timeout-ms 120000
```

### Negative cases

The installed archive includes `lines.sh`, so `hang` holds open and `slow` completes after four lines.

```sh
sh $K/device/negative.sh --ssh $R --url http://$D --plugin $P --route stream --login admin \
  | tee .cache/host-check/negative-$R-$P.log
```

Before each case, the script checks that the router answers over SSH, the daemon runs, the plugin has processes, and
no line-program process is left over from an earlier run. Each case waits for a new process from its own run and
prints evidence before and after.

| Case | What it does | PASS when |
| --- | --- | --- |
| `disconnect` | Kills the client while `hang` runs, leaving the socket without a close frame | The run's processes are gone within 3 s, the host/service remains, `activeRuns` is 0, and a new `slow` run completes |
| `guest` | Kills a native guest during a run; skipped for Lua and Go | The guest and run processes are gone within 5 s, the plugin is ready again, and `slow` completes |
| `host` | Kills a Lua/native host or Go service during a run | The plugin processes are gone within 5 s, mndwd starts a replacement, and `slow` completes |

`--case disconnect|guest|host` runs one case. A failed case prints leftover pids and the command that removes them.

### Memory for N = 1, 3, and 8

Create seven copies of the check archive. Each gets its own plugin ID; the original is the first plugin. Load every
copy with the unchanged 17-check suite. `measure.sh` samples the daemon and `$G` processes. The other test plugin is
disabled during each load, so `idle0` is the daemon alone.

```sh
node $K/pack-copies.js --zip out/host-check-$A/$P-check.zip --count 7 --out out/host-check-$A/copies-$P
measure() { ssh $R "/opt/bin/sh /opt/tmp/measure.sh $1 $G" >> .cache/host-check/measure-$R-$P.log; }
running() { for p in $pids; do kill -0 $p 2>/dev/null && return 0; done; return 1; }
load() {          # load <plugin ids...>: run checks concurrently and sample processes every 2 s
  pids=
  for id in "$@"; do
    node $K/check.js --url http://$D --plugin $id --route stream --login admin > .cache/host-check/load-$id.log &
    pids="$pids $!"
  done
  while running; do measure load; sleep 2; done
  wait
}

others=$(for n in backend-lua-smoke backend-go-smoke backend-c-smoke backend-nim-smoke backend-cpp-smoke; do [ $n = $P ] || echo $n; done)
for n in $others $P; do mg disable $n; done
ssh $R /opt/etc/init.d/S70mndwd restart; sleep 60; measure idle0
mg enable $P; mg wait $P ready; sleep 60; measure idle1
time load $P; measure after1; sleep 360; measure after1-6

for i in 1 2; do mg install out/host-check-$A/copies-$P/$P-$i.zip; done
sleep 60; measure idle3
time load $P $P-1 $P-2; measure after3; sleep 360; measure after3-6

for i in 3 4 5 6 7; do mg install out/host-check-$A/copies-$P/$P-$i.zip; done
sleep 60; measure idle8
time load $P $P-1 $P-2 $P-3 $P-4 $P-5 $P-6 $P-7; measure after8; sleep 360; measure after8-6

for i in 1 2 3 4 5 6 7; do mg delete $P-$i; done
for n in $others; do mg enable $n; done
```

The `time` output is the wall time for each load. Every `load-<id>.log` should end with `12 passed, 0 failed,
5 skipped`.

### Lua with a low soft memory limit (MIPS, once)

This checks whether `GOMEMLIMIT` returns the Lua host's memory burst sooner. mndwd passes
`MNDWD_HOST_GOMEMLIMIT` to every host it starts; the init script sources it from `mndw.conf`.

```sh
P=backend-lua-smoke G=
ssh $R 'echo "export MNDWD_HOST_GOMEMLIMIT=3MiB" >> /opt/etc/mndw.conf && /opt/etc/init.d/S70mndwd restart'
mg wait $P ready --timeout-ms 120000
host=$(procs $P | sed -n 's/^role=host pid=\([0-9]*\) .*/\1/p')
ssh $R "tr '\0' '\n' < /proc/$host/environ | grep GOMEMLIMIT"
measure gomem-idle1; time load $P; measure gomem-after1; sleep 360; measure gomem-after1-6
ssh $R 'sed -i "/MNDWD_HOST_GOMEMLIMIT/d" /opt/etc/mndw.conf && /opt/etc/init.d/S70mndwd restart'
```

### Cost of the host hop

Compare the Lua host with the Go service baseline on the same router at 100 invalid-input echoes per second for 30
seconds. `hop.js` runs the Go baseline first, then the Lua plugin. It prints each side's echo p50/p95/max, per-role
CPU share, the daemon share, and the difference against limits of 10% of one core and 5 ms.

```sh
mg enable backend-go-smoke; mg wait backend-go-smoke ready
node $K/device/hop.js --ssh $R --url http://$D --login admin --baseline backend-go-smoke \
  --plugin backend-lua-smoke --route stream | tee -a .cache/host-check/hop-$R.log
```

CPU share is process ticks over the wall time between `/proc/uptime` readings on the router, at 100 ticks per
second. Only processes present at both readings count. A host or service that came or went during the load, or a
development machine that fell more than one interval behind the requested rate, produces `VOID`; rerun it. The
window includes WebSocket connect and SSH sampling, so both CPU shares read a few percent low. The p95 is measured
on the development machine and includes the LAN; use a wired connection with the dashboard closed.

## Native variants and strace

Step 8 adds `backend-c-smoke`, `backend-nim-smoke`, and `backend-cpp-smoke`, plus `host-c.sh`, `host-nim.sh`, and
`host-cpp.sh`. The archive loop above builds and packs all three with the same commands as Lua and Go. On KN-2410 only
(KN-3811 has no `strace`), trace the Nim guest and host while its checks run for 30 seconds:

```sh
P=backend-nim-smoke
for role in guest host; do
  pid=$(procs $P | sed -n "s/^role=$role pid=\([0-9]*\) .*/\1/p")
  node $K/check.js --url http://$D --plugin $P --route stream --login admin > /dev/null &
  ssh $R "strace -f -c -o /opt/tmp/strace-$role.txt -p $pid & sleep 30; kill -INT \$!"
  wait; ssh $R cat /opt/tmp/strace-$role.txt > .cache/host-check/strace-$R-$role.txt
done
```

## End the session

```sh
ssh $R 'mv /opt/etc/mndw.conf.host-check /opt/etc/mndw.conf && /opt/etc/init.d/S70mndwd restart'
mg services-on --from .cache/host-check/services-$R.txt
mg list
```

## What to send back

Per router, send the contract-check summaries, cold-start time, stop result, `negative-*.log`, `measure-*.log` with
each load's wall time, `gomem-*` lines from the MIPS run, and `hop-*.log`. Include the KN-2410 Nim `strace-*.txt`
files too.
