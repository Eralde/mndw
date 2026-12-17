#!/bin/sh
# BusyBox sh-portability gate.
#
# Runs the daemon's sh-exec test suite under whatever /bin/sh the container
# provides (Alpine => BusyBox ash), so backend commands are interpreted by the
# same shell family as the Keenetic router. The daemon executes exec
# commands directly via their `#!/bin/sh` shebang, so backend tests genuinely
# exercise it.
#
# Scope is a SUBSET by design: daemon wiring, backend command validation/exec,
# foreground built-in services, and installer policy checks with a fake opkg.
# No test invokes a real package manager or downloads a feed.
# No -race (musl/CGO).
#
# The daemon package list is a deliberate subset: it covers command execution
# under BusyBox ash; the rest of the daemon suite runs in the regular Go job.
#
# Plugin backend modules come from `build/go-each-module.sh
# --list-plugin-backends`, so a new backend needs no edit here. mws-page stays
# compile-only (`-run '^$'`) as in the original runner; no reason was recorded
# for that choice.
set -eu

# Needs Go, so busybox:latest will not do; golang:<go.work version>-alpine has
# BusyBox ash as /bin/sh. From the repo root (this is what CI Go runs):
#
#   docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/src" -w /src \
#     "golang:$(sed -n 's/^go //p' go.work)-alpine" sh build/packaging/ci/run-busybox-tests.sh
#
# --user keeps the shared .cache/go-build owned by you, not root.
#
# --list prints the shell tests and Go commands without running them.

list_only=0
case "${1:-}" in
  '')
    ;;
  --list)
    list_only=1
    ;;
  *)
    printf 'usage: %s [--list]\n' "$0" >&2
    exit 2
    ;;
esac
if [ "$#" -gt 1 ]; then
  printf 'usage: %s [--list]\n' "$0" >&2
  exit 2
fi

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
repo_root=$(CDPATH= cd -- "$script_dir/../../.." && pwd -P)
cache_dir="$repo_root/.cache/go-build"

# A test that exits non-zero without a message still has to name itself in the
# job log.
run_shell_test() {
  if [ "$list_only" -eq 1 ]; then
    printf '==> sh build/packaging/ci/%s\n' "$1"
    return 0
  fi
  echo "==> $1"
  if sh "$repo_root/build/packaging/ci/$1"; then
    return 0
  else
    status=$?
  fi
  echo "FAIL: $1 exited with status $status" >&2
  exit "$status"
}

run_go_test() {
  module_dir=$1
  gowork=$2
  shift 2

  if [ "$list_only" -eq 1 ]; then
    printf '==> go test in %s (GOWORK=%s): go test' "$module_dir" "$gowork"
    for argument in "$@"; do
      printf ' %s' "$argument"
    done
    printf '\n'
    return 0
  fi

  printf '==> go test in %s (GOWORK=%s)\n' "$module_dir" "$gowork"
  (CDPATH= cd -- "$module_dir" && GOWORK="$gowork" GOCACHE="$cache_dir" go test "$@")
}

run_shell_test test-install-policy.sh
run_shell_test test-init-scripts-busybox.sh
run_shell_test test-cleanup-busybox.sh
run_shell_test test-self-update-busybox.sh

echo '==> go test'

if [ "$list_only" -eq 0 ]; then
  mkdir -p "$cache_dir"
fi

run_go_test "$repo_root/daemon/mndwd" "$repo_root/go.work" \
  ./cmd/mndwd/... ./internal/backend/... ./internal/httpx/...

plugin_backends=$(MNDW_ROOT="$repo_root" sh "$repo_root/build/go-each-module.sh" --list-plugin-backends)
while IFS= read -r module_dir; do
  [ -n "$module_dir" ] || continue
  case "$module_dir" in
    "$repo_root/plugins/builtin/mws-page/backend")
      run_go_test "$module_dir" off ./... -run '^$'
      ;;
    *)
      run_go_test "$module_dir" off ./...
      ;;
  esac
done <<EOF
$plugin_backends
EOF
