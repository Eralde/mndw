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
export ZIG_GLOBAL_CACHE_DIR="$tmp/zig-global"
mkdir -p "$ZIG_LOCAL_CACHE_DIR" "$ZIG_GLOBAL_CACHE_DIR"

cd "$root"

run_tests() {
  target=$1
  cpu=$2
  runner=$3
  if [ "$target" = native ]; then
    "$nim" c --nimcache:"$tmp/cache-$target-frame" --path:packages/nim-mndw-backend/src \
      --out:"$tmp/$target-frame" packages/nim-mndw-backend/tests/frame_test.nim
    MNDW_FIXTURE_DIR="$root/contracts/hostproto/fixtures" "$tmp/$target-frame"
    "$nim" c --nimcache:"$tmp/cache-$target-calls" --path:packages/nim-mndw-backend/src \
      --out:"$tmp/$target-calls" packages/nim-mndw-backend/tests/calls_test.nim
    "$tmp/$target-calls"
    return
  fi

  export MNDW_ZIG_TARGET="$target"
  export MNDW_ZIG="$zig_bin"
  common="--cc:clang --clang.exe:$wrapper --clang.linkerexe:$wrapper --os:linux --cpu:$cpu -d:release --opt:size --mm:orc --threads:off --passL:-static"
  # Keep separate caches because Nim emits target-specific C and object files.
  # shellcheck disable=SC2086
  "$nim" c $common --nimcache:"$tmp/cache-$target-frame" --path:packages/nim-mndw-backend/src \
    --out:"$tmp/$target-frame" packages/nim-mndw-backend/tests/frame_test.nim
  MNDW_FIXTURE_DIR="$root/contracts/hostproto/fixtures" "$runner" "$tmp/$target-frame"
  # shellcheck disable=SC2086
  "$nim" c $common --nimcache:"$tmp/cache-$target-calls" --path:packages/nim-mndw-backend/src \
    --out:"$tmp/$target-calls" packages/nim-mndw-backend/tests/calls_test.nim
  "$runner" "$tmp/$target-calls"
}

run_tests native native ""
run_tests mips mips "$qemu_mips"
run_tests mipsel mipsel "$qemu_mipsel"
