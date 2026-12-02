#!/bin/sh
# measure.sh <label> [guest name ...]    one line per process: the daemon, hosts, guests, children
# Pss needs /proc/<pid>/smaps; a kernel without it prints Pss:- and the other fields still come.
# A name with no process prints one "none" line, so a silent run cannot pass for an empty one.
label=$1; shift
for name in mndwd traceroute "$@"; do
  pids=$(pidof "$name")
  if [ -z "$pids" ]; then
    echo "$label name=$name none"
    continue
  fi
  for pid in $pids; do
    [ -r "/proc/$pid/status" ] || continue
    cmd=$(tr '\0' ' ' <"/proc/$pid/cmdline" | cut -c1-48)
    mem=$(awk '/^VmRSS:|^RssAnon:|^RssFile:/ {printf "%s%s ", $1, $2}' "/proc/$pid/status")
    if [ -r "/proc/$pid/smaps" ]; then
      pss=$(awk '/^Pss:/ {sum += $2} END {print sum}' "/proc/$pid/smaps")
    else
      pss=-
    fi
    cpu=$(awk '{print $14 + $15}' "/proc/$pid/stat")
    ctx=$(awk '/ctxt_switches/ {sum += $2} END {print sum}' "/proc/$pid/status")
    fds=$(ls "/proc/$pid/fd" | wc -l)
    echo "$label pid=$pid ${mem}Pss:$pss cpuTicks=$cpu ctxSwitches=$ctx fds=$fds cmd=$cmd"
  done
done
