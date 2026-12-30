#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
nim=${NIM:-nim}
zig_bin=$(command -v "${ZIG:-zig}") || { echo "zig not found" >&2; exit 1; }
qemu_mips=$(command -v qemu-mips-static) || { echo "qemu-mips-static not found" >&2; exit 1; }
qemu_mipsel=$(command -v qemu-mipsel-static) || { echo "qemu-mipsel-static not found" >&2; exit 1; }
wrapper=${MNDW_ZIG_CC_WRAPPER:-$root/tooling/cli/scripts/zig-cc-wrapper.sh}
tmp=$(mktemp -d)
trap 'rm -r "$tmp"' EXIT
trap 'exit 130' HUP INT TERM
export ZIG_LOCAL_CACHE_DIR="$tmp/zig-local"
# Zig's global cache (musl and libc++ per target) stays out of the temp directory: an inherited
# ZIG_GLOBAL_CACHE_DIR is used as is, otherwise Zig falls back to its default cache location.
mkdir -p "$ZIG_LOCAL_CACHE_DIR"

cd "$root"

run_tests() {
  target=$1
  cpu=$2
  runner=$3
  core_dir="$tmp/core-$target"
  common=""
  if [ "$target" != native ]; then
    export MNDW_ZIG_TARGET="$target"
    export MNDW_ZIG="$zig_bin"
    common="--cc:clang --clang.exe:$wrapper --clang.linkerexe:$wrapper --os:linux --cpu:$cpu -d:release --opt:size --mm:orc --threads:off --passC:-ffunction-sections --passC:-fdata-sections --passL:-Wl,--gc-sections --passL:-static"
  fi
  sh "$root/packages/nim-mndw-backend/tests/build-core.sh" "$target" "$core_dir" "$zig_bin"
  core_args="--passC:-I$root/packages/mndw-core/include --passL:$core_dir/mndw_core.o --passL:$core_dir/yyjson.o"
  if [ "$target" = native ]; then
    core_args="$core_args --passL:-lstdc++"
  else
    core_args="$core_args --passL:-lc++"
  fi
  common="$common $core_args"

  for suite in core_protocol calls scopes streams timers process services docs_history docs_events_example events; do
    # Keep separate caches because Nim emits target-specific C and object files.
    # shellcheck disable=SC2086
    "$nim" c $common -d:mndwBackendTests --nimcache:"$tmp/cache-$target-$suite" \
      --path:packages/nim-mndw-backend/src --path:packages/nim-mndw-backend/tests \
      --out:"$tmp/$target-$suite" "packages/nim-mndw-backend/tests/$suite"_test.nim
    if [ "$target" = native ]; then
      if [ "$suite" = core_protocol ] || [ "$suite" = services ]; then
        MNDW_FIXTURE_DIR="$root/contracts/hostproto/fixtures" "$tmp/$target-$suite"
      else
        "$tmp/$target-$suite"
      fi
    elif [ "$suite" = core_protocol ] || [ "$suite" = services ]; then
      MNDW_FIXTURE_DIR="$root/contracts/hostproto/fixtures" "$runner" "$tmp/$target-$suite"
    else
      "$runner" "$tmp/$target-$suite"
    fi
  done
}

run_tests native native ""
NIM="$nim" sh "$root/packages/nim-mndw-backend/tests/host.sh"
run_tests mips mips "$qemu_mips"
run_tests mipsel mipsel "$qemu_mipsel"
