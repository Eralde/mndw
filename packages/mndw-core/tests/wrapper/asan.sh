#!/bin/sh
# Native wrapper suites under AddressSanitizer and LeakSanitizer.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
repo_root=$(CDPATH= cd -- "$here/../.." && pwd)
tests=$here/tests/wrapper
output=${MNDW_WRAPPER_TEST_DIR:-$repo_root/.cache/mndw-wrapper}
mkdir -p "$output"
export MNDW_FIXTURE_DIR=${MNDW_FIXTURE_DIR:-$repo_root/contracts/hostproto/fixtures}
includes="-I$here/include -I$here/third_party/yyjson -I$tests"
defines="-DYYJSON_DISABLE_INCR_READER=1 -DYYJSON_DISABLE_NON_STANDARD=1 -DYYJSON_DISABLE_FAST_FP_CONV=1"
flags="-fsanitize=address -fno-omit-frame-pointer -g -O1 -Wall -Wextra -Werror $includes $defines"

${CXX:-g++} -std=c++17 $flags -c "$here/src/mndw_core.cpp" -o "$output/asan-core.o"
${CXX:-g++} -std=c++20 $flags -c "$tests/main.cpp" -o "$output/asan-main.o"
${CXX:-g++} -std=c++20 $flags -c "$here/tests/fixtures.cpp" -o "$output/asan-fixtures.o"
index=0
for source in "$tests"/*_test.cpp; do
  [ -f "$source" ] || continue
  ${CXX:-g++} -std=c++20 $flags -c "$source" -o "$output/asan-test-$index.o"
  index=$((index + 1))
done
${CC:-gcc} -std=c11 $flags -c "$here/third_party/yyjson/yyjson.c" -o "$output/asan-yyjson.o"
${CC:-gcc} -std=c11 $flags -c "$here/src/mndw_run.c" -o "$output/asan-run.o"
${CXX:-g++} -fsanitize=address "$output"/asan-*.o -o "$output/wrapper-asan"
ASAN_OPTIONS=detect_leaks=1:abort_on_error=1 "$output/wrapper-asan"
