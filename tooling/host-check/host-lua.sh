#!/bin/sh
# `check.js --backend` starts this wrapper without a daemon. The checker supplies the plugin id, program path, and
# route; this wrapper supplies the Lua plugin manifest and script.
# Put the desired mndwd on `PATH`; otherwise use the one shipped with `@mndw/cli`.
# The check's `exec:*` grant lets its line program run from outside `backend/`.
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

variant=$(cd "$(dirname "$0")/../../plugins/tests/backend-lua-smoke" && pwd)

exec "$daemon" backend host --manifest "$variant/manifest.json" --exec '*' \
	--lua "$variant/backend/main.lua" -- "$@"
