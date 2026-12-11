#!/bin/sh
# negative.sh: the three device cases of a traceroute plugin behind mndwd on a router, driven from the dev machine.
#
#   disconnect  a browser drops its connection mid-trace without a close frame: the trace's processes are gone
#               within 3 s, the host and the guest stay, activeRuns is 0, the next trace completes
#   guest       kill -KILL of the native guest mid-trace: the guest and the trace's processes are gone within
#               5 s, the plugin is ready again with a new guest, the next trace completes. Skipped for a plugin
#               without a guest (Lua, or a Go service)
#   host        kill -KILL of the host (the service for a Go plugin) with the trace's process below it: every
#               process of the plugin is gone within 5 s, the plugin is ready again, the next trace completes
#
# The WebSocket side needs node and the check's login (check/device/trace.js, check/mgmt.js); the router has
# neither, so this script runs on the dev machine and reads and signals the router's processes over ssh, with
# check/device/procs.sh piped to the router's shell. Each case prints PASS, FAIL or SKIP with its evidence: the
# processes before and after, the end of the held connection, the next trace's end. Exits 1 when a case failed.

usage() {
  cat >&2 <<'EOF'
usage: sh check/device/negative.sh --ssh <router> --url <http://address[:port]> --plugin <name>
         [--login <user>] [--case disconnect|guest|host|all] [--hang <host>] [--next <host>]

  --ssh     the router's ssh destination (an alias from ~/.ssh/config works)
  --hang    the trace held open while a case runs; default hang.test, which the check archive's fake keeps
            running forever. With a plain archive pass a host the real traceroute takes long on (192.0.2.1)
  --next    the trace that must complete after each case; default slow.test (the fake, about 4 s)
  The password for --login comes from MNDW_CHECK_PASSWORD.
EOF
  exit 2
}

target=
url=
plugin=
user=
cases=all
hang=hang.test
next=slow.test

while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || usage
  case "$1" in
    --ssh) target=$2 ;;
    --url) url=$2 ;;
    --plugin) plugin=$2 ;;
    --login) user=$2 ;;
    --case) cases=$2 ;;
    --hang) hang=$2 ;;
    --next) next=$2 ;;
    *) usage ;;
  esac
  shift 2
done

[ -n "$target" ] && [ -n "$url" ] && [ -n "$plugin" ] || usage

case "$cases" in
  all) cases="disconnect guest host" ;;
  disconnect | guest | host) ;;
  *) usage ;;
esac

device_dir=$(cd "$(dirname "$0")" && pwd)
check_dir=$(dirname "$device_dir")
work=$(mktemp -d "${TMPDIR:-/tmp}/mndw-negative-XXXXXX")
holder=

cleanup() {
  if [ -n "$holder" ]; then
    kill "$holder" 2>/dev/null
  fi
  rm -r "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# One login for the whole run, shared by mgmt.js and trace.js.
MNDW_MGMT_COOKIE_FILE=${MNDW_MGMT_COOKIE_FILE:-$work/cookie}
export MNDW_MGMT_COOKIE_FILE

login_args=
if [ -n "$user" ]; then
  login_args="--login $user"
fi

# Entware's shell by its absolute path: an ssh session's PATH finds the firmware's /bin/sh first, which has no -s.
router_shell=/opt/bin/sh

# procs.sh on the router. Exit status: 0 and 1 are procs.sh's own (1: --alive found a live pid); anything else is
# ssh or the shell failing, with the reason in $work/procs.err.
procs() {
  ssh "$target" "$router_shell" -s -- "$@" <"$device_dir/procs.sh" 2>"$work/procs.err"
}

procs_failed() {
  echo "  procs.sh on $target failed (status $1): $(head -n 3 "$work/procs.err" | tr '\n' ' ')"
}

# shellcheck disable=SC2086 # login_args is empty or two words
mgmt() {
  node "$check_dir/mgmt.js" --url "$url" $login_args "$@"
}

# shellcheck disable=SC2086
trace() {
  node "$device_dir/trace.js" --url "$url" --plugin "$plugin" $login_args "$@"
}

# The pids of one role in a procs.sh listing.
pids_of() {
  sed -n "s/^role=$1 pid=\([0-9]*\) .*/\1/p" "$2"
}

# Every pid of a listing but the daemon's.
plugin_pids() {
  grep -v '^role=daemon ' "$1" | sed -n 's/^role=[a-z]* pid=\([0-9]*\) .*/\1/p'
}

# wait_gone <seconds> <pid> ...: polls the router until every pid is gone. The last answer is in $work/alive.
wait_gone() {
  limit=$1
  shift
  start=$(date +%s)
  while :; do
    procs --alive "$@" >"$work/alive"
    status=$?
    if [ "$status" -eq 0 ]; then
      echo "  gone after $(($(date +%s) - start)) s: $*"
      return 0
    fi
    if [ "$status" -ne 1 ]; then
      procs_failed "$status"
      return 1
    fi
    if [ $(($(date +%s) - start)) -ge "$limit" ]; then
      echo "  still there after $limit s:"
      sed 's/^/    /' "$work/alive"
      return 1
    fi
    sleep 0.5
  done
}

# leftovers <listing>: the plugin's processes below the host or the service that no trace of this script holds any
# more. Prints them with the command that removes them; returns 1 when there are any.
leftovers() {
  left=$(pids_of child "$1" | tr '\n' ' ')
  [ -n "$left" ] || return 0
  echo "  leftover trace processes of $plugin on $target:"
  grep '^role=child ' "$1" | sed 's/^/    /'
  echo "  remove them with: ssh $target kill -KILL $left"
  return 1
}

# hold_trace: starts a trace of $hang in the background and waits until it runs and has a process below the host
# or the service that was not there before the start: a leftover child must not pass for this trace's. The listing
# is in $work/before, the trace's own processes in $work/trace.
hold_trace() {
  procs "$plugin" >"$work/prior" || {
    procs_failed $?
    return 1
  }
  pids_of child "$work/prior" >"$work/prior-children"
  # `exec` makes $! node's own pid: the disconnect case kills it, and a killed subshell would leave node holding on.
  # shellcheck disable=SC2086
  (exec node "$device_dir/trace.js" --url "$url" --plugin "$plugin" $login_args hold --host "$hang" --ms 120000) \
    >"$work/hold" 2>&1 &
  holder=$!
  tries=0
  until grep -q '^started' "$work/hold"; do
    tries=$((tries + 1))
    if ! kill -0 "$holder" 2>/dev/null || [ "$tries" -gt 100 ]; then
      echo "  the trace did not start:"
      sed 's/^/    /' "$work/hold"
      return 1
    fi
    sleep 0.1
  done
  tries=0
  while :; do
    procs "$plugin" >"$work/before" || {
      procs_failed $?
      return 1
    }
    pids_of child "$work/before" | grep -vxF -f "$work/prior-children" >"$work/trace"
    if [ -s "$work/trace" ]; then
      echo "  before:"
      sed 's/^/    /' "$work/before"
      return 0
    fi
    tries=$((tries + 1))
    if [ "$tries" -ge 10 ]; then
      echo "  no new process runs the trace of $hang. hang.test needs the check archive (its fake traceroute);"
      echo "  with a plain archive, run again with --hang 192.0.2.1. The plugin's processes:"
      sed 's/^/    /' "$work/before"
      return 1
    fi
    sleep 0.5
  done
}

# held_end: how the held connection ended, waiting up to 15 s for the holder to report it.
held_end() {
  tries=0
  while kill -0 "$holder" 2>/dev/null && [ "$tries" -lt 150 ]; do
    tries=$((tries + 1))
    sleep 0.1
  done
  kill "$holder" 2>/dev/null
  holder=
  echo "  held connection: $(grep -v '^started' "$work/hold" | tail -n 1)"
}

# back_ready <role> <old pid>: waits up to 90 s until the role has a new pid and the daemon lists the plugin ready.
back_ready() {
  start=$(date +%s)
  while [ $(($(date +%s) - start)) -lt 90 ]; do
    procs "$plugin" >"$work/after" || procs_failed $?
    fresh=$(pids_of "$1" "$work/after")
    if [ -n "$fresh" ] && [ "$fresh" != "$2" ] && mgmt wait "$plugin" ready --timeout-ms 5000 >/dev/null 2>&1; then
      echo "  ready after $(($(date +%s) - start)) s with a new $1 ($2 -> $fresh):"
      sed 's/^/    /' "$work/after"
      return 0
    fi
    sleep 1
  done
  echo "  not ready with a new $1 within 90 s:"
  sed 's/^/    /' "$work/after"
  return 1
}

next_trace() {
  if trace run --host "$next" >"$work/next" 2>&1; then
    echo "  next trace: $(tail -n 1 "$work/next")"
    return 0
  fi
  echo "  next trace failed:"
  sed 's/^/    /' "$work/next"
  return 1
}

case_disconnect() {
  hold_trace || return 1
  host=$(pids_of host "$work/before")$(pids_of service "$work/before")
  guest=$(pids_of guest "$work/before")
  # SIGKILL ends the holder with its socket open: the kernel closes the connection, no close frame is sent.
  kill -KILL "$holder"
  holder=
  echo "  dropped the connection without a close frame"
  # shellcheck disable=SC2046
  wait_gone 3 $(cat "$work/trace") || return 1
  procs "$plugin" >"$work/after" || {
    procs_failed $?
    return 1
  }
  echo "  after:"
  sed 's/^/    /' "$work/after"
  kept=$(pids_of host "$work/after")$(pids_of service "$work/after")
  if [ "$kept" != "$host" ] || [ "$(pids_of guest "$work/after")" != "$guest" ]; then
    echo "  the plugin restarted: a disconnect must leave the host and the guest running"
    return 1
  fi
  if ! trace state >"$work/state" 2>&1 || ! grep -q 'activeRuns=0$' "$work/state"; then
    echo "  $(tail -n 1 "$work/state"); expected activeRuns=0"
    return 1
  fi
  echo "  $(tail -n 1 "$work/state")"
  next_trace
}

# kill_case <role>: kills that process of the plugin mid-trace; for host, the service stands in when there is no host.
kill_case() {
  hold_trace || return 1
  victim=$(pids_of "$1" "$work/before")
  role=$1
  if [ -z "$victim" ] && [ "$1" = host ]; then
    victim=$(pids_of service "$work/before")
    role=service
  fi
  if [ -z "$victim" ]; then
    kill "$holder" 2>/dev/null
    holder=
    echo "  no $1 process: $plugin runs without one"
    return 3
  fi
  if [ "$role" = guest ]; then
    expected="$victim $(cat "$work/trace")"
  else
    expected=$(plugin_pids "$work/before")
  fi
  ssh "$target" kill -KILL "$victim" || return 1
  echo "  killed $role $victim"
  # shellcheck disable=SC2086
  wait_gone 5 $expected || return 1
  held_end
  back_ready "$role" "$victim" || return 1
  next_trace
}

# Before any case: the router answers, the daemon runs and the plugin has processes. A failure here would make every
# case fail for a reason that has nothing to do with it.
procs "$plugin" >"$work/preflight" || {
  procs_failed $?
  echo "FAIL preflight $plugin"
  exit 1
}
if [ -z "$(plugin_pids "$work/preflight")" ]; then
  echo "  $plugin has no process on $target: is it installed, enabled and ready?"
  sed 's/^/    /' "$work/preflight"
  echo "FAIL preflight $plugin"
  exit 1
fi
# A trace process before any case is a leftover (an earlier run, or a daemon that did not end it): no case can tell
# its own trace's processes from it.
if ! leftovers "$work/preflight"; then
  echo "FAIL preflight $plugin"
  exit 1
fi
echo "the held trace is $hang: hang.test needs the check archive (pack-check-plugin.js); with a plain archive pass --hang 192.0.2.1"

failed=0
for name in $cases; do
  echo "== $name: $plugin"
  case "$name" in
    disconnect) case_disconnect ;;
    guest) kill_case guest ;;
    host) kill_case host ;;
  esac
  result=$?
  if [ -n "$holder" ]; then
    kill "$holder" 2>/dev/null
    holder=
  fi
  case "$result" in
    0) echo "PASS $name $plugin" ;;
    3) echo "SKIP $name $plugin" ;;
    *)
      if procs "$plugin" >"$work/left"; then
        leftovers "$work/left"
      fi
      echo "FAIL $name $plugin"
      failed=1
      ;;
  esac
done

exit "$failed"
