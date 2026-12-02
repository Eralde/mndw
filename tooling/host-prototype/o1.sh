#!/usr/bin/env bash
# o1.sh: TASK-183 phase 1 device runs (O1, M1-M4) for one router, step by step, as README.md describes them.
#
#   sh is not enough: run it with bash, from the repository root.
#   bash tooling/host-prototype/o1.sh --arch mips --router root@192.168.1.1 --dashboard 192.168.1.1:8080
#
# Options:
#   --arch <aarch64|mips>    the router's architecture
#   --router <ssh address>   where `ssh` reaches the router's Entware
#   --dashboard <host[:port]> the mndw dashboard, as bench.js and check.js take it (without http://)
#   --login <user>           the dashboard login (default admin)
#   --from <step>            start at this step: build, install, m1, m2, m3, m4, collect, restore
#   --only <step>            run only this step
#   --m3-baseline <nim|go>   M3's one-hop plugin: the Nim spike (default) or the Go traceroute example
#   --m3-skip-proto          M3 without the prototype round (it ran already)
#   --password-file <path>   the dashboard password: the value of the file's `Password:` line, or its only line
#   --auto                   plugin-manager actions through check/mgmt.js instead of a pause for the browser
#
# Without --password-file the password is asked once, with input hidden, when the first step that logs in starts.
# It is held in a shell variable and given only to the node commands that need it; it is never exported to this
# shell or written to the log. Without --auto, steps that need the plugin manager stop and wait for Enter. With
# --auto, m1 first disables every enabled plugin with a service backend (their names go to
# out/host-proto/services-off-<arch>.txt, which restore reads to enable them again), and m3 starts with a daemon
# restart. Everything printed goes to out/host-proto/o1-<arch>-<time>/o1.log, next to the load logs; send that
# directory back.
set -euo pipefail

STEPS=(build install m1 m2 m3 m4 collect restore)

die() {
  echo "o1.sh: $*" >&2
  exit 2
}

ARCH= ROUTER= DASH= LOGIN=admin FROM= ONLY= M3_BASELINE=nim M3_SKIP_PROTO= PASSWORD_FILE= AUTO=
while [ $# -gt 0 ]; do
  case $1 in
    --arch) ARCH=${2:-}; shift 2 ;;
    --router) ROUTER=${2:-}; shift 2 ;;
    --dashboard) DASH=${2:-}; shift 2 ;;
    --login) LOGIN=${2:-}; shift 2 ;;
    --from) FROM=${2:-}; shift 2 ;;
    --only) ONLY=${2:-}; shift 2 ;;
    --m3-baseline) M3_BASELINE=${2:-}; shift 2 ;;
    --m3-skip-proto) M3_SKIP_PROTO=1; shift ;;
    --password-file) PASSWORD_FILE=${2:-}; shift 2 ;;
    --auto) AUTO=1; shift ;;
    -h | --help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

case $ARCH in
  aarch64) IPK_ARCH=aarch64-3.10 NIM_NAME=traceroute-nim ;;
  mips) IPK_ARCH=mips-3.4 NIM_NAME=traceroute-nim-mips ;;
  *) die "--arch must be aarch64 or mips" ;;
esac
[ -n "$ROUTER" ] || die "--router is required"
[ -n "$DASH" ] || die "--dashboard is required"
DASH=${DASH#http://}
[ -f package.json ] && [ -d tooling/host-prototype ] || die "run it from the repository root"
[ -z "${MNDW_EXTRA_GO_TAGS:-}" ] || die "MNDW_EXTRA_GO_TAGS is set in this shell; unset it first"

step_index() {
  local i
  for i in "${!STEPS[@]}"; do
    [ "${STEPS[$i]}" = "$1" ] && { echo "$i"; return; }
  done
  die "unknown step $1 (steps: ${STEPS[*]})"
}
FIRST=0 LAST=$((${#STEPS[@]} - 1))
[ -n "$FROM" ] && FIRST=$(step_index "$FROM")
[ -n "$ONLY" ] && { FIRST=$(step_index "$ONLY"); LAST=$FIRST; }

V=$(node -p "require('./package.json').version")
IPK=mndw_${V}_${IPK_ARCH}.ipk
HP=out/host-proto
CHECK=plugins/examples/traceroute-widget/check
SPIKE_OUT=/home/eralde/dev/mndw/docs/superpowers/spikes/task-162/out
LUA_CHECK_ZIP=$SPIKE_OUT/traceroute-lua-mndwd-$ARCH-check.zip
NIM_ZIP=out/traceroute-nim-$ARCH.zip
GO_CHECK_ZIP=out/traceroute-widget-$ARCH-check.zip
# Outside the run directory: a run resumed with --from gets a new one, and its restore must still find the list.
SERVICES_FILE=$HP/services-off-$ARCH.txt
TEST_PLUGINS=(host-proto-{1..8} "$NIM_NAME" traceroute-lua-mndwd traceroute-widget)
RUN_DIR=$HP/o1-$ARCH-$(date +%Y%m%d-%H%M%S)
mkdir -p "$RUN_DIR"
exec > >(tee -a "$RUN_DIR/o1.log") 2>&1

PASSWORD=
# The value of the `Password:` line, or the only line; nothing of the file is printed.
read_password_file() {
  local line lines=0 found=
  [ -r "$1" ] || die "cannot read the password file $1"
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    lines=$((lines + 1))
    case $line in
      Password:*)
        PASSWORD=${line#Password:}
        PASSWORD=${PASSWORD#"${PASSWORD%%[![:space:]]*}"}
        found=1
        ;;
      *) [ -n "$found" ] || [ "$lines" -gt 1 ] || PASSWORD=$line ;;
    esac
  done <"$1"
  [ -n "$found" ] || [ "$lines" -eq 1 ] || die "the password file has no Password: line and more than one line"
  [ -n "$PASSWORD" ] || die "the password file gives an empty password"
}
[ -z "$PASSWORD_FILE" ] || read_password_file "$PASSWORD_FILE"

ask_password() {
  [ -n "$PASSWORD" ] && return
  local again
  while :; do
    read -r -s -p "Dashboard password for $LOGIN@$DASH: " PASSWORD </dev/tty
    echo >/dev/tty
    read -r -s -p "Again: " again </dev/tty
    echo >/dev/tty
    [ -n "$PASSWORD" ] && [ "$PASSWORD" = "$again" ] && break
    echo "The two entries differ or are empty; once more." >/dev/tty
  done
}

# a node command that logs in; the password reaches only this process
with_login() {
  ask_password
  MNDW_CHECK_PASSWORD=$PASSWORD "$@"
}

bench() { with_login node "$CHECK/bench.js" --url "http://$DASH" --plugin "$P" --login "$LOGIN" "$@"; }

say() { printf '\n== %s\n' "$*"; }

pause() {
  printf '\n>> %s\n   Press Enter when done (Ctrl-C stops; resume with --from %s). ' "$*" "$CURRENT"
  read -r _ </dev/tty
}

wait60() {
  echo "   waiting 60 s ($1)"
  sleep 60
}

# An ssh session's PATH may lack /opt/sbin, where some routers keep `ip` (BusyBox); mndw's init script needs it.
ROUTER_PATH='PATH=/opt/sbin:/opt/bin:/usr/sbin:/sbin:$PATH'
on_router() { ssh "$ROUTER" "export $ROUTER_PATH; $*"; }

# The local ssh of M3's load loop while it runs; the EXIT trap stops the loop on the router too.
LOAD_LOOP=
stop_load_loop() {
  [ -n "$LOAD_LOOP" ] || return 0
  echo "   stopping the load loop on $ROUTER"
  ssh -n "$ROUTER" 'if [ -f /tmp/load.pid ]; then kill $(cat /tmp/load.pid); rm /tmp/load.pid; fi' || true
  kill "$LOAD_LOOP" 2>/dev/null || true
  LOAD_LOOP=
}
trap 'stop_load_loop; rm -f "$RUN_DIR/.mgmt-cookie"' EXIT

# One dashboard session for every mgmt.js call of this run (the router refuses a login per call); removed at exit.
COOKIE_FILE=$RUN_DIR/.mgmt-cookie
mgmt_raw() { MNDW_MGMT_COOKIE_FILE=$COOKIE_FILE with_login node "$CHECK/mgmt.js" --url "http://$DASH" --login "$LOGIN" "$@"; }

wait_daemon() {
  local n
  for n in $(seq 30); do
    if mgmt_raw list >/dev/null 2>&1; then
      echo "   mndwd answers"
      return
    fi
    sleep 2
  done
  die "mndwd did not answer mgmt.js list within 30 tries"
}

restart_daemon() {
  echo "   restarting mndwd on $ROUTER"
  on_router '/opt/etc/init.d/S70mndwd restart'
  wait_daemon
}

BUSY_N=0
save_busy() {
  BUSY_N=$((BUSY_N + 1))
  local dir=$RUN_DIR/busy-$CURRENT-$BUSY_N
  mkdir -p "$dir"
  mgmt_raw list --json >"$dir/list.json" || echo "   could not save the list"
  mgmt_raw runtime >"$dir/runtime.json" || echo "   could not save the runtime"
  on_router 'tail -n 80 /tmp/mndwd.log' >"$dir/mndwd.log" || echo "   could not save the daemon log"
  echo "   BACKEND_MAINTENANCE: the daemon's view is in $dir"
}

# A plugin-manager call (--auto). mgmt.js exits with 3 on BACKEND_MAINTENANCE: save what the daemon says, restart
# it once and retry; every mgmt.js command is safe to repeat.
mgmt() {
  local rc=0
  mgmt_raw "$@" || rc=$?
  [ "$rc" -ne 0 ] || return 0
  if [ "$rc" -ne 3 ]; then
    # The router's login handshake sometimes fails under many quick logins: wait and try twice more.
    local try
    for try in 1 2; do
      echo "   mgmt.js $* failed (exit $rc); retrying in 5 s"
      sleep 5
      rc=0
      mgmt_raw "$@" || rc=$?
      [ "$rc" -ne 0 ] || return 0
      [ "$rc" -ne 3 ] && continue
      break
    done
    [ "$rc" -eq 3 ] || die "mgmt.js $* failed"
  fi
  save_busy
  echo "   restarting the daemon once and retrying mgmt.js $*"
  restart_daemon
  mgmt_raw "$@" || die "mgmt.js $* failed again after the daemon restart"
}

installed() {
  local names
  names=$(mgmt_raw list) || die "mgmt.js list failed"
  awk '{print $1}' <<<"$names" | grep -qx "$1"
}

# install <zip> <name> [--replace]: installed, enabled and ready
auto_install() {
  mgmt install "$1" "${@:3}"
  mgmt wait "$2" ready --timeout-ms 90000
}

auto_disable() {
  local name
  for name in "$@"; do
    installed "$name" || continue
    mgmt disable "$name"
    mgmt wait "$name" stopped --timeout-ms 30000
  done
}

close_dashboard() {
  if [ -n "$AUTO" ]; then
    echo "   note: the dashboard must stay closed in the browser while the step samples"
  else
    pause "Close the dashboard in the browser"
  fi
}

# scp to and from the router: legacy scp protocol (-O), the router's SSH port 2222
router_scp() { scp -O -P 2222 "$@"; }

measure() { on_router "sh /tmp/measure.sh $*"; }

need() { [ -e "$1" ] || die "missing $1${2:+ ($2)}"; }

step_build() {
  say "build: test IPK with -tags hostproto, guest, eight plugin copies"
  mkdir -p "$HP/release"
  [ -f "out/$IPK" ] && cp "out/$IPK" "$HP/release/" && echo "   kept the release IPK in $HP/release/"
  MNDW_EXTRA_GO_TAGS=hostproto pnpm build-ipk --arch "$ARCH"
  mv "out/$IPK" "$HP/"
  if [ ! -f "$HP/guest-$ARCH" ]; then
    sh tooling/host-prototype/build-guest.sh
  else
    echo "   guest exists: $HP/guest-$ARCH (delete it to rebuild)"
  fi
  rm -r "$HP/$ARCH" 2>/dev/null || true
  mkdir -p "$HP/$ARCH/backend"
  cp -r tooling/host-prototype/plugin/. "$HP/$ARCH/"
  cp "$HP/guest-$ARCH" "$HP/$ARCH/backend/guest"
  rm -r "$HP/zips-$ARCH" 2>/dev/null || true
  node "$CHECK/pack-copies.js" --dir "$HP/$ARCH" --count 8 --out "$HP/zips-$ARCH"
}

step_install() {
  say "install: test daemon and scripts on $ROUTER"
  need "$HP/$IPK" "run the build step"
  router_scp "$HP/$IPK" tooling/host-prototype/measure.sh tooling/host-prototype/m4.sh "$ROUTER:/tmp/"
  on_router "opkg install --force-reinstall /tmp/$IPK"
}

step_m1() {
  say "M1: one host"
  close_dashboard
  if [ -n "$AUTO" ]; then
    echo "   plugins with a service backend off for the measurements (list: $SERVICES_FILE)"
    mgmt services-off --save "$SERVICES_FILE"
    cp "$SERVICES_FILE" "$RUN_DIR/services-off.txt"
  fi
  wait60 "after the daemon start"
  measure idle0
  if [ -n "$AUTO" ]; then
    auto_install "$HP/zips-$ARCH/host-proto-1.zip" host-proto-1
  else
    pause "Upload and approve $HP/zips-$ARCH/host-proto-1.zip in the plugin manager, then close the dashboard"
  fi
  wait60 "host-proto-1 settles"
  measure idle1 guest
  P=host-proto-1 bench --count 1000
  measure after1000 guest
}

step_m2() {
  say "M2: eight separate hosts against one shared"
  local n
  if [ -n "$AUTO" ]; then
    for n in 2 3; do auto_install "$HP/zips-$ARCH/host-proto-$n.zip" "host-proto-$n"; done
  else
    pause "Upload and approve host-proto-2 and host-proto-3 (from $HP/zips-$ARCH/)"
  fi
  wait60 "three hosts settle"
  measure idle3 guest
  if [ -n "$AUTO" ]; then
    for n in 4 5 6 7 8; do auto_install "$HP/zips-$ARCH/host-proto-$n.zip" "host-proto-$n"; done
  else
    pause "Upload and approve host-proto-4 ... host-proto-8"
  fi
  wait60 "eight hosts settle"
  measure idle8 guest
  if [ -n "$AUTO" ]; then
    auto_disable host-proto-{1..8}
  else
    pause "Disable all eight host-proto plugins in the plugin manager"
  fi
  echo "   shared host with 1 and 8 guests, 60 s each"
  on_router 'M=$(readlink /proc/$(pidof mndwd | tr " " "\n" | tail -1)/exe)
    G=/opt/var/lib/mndw/user-plugins/host-proto-1/backend/guest
    for n in 1 8; do
      mkdir -p /tmp/hp$n; $M backend host --guest $G --guests $n --socket-dir /tmp/hp$n & sleep 60
      sh /tmp/measure.sh shared$n guest; kill $!; sleep 2
    done'
}

m3_round() {
  local L=$1 G=$2
  echo "   round $L: plugin $P, process $G"
  ssh -n "$ROUTER" "export $ROUTER_PATH; echo \$\$ >/tmp/load.pid; while :; do read u _ </proc/uptime; sh /tmp/measure.sh load@\$u $G; sleep 2; done >/tmp/load-$L.log" &
  LOAD_LOOP=$!
  bench --echo-only
  on_router "read u _ </proc/uptime; sh /tmp/measure.sh rate-start@\$u $G"
  bench --rate 100 --seconds 30
  on_router "read u _ </proc/uptime; sh /tmp/measure.sh rate-end@\$u $G"
  on_router 'kill $(cat /tmp/load.pid) && rm /tmp/load.pid'
  wait "$LOAD_LOOP" 2>/dev/null || true
  LOAD_LOOP=
}

step_m3() {
  say "M3: the second hop (baseline: $M3_BASELINE)"
  local zip name
  case $M3_BASELINE in
    nim)
      zip=$NIM_ZIP name=$NIM_NAME
      need "$zip" "the Nim spike's archive; see the plan's M3 section to rebuild it"
      ;;
    go)
      # Since 4733b25 the gateway streams each message as fragments, which the Nim spike rejects with 1002.
      zip=out/example-plugins/traceroute-widget-$ARCH.zip name=traceroute-widget
      [ -f "$zip" ] || pnpm build-example-plugins
      need "$zip"
      ;;
    *) die "--m3-baseline must be nim or go" ;;
  esac
  if [ -n "$AUTO" ]; then
    # After M2 the daemon sometimes answers enable with BACKEND_MAINTENANCE; a fresh daemon does not.
    restart_daemon
    auto_disable host-proto-{2..8}
  fi
  if [ -z "$M3_SKIP_PROTO" ]; then
    if [ -n "$AUTO" ]; then
      auto_install "$HP/zips-$ARCH/host-proto-1.zip" host-proto-1
    else
      pause "Enable host-proto-1 only (the other seven stay disabled)"
    fi
    P=host-proto-1 m3_round proto guest
  fi
  if [ -n "$AUTO" ]; then
    auto_disable host-proto-1
    [ "$name" = "$NIM_NAME" ] || auto_disable "$NIM_NAME"
    auto_install "$zip" "$name"
  else
    pause "Disable host-proto-1 and $NIM_NAME; upload, approve and enable $zip (plugin $name)"
  fi
  P=$name m3_round "$M3_BASELINE" "$name"
}

check_time() {
  local id=$1 n
  for n in 1 2; do
    echo "   check.js $id, run $n of 2 (the second counts)"
    time with_login node "$CHECK/check.js" --url "http://$DASH" --plugin "$id" --login "$LOGIN" ||
      echo "   check.js $id failed (run $n); the timing above does not count"
  done
}

step_m4() {
  say "M4: Lua's check time"
  need "$LUA_CHECK_ZIP"
  [ -f "out/example-plugins/traceroute-widget-$ARCH.zip" ] || pnpm build-example-plugins
  node "$CHECK/pack-check-plugin.js" --zip "out/example-plugins/traceroute-widget-$ARCH.zip" --out "$GO_CHECK_ZIP"
  if [ -n "$AUTO" ]; then
    auto_disable "$NIM_NAME"
    auto_install "$LUA_CHECK_ZIP" traceroute-lua-mndwd
    # the check archive keeps the example's name, so an installed example (or M3's Go baseline) goes first
    auto_install "$GO_CHECK_ZIP" traceroute-widget --replace
  else
    pause "Disable $NIM_NAME; upload and approve $LUA_CHECK_ZIP (traceroute-lua-mndwd) and $GO_CHECK_ZIP (traceroute-widget; it replaces an installed Traceroute example); both enabled"
  fi
  on_router 'sh /tmp/m4.sh /opt/var/lib/mndw/user-plugins/traceroute-lua-mndwd'
  check_time traceroute-lua-mndwd
  check_time traceroute-widget
}

step_collect() {
  say "collect: load logs into $RUN_DIR"
  router_scp "$ROUTER:/tmp/load-*.log" "$RUN_DIR/"
  echo "   send back the whole directory $RUN_DIR"
}

step_restore() {
  say "restore: release daemon back"
  local name
  if [ -n "$AUTO" ]; then
    for name in "${TEST_PLUGINS[@]}"; do
      if installed "$name"; then mgmt delete "$name"; fi
    done
  else
    pause "In the plugin manager remove host-proto-1 ... host-proto-8, $NIM_NAME, traceroute-lua-mndwd and traceroute-widget"
  fi
  on_router "rm -r /tmp/hp1 /tmp/hp8 2>/dev/null; rm -f /tmp/load.pid /tmp/load-*.log /tmp/measure.sh /tmp/m4.sh /tmp/$IPK"
  if [ -f "$HP/release/$IPK" ]; then
    router_scp "$HP/release/$IPK" "$ROUTER:/tmp/"
    on_router "opkg install --force-reinstall /tmp/$IPK && rm /tmp/$IPK"
  else
    echo "   no release IPK kept here; installing mndw from the feed"
    echo "   the router's wget has no HTTPS, so this is expected to fail; then build the release IPK in a shell"
    echo "   without MNDW_EXTRA_GO_TAGS (pnpm build-ipk --arch $ARCH), copy it to $HP/release/ and run --only restore"
    on_router 'opkg update && opkg install --force-reinstall mndw' || echo "   the feed install failed"
  fi
  if [ -n "$AUTO" ]; then
    wait_daemon
    if [ -f "$SERVICES_FILE" ]; then
      mgmt services-on --from "$SERVICES_FILE"
      mv "$SERVICES_FILE" "$RUN_DIR/services-off.txt"
    else
      echo "   no $SERVICES_FILE: no plugins to enable again"
    fi
  fi
  echo "   reinstall the Traceroute example if it was there before"
}

echo "o1.sh: arch $ARCH, IPK $IPK, router $ROUTER, dashboard $DASH, login $LOGIN"
echo "o1.sh: steps ${STEPS[*]:$FIRST:$((LAST - FIRST + 1))}; log $RUN_DIR/o1.log"
for i in $(seq "$FIRST" "$LAST"); do
  CURRENT=${STEPS[$i]}
  "step_$CURRENT"
done
say "done"
