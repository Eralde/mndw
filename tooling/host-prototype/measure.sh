#!/bin/sh
# measure.sh <label> [guest name ...]    one line per process: the daemon, hosts, guests, children
label=$1; shift
for name in mndwd traceroute "$@"; do
  for pid in $(pidof "$name"); do
    [ -r "/proc/$pid/smaps" ] || continue
    cmd=$(tr '\0' ' ' <"/proc/$pid/cmdline" | cut -c1-48)
    mem=$(awk '/^VmRSS:|^RssAnon:|^RssFile:/ {printf "%s%s ", $1, $2}' "/proc/$pid/status")
    pss=$(awk '/^Pss:/ {sum += $2} END {print sum}' "/proc/$pid/smaps")
    cpu=$(awk '{print $14 + $15}' "/proc/$pid/stat")
    ctx=$(awk '/ctxt_switches/ {sum += $2} END {print sum}' "/proc/$pid/status")
    fds=$(ls "/proc/$pid/fd" | wc -l)
    echo "$label pid=$pid ${mem}Pss:$pss cpuTicks=$cpu ctxSwitches=$ctx fds=$fds cmd=$cmd"
  done
done
