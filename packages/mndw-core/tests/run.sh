#!/bin/sh
# Header checks, the core replay, mndw_run over a socketpair and the symbol check on aarch64, mips and mipsel; then
# native UBSan.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
repo_root=$(CDPATH= cd -- "$here/../.." && pwd)

setup_error() {
  printf 'setup error: %s\n' "$1" >&2
  exit 2
}

clang_format=${CLANG_FORMAT:-clang-format}
command -v "$clang_format" >/dev/null 2>&1 || setup_error "clang-format 18 is required"
format_version=$("$clang_format" --version 2>/dev/null) || setup_error "could not read clang-format version"
case "$format_version" in
  *"version 18."*) ;;
  *) setup_error "clang-format 18 is required; found: $format_version" ;;
esac

for source in "$here"/include/*.h "$here"/src/*.c "$here"/src/*.cpp "$here"/tests/*.c "$here"/tests/*.cpp \
  "$here"/tests/*.h; do
  if [ -f "$source" ]; then
    "$clang_format" --dry-run --Werror "$source"
  fi
done

zig=${ZIG:-zig}
command -v "$zig" >/dev/null 2>&1 || setup_error "Zig 0.17.1 is required"
zig_version=$("$zig" version 2>/dev/null) || setup_error "could not read Zig version"
[ "$zig_version" = "0.17.1" ] || setup_error "Zig 0.17.1 is required; found: $zig_version"

qemu_mips=${QEMU_MIPS:-qemu-mips-static}
qemu_mipsel=${QEMU_MIPSEL:-qemu-mipsel-static}
qemu_aarch64=${QEMU_AARCH64:-qemu-aarch64-static}
command -v "$qemu_mips" >/dev/null 2>&1 || setup_error "$qemu_mips is required for mips tests"
command -v "$qemu_mipsel" >/dev/null 2>&1 || setup_error "$qemu_mipsel is required for mipsel tests"
machine=$(uname -m)
if [ "$machine" != "aarch64" ] && [ "$machine" != "arm64" ]; then
  command -v "$qemu_aarch64" >/dev/null 2>&1 || setup_error "$qemu_aarch64 is required for aarch64 tests"
fi

if command -v readelf >/dev/null 2>&1; then
  readelf_tool=readelf
elif command -v llvm-readelf >/dev/null 2>&1; then
  readelf_tool=llvm-readelf
else
  setup_error "readelf or llvm-readelf is required"
fi

cache_temp=
output_temp=
cleanup() {
  if [ -n "$cache_temp" ]; then
    rm -r "$cache_temp"
  fi
  if [ -n "$output_temp" ]; then
    rm -r "$output_temp"
  fi
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM

# Keep Zig's global cache inherited (or use Zig's persistent default when unset).
# Only the local cache is per-run by default.
if [ -z "${ZIG_LOCAL_CACHE_DIR:-}" ]; then
  cache_temp=$(mktemp -d)
  ZIG_LOCAL_CACHE_DIR="$cache_temp/zig-local"
  export ZIG_LOCAL_CACHE_DIR
fi

if [ -n "${MNDW_CORE_TEST_DIR:-}" ]; then
  test_dir=$MNDW_CORE_TEST_DIR
  mkdir -p "$test_dir"
else
  output_temp=$(mktemp -d)
  test_dir=$output_temp
fi

export MNDW_FIXTURE_DIR=${MNDW_FIXTURE_DIR:-$repo_root/contracts/hostproto/fixtures}
include="-I$here/include -I$here/third_party/yyjson -I$here/tests"
yyjson="$here/third_party/yyjson/yyjson.c"
# yyjson without its incremental and non-standard readers, and with libc in place of its fast float code: the core
# reads no floats. FILE stays because 0.13.0 does not build with both FILE and FAST_FP_CONV disabled. The section
# flags let a static link drop what the core does not call; without them a plugin grows.
# The C++ sources that include yyjson.h get the defines too, so they see the header as yyjson.c was built with it.
yyjson_defines="-DYYJSON_DISABLE_INCR_READER=1 -DYYJSON_DISABLE_NON_STANDARD=1 -DYYJSON_DISABLE_FAST_FP_CONV=1"
yyjson_flags="-std=c11 $yyjson_defines -ffunction-sections -fdata-sections"

triple() {
  case "$1" in
    aarch64) printf '%s\n' aarch64-linux-musl ;;
    mips) printf '%s\n' mips-linux.4.9-musleabi ;;
    mipsel) printf '%s\n' mipsel-linux.4.9-musleabi ;;
  esac
}

cpu() {
  case "$1" in
    aarch64) printf '%s\n' baseline ;;
    mips|mipsel) printf '%s\n' mips32r2 ;;
  esac
}

run_target() {
  case "$1" in
    aarch64)
      if [ "$machine" = "aarch64" ] || [ "$machine" = "arm64" ]; then
        "$2"
      else
        "$qemu_aarch64" "$2"
      fi
      ;;
    mips) "$qemu_mips" "$2" ;;
    mipsel) "$qemu_mipsel" "$2" ;;
  esac
}

build_core_test() {
  output=$1
  shift
  set -- "$zig" build-exe "$@" -lc -lc++ $include
  set -- "$@" -cflags -std=c++17 -Wall -Wextra -Werror $yyjson_defines --
  for source in "$here"/src/*.cpp "$here"/tests/*.cpp; do
    [ -f "$source" ] || continue
    set -- "$@" "$source"
  done
  set -- "$@" -cflags $yyjson_flags -- "$yyjson"
  set -- "$@" -cflags -std=c11 -Wall -Wextra -Werror -pedantic -- "$here/tests/main.c"
  for source in "$here"/tests/*_test.c; do
    [ -f "$source" ] || continue
    case "$source" in
      */run_test.c) continue ;;
    esac
    set -- "$@" "$source"
  done
  "$@" "-femit-bin=$output"
}

# The core, mndw_run.c and the socketpair test: no suite of core_test, no allocation hook.
build_run_test() {
  output=$1
  shift
  "$zig" build-exe "$@" -lc -lc++ $include -cflags -std=c++17 -Wall -Wextra -Werror $yyjson_defines -- \
    "$here/src/mndw_core.cpp" -cflags $yyjson_flags -- "$yyjson" -cflags -std=c11 -Wall -Wextra -Werror -pedantic -- \
    "$here/src/mndw_run.c" "$here/tests/run_test.c" "-femit-bin=$output"
}

build_ubsan_run_test() {
  output=$1
  san="-fsanitize=undefined -fno-sanitize-recover=all -g -O1"
  "$zig" c++ -std=c++17 -Wall -Wextra -Werror $yyjson_defines $san $include -c "$here/src/mndw_core.cpp" \
    -o "$test_dir/ubsan-run-core.o"
  "$zig" cc $yyjson_flags $san -c "$yyjson" -o "$test_dir/ubsan-run-yyjson.o"
  "$zig" cc -std=c11 -Wall -Wextra -Werror -pedantic $san $include -c "$here/src/mndw_run.c" \
    -o "$test_dir/ubsan-run-loop.o"
  "$zig" cc -std=c11 -Wall -Wextra -Werror -pedantic $san $include -c "$here/tests/run_test.c" \
    -o "$test_dir/ubsan-run-test.o"
  "$zig" c++ $san "$test_dir/ubsan-run-core.o" "$test_dir/ubsan-run-yyjson.o" "$test_dir/ubsan-run-loop.o" \
    "$test_dir/ubsan-run-test.o" -o "$output"
}

# Runs a test binary with its log kept; prints the log, or fails with it.
run_logged() {
  log=$1
  shift
  if ! "$@" >"$log" 2>&1; then
    cat "$log" >&2
    exit 1
  fi
  cat "$log"
}

build_ubsan_test() {
  output=$1
  object_index=0
  set --
  for source in "$here"/src/*.cpp "$here"/tests/*.cpp; do
    [ -f "$source" ] || continue
    object="$test_dir/ubsan-$object_index.o"
    "$zig" c++ -std=c++17 -Wall -Wextra -Werror $yyjson_defines -fsanitize=undefined -fno-sanitize-recover=all -g \
      -O1 $include -c "$source" -o "$object"
    set -- "$@" "$object"
    object_index=$((object_index + 1))
  done
  "$zig" cc $yyjson_flags -fsanitize=undefined -fno-sanitize-recover=all -g -O1 -c "$yyjson" \
    -o "$test_dir/ubsan-yyjson.o"
  set -- "$@" "$test_dir/ubsan-yyjson.o"
  for source in "$here"/tests/main.c "$here"/tests/*_test.c; do
    [ -f "$source" ] || continue
    case "$source" in
      */run_test.c) continue ;;
    esac
    object="$test_dir/ubsan-$object_index.o"
    "$zig" cc -std=c11 -Wall -Wextra -Werror -pedantic -fsanitize=undefined -fno-sanitize-recover=all -g -O1 \
      $include -c "$source" -o "$object"
    set -- "$@" "$object"
    object_index=$((object_index + 1))
  done
  "$zig" c++ -std=c++17 -fsanitize=undefined -fno-sanitize-recover=all -g -O1 "$@" -o "$output"
}

expected_suites=0
for source in "$here"/tests/*_test.c; do
  case "$source" in
    */run_test.c) continue ;;
  esac
  expected_suites=$((expected_suites + 1))
done

for target in aarch64 mips mipsel; do
  echo "--- $target"
  target_triple=$(triple "$target")
  target_cpu=$(cpu "$target")

  "$zig" cc -target "$target_triple" -mcpu="$target_cpu" -std=c99 -pedantic -Wall -Wextra -Werror $include \
    -c "$here/tests/header_c.c" -o "$test_dir/header-c-$target.o"
  "$zig" cc -target "$target_triple" -mcpu="$target_cpu" -std=c99 -pedantic -Wall -Wextra -Werror $include \
    -c "$here/tests/lit_good.c" -o "$test_dir/lit-good-$target.o"
  "$zig" c++ -target "$target_triple" -mcpu="$target_cpu" -std=c++17 -Wall -Wextra -Werror $include \
    -x c++ -c "$here/tests/header_c.c" -o "$test_dir/header-cpp-$target.o"
  if "$zig" cc -target "$target_triple" -mcpu="$target_cpu" -std=c99 -pedantic -Wall -Wextra -Werror $include \
    -c "$here/tests/lit_bad.c" -o "$test_dir/lit-bad-$target.o" >/dev/null 2>&1; then
    echo "MNDW_LIT accepted a pointer that is not a literal" >&2
    exit 1
  fi

  build_core_test "$test_dir/core-test-$target" -target "$target_triple" -mcpu="$target_cpu" -O ReleaseSmall \
    -fstrip -static

  log="$test_dir/core-test-$target.log"
  if ! run_target "$target" "$test_dir/core-test-$target" >"$log" 2>&1; then
    cat "$log" >&2
    exit 1
  fi
  cat "$log"
  actual_suites=$(awk '/^suite: / { count++ } END { print count + 0 }' "$log")
  if [ "$actual_suites" -ne "$expected_suites" ]; then
    printf 'suite count mismatch on %s: ran %s, expected %s\n' "$target" "$actual_suites" "$expected_suites" >&2
    exit 1
  fi

  build_run_test "$test_dir/run-test-$target" -target "$target_triple" -mcpu="$target_cpu" -O ReleaseSmall -fstrip \
    -static
  run_logged "$test_dir/run-test-$target.log" run_target "$target" "$test_dir/run-test-$target"

  "$zig" c++ -target "$target_triple" -mcpu="$target_cpu" -std=c++17 -Os $yyjson_defines $include \
    -c "$here/src/mndw_core.cpp" -o "$test_dir/mndw-core-$target.o"
  header_exports=$(sed -nE 's/^[[:space:]]*(mndw_status|void|const char \*)[[:space:]]*(mndw_[[:alnum:]_]+)[[:space:]]*\(.*/\2/p' \
    "$here/include/mndw_core.h" | grep -v '^mndw_run$' | sort -u)
  core_exports=$(
    "$readelf_tool" -sW "$test_dir/mndw-core-$target.o" |
      awk '$4 == "FUNC" && $5 == "GLOBAL" && $7 != "UND" && $8 ~ /^mndw_/ { print $8 }' | sort -u
  )
  if [ "$header_exports" != "$core_exports" ]; then
    printf 'mndw_core.o exports differ from mndw_core.h on %s\nheader:\n%s\nobject:\n%s\n' "$target" \
      "$header_exports" "$core_exports" >&2
    exit 1
  fi
  echo "exports ok"
  "$zig" cc -target "$target_triple" -mcpu="$target_cpu" $yyjson_flags -Os -c "$yyjson" \
    -o "$test_dir/yyjson-$target.o"
  "$zig" cc -target "$target_triple" -mcpu="$target_cpu" -std=c11 -Os -ffunction-sections -fdata-sections $include \
    -c "$here/src/mndw_run.c" -o "$test_dir/mndw-run-$target.o"
  symbols=$("$readelf_tool" -sW "$test_dir/mndw-core-$target.o" "$test_dir/yyjson-$target.o" \
    "$test_dir/mndw-run-$target.o" | awk '$7 == "UND" { print $8 }')
  if printf '%s\n' "$symbols" | grep -E '^(pthread_|thrd_|signal$|sigaction|sigprocmask|fork$|vfork|clone|timer_|setitimer|alarm$)' ; then
    echo "the core refers to a thread, signal, process, or timer function" >&2
    exit 1
  fi
  echo "symbols ok"
done

echo "--- native, UBSan (no recovery)"
build_ubsan_test "$test_dir/core-test-ubsan"
log="$test_dir/core-test-ubsan.log"
if ! "$test_dir/core-test-ubsan" >"$log" 2>&1; then
  cat "$log" >&2
  exit 1
fi
cat "$log"
actual_suites=$(awk '/^suite: / { count++ } END { print count + 0 }' "$log")
if [ "$actual_suites" -ne "$expected_suites" ]; then
  printf 'suite count mismatch on native UBSan: ran %s, expected %s\n' "$actual_suites" "$expected_suites" >&2
  exit 1
fi

echo "--- native, UBSan (no recovery): mndw_run"
build_ubsan_run_test "$test_dir/run-test-ubsan"
run_logged "$test_dir/run-test-ubsan.log" "$test_dir/run-test-ubsan"
