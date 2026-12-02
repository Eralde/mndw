#!/bin/sh
# m4.sh <plugin dir> [command]    M4: starts the plugin's backend ten times, each on a fresh socket, and prints the
# time from the start to the socket's appearance. The Lua spike's runner binds its socket only after the script
# has loaded, so that is its start-to-ready time. The command defaults to backend.command of the manifest; it runs
# with the environment mndwd gives a service. Times come from /proc/uptime, in steps of 10 ms.
set -u

dir=${1:?usage: m4.sh <plugin dir> [command]}
command=${2:-$(sed -n 's/.*"command" *: *"\([^"]*\)".*/\1/p' "$dir/manifest.json" | head -n 1)}

if [ -z "$command" ] || [ ! -f "$dir/$command" ]; then
  echo "m4.sh: no backend command in $dir" >&2
  exit 2
fi

work=$(mktemp -d) || exit 1
pid=
trap '[ -n "$pid" ] && stop; rm -r "$work"' EXIT
trap 'exit 1' HUP INT TERM

# The clock without a fork: hundredths of a second since boot, in $now.
tick() {
  read -r up _ </proc/uptime
  now=${up%.*}${up#*.}
}

# A busy wait would take the CPU from the starting backend on a single core; nap 10 ms where the shell can.
if usleep 1 2>/dev/null; then
  nap() { usleep 10000; }
elif sleep 0.01 2>/dev/null; then
  nap() { sleep 0.01; }
else
  nap() { :; }
fi

# TERM, then KILL if the backend is still there 2 s later: `wait` must not block on a command that ignores TERM.
stop() {
  kill "$pid" 2>/dev/null
  tick
  deadline=$((now + 200))

  while kill -0 "$pid" 2>/dev/null; do
    tick

    if [ "$now" -ge "$deadline" ]; then
      kill -9 "$pid" 2>/dev/null
      break
    fi

    nap
  done

  wait "$pid" 2>/dev/null
  pid=
}

total=0

for run in 1 2 3 4 5 6 7 8 9 10; do
  socket="$work/s$run.sock"
  mkdir "$work/data$run" "$work/run$run"
  tick
  start=$now
  MNDW_BACKEND_SOCKET=$socket MNDW_PLUGIN_ID=m4 MNDW_BACKEND_PROTOCOL=1 MNDW_PLUGIN_DIR=$dir \
    MNDW_PLUGIN_DATA_DIR="$work/data$run" MNDW_PLUGIN_RUNTIME_DIR="$work/run$run" \
    "$dir/$command" 2>>"$work/stderr" &
  pid=$!

  while [ ! -S "$socket" ]; do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "m4.sh: run $run: the backend exited before its socket appeared" >&2
      tail -n 3 "$work/stderr" >&2
      exit 1
    fi

    tick

    if [ $((now - start)) -ge 3000 ]; then
      echo "m4.sh: run $run: no socket within 30 s" >&2
      exit 1
    fi

    nap
  done

  tick
  ms=$(((now - start) * 10))
  total=$((total + ms))
  echo "m4 run=$run startToSocketMs=$ms"
  stop
done

echo "m4 mean startToSocketMs=$((total / 10))"
