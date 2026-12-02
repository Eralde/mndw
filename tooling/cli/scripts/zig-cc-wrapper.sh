#!/bin/sh
set -eu

zig_bin=${MNDW_ZIG:-zig}

case "${MNDW_ZIG_TARGET:?set MNDW_ZIG_TARGET}" in
  native)
    exec "$zig_bin" cc "$@"
    ;;
  aarch64)
    exec "$zig_bin" cc -target aarch64-linux-musl "$@"
    ;;
  mips)
    exec "$zig_bin" cc -target mips-linux.4.9-musleabi -mcpu=mips32r2 "$@"
    ;;
  mipsel)
    exec "$zig_bin" cc -target mipsel-linux.4.9-musleabi -mcpu=mips32r2 "$@"
    ;;
  *)
    echo "unsupported MNDW_ZIG_TARGET: $MNDW_ZIG_TARGET" >&2
    exit 2
    ;;
esac
