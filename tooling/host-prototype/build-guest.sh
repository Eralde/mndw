#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/../.." && pwd)
nim_bin=${NIM_BIN:-nim}
zig_bin=${ZIG_BIN:-zig}
wrapper="$repo_root/docs/superpowers/spikes/task-162/nim/zig-cc-wrapper.sh"
source="$script_dir/guest/guest.nim"
output_dir="$repo_root/out/host-proto"

if ! command -v "$nim_bin" >/dev/null 2>&1; then
  printf 'Nim compiler not found: %s (set NIM_BIN to its executable path)\n' "$nim_bin" >&2
  exit 1
fi

if ! command -v "$zig_bin" >/dev/null 2>&1; then
  printf 'Zig compiler not found: %s\n' "$zig_bin" >&2
  exit 1
fi

nim_bin=$(command -v "$nim_bin")
zig_bin=$(command -v "$zig_bin")
"$nim_bin" --version | head -n 1
"$zig_bin" version
mkdir -p "$output_dir/zig-local-cache" "$output_dir/zig-global-cache"
export ZIG_LOCAL_CACHE_DIR="$output_dir/zig-local-cache"
export ZIG_GLOBAL_CACHE_DIR="$output_dir/zig-global-cache"

build_target() {
  target=$1
  cpu=$2
  export NIM_PROBE_TARGET="$target"
  export NIM_PROBE_ZIG="$zig_bin"

  "$nim_bin" c --cc:clang --clang.exe:"$wrapper" --clang.linkerexe:"$wrapper" \
    --os:linux --cpu:"$cpu" -d:release --opt:size --mm:orc --threads:off \
    --passL:-static --passL:-s --nimcache:"$output_dir/nimcache-$target" \
    --out:"$output_dir/guest-$target" "$source"
  printf 'built %s\n' "$output_dir/guest-$target"
}

build_target aarch64 arm64
build_target mips mips
build_target mipsel mipsel
