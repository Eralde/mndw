#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/../../.." && pwd)
tmp_root=$(mktemp -d "${TMPDIR:-/tmp}/mndw-cleanup-busybox.XXXXXX")
root="$tmp_root/root"
cleanup_script="$repo_root/build/packaging/files/opt/bin/mndw-cleanup"
paths_script="$repo_root/build/packaging/files/opt/bin/mndw-paths.sh"
prerm_script="$repo_root/build/packaging/ipk/prerm"
postrm_script="$repo_root/build/packaging/ipk/postrm"
daemon="$root/sbin/mndwd"
opkg="$tmp_root/opkg"
opkg_log="$tmp_root/opkg.log"

trap 'rm -rf "$tmp_root"' EXIT HUP INT TERM

mkdir -p "$root/bin" "$root/sbin" "$root/var/lib/mndw"
cp "$paths_script" "$root/bin/mndw-paths.sh"
printf 'data\n' > "$root/var/lib/mndw/state.json"
cat > "$daemon" <<'EOF'
#!/bin/sh
case " $* " in
  *" --print-plugin-packages "*) printf 'plugin-a cleanup-widget\n' ;;
esac
exit 0
EOF
cat > "$opkg" <<'EOF'
#!/bin/sh
case "${1:-}" in
  status) printf 'Package: mndw\nDepends: base-dep\n' ;;
  list-installed) printf 'plugin-a - 1.0\n' ;;
  remove) printf '%s %s\n' "$1" "$2" >> "$OPKG_LOG" ;;
  *) exit 1 ;;
esac
EOF
chmod 0755 "$daemon" "$opkg"

cleanup_output=$(MNDW_ROOT="$root" MNDW_TEMP_LOG_DIR="$root/tmp" MNDWD_BIN="$daemon" OPKG="$opkg" OPKG_LOG="$opkg_log" sh "$cleanup_script" --yes)
printf '%s\n' "$cleanup_output"

if ! printf '%s\n' "$cleanup_output" | awk '
  /^mndw cleanup will remove these existing files and directories:$/ { files = NR }
  /^  .*\/var\/lib\/mndw$/ { data = NR }
  /^After that you will be asked whether to remove these packages installed for user plugins:$/ { packages = NR }
  /^  plugin-a \(cleanup-widget\)$/ && plugin == 0 { plugin = NR }
  /feed key id is unresolved/ { key = NR }
  END {
    if (files > 0 && files < data && data < packages && packages < plugin && plugin < key) { exit 0 }
    exit 1
  }
'; then
  echo 'cleanup BusyBox gate saw plan or feed-key message in wrong order' >&2
  exit 1
fi

if [ -e "$root/var/lib/mndw" ]; then
  echo 'cleanup BusyBox gate left data behind' >&2
  exit 1
fi

if [ "$(cat "$opkg_log")" != 'remove plugin-a' ]; then
  echo 'cleanup BusyBox gate did not remove the filtered plugin package' >&2
  exit 1
fi

remove_root="$tmp_root/remove-root"
remove_daemon="$remove_root/sbin/mndwd"
proc_root="$tmp_root/proc"
mkdir -p "$remove_root/bin" "$remove_root/lib/opkg" "$remove_root/sbin" \
  "$remove_root/var/lib/mndw" "$remove_root/var/lib/mndw-secrets" "$remove_root/var/mndw/installed" \
  "$remove_root/tmp/mndw/plugin-runtime" "$remove_root/var/log" "$remove_root/tmp" "$remove_root/var/run" \
  "$proc_root/$$"
cp "$paths_script" "$remove_root/bin/mndw-paths.sh"
printf 'data\n' > "$remove_root/var/lib/mndw/state.json"
printf 'key\n' > "$remove_root/var/lib/mndw-secrets/rci-session.key"
printf 'slot\n' > "$remove_root/var/mndw/installed/mndw-0.0.4.ipk"
printf 'socket\n' > "$remove_root/tmp/mndw/plugin-runtime/service.sock"
printf 'crash\n' > "$remove_root/var/log/mndwd.crash.log"
printf 'runtime\n' > "$remove_root/tmp/mndwd.log"
printf 'pid\n' > "$remove_root/var/run/mndwd.pid"
printf 'url\n' > "$remove_root/var/run/mndwd-device-url"
cat > "$remove_daemon" <<'EOF'
#!/bin/sh
printf 'plugin-a widget-a\nplugin-b widget-b\nmissing widget-c\nchain-a widget-d\nchain-b widget-e\nchain-c widget-f\nchain-independent widget-g\n'
EOF
chmod 0755 "$remove_daemon"
printf 'opkg\000remove\000mndw\000' > "$proc_root/$$/cmdline"
cat > "$remove_root/lib/opkg/status" <<'EOF'
Package: mndw
Status: install user installed
Depends: base-dep

Package: base-dep
Status: install user installed
Auto-Installed: yes

Package: plugin-a
Status: install user installed

Package: plugin-b
Status: install user installed

Package: dependent-app
Status: install user installed
Depends: plugin-b

Package: chain-a
Status: install user installed
Depends: chain-b

Package: chain-b
Status: install user installed
Depends: chain-c

Package: chain-c
Status: install user installed

Package: chain-independent
Status: install user installed
EOF

MNDW_ROOT="$remove_root" MNDW_TEMP_LOG_DIR="$remove_root/tmp" MNDWD_BIN="$remove_daemon" \
  sh "$prerm_script" remove
remove_output=$(MNDW_ROOT="$remove_root" MNDW_TEMP_LOG_DIR="$remove_root/tmp" MNDWD_BIN="$remove_daemon" \
  MNDW_PACKAGE_DEPENDENCIES=base-dep MNDW_FEED_KEY_ID=test-key MNDW_PROC_ROOT="$proc_root" \
  sh "$postrm_script" remove)

printf '%s\n' "$remove_output"
if ! printf '%s\n' "$remove_output" | grep -F "opkg remove base-dep chain-a chain-b chain-c chain-independent plugin-a" >/dev/null; then
  echo 'remove BusyBox gate did not print eligible installed package names' >&2
  exit 1
fi
if printf '%s\n' "$remove_output" | grep -E 'opkg remove .*plugin-b|opkg remove .*missing' >/dev/null; then
  echo 'remove BusyBox gate included a depended-on or missing package' >&2
  exit 1
fi
if [ ! -e "$remove_root/var/lib/mndw/state.json" ] || [ ! -e "$remove_root/var/lib/mndw-secrets/rci-session.key" ]; then
  echo 'remove BusyBox gate did not preserve data and secrets' >&2
  exit 1
fi
for temporary_path in \
  "$remove_root/var/mndw" \
  "$remove_root/tmp/mndw" \
  "$remove_root/var/log/mndwd.crash.log" \
  "$remove_root/tmp/mndwd.log" \
  "$remove_root/var/run/mndwd.pid" \
  "$remove_root/var/run/mndwd-device-url"
do
  if [ -e "$temporary_path" ]; then
    echo "remove BusyBox gate left temporary path $temporary_path" >&2
    exit 1
  fi
done

printf 'temporary log\n' > "$remove_root/tmp/mndwd.log"
printf 'opkg\000install\000--force-reinstall\000mndw\000' > "$proc_root/$$/cmdline"
reinstall_output=$(MNDW_ROOT="$remove_root" MNDW_TEMP_LOG_DIR="$remove_root/tmp" MNDWD_BIN="$remove_daemon" \
  MNDW_PACKAGE_DEPENDENCIES=base-dep MNDW_FEED_KEY_ID=test-key MNDW_PROC_ROOT="$proc_root" \
  sh "$postrm_script" remove)
if printf '%s\n' "$reinstall_output" | grep -E 'Remaining mndw data and feed paths:|To remove mndw data|To remove the mndw feed' >/dev/null; then
  echo 'reinstall BusyBox gate printed final-removal hints' >&2
  exit 1
fi
if [ -e "$remove_root/tmp/mndwd.log" ] || [ ! -e "$remove_root/var/lib/mndw/state.json" ]; then
  echo 'reinstall BusyBox gate did not clean temporary files and preserve data' >&2
  exit 1
fi

refused_root="$tmp_root/refused-root"
mkdir -p "$refused_root/var" "$refused_root/etc"
printf 'keep\n' > "$refused_root/var/marker"
printf '%s\n' 'DATA_DIR=$MNDW_ROOT/var/' > "$refused_root/etc/mndw.conf"
if refused_output=$(MNDW_ROOT="$refused_root" MNDW_PATHS_FILE="$root/bin/mndw-paths.sh" MNDW_TEMP_LOG_DIR="$refused_root/tmp" MNDWD_BIN="$daemon" OPKG="$opkg" OPKG_LOG="$tmp_root/refused-opkg.log" sh "$cleanup_script" --yes 2>&1); then
  refused_status=0
else
  refused_status=$?
fi

if [ "$refused_status" -ne 2 ]; then
  echo "cleanup BusyBox gate expected refused path status 2, got $refused_status" >&2
  exit 1
fi

printf '%s\n' "$refused_output" | awk '
  /^After that you will be asked whether to remove these packages installed for user plugins:$/ { packages = NR }
  /^  plugin-a \(cleanup-widget\)$/ && plugin == 0 { plugin = NR }
  /feed key id is unresolved/ { key = NR }
  /refusing cleanup path that overlaps shared directories:/ { refused = NR }
  END {
    if (packages > 0 && packages < plugin && plugin < key && key < refused) { exit 0 }
    exit 1
  }
' || {
  echo 'cleanup BusyBox gate saw refused-path message before the complete plan' >&2
  exit 1
}

if [ ! -e "$refused_root/var/marker" ]; then
  echo 'cleanup BusyBox gate removed a refused shared directory' >&2
  exit 1
fi

