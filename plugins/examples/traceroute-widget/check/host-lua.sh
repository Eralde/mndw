#!/bin/sh
# The wrapper `check.js --backend` takes to check the Lua backend without a daemon: a `mndwd` runs the script as the
# plugin's host. check.js hands a backend only PATH and its own MNDW_* variables, so the binary is the `mndwd` on
# PATH (put the directory of the one you want in front of it), else the one the CLI ships. `check.js` sets
# MNDW_PLUGIN_DIR to the Go example's directory, so the Lua variant's manifest is named here, and `--exec '*'` is
# this check's own grant for the fake traceroute, which lies outside `backend/`. MNDW_PLUGIN_DIR stays as it is: the
# relative fake path resolves against it.
set -eu

daemon=$(command -v mndwd || true)

if [ -z "$daemon" ]; then
	daemon=$(node "$(dirname "$0")/lib/packaged-mndwd.js") || {
		echo "host-lua.sh: no mndwd on PATH and none shipped with @mndw/cli" >&2
		exit 1
	}
fi

if [ ! -x "$daemon" ]; then
	echo "host-lua.sh: $daemon is not an executable" >&2
	exit 1
fi

variant=$(cd "$(dirname "$0")/../../traceroute-widget-lua" && pwd)

exec "$daemon" backend host --manifest "$variant/manifest.json" --exec '*' \
	--lua "$variant/backend/traceroute.lua" -- "$@"
