#!/bin/sh
# The core's suites, native, under AddressSanitizer and LeakSanitizer. gcc builds them: Zig 0.17.1 ships no ASan
# runtime. Set MNDW_CORE_TEST_DIR to keep the binary; otherwise it goes to a temporary directory removed at exit.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
repo_root=$(CDPATH= cd -- "$here/../.." && pwd)
if [ -n "${MNDW_CORE_TEST_DIR:-}" ]; then
  out=$MNDW_CORE_TEST_DIR/asan
  rm -rf "$out"
else
  out=$(mktemp -d)
  trap 'rm -r "$out"' EXIT
fi
mkdir -p "$out"
export MNDW_FIXTURE_DIR=${MNDW_FIXTURE_DIR:-$repo_root/contracts/hostproto/fixtures}
flags="-fsanitize=address -fno-omit-frame-pointer -g -O1 -Wall -Wextra -Werror -I$here/include -I$here/tests"
flags="$flags -I$here/third_party/yyjson -DYYJSON_DISABLE_INCR_READER=1 -DYYJSON_DISABLE_NON_STANDARD=1"
flags="$flags -DYYJSON_DISABLE_FAST_FP_CONV=1"

for source in "$here"/src/*.cpp "$here"/tests/*.cpp; do
  ${CXX:-g++} -std=c++17 $flags -c "$source" -o "$out/$(basename "$source").o"
done
for source in "$here"/third_party/yyjson/yyjson.c "$here"/tests/main.c "$here"/tests/*_test.c; do
  case "$source" in */run_test.c) continue ;; esac
  ${CC:-gcc} -std=c11 $flags -c "$source" -o "$out/$(basename "$source").o"
done
${CXX:-g++} -fsanitize=address "$out"/*.o -o "$out/core-test"
ASAN_OPTIONS=detect_leaks=1:abort_on_error=1 "$out/core-test"

# The socketpair loop has its own main, so build it separately from the core suites.
${CC:-gcc} -std=c11 $flags -c "$here/src/mndw_run.c" -o "$out/mndw_run.c.o"
${CC:-gcc} -std=c11 $flags -c "$here/tests/run_test.c" -o "$out/run_test.c.o"
${CXX:-g++} -fsanitize=address "$out/mndw_core.cpp.o" "$out/yyjson.c.o" "$out/mndw_run.c.o" \
  "$out/run_test.c.o" -o "$out/run-test"
ASAN_OPTIONS=detect_leaks=1:abort_on_error=1 "$out/run-test"
