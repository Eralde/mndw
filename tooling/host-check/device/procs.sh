#!/bin/sh
# procs.sh: the daemon's process tree, on the router. BusyBox ash; reads /proc only.
#
#   sh procs.sh [--uptime] [<plugin>]   one line per process: the daemon, then its descendants, parents first:
#                                       role=<r> pid=<n> ppid=<n> state=<s> ticks=<n> plugin=<name> cmd=<command>
#                                       With <plugin>, the daemon and that plugin's processes only.
#                                       --uptime prints uptime=<seconds> (/proc/uptime) first.
#   sh procs.sh --alive <pid> ...       one line per pid: pid=<n> alive state=<s>, or pid=<n> gone.
#                                       Exits 0 when every pid is gone, 1 otherwise, 2 without a pid (so an
#                                       empty list can never pass for "all gone"). A zombie counts as alive:
#                                       its parent has not reaped it yet.
#
# Roles: daemon; host (`mndwd backend host ...`, a Lua or native plugin's host) and service (any other process
# the daemon started) for the daemon's children; guest (the program a host was started with `--guest`); child
# for everything below. ticks is user plus system time in clock ticks (`/proc/<pid>/stat` fields 14 and 15).
# plugin is the directory name before `/backend/` in the command of the daemon's child, inherited downward.
#
# Run from the dev machine without copying: ssh <router> /opt/bin/sh -s -- <arguments> < procs.sh
# The absolute path matters: an ssh session's PATH puts the firmware's /bin/sh first, which has no -s.
# PROC_ROOT (default /proc), MNDWD_PID and MNDWD_PID_FILE (default /opt/var/run/mndwd.pid) are for tests.

# Entware's tools first: the session's PATH starts with the firmware's directories.
PATH=/opt/bin:/opt/sbin:$PATH
proc=${PROC_ROOT:-/proc}

if [ "${1:-}" = "--alive" ]; then
  shift
  if [ $# -eq 0 ]; then
    echo "procs.sh: --alive needs at least one pid" >&2
    exit 2
  fi
  status=0
  for pid in "$@"; do
    # `/proc/<pid>/stat` is "pid (comm) state ...", and comm may hold spaces and parentheses: cut after the last ")".
    state=$(sed -n 's/^.*) \([A-Za-z]\) .*$/\1/p' "$proc/$pid/stat" 2>/dev/null)
    if [ -n "$state" ]; then
      echo "pid=$pid alive state=$state"
      status=1
    else
      echo "pid=$pid gone"
    fi
  done
  exit "$status"
fi

uptime=
if [ "${1:-}" = "--uptime" ]; then
  uptime=1
  shift
fi
plugin=${1:-}

daemon=${MNDWD_PID:-$(cat "${MNDWD_PID_FILE:-/opt/var/run/mndwd.pid}" 2>/dev/null)}
case "$daemon" in
  '' | *[!0-9]*)
    echo "procs.sh: no daemon pid (MNDWD_PID_FILE ${MNDWD_PID_FILE:-/opt/var/run/mndwd.pid})" >&2
    exit 2
    ;;
esac
if [ ! -r "$proc/$daemon/stat" ]; then
  echo "procs.sh: the daemon pid $daemon has no process" >&2
  exit 2
fi

if [ -n "$uptime" ]; then
  echo "uptime=$(cut -d' ' -f1 "$proc/uptime")"
fi

# One awk over every stat line finds the daemon and its descendants, parents first: "pid ppid state ticks".
# A process that ends between the glob and the read is skipped by cat.
# shellcheck disable=SC2002
tree=$(cat "$proc"/[0-9]*/stat 2>/dev/null | awk -v root="$daemon" '
  {
    rest = $0
    sub(/^.*\) /, "", rest)
    split(rest, field, " ")
    state[$1] = field[1]
    parent[$1] = field[2]
    ticks[$1] = field[12] + field[13]
  }
  END {
    if (!(root in parent)) { exit }
    queue[0] = root
    head = 0
    tail = 1
    while (head < tail) {
      pid = queue[head++]
      print pid, parent[pid], state[pid], ticks[pid]
      for (other in parent) {
        if (parent[other] == pid && other != pid) { queue[tail++] = other }
      }
    }
  }')

# The commands are read only for the tree, then classified in tree order so that a parent is known first.
echo "$tree" | while read -r pid ppid state ticks; do
  [ -n "$pid" ] || continue
  # A process that ended since the stat read is left out.
  cmd=$(tr '\0' ' ' 2>/dev/null <"$proc/$pid/cmdline") || continue
  echo "$pid $ppid $state $ticks $cmd"
done | awk -v root="$daemon" -v want="$plugin" '
  # The directory name before "/backend/" in a command, or "-".
  function plugin_of(command,    found) {
    if (!match(command, /\/[^\/ ]+\/backend\//)) { return "-" }
    found = substr(command, RSTART + 1, RLENGTH - 1)
    sub(/\/backend\/$/, "", found)
    return found
  }
  # The path after "--guest " in a host command, or "".
  function guest_of(command,    at, rest) {
    at = index(command, "--guest ")
    if (at == 0) { return "" }
    rest = substr(command, at + 8)
    sub(/ .*$/, "", rest)
    return rest
  }
  {
    pid = $1
    ppid = $2
    command = $0
    sub(/^[^ ]+ [^ ]+ [^ ]+ [^ ]+ ?/, "", command)
    sub(/ +$/, "", command)
    if (pid == root) {
      role = "daemon"
      name = "-"
    } else if (ppid == root) {
      role = command ~ / backend host / ? "host" : "service"
      name = plugin_of(command)
      guest[pid] = role == "host" ? guest_of(command) : ""
    } else if (role_of[ppid] == "host" && guest[ppid] != "" && index(command, guest[ppid]) == 1) {
      role = "guest"
      name = name_of[ppid]
    } else {
      role = "child"
      name = name_of[ppid]
    }
    role_of[pid] = role
    name_of[pid] = name
    if (want != "" && role != "daemon" && name != want) { next }
    printf "role=%s pid=%s ppid=%s state=%s ticks=%s plugin=%s cmd=%s\n", role, pid, ppid, $3, $4, name, substr(command, 1, 120)
  }'
