#!/bin/sh
# Small process used by the host checks and by the toy backend examples.
set -eu

pid_file=${HOST_CHECK_PID_FILE:-${MNDW_PLUGIN_RUNTIME_DIR:?}/lines.pid}
printf '%s\n' "$$" >"$pid_file"

mode=${1:-quick}
step=${HOST_CHECK_SLEEP:-1}

case "$mode" in
	slow)
		index=1
		while [ "$index" -le 4 ]; do
			sleep "$step"
			printf 'slow line %s\n' "$index"
			index=$((index + 1))
		done
		;;
	hang)
		echo 'hang line 1'
		exec sleep 3600
		;;
	fail)
		echo 'fail line 1'
		echo 'lines: fail requested' >&2
		exit 1
		;;
	utf8)
		index=0
		while [ "$index" -lt 199 ]; do
			printf a >&2
			index=$((index + 1))
		done
		printf '\303\251\n' >&2
		exit 1
		;;
	invalid-utf8)
		printf 'invalid\377stderr\n' >&2
		exit 1
		;;
	*)
		printf '%s line 1\n' "$mode"
		;;
esac
