#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/../../.." && pwd)
fixture_root=$(mktemp -d)
winner=
trap 'kill "$winner" 2>/dev/null; rm -rf "$fixture_root"' EXIT HUP INT TERM

sh -n "$repo_root/build/packaging/init/S70mndwd"
sh -n "$repo_root/build/packaging/files/opt/bin/mndw-cleanup"
sh -n "$repo_root/build/packaging/files/opt/bin/mndw-paths.sh"
sh -n "$repo_root/build/packaging/ipk/postinst"
sh -n "$repo_root/build/packaging/ipk/prerm"
sh -n "$repo_root/build/packaging/ipk/postrm"

if MNDW_ROOT="$fixture_root/root" MNDW_CONFIG_FILE="$fixture_root/missing.conf" \
  sh "$repo_root/build/packaging/init/S70mndwd" status > "$fixture_root/status.out" 2>&1; then
  status=0
else
  status=$?
fi

if [ "$status" -ne 3 ] || [ "$(cat "$fixture_root/status.out")" != 'mndwd is not running' ]; then
  echo "init status smoke expected exit 3 and not-running output, got exit $status" >&2
  cat "$fixture_root/status.out" >&2
  exit 1
fi

# A start that loses the data directory to a running daemon keeps that daemon's pid file.
loser_root="$fixture_root/loser"
mkdir -p "$loser_root/bin" "$loser_root/sbin" "$loser_root/proc" "$loser_root/var/lib/mndw" "$loser_root/var/run"
printf '#!/bin/sh\nexit 1\n' > "$loser_root/sbin/mndwd"
printf '#!/bin/sh\nprintf "80\\n"\n' > "$loser_root/bin/port-helper"
printf '#!/bin/sh\nprintf "inet 192.0.2.10/24 br0\\n"\n' > "$loser_root/bin/ip"
chmod 0755 "$loser_root/sbin/mndwd" "$loser_root/bin/port-helper" "$loser_root/bin/ip"
sleep 60 &
winner=$!
mkdir -p "$loser_root/proc/$winner"
printf '%s\000--data-dir\000x\000' "$loser_root/sbin/mndwd" > "$loser_root/proc/$winner/cmdline"
printf '%s\n' "$winner" > "$loser_root/var/lib/mndw/mndwd.lock"

if MNDW_ROOT="$loser_root" MNDW_CONFIG_FILE="$fixture_root/missing.conf" MNDW_PROC_ROOT="$loser_root/proc" \
  MNDW_DEVICE_PORT_HELPER="$loser_root/bin/port-helper" MNDW_IP_COMMAND="$loser_root/bin/ip" \
  sh "$repo_root/build/packaging/init/S70mndwd" start > "$fixture_root/loser.out" 2>&1; then
  status=0
else
  status=$?
fi

if [ "$status" -ne 1 ] || [ "$(cat "$loser_root/var/run/mndwd.pid" 2>/dev/null)" != "$winner" ] \
  || ! grep -F "mndw: another mndwd is running (pid $winner)" "$fixture_root/loser.out" >/dev/null; then
  echo "init start that lost the data directory expected exit 1 and the winner's pid file, got exit $status" >&2
  cat "$fixture_root/loser.out" >&2
  exit 1
fi
