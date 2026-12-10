#!/bin/sh
# Build this guest with AddressSanitizer and UBSan, then run the full real-host contract check.
set -eu

plugin_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
repo_root=$(CDPATH= cd -- "$plugin_dir/../../.." && pwd)
core=$repo_root/packages/mndw-core
check_dir=$repo_root/plugins/examples/traceroute-widget/check
build_root=$repo_root/.cache
mkdir -p "$build_root"
build=$(mktemp -d "$build_root/traceroute-cpp-sanitize.XXXXXX")
trap 'rm -r "$build"' EXIT HUP INT TERM

includes="-I$core/include -I$core/third_party/yyjson"
defines="-DYYJSON_DISABLE_INCR_READER=1 -DYYJSON_DISABLE_NON_STANDARD=1 -DYYJSON_DISABLE_FAST_FP_CONV=1"
flags="-fsanitize=address,undefined -fno-sanitize-recover=all -fno-omit-frame-pointer -g -O1 -Wall -Wextra $includes $defines"

${CXX:-g++} -std=c++17 $flags -c "$core/src/mndw_core.cpp" -o "$build/core.o"
index=0
for source in "$plugin_dir"/backend/src/*.cpp; do
  ${CXX:-g++} -std=c++20 $flags -c "$source" -o "$build/plugin-$index.o"
  index=$((index + 1))
done
${CC:-gcc} -std=c11 $flags -c "$core/third_party/yyjson/yyjson.c" -o "$build/yyjson.o"
${CC:-gcc} -std=c11 $flags -c "$core/src/mndw_run.c" -o "$build/run.o"
${CXX:-g++} -fsanitize=address,undefined -fno-sanitize-recover=all "$build"/*.o -o "$build/traceroute-widget-cpp-asan"

cat >"$build/asan-guest.sh" <<EOF
#!/bin/sh
export ASAN_OPTIONS='detect_leaks=1:abort_on_error=1:log_path=$build/asan'
export UBSAN_OPTIONS='halt_on_error=1:log_path=$build/ubsan'
exec '$build/traceroute-widget-cpp-asan' "\$@"
EOF
chmod +x "$build/asan-guest.sh"

# check.js gives its backend an allow-listed environment, so set the guest in this launcher rather than its caller.
cat >"$build/host-cpp-asan.sh" <<EOF
#!/bin/sh
MNDW_CPP_GUEST='$build/asan-guest.sh' exec '$check_dir/host-cpp.sh' "\$@"
EOF
chmod +x "$build/host-cpp-asan.sh"

check_status=0
node "$check_dir/check.js" --backend "$build/host-cpp-asan.sh" || check_status=$?

for log in "$build"/asan.* "$build"/ubsan.*; do
  if [ -f "$log" ]; then
    cat "$log" >&2
    echo "sanitizer report written to $log" >&2
    exit 1
  fi
done

if [ "$check_status" -ne 0 ]; then
  exit "$check_status"
fi
