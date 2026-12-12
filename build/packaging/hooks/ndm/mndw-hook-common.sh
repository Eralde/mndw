#!/bin/sh
MNDW_ROOT=${MNDW_ROOT:-/opt}
MNDW_PORT_FILE=${MNDW_PORT_FILE:-$MNDW_ROOT/var/lib/mndw/frontend-port}
escape() { printf '%s' "$1" | tr -d '\000-\037' | sed 's/[\\"]/\\&/g'; }
post() {
	[ -r "$MNDW_PORT_FILE" ] || exit 0
	port=$(cat "$MNDW_PORT_FILE" 2>/dev/null) || exit 0
	[ -n "$port" ] || exit 0
	wget_command=
	for candidate in "$MNDW_ROOT/libexec/wget-ssl" "$MNDW_ROOT/bin/wget"; do
		[ -x "$candidate" ] || continue
		wget_command=$candidate
		break
	done
	if [ -n "$wget_command" ]; then
		"$wget_command" -q -O /dev/null --timeout=1 --tries=1 \
			--header='Content-Type: application/json' --post-data="$1" \
			"http://127.0.0.1:$port/_internal/hook" >/dev/null 2>&1 || true
	elif command -v curl >/dev/null 2>&1; then
		curl -s --max-time 1 -X POST -H 'Content-Type: application/json' -d "$1" "http://127.0.0.1:$port/_internal/hook" >/dev/null 2>&1 || true
	fi
	return 0
}
