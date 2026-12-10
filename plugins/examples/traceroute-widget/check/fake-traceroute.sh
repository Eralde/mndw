#!/bin/sh
# Fake traceroute for tests and the contract check. It ignores the options and picks its behavior by the host,
# the last argument.
set -eu

pid_file=${FAKE_TRACEROUTE_PID_FILE:-$MNDW_PLUGIN_RUNTIME_DIR/fake-traceroute.pid}
printf '%s\n' "$$" > "$pid_file"

step=${FAKE_TRACEROUTE_SLEEP:-1}
host=""

for argument in "$@"; do
	host=$argument
done

case "$host" in
	slow.test)
		echo "traceroute to slow.test (203.0.113.7), 30 hops max, 38 byte packets"
		sleep "$step"
		echo " 1  192.168.1.1  0.412 ms  0.301 ms"
		sleep "$step"
		echo " 2  10.20.0.1  1.2 ms  *"
		sleep "$step"
		echo " 3  *  *"
		sleep "$step"
		echo " 4  203.0.113.7  8.1 ms  203.0.113.9  8.0 ms"
		;;
	hang.test)
		echo " 1  192.168.1.1  0.412 ms  0.301 ms"
		exec sleep 3600
		;;
	fail.test)
		echo " 1  192.168.1.1  0.412 ms  0.301 ms"
		echo "traceroute: bad address 'fail.test'" >&2
		exit 1
		;;
	utf8.test)
		index=0
		while [ "$index" -lt 199 ]; do
			printf a >&2
			index=$((index + 1))
		done
		printf '\303\251\n' >&2
		exit 1
		;;
	invalid-utf8.test)
		printf 'invalid\377stderr\n' >&2
		exit 1
		;;
	*)
		echo " 1  192.168.1.1  0.412 ms  0.301 ms"
		;;
esac
