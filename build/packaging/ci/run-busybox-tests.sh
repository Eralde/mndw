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
set -eu

# Needs Go, so busybox:latest will not do; golang:<go.work version>-alpine has
# BusyBox ash as /bin/sh. From the repo root (this is what CI Go runs):
#
#   docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/src" -w /src \
#     "golang:$(sed -n 's/^go //p' go.work)-alpine" sh build/packaging/ci/run-busybox-tests.sh
#
# --user keeps the shared .cache/go-build owned by you, not root.

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/../../.." && pwd)

# A test that exits non-zero without a message still has to name itself in the
# job log.
run_shell_test() {
  echo "==> $1"
  if sh "$repo_root/build/packaging/ci/$1"; then
    return 0
  else
    status=$?
  fi
  echo "FAIL: $1 exited with status $status" >&2
  exit "$status"
}

run_shell_test test-install-policy.sh
run_shell_test test-init-scripts-busybox.sh
run_shell_test test-cleanup-busybox.sh
run_shell_test test-self-update-busybox.sh

echo '==> go test'

cd "$repo_root/daemon/mndwd"

export GOCACHE="$repo_root/.cache/go-build"
go test ./cmd/mndwd/... ./internal/backend/... ./internal/httpx/...

cd "$repo_root/plugins/examples/ping-widget/backend"
GOWORK=off go test ./...

cd "$repo_root/plugins/builtin/mws-page/backend"
GOWORK=off go test ./... -run '^$'

cd "$repo_root/plugins/builtin/terminal-page/backend"
GOWORK=off go test ./...
