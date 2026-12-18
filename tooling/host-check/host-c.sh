#!/bin/sh
# `check.js --backend` starts this wrapper without a daemon. `mndwd backend host` runs the framed guest with this
# variant's manifest and the check's `exec:*` grant for lines.sh, which is outside `backend/`. The check keeps
# `MNDW_PLUGIN_DIR` pointed at the host-check package so the relative line-program path resolves there. Put mndwd on
# `PATH` or use the one shipped with `@mndw/cli`. Set `MNDW_C_GUEST` to run a different guest, such as a sanitizer build.
set -eu

daemon=$(command -v mndwd || true)

if [ -z "$daemon" ]; then
	daemon=$(node "$(dirname "$0")/lib/packaged-mndwd.js") || {
		echo "host-c.sh: no mndwd on PATH and none shipped with @mndw/cli" >&2
		exit 1
	}
fi

if [ ! -x "$daemon" ]; then
	echo "host-c.sh: $daemon is not an executable" >&2
	exit 1
fi

variant=$(cd "$(dirname "$0")/../../plugins/tests/backend-c-smoke" && pwd)
guest=${MNDW_C_GUEST:-$variant/backend/backend-c-smoke}

exec "$daemon" backend host --manifest "$variant/manifest.json" --exec '*' \
	--guest "$guest" -- "$@"
