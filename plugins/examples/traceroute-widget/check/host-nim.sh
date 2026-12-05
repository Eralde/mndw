#!/bin/sh
# `check.js --backend` starts this wrapper without a daemon. `mndwd backend host` runs the framed guest with this
# variant's manifest and the check's `exec:*` grant for the fake traceroute, which is outside `backend/`. The check
# keeps `MNDW_PLUGIN_DIR` pointed at the Go example so the relative fake path resolves there. Put the desired mndwd
# on `PATH`; otherwise use the one shipped with `@mndw/cli`. Set `MNDW_NIM_GUEST` to run a different guest, such as a
# QEMU wrapper.
set -eu

daemon=$(command -v mndwd || true)

if [ -z "$daemon" ]; then
	daemon=$(node "$(dirname "$0")/lib/packaged-mndwd.js") || {
		echo "host-nim.sh: no mndwd on PATH and none shipped with @mndw/cli" >&2
		exit 1
	}
fi

if [ ! -x "$daemon" ]; then
	echo "host-nim.sh: $daemon is not an executable" >&2
	exit 1
fi

variant=$(cd "$(dirname "$0")/../../traceroute-widget-nim" && pwd)
guest=${MNDW_NIM_GUEST:-$variant/backend/traceroute-widget-nim}

exec "$daemon" backend host --manifest "$variant/manifest.json" --exec '*' \
	--guest "$guest" -- "$@"
