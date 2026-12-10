#!/bin/sh
set -eu

target=$1
out_dir=$2
zig=${3:-zig}
root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
core="$root/packages/mndw-core"
mkdir -p "$out_dir"

common_args="-Os -ffunction-sections -fdata-sections -I$core/include -I$core/third_party/yyjson \
-DYYJSON_DISABLE_INCR_READER=1 -DYYJSON_DISABLE_NON_STANDARD=1 -DYYJSON_DISABLE_FAST_FP_CONV=1"

case "$target" in
  native)
    # shellcheck disable=SC2086
    c++ -std=c++17 $common_args -c "$core/src/mndw_core.cpp" -o "$out_dir/mndw_core.o"
    # shellcheck disable=SC2086
    cc -std=c11 $common_args -c "$core/third_party/yyjson/yyjson.c" -o "$out_dir/yyjson.o"
    ;;
  aarch64)
    set -- -target aarch64-linux-musl
    ;;
  mips)
    set -- -target mips-linux.4.9-musleabi -mcpu=mips32r2
    ;;
  mipsel)
    set -- -target mipsel-linux.4.9-musleabi -mcpu=mips32r2
    ;;
  *)
    echo "unsupported core test target: $target" >&2
    exit 2
    ;;
esac

if [ "$target" != native ]; then
  # shellcheck disable=SC2086
  "$zig" c++ "$@" -std=c++17 $common_args -c "$core/src/mndw_core.cpp" -o "$out_dir/mndw_core.o"
  # shellcheck disable=SC2086
  "$zig" cc "$@" -std=c11 $common_args -c "$core/third_party/yyjson/yyjson.c" -o "$out_dir/yyjson.o"
fi
