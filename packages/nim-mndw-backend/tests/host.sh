#!/bin/sh
set -eu

if [ -z "${MNDW_DAEMON_BINARY:-}" ]; then
  echo "host rows skipped: MNDW_DAEMON_BINARY is not set"
  exit 0
fi
if [ ! -x "$MNDW_DAEMON_BINARY" ]; then
  echo "host rows skipped: MNDW_DAEMON_BINARY is not executable"
  exit 0
fi

root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
nim=${NIM:-nim}
timeout_bin=$(command -v timeout) || { echo "timeout not found" >&2; exit 1; }
tmp=$(mktemp -d "${TMPDIR:-/tmp}/mndw-nim-host.XXXXXX")
host_pid=
client_pid=
fifo_open=0

cleanup() {
  if [ "$fifo_open" -eq 1 ]; then
    exec 3>&-
    fifo_open=0
  fi
  for pid in "$client_pid" "$host_pid"; do
    if [ -n "$pid" ]; then
      child=$(pgrep -P "$pid" || true)
      if [ -n "$child" ]; then
        kill "$child" 2>/dev/null || true
      fi
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  rm -r "$tmp"
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM

mkdir -p "$tmp/plugin/backend" "$tmp/scenarios" "$tmp/data"
core_dir="$tmp/core"
sh "$root/packages/nim-mndw-backend/tests/build-core.sh" native "$core_dir"
core_args="--passC:-I$root/packages/mndw-core/include --passL:$core_dir/mndw_core.o --passL:$core_dir/yyjson.o --passL:-lstdc++"
cat >"$tmp/manifest.json" <<'JSON'
{
  "manifestVersion": 1,
  "name": "nim-host-rows",
  "version": "1.0.0",
  "type": "page",
  "label": "Nim host rows",
  "entry": "index.js",
  "route": "/nim-host-rows",
  "capabilities": ["exec:hold"],
  "history": {
    "series": [
      {
        "id": "wan",
        "kind": "gauge",
        "step": "1m",
        "fields": [{"name": "up"}, {"name": "rtt", "unit": "ms"}]
      },
      {"id": "outages", "kind": "event", "types": ["down", "up"]}
    ]
  },
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "runtime": "native-guest",
    "hostServices": {"history": 1, "process": 1, "rci": 1, "storage": 1},
    "command": "backend/guest",
    "routes": [
      {"id": "arm", "transport": "http", "method": "POST", "path": "arm"},
      {"id": "ticks", "transport": "http", "method": "GET", "path": "ticks"},
      {"id": "cancel", "transport": "http", "method": "POST", "path": "cancel"},
      {"id": "request-timer", "transport": "http", "method": "GET", "path": "request-timer"},
      {"id": "request-timer-armed", "transport": "http", "method": "GET", "path": "request-timer-armed"},
      {"id": "process-state", "transport": "http", "method": "GET", "path": "process-state"},
      {"id": "storage-round-trip", "transport": "http", "method": "POST", "path": "storage-round-trip"},
      {"id": "storage-denied", "transport": "http", "method": "GET", "path": "storage-denied"},
      {"id": "history-round-trip", "transport": "http", "method": "POST", "path": "history-round-trip"},
      {"id": "rci-targets", "transport": "http", "method": "GET", "path": "rci-targets"},
      {"id": "rci-request", "transport": "http", "method": "POST", "path": "rci-request"},
      {"id": "big", "transport": "websocket", "path": "big", "maxMessageBytes": 2097152},
      {"id": "small", "transport": "websocket", "path": "small"},
      {"id": "outbound", "transport": "websocket", "path": "outbound"},
      {"id": "process", "transport": "websocket", "path": "process"}
    ]
  }
}
JSON
cat >"$tmp/scenarios/hold.json" <<'JSON'
{"program":"hold"}
JSON

"$nim" c $core_args --path:"$root/packages/nim-mndw-backend/src" \
  --nimcache:"$tmp/guest-cache" --out:"$tmp/plugin/backend/guest" \
  "$root/packages/nim-mndw-backend/tests/host_guest.nim"
"$nim" c --nimcache:"$tmp/client-cache" --out:"$tmp/client" \
  "$root/packages/nim-mndw-backend/tests/host_client.nim"

fifo="$tmp/in"
socket="$tmp/socket"
mkfifo "$fifo"
exec 3<>"$fifo"
fifo_open=1
MNDW_BACKEND_SOCKET="$socket" MNDW_PLUGIN_DIR="$tmp/plugin" MNDW_PLUGIN_DATA_DIR="$tmp/data" \
  "$timeout_bin" -s TERM -k 1s 25s "$MNDW_DAEMON_BINARY" backend host \
  --test "$tmp/scenarios/hold.json" --manifest "$tmp/manifest.json" \
  --guest "$tmp/plugin/backend/guest" <"$fifo" 3>&- >"$tmp/host.log" 2>&1 &
host_pid=$!

attempt=0
while [ ! -S "$socket" ]; do
  if ! kill -0 "$host_pid" 2>/dev/null; then
    cat "$tmp/host.log" >&2
    echo "host rows failed: test host exited before opening its socket" >&2
    exit 1
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 100 ]; then
    cat "$tmp/host.log" >&2
    echo "host rows failed: timed out waiting for the test host socket" >&2
    exit 1
  fi
  sleep 0.05
done

MNDW_BACKEND_SOCKET="$socket" "$timeout_bin" -s TERM -k 1s 18s "$tmp/client" &
client_pid=$!
wait "$client_pid"
client_pid=

exec 3>&-
fifo_open=0
if wait "$host_pid"; then
  host_pid=
else
  host_status=$?
  cat "$tmp/host.log" >&2
  echo "host rows failed: test host exit status $host_status" >&2
  exit 1
fi
sed 's/"hostServices": {"history": 1, "process": 1, "rci": 1, "storage": 1}/"hostServices": {"history": 1, "process": 1, "rci": 1}/' \
  "$tmp/manifest.json" >"$tmp/no-storage-manifest.json"
exec 3<>"$fifo"
fifo_open=1
socket="$tmp/no-storage-socket"
MNDW_BACKEND_SOCKET="$socket" MNDW_PLUGIN_DIR="$tmp/plugin" MNDW_PLUGIN_DATA_DIR="$tmp/data" \
  "$timeout_bin" -s TERM -k 1s 25s "$MNDW_DAEMON_BINARY" backend host \
  --test "$tmp/scenarios/hold.json" --manifest "$tmp/no-storage-manifest.json" \
  --guest "$tmp/plugin/backend/guest" <"$fifo" 3>&- >"$tmp/no-storage-host.log" 2>&1 &
host_pid=$!

attempt=0
while [ ! -S "$socket" ]; do
  if ! kill -0 "$host_pid" 2>/dev/null; then
    cat "$tmp/no-storage-host.log" >&2
    echo "host rows failed: undeclared-service test host exited before opening its socket" >&2
    exit 1
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 100 ]; then
    cat "$tmp/no-storage-host.log" >&2
    echo "host rows failed: timed out waiting for the undeclared-service test host socket" >&2
    exit 1
  fi
  sleep 0.05
done

MNDW_BACKEND_SOCKET="$socket" MNDW_HOST_NO_STORAGE=1 \
  "$timeout_bin" -s TERM -k 1s 18s "$tmp/client" &
client_pid=$!
wait "$client_pid"
client_pid=

exec 3>&-
fifo_open=0
if wait "$host_pid"; then
  host_pid=
else
  host_status=$?
  cat "$tmp/no-storage-host.log" >&2
  echo "host rows failed: undeclared-service test host exit status $host_status" >&2
  exit 1
fi
echo "host rows passed: timers, storage limits and errors, history write, query and status, RCI test-host errors, undeclared services, route limits, large messages, outbound ceiling, and connection process cancellation"
