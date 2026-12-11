# Device kit: the traceroute examples on a router

The runbook for running the traceroute examples through mndwd on the two test routers, per device and per runtime
(Lua and Nim; the C++ example runs the same way as Nim): the contract check, a cold start, a stop, the three
negative cases, memory for 1, 3 and 8 plugins, `strace` for Nim, one Lua run with a low soft memory limit, and the
cost of the host hop. Every native plugin runs in a host of its own, as a Lua plugin does (the default).

| File | Runs on | What |
| --- | --- | --- |
| `procs.sh` | router (piped over ssh) | the daemon's process tree with roles (`host`, `guest`, `service`, `child`), CPU ticks and plugin names; `--alive <pid>...` says which pids are gone |
| `measure.sh` | router (copied) | one line per process: `RssAnon`, CPU ticks, context switches, descriptors, the descriptor limit |
| `negative.sh` | dev machine | the three negative cases; prints PASS, FAIL or SKIP with the evidence |
| `trace.js` | dev machine | holds or runs one trace through mndwd for `negative.sh`; reads `/state` |
| `hop.js` | dev machine | echoes at 100 a second for 30 s and reads the plugin's CPU on the router: the cost of the hop |

`negative.sh` and `hop.js` run on the dev machine because the WebSocket side and the login need node
(`check/lib/transport.js`); the router has neither. They read and signal the router's processes over ssh, with
`procs.sh` piped to the router's shell (`ssh <router> /opt/bin/sh -s -- <args> < procs.sh`), so nothing is copied
for them.

**Entware's shell by its absolute path.** An ssh session on the router has `PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/bin`,
so a bare `sh` is the firmware's `/bin/sh`, which has no `-s` (`Invalid option "-s"`). Every command here that runs
a script on the router calls `/opt/bin/sh`.

**How a host looks on the router.** BusyBox `ps` shows a host by its command line,
`/opt/sbin/mndwd backend host --lua <script>` or `... backend host --guest <binary>`; its `comm` (in `top` and
`/proc/<pid>/comm`) is `host`. `pidof mndwd` finds the daemon and every host, since a host is the same binary. A
native guest is the host's child and keeps its binary's name: every copy of the Nim example shows as
`traceroute-widget-nim`. A Go service, such as the Go example, is the daemon's child with no host.

## Setup

Every command runs from the repository root on the dev machine, in `bash` (the blocks rely on its word
splitting; zsh does not split `$pids` and the like). The two routers:

| Router | ssh | Dashboard | Arch |
| --- | --- | --- | --- |
| KN-3811 | `dev_3811` | `192.168.38.11:1189` | `aarch64` |
| KN-2410 (big-endian mips, the slow one) | `dev_2410` | `192.168.1.1:1189` | `mips` |

```sh
R=dev_2410 D=192.168.1.1:1189 A=mips      # or: R=dev_3811 D=192.168.38.11:1189 A=aarch64
export MNDW_CHECK_PASSWORD=…              # the router's admin password
export MNDW_MGMT_COOKIE_FILE=$PWD/.cache/p8/cookie-$R    # one session for every call: the router refuses
                                          # logins when a script logs in for each call
K=plugins/examples/traceroute-widget/check
mkdir -p .cache/p8 out/p8-$A
mg() { node $K/mgmt.js --url http://$D --login admin "$@"; }
procs() { ssh $R /opt/bin/sh -s -- "$@" < $K/device/procs.sh; }   # /opt/bin/sh: see above
```

**Build the archives.** `--require-nim` fails the build when Nim is missing, so a run cannot lack the Nim example
unnoticed. Then add the fake `traceroute` to each archive: the check and the negative cases need it.

```sh
pnpm build-example-plugins --require-nim                # out/example-plugins/<name>-<arch>.zip
for n in traceroute-widget traceroute-widget-lua traceroute-widget-nim; do
  node $K/pack-check-plugin.js --zip out/example-plugins/$n-$A.zip --out out/p8-$A/$n-check.zip
done
scp -O -q $K/device/measure.sh $R:/opt/tmp/measure.sh
```

**Make room and install.** Eight copies and anything else enabled do not fit the default of 8 supervised services.
The variable in a shell does nothing: the init script passes `--max-supervised-services` from `mndw.conf`, and the
flag wins. Keep the old file and put it back at the end of the session. The copy is made only once, so pasting
this block again after a broken session does not overwrite the original with the changed file.

```sh
ssh $R 'test -e /opt/etc/mndw.conf.p8 || cp /opt/etc/mndw.conf /opt/etc/mndw.conf.p8
  grep -v "^MNDWD_MAX_SUPERVISED_SERVICES=" /opt/etc/mndw.conf.p8 > /opt/etc/mndw.conf &&
  echo MNDWD_MAX_SUPERVISED_SERVICES=12 >> /opt/etc/mndw.conf &&
  /opt/etc/init.d/S70mndwd restart'
mg services-off --save .cache/p8/services-$R.txt          # other service plugins off; the names are kept
for n in traceroute-widget traceroute-widget-lua traceroute-widget-nim; do
  mg install out/p8-$A/$n-check.zip --replace
done
mg list
```

## Four rules for every run

- **Memory after a load is sampled twice:** `after0` right after it and `after6` at least six minutes later. Go
  keeps a burst for minutes; a single sample in between means nothing. The settled `after6` figure counts.
- **Memory is `RssAnon`.** Neither router has `smaps`, so `measure.sh` prints `Pss:-`. A host's `RssFile` is the
  shared mndwd binary and is not summed.
- **The descriptor limit comes with every run:** `measure.sh` prints `nofile=<soft>/<hard>` (the "Max open files"
  line of `/proc/<pid>/limits`) for each process. Read it for the daemon, one Lua host and one native host.
  Expected: 4095 and 4096 for the daemon, and a soft limit of 4096 for each host (Go raises it).
- **The service limit** is 12 for the session (above), and the old `mndw.conf` goes back at the end.

## Per runtime

Set `P` to the plugin under test and `G` to its guest's name for `measure.sh` (empty for Lua: its host is the only
process):

```sh
P=traceroute-widget-lua G=                                    # Lua
P=traceroute-widget-nim G=traceroute-widget-nim               # Nim
```

### The contract check through mndwd

```sh
node $K/check.js --url http://$D --plugin $P --login admin    # expected: 12 passed, 0 failed, 4 skipped
procs $P                                                      # one host (and for Nim one guest)
```

### A cold start

Proves the readiness rule on the slow device: the daemon stops, the page cache is dropped, and the time from the
init script's `start` to ready is taken from the dev machine.

```sh
ssh $R '/opt/etc/init.d/S70mndwd stop; sync; echo 3 > /proc/sys/vm/drop_caches'
time { ssh $R /opt/etc/init.d/S70mndwd start; mg wait $P ready --timeout-ms 120000; }
node $K/check.js --url http://$D --plugin $P --login admin    # 12, 0, 4 again
```

### Stop

No process of the daemon's tree may be left after `SIGTERM`. `procs.sh` lists every process first; `--alive`
exits 0 when every one of them is gone (and 2 with no pid at all, so a missing daemon cannot pass). The init script
waits 60 s for the daemon and then sends `kill -KILL`, and still exits 0; so the stop is timed, and a stop that took
60 s or more is a FAIL: the daemon ignored `SIGTERM`.

```sh
procs > .cache/p8/stop-before-$R.txt
t0=$(date +%s); ssh $R /opt/etc/init.d/S70mndwd stop; st=$?; took=$(($(date +%s) - t0))
if procs --alive $(sed -n 's/^role=[a-z]* pid=\([0-9]*\) .*/\1/p' .cache/p8/stop-before-$R.txt) \
  && [ $st -eq 0 ] && [ $took -lt 60 ]; then echo "PASS stop in $took s"; else echo "FAIL stop: status $st, $took s"; fi
ssh $R /opt/etc/init.d/S70mndwd start && mg wait $P ready --timeout-ms 120000
```

### The negative cases

```sh
# check archive installed (the setup above): hang.test is the fake's endless trace
sh $K/device/negative.sh --ssh $R --url http://$D --login admin --plugin $P | tee .cache/p8/negative-$R-$P.log
# plain archive installed (no fake): the default hang.test does not exist, so --hang is required
sh $K/device/negative.sh --ssh $R --url http://$D --login admin --plugin $P --hang 192.0.2.1 --next 127.0.0.1 \
  | tee .cache/p8/negative-$R-$P.log
```

Before the cases the script checks that the router answers over ssh, the daemon runs, the plugin has processes and
none of them is a trace left over from an earlier run; if not, it prints the reason and `FAIL preflight` and stops.
Each case waits for a trace process that was not there before its own start, and a failed case lists any trace
process it left behind with the `ssh … kill -KILL …` line that removes it.

| Case | What it does | PASS when |
| --- | --- | --- |
| `disconnect` | holds a trace of `hang.test` (the fake keeps it running), then kills the client with the socket open: the connection ends without a close frame, as when a browser goes away | the trace's processes are gone within 3 s, the host and the guest are the same pids, `/state` says `activeRuns` 0, and a trace of `slow.test` completes |
| `guest` | `kill -KILL` of the native guest mid-trace; SKIP for Lua and for a Go service | the guest and the trace's processes are gone within 5 s, the plugin is ready again with a new guest, the next trace completes |
| `host` | `kill -KILL` of the host mid-trace, with the trace's process below it (for a Go service, the service) | every process of the plugin is gone within 5 s, the plugin is ready again with a new host, the next trace completes |

Each case prints the process tree before and after, the end of the held connection and the next trace's end.
`--case disconnect|guest|host` runs one. **With a plain archive (no fake) `--hang 192.0.2.1` is required**: the
default `hang.test` is a name only the fake knows, so the real `traceroute` ends at once and no case finds a running
trace. `--next` then needs a host the real `traceroute` reaches (`127.0.0.1`).

### Memory for N = 1, 3 and 8

The copies come from the check archive, each under its own id (`<name>-1` …); the original is the first plugin.
The load is the unchanged check, run against every copy at once. The other two examples are disabled for the
section, so `idle0` is the daemon alone and every host in the samples is `$P`'s; `measure.sh` prints `plugin=` on
each line, and a total is the daemon's line plus the `plugin=$P…` lines.

```sh
node $K/pack-copies.js --zip out/p8-$A/$P-check.zip --count 7 --out out/p8-$A/copies-$P
measure() { ssh $R "/opt/bin/sh /opt/tmp/measure.sh $1 $G" >> .cache/p8/measure-$R-$P.log; }
running() { for p in $pids; do kill -0 $p 2>/dev/null && return 0; done; return 1; }
load() {          # load <ids...>: the check on every id at once, measure.sh every 2 s meanwhile
  pids=
  for id in "$@"; do
    node $K/check.js --url http://$D --plugin $id --login admin > .cache/p8/load-$id.log &
    pids="$pids $!"
  done
  while running; do measure load; sleep 2; done
  wait
}

others=$(for n in traceroute-widget traceroute-widget-lua traceroute-widget-nim; do [ $n = $P ] || echo $n; done)
for n in $others $P; do mg disable $n; done
ssh $R /opt/etc/init.d/S70mndwd restart; sleep 60; measure idle0      # the daemon alone
mg enable $P; mg wait $P ready; sleep 60; measure idle1
time load $P; measure after1; sleep 360; measure after1-6

for i in 1 2; do mg install out/p8-$A/copies-$P/$P-$i.zip; done
sleep 60; measure idle3
time load $P $P-1 $P-2; measure after3; sleep 360; measure after3-6

for i in 3 4 5 6 7; do mg install out/p8-$A/copies-$P/$P-$i.zip; done
sleep 60; measure idle8
time load $P $P-1 $P-2 $P-3 $P-4 $P-5 $P-6 $P-7; measure after8; sleep 360; measure after8-6

for i in 1 2 3 4 5 6 7; do mg delete $P-$i; done
for n in $others; do mg enable $n; done                # the hop needs the Go example back
```

The `time` of each load is the wall time of the check per runtime. Each `load-<id>.log` must end with 12 passed,
0 failed, 4 skipped.

### `strace` for Nim (KN-2410 only: KN-3811 has no `strace`)

It shows where the host and the guest spend their system calls, and the kernel 4.9 fallbacks. Thirty seconds for
each, while the check runs:

```sh
for role in guest host; do
  pid=$(procs traceroute-widget-nim | sed -n "s/^role=$role pid=\([0-9]*\) .*/\1/p")
  node $K/check.js --url http://$D --plugin traceroute-widget-nim --login admin > /dev/null &
  ssh $R "strace -f -c -o /opt/tmp/strace-$role.txt -p $pid & sleep 30; kill -INT \$!"
  wait; ssh $R cat /opt/tmp/strace-$role.txt > .cache/p8/strace-$R-$role.txt
done
```

### Lua with a low soft memory limit (mips, once)

Says whether `GOMEMLIMIT` returns Lua's burst sooner. The daemon passes `MNDWD_HOST_GOMEMLIMIT` as `GOMEMLIMIT` to
every host it starts; it must be exported from `mndw.conf`, which the init script sources.

```sh
P=traceroute-widget-lua G=
ssh $R 'echo "export MNDWD_HOST_GOMEMLIMIT=3MiB" >> /opt/etc/mndw.conf && /opt/etc/init.d/S70mndwd restart'
mg wait $P ready --timeout-ms 120000
host=$(procs $P | sed -n 's/^role=host pid=\([0-9]*\) .*/\1/p')
ssh $R "tr '\0' '\n' < /proc/$host/environ | grep GOMEMLIMIT"     # GOMEMLIMIT=3MiB
measure gomem-idle1; time load $P; measure gomem-after1; sleep 360; measure gomem-after1-6
ssh $R 'sed -i "/MNDWD_HOST_GOMEMLIMIT/d" /opt/etc/mndw.conf && /opt/etc/init.d/S70mndwd restart'
```

### The cost of the hop

`(host + guest)` against the one-hop Go example, on the same router, at 100 echoes a second for 30 s. The echo is
the check's bad-input message, which every example answers at once with an `INVALID_INPUT` error, so the examples
carry the load as they are. `hop.js` runs the baseline first, then the plugin, and prints a JSON line for each
(the echo's p50, p95 and max in ms; the share of one core of the plugin's processes by role, and of the daemon)
and the hop: the difference in CPU share and in p95, against the limits of 10% of one core and 5 ms.

```sh
mg enable traceroute-widget; mg wait traceroute-widget ready
for P in traceroute-widget-nim traceroute-widget-lua; do
  node $K/device/hop.js --ssh $R --url http://$D --login admin --baseline traceroute-widget --plugin $P \
    | tee -a .cache/p8/hop-$R.log
done
```

The CPU share is ticks over the wall time between two readings of `/proc/uptime` on the router, at 100 ticks a
second. Only processes present in both readings count. When a host, guest or service came or went during the load
(its ticks are lost), or the dev machine fell more than one interval behind the rate (the two sides were not loaded
alike), the result line says `VOID` with the reason and `hop.js` exits 1: run it again. The window also holds the
WebSocket connect and the second ssh login, a second or two, so both shares read a few percent low; the difference
shrinks by the same factor and the verdict holds. The p95 is taken on the dev machine and includes the LAN, the same
for both sides. Run it on a wired connection with the dashboard closed.

## End of the session

```sh
ssh $R 'mv /opt/etc/mndw.conf.p8 /opt/etc/mndw.conf && /opt/etc/init.d/S70mndwd restart'
mg services-on --from .cache/p8/services-$R.txt
mg list
```

## What to send back

Per router: the three `check.js` summaries (direct pass, cold start), the cold start's `time`, the stop result,
`negative-*.log`, `measure-*.log` with the `time` of each load, `strace-*.txt` (KN-2410), the `gomem-*` lines
(mips), and `hop-*.log`.
