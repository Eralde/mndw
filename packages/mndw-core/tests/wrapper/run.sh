#!/bin/sh
# Cross-target wrapper suites, native UBSan and the mips size report.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
repo_root=$(CDPATH= cd -- "$here/../.." && pwd)
tests=$here/tests/wrapper
include="-I$here/include -I$here/third_party/yyjson -I$tests"
yyjson=$here/third_party/yyjson/yyjson.c
yyjson_defines="-DYYJSON_DISABLE_INCR_READER=1 -DYYJSON_DISABLE_NON_STANDARD=1 -DYYJSON_DISABLE_FAST_FP_CONV=1"
output=${MNDW_WRAPPER_TEST_DIR:-$repo_root/.cache/mndw-wrapper}

setup_error() {
  printf 'setup error: %s\n' "$1" >&2
  exit 2
}

suite_error() {
  printf 'suite error: %s\n' "$1" >&2
  exit 1
}

zig=${ZIG:-zig}
command -v "$zig" >/dev/null 2>&1 || setup_error "Zig 0.17.1 is required"
[ "$($zig version)" = "0.17.1" ] || setup_error "Zig 0.17.1 is required"
clang_format=${CLANG_FORMAT:-clang-format}
command -v "$clang_format" >/dev/null 2>&1 || setup_error "clang-format 18 is required"
case "$($clang_format --version)" in *"version 18."*) ;; *) setup_error "clang-format 18 is required" ;; esac
qemu_mips=${QEMU_MIPS:-qemu-mips-static}
command -v "$qemu_mips" >/dev/null 2>&1 || setup_error "$qemu_mips is required"
size_tool=${SIZE:-size}
command -v "$size_tool" >/dev/null 2>&1 || setup_error "$size_tool is required"
machine=$(uname -m)
qemu_aarch64=${QEMU_AARCH64:-qemu-aarch64-static}
if [ "$machine" != aarch64 ] && [ "$machine" != arm64 ]; then
  command -v "$qemu_aarch64" >/dev/null 2>&1 || setup_error "$qemu_aarch64 is required"
fi

mkdir -p "$output"
export MNDW_FIXTURE_DIR=${MNDW_FIXTURE_DIR:-$repo_root/contracts/hostproto/fixtures}

for source in "$here"/include/*.hpp "$tests"/*.hpp "$tests"/*.cpp "$tests"/*.c; do
  [ -f "$source" ] || continue
  "$clang_format" --dry-run --Werror "$source"
done

triple() {
  case "$1" in
    aarch64) printf '%s\n' aarch64-linux-musl ;;
    mips) printf '%s\n' mips-linux.4.9-musleabi ;;
  esac
}

cpu() {
  case "$1" in
    aarch64) printf '%s\n' baseline ;;
    mips) printf '%s\n' mips32r2 ;;
  esac
}

run_target() {
  case "$1" in
    aarch64)
      if [ "$machine" = aarch64 ] || [ "$machine" = arm64 ]; then "$2"; else "$qemu_aarch64" "$2"; fi
      ;;
    mips) "$qemu_mips" "$2" ;;
  esac
}

build_header_checks() {
  target=$1
  for header_mode in wrapper json; do
    define=
    [ "$header_mode" = wrapper ] || define=-DMNDW_HEADER_JSON=1
    "$zig" c++ -target "$(triple "$target")" -mcpu="$(cpu "$target")" -std=c++17 -pedantic -Wall -Wextra -Werror \
      $define $yyjson_defines $include -c "$tests/header_17.cpp" -o "$output/header-$header_mode-$target.o"
  done
  "$zig" c++ -target "$(triple "$target")" -mcpu="$(cpu "$target")" -std=c++17 -pedantic -Wall -Wextra -Werror \
    $yyjson_defines $include "$tests/header_two_a.cpp" "$tests/header_two_b.cpp" -o "$output/header-two-$target"
}

build_wrapper_test() {
  target=$1
  suffix=$2
  set -- "$zig" build-exe -target "$(triple "$target")" -mcpu="$(cpu "$target")" -O ReleaseSmall -static -lc -lc++ $include
  set -- "$@" -cflags -std=c++17 -Wall -Wextra -Werror $yyjson_defines -- "$here/src/mndw_core.cpp"
  set -- "$@" -cflags -std=c++20 -Wall -Wextra -Werror $yyjson_defines -- "$tests/main.cpp" "$here/tests/fixtures.cpp"
  for source in "$tests"/*_test.cpp; do [ -f "$source" ] && set -- "$@" "$source"; done
  set -- "$@" -cflags -std=c11 -Wall -Wextra -Werror $yyjson_defines -- "$yyjson" \
    "$here/src/mndw_run.c" "-femit-bin=$output/wrapper-$target$suffix"
  "$@"
}

build_ubsan_wrapper_test() {
  output_binary=$1
  index=0
  set --
  "$zig" c++ -std=c++17 -Wall -Wextra -Werror $yyjson_defines -fsanitize=undefined -fno-sanitize-recover=all -g \
    -O1 $include -c "$here/src/mndw_core.cpp" -o "$output/ubsan-$index.o"
  set -- "$@" "$output/ubsan-$index.o"
  index=$((index + 1))
  for source in "$tests/main.cpp" "$here/tests/fixtures.cpp" "$tests"/*_test.cpp; do
    [ -f "$source" ] || continue
    "$zig" c++ -std=c++20 -Wall -Wextra -Werror $yyjson_defines -fsanitize=undefined -fno-sanitize-recover=all \
      -g -O1 $include -c "$source" -o "$output/ubsan-$index.o"
    set -- "$@" "$output/ubsan-$index.o"
    index=$((index + 1))
  done
  "$zig" cc -std=c11 -Wall -Wextra -Werror $yyjson_defines -fsanitize=undefined -fno-sanitize-recover=all -g -O1 \
    $include -c "$yyjson" -o "$output/ubsan-$index.o"
  set -- "$@" "$output/ubsan-$index.o"
  index=$((index + 1))
  "$zig" cc -std=c11 -Wall -Wextra -Werror -fsanitize=undefined -fno-sanitize-recover=all -g -O1 $include \
    -c "$here/src/mndw_run.c" -o "$output/ubsan-$index.o"
  set -- "$@" "$output/ubsan-$index.o"
  "$zig" c++ -fsanitize=undefined -fno-sanitize-recover=all -g -O1 "$@" -o "$output_binary"
}

check_missing_yyjson_define() {
  if "$zig" c++ -target "$(triple aarch64)" -mcpu="$(cpu aarch64)" -std=c++17 -pedantic -Wall -Wextra -Werror \
    -DYYJSON_DISABLE_INCR_READER=1 -DYYJSON_DISABLE_NON_STANDARD=1 -DMNDW_HEADER_JSON=1 $include -c "$tests/header_17.cpp" \
    -o "$output/header-json-missing.o" >"$output/header-json-missing.log" 2>&1; then
    suite_error "mndw_json.hpp compiled without all required yyjson defines"
  fi
}

check_json_compile_errors() {
  if "$zig" c++ -std=c++20 -Wall -Wextra -Werror $yyjson_defines $include -c "$tests/json_wrong_each.cpp" \
    -o "$output/json-wrong-each.o" >"$output/json-wrong-each.log" 2>&1; then
    suite_error "mndw_json.hpp accepted a callback with the wrong shape"
  fi
  grep -Fq "Value::each callback must accept Value or (string_view, Value)" "$output/json-wrong-each.log" || {
    suite_error "mndw_json.hpp wrong-callback diagnostic is unclear"
  }
  if "$zig" c++ -std=c++20 -Wall -Wextra -Werror $yyjson_defines $include -c "$tests/json_double_without_digits.cpp" \
    -o "$output/json-double-without-digits.o" >"$output/json-double-without-digits.log" 2>&1; then
    suite_error "mndw_json.hpp accepted a double without fixed digits"
  fi
  grep -Fq "candidate function has been explicitly deleted" "$output/json-double-without-digits.log" || {
    suite_error "mndw_json.hpp ambiguous-double diagnostic is unclear"
  }
}

build_size_binary() {
  variant=$1
  common="$yyjson_defines -Wall -Wextra -ffunction-sections -fdata-sections"
  set -- "$zig" build-exe -target "$(triple mips)" -mcpu="$(cpu mips)" -O ReleaseSmall -fstrip -static -lc -lc++ $include
  if [ "$variant" = c ]; then
    set -- "$@" -cflags -std=c++17 $common -- "$here/src/mndw_core.cpp"
    set -- "$@" -cflags -std=c11 $common -- "$tests/size_c.c" "$yyjson" "$here/src/mndw_run.c"
  else
    set -- "$@" -cflags -std=c++17 $common -- "$here/src/mndw_core.cpp"
    set -- "$@" -cflags -std=c++20 $common -- "$tests/size_cpp.cpp"
    set -- "$@" -cflags -std=c11 $common -- "$yyjson" "$here/src/mndw_run.c"
  fi
  "$@" "-femit-bin=$output/size-$variant-mips"
}

binary_size() { "$size_tool" "$1" | awk 'NR == 2 { print $4 }'; }

suite_count=$(grep -c '^  std::puts("suite:' "$tests/main.cpp" || true)

for test_source in "$tests"/*_test.cpp; do
  test_name=${test_source##*/}
  suite_prefix=${test_name%_test.cpp}
  suite_prefix=$(printf '%s' "$suite_prefix" | tr '_' ' ')
  grep -Fq "std::puts(\"suite: $suite_prefix" "$tests/main.cpp" ||
    suite_error "$test_name has no suite in main.cpp beginning with '$suite_prefix'"
done

for target in aarch64 mips; do
  printf '%s\n' "--- $target"
  build_header_checks "$target"
  run_target "$target" "$output/header-two-$target"
  build_wrapper_test "$target" ""
  run_target "$target" "$output/wrapper-$target" >"$output/wrapper-$target.log" 2>&1 || {
    cat "$output/wrapper-$target.log" >&2
    exit 1
  }
  cat "$output/wrapper-$target.log"
  actual_suites=$(grep -c '^suite:' "$output/wrapper-$target.log" || true)
  [ "$actual_suites" -eq "$suite_count" ] || suite_error "expected $suite_count wrapper suites, got $actual_suites"
done

check_missing_yyjson_define
check_json_compile_errors
build_ubsan_wrapper_test "$output/wrapper-aarch64-ubsan"
"$output/wrapper-aarch64-ubsan" >"$output/wrapper-ubsan.log" 2>&1 || {
  cat "$output/wrapper-ubsan.log" >&2
  exit 1
}
cat "$output/wrapper-ubsan.log"

build_size_binary c
build_size_binary cpp
c_size=$(binary_size "$output/size-c-mips")
cpp_size=$(binary_size "$output/size-cpp-mips")
printf 'mips sizes (bytes): C=%s C++=%s difference=%s reference=454768\n' "$c_size" "$cpp_size" "$((cpp_size - c_size))"
