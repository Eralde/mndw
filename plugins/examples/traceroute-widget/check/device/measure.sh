#!/bin/sh
# measure.sh <label> [guest name ...]    one line per process: the daemon, hosts, guests, children
# Pss needs /proc/<pid>/smaps; a kernel without it prints Pss:- and the other fields still come.
# A name with no process prints one "none" line, so a silent run cannot pass for an empty one.
# nofile is the "Max open files" soft/hard limit; plugin is the directory before /backend/ in the command, or -.
# Entware's tools first: the session's PATH starts with the firmware's directories.
PATH=/opt/bin:/opt/sbin:$PATH
label=$1; shift
for name in mndwd traceroute "$@"; do
  pids=$(pidof "$name")
  if [ -z "$pids" ]; then
    echo "$label name=$name none"
    continue
  fi
  for pid in $pids; do
    [ -r "/proc/$pid/status" ] || continue
    full=$(tr '\0' ' ' <"/proc/$pid/cmdline")
    cmd=$(echo "$full" | cut -c1-48)
    plugin=$(echo "$full" | sed -n 's|^.*/\([^/ ]*\)/backend/.*$|\1|p')
    mem=$(awk '/^VmRSS:|^RssAnon:|^RssFile:/ {printf "%s%s ", $1, $2}' "/proc/$pid/status")
    if [ -r "/proc/$pid/smaps" ]; then
      pss=$(awk '/^Pss:/ {sum += $2} END {print sum}' "/proc/$pid/smaps")
    else
      pss=-
    fi
    cpu=$(awk '{print $14 + $15}' "/proc/$pid/stat")
    ctx=$(awk '/ctxt_switches/ {sum += $2} END {print sum}' "/proc/$pid/status")
    fds=$(ls "/proc/$pid/fd" | wc -l)
    nofile=$(awk '/^Max open files/ {print $4 "/" $5}' "/proc/$pid/limits")
    echo "$label pid=$pid ${mem}Pss:$pss cpuTicks=$cpu ctxSwitches=$ctx fds=$fds nofile=${nofile:--} plugin=${plugin:--} cmd=$cmd"
  done
done
