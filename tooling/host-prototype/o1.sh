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
#
# The password is asked once, with input hidden, when the first step that logs in starts. It is held in a shell
# variable and given only to the node commands that need it; it is never exported to this shell or written to
# the log. Steps that need the plugin manager stop and wait for Enter. Everything printed goes to
# out/host-proto/o1-<arch>-<time>/o1.log, next to the load logs; send that directory back.
set -euo pipefail

STEPS=(build install m1 m2 m3 m4 collect restore)

die() {
  echo "o1.sh: $*" >&2
  exit 2
}

ARCH= ROUTER= DASH= LOGIN=admin FROM= ONLY=
while [ $# -gt 0 ]; do
  case $1 in
    --arch) ARCH=${2:-}; shift 2 ;;
    --router) ROUTER=${2:-}; shift 2 ;;
    --dashboard) DASH=${2:-}; shift 2 ;;
    --login) LOGIN=${2:-}; shift 2 ;;
    --from) FROM=${2:-}; shift 2 ;;
    --only) ONLY=${2:-}; shift 2 ;;
    -h | --help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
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
RUN_DIR=$HP/o1-$ARCH-$(date +%Y%m%d-%H%M%S)
mkdir -p "$RUN_DIR"
exec > >(tee -a "$RUN_DIR/o1.log") 2>&1

PASSWORD=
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

on_router() { ssh "$ROUTER" "$@"; }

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
  pause "Close the dashboard in the browser"
  wait60 "after the daemon start"
  measure idle0
  pause "Upload and approve $HP/zips-$ARCH/host-proto-1.zip in the plugin manager, then close the dashboard"
  wait60 "host-proto-1 settles"
  measure idle1 guest
  P=host-proto-1 bench --count 1000
  measure after1000 guest
}

step_m2() {
  say "M2: eight separate hosts against one shared"
  pause "Upload and approve host-proto-2 and host-proto-3 (from $HP/zips-$ARCH/)"
  wait60 "three hosts settle"
  measure idle3 guest
  pause "Upload and approve host-proto-4 ... host-proto-8"
  wait60 "eight hosts settle"
  measure idle8 guest
  pause "Disable all eight host-proto plugins in the plugin manager"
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
  ssh -n "$ROUTER" "echo \$\$ >/tmp/load.pid; while :; do read u _ </proc/uptime; sh /tmp/measure.sh load@\$u $G; sleep 2; done >/tmp/load-$L.log" &
  local loop=$!
  bench --echo-only
  on_router "read u _ </proc/uptime; sh /tmp/measure.sh rate-start@\$u $G"
  bench --rate 100 --seconds 30
  on_router "read u _ </proc/uptime; sh /tmp/measure.sh rate-end@\$u $G"
  on_router 'kill $(cat /tmp/load.pid)'
  wait "$loop" 2>/dev/null || true
}

step_m3() {
  say "M3: the second hop"
  need "$NIM_ZIP" "the Nim spike's archive; see the plan's M3 section to rebuild it"
  pause "Enable host-proto-1 only (the other seven stay disabled)"
  P=host-proto-1 m3_round proto guest
  pause "Disable host-proto-1; upload, approve and enable $NIM_ZIP (plugin $NIM_NAME)"
  P=$NIM_NAME m3_round nim "$NIM_NAME"
}

check_time() {
  local id=$1 n
  for n in 1 2; do
    echo "   check.js $id, run $n of 2 (the second counts)"
    time with_login node "$CHECK/check.js" --url "http://$DASH" --plugin "$id" --login "$LOGIN"
  done
}

step_m4() {
  say "M4: Lua's check time"
  need "$LUA_CHECK_ZIP"
  pnpm build-example-plugins
  node "$CHECK/pack-check-plugin.js" --zip "out/example-plugins/traceroute-widget-$ARCH.zip" --out "$GO_CHECK_ZIP"
  pause "Disable $NIM_NAME; upload and approve $LUA_CHECK_ZIP (traceroute-lua-mndwd) and $GO_CHECK_ZIP (traceroute-widget; it replaces an installed Traceroute example)"
  on_router 'sh /tmp/m4.sh /opt/var/lib/mndw/user-plugins/traceroute-lua-mndwd'
  check_time traceroute-lua-mndwd
  check_time traceroute-widget
}

step_collect() {
  say "collect: load logs into $RUN_DIR"
  router_scp "$ROUTER:/tmp/load-proto.log" "$ROUTER:/tmp/load-nim.log" "$RUN_DIR/"
  echo "   send back the whole directory $RUN_DIR"
}

step_restore() {
  say "restore: release daemon back"
  pause "In the plugin manager remove host-proto-1 ... host-proto-8, $NIM_NAME, traceroute-lua-mndwd and traceroute-widget"
  on_router "rm -r /tmp/hp1 /tmp/hp8 2>/dev/null; rm -f /tmp/load.pid /tmp/load-*.log /tmp/measure.sh /tmp/m4.sh /tmp/$IPK"
  if [ -f "$HP/release/$IPK" ]; then
    router_scp "$HP/release/$IPK" "$ROUTER:/tmp/"
    on_router "opkg install --force-reinstall /tmp/$IPK && rm /tmp/$IPK"
  else
    echo "   no release IPK kept here; installing mndw from the feed"
    on_router 'opkg update && opkg install --force-reinstall mndw'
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
