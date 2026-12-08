#!/bin/sh
# A fake OpenSSH client for the remote runner's tests. It is copied to a per-test directory as `ssh`.
#
# It reads FAKE_SSH_DIR (where it records every call) and FAKE_ROUTER_PATH (the remote command's PATH), and
# runs the remote command the way an OpenSSH server does: the login shell gets the command text, as the leader of a
# new process group, with an empty environment. Switches, all from the environment:
#   FAKE_SSH_FAIL=<code>        print a connection error and exit with that code; nothing runs
#   FAKE_SSH_RAW=1              exit 2 with a login shell's complaint before any marker line
#   FAKE_SSH_NO_LEADER=1        do not make the command a group leader
#   FAKE_SSH_SHELL=<path>       the login shell (default sh)
#   FAKE_SSH_SILENT=1           run nothing and print nothing, for at most 20 seconds
#   FAKE_SSH_KILL_DELAY=<s>     a kill call takes this long
#   FAKE_SSH_KILL_FAILS=1       a kill call prints an error and exits 1, as BusyBox does for `--`
#   FAKE_SSH_KILL_IGNORED=1     a kill call does nothing and exits 0: the router ignored the signal
#   FAKE_SSH_CHECK_HANG=1       `-O check` hangs for at most 20 seconds
# A file named master-gone in FAKE_SSH_DIR makes `-O check` fail.

mode=run
port=""
control=""
batch=""

while [ $# -gt 0 ]; do
	case $1 in
	-O)
		mode=$2
		shift 2
		;;
	-S)
		control=$2
		shift 2
		;;
	-o)
		case $2 in BatchMode=yes) batch=yes ;; esac
		shift 2
		;;
	-p)
		port=$2
		shift 2
		;;
	-T | -n)
		shift
		;;
	*)
		break
		;;
	esac
done

target=$1
shift
command="$*"
id=$$

record() {
	printf '%s\n' "$1" >>"$FAKE_SSH_DIR/call-$id.meta"
}

if [ "$mode" = check ]; then
	record "kind=check"
	record "pid=$id"
	record "control=$control"
	record "target=$target"
	record "begin=$(date +%s%N)"

	if [ -n "$FAKE_SSH_CHECK_HANG" ]; then
		exec sleep 20
	fi

	if [ -e "$FAKE_SSH_DIR/master-gone" ]; then
		echo "Control socket connect($control): No such file or directory" >&2
		exit 255
	fi

	echo "Master running (pid=1)" >&2
	exit 0
fi

kind=run

case $command in
kill\ *) kind=kill ;;
esac

record "kind=$kind"
record "pid=$id"
record "control=$control"
record "target=$target"
record "port=$port"
record "batch=$batch"
record "begin=$(date +%s%N)"
printf '%s' "$command" >"$FAKE_SSH_DIR/call-$id.cmd"

if [ "$kind" = kill ] && [ -n "$FAKE_SSH_KILL_IGNORED" ]; then
	record "end=$(date +%s%N)"
	exit 0
fi

if [ -n "$FAKE_SSH_FAIL" ]; then
	echo "ssh: connect to host $target port 22: Connection refused" >&2
	exit "$FAKE_SSH_FAIL"
fi

if [ -n "$FAKE_SSH_RAW" ]; then
	echo "csh: Unmatched '\"'." >&2
	exit 2
fi

if [ -n "$FAKE_SSH_SILENT" ]; then
	exec sleep 20
fi

shell=${FAKE_SSH_SHELL:-sh}

if [ "$kind" = kill ] && [ -n "$FAKE_SSH_KILL_DELAY" ]; then
	sleep "$FAKE_SSH_KILL_DELAY"
fi

if [ -n "$FAKE_SSH_NO_LEADER" ]; then
	env -i PATH="$FAKE_ROUTER_PATH" "$shell" -c "$command"
else
	setsid -w env -i PATH="$FAKE_ROUTER_PATH" "$shell" -c "$command"
fi

status=$?

record "end=$(date +%s%N)"

if [ "$kind" = kill ] && [ -n "$FAKE_SSH_KILL_FAILS" ]; then
	echo "sh: invalid number '--'" >&2
	exit 1
fi

exit $status
