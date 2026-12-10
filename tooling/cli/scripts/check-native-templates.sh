#!/bin/sh
set -eu

script_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
repo_root=$(CDPATH= cd "$script_dir/../../.." && pwd)
zig_bin=${ZIG:-zig}
zig_required=$(node --import "$repo_root/tooling/cli/node_modules/tsx/dist/loader.mjs" --input-type=module -e '
import {pathToFileURL} from "node:url";
const {ZIG_VERSION} = await import(pathToFileURL(process.argv[1]));
console.log(ZIG_VERSION);
' "$repo_root/tooling/cli/src/zig-toolchain.ts")

if [ "$(uname -s)" != Linux ]; then
  printf '%s\n' 'check-native-templates: native backend smoke requires Linux' >&2
  exit 2
fi

mndwd_bin=${MNDW_DAEMON_BINARY:-$repo_root/daemon/mndwd/mndwd}

if [ ! -x "$mndwd_bin" ]; then
  printf 'check-native-templates: executable mndwd not found: %s\n' "$mndwd_bin" >&2
  exit 2
fi
printf 'Using mndwd: %s\n' "$mndwd_bin"

if ! command -v pnpm >/dev/null 2>&1; then
  printf '%s\n' 'check-native-templates: pnpm is required' >&2
  exit 2
fi

temp_parent=${TMPDIR:-/tmp}
case "$temp_parent" in
  "$repo_root"|"$repo_root"/*) temp_parent=/tmp ;;
esac
temp_root=$(mktemp -d "${temp_parent%/}/mndw-native-templates.XXXXXX")

cleanup() {
  rm -r "$temp_root"
}

trap cleanup 0
trap 'exit 1' HUP INT TERM
mkdir "$temp_root/bin"
cli_bin="$temp_root/bin/mndw"

cat > "$cli_bin" <<EOF
#!/bin/sh
exec node --import "$repo_root/tooling/cli/node_modules/tsx/dist/loader.mjs" \
  "$repo_root/tooling/cli/src/index.ts" "\$@"
EOF
chmod +x "$cli_bin"

PATH="$temp_root/bin:$PATH"
export PATH
MNDW_DAEMON_BINARY="$mndwd_bin"
export MNDW_DAEMON_BINARY

lua_dir="$temp_root/lua"

"$cli_bin" create "native-lua-page" --out "$lua_dir" --type page --framework vanilla --backend lua --no-install
(
  cd "$lua_dir"
  PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false pnpm run check-backend
)

if ! command -v "$zig_bin" >/dev/null 2>&1; then
  printf 'check-native-templates: Zig %s is required\n' "$zig_required" >&2
  exit 2
fi

zig_path=$(command -v "$zig_bin")
zig_version=$("$zig_bin" version 2>/dev/null || true)

if [ "$zig_version" != "$zig_required" ]; then
  printf 'check-native-templates: Zig %s is required (found %s)\n' "$zig_required" "${zig_version:-unavailable}" >&2
  exit 2
fi

if ! command -v nim >/dev/null 2>&1; then
  printf '%s\n' 'check-native-templates: Nim is required for the Nim starter' >&2
  exit 2
fi
ZIG=$zig_path
export ZIG

for backend in cpp c nim; do
  plugin_dir="$temp_root/$backend"
  mips_dir="$temp_root/$backend-mips"

  "$cli_bin" create "native-$backend-page" --out "$plugin_dir" --type page --framework vanilla --backend "$backend" --no-install
  (
    cd "$plugin_dir"
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false pnpm run check-backend
  )
  "$cli_bin" build-backend "$plugin_dir" --target mips --out-dir "$mips_dir"
  binary_size=$(wc -c < "$mips_dir/native-$backend-page")
  printf '%s mips binary: %s bytes\n' "$backend" "$(printf '%s' "$binary_size" | tr -d '[:space:]')"
done
