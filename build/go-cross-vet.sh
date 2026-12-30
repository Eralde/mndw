#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
repo_root=$(CDPATH= cd -- "$script_dir/.." && pwd -P)
failed=0

export CGO_ENABLED=0
export GOWORK=off

platform_file="$repo_root/tooling/cli/src/mndwd-platforms.ts"
if ! npm_platforms=$(awk '
/export const MNDWD_PLATFORMS:/ {
	in_platforms = 1
	next
}
in_platforms && /^[[:space:]]*\];/ {
	in_platforms = 0
	next
}
in_platforms && /^[[:space:]]*goos:/ {
	goos = $2
	gsub(/[\047",;]/, "", goos)
}
in_platforms && /^[[:space:]]*goarch:/ {
	goarch = $2
	gsub(/[\047",;]/, "", goarch)
	}
in_platforms && /^[[:space:]]*},/ {
	count++
	if (goos == "" || goarch == "") {
		invalid = 1
	} else {
		platform = goos "/" goarch
		if (seen[platform]++) {
			invalid = 1
		} else {
			print platform
		}
	}
	goos = ""
	goarch = ""
}
END {
	if (count == 0 || invalid || goos != "" || goarch != "") {
		exit 1
	}
}
' "$platform_file"); then
	printf 'could not read Go targets from %s\n' "$platform_file" >&2
	exit 1
fi

if [ -z "$npm_platforms" ]; then
	printf 'could not read Go targets from %s\n' "$platform_file" >&2
	exit 1
fi

build_mndwd() {
	goos=$1
	goarch=$2
	label=$3

	if (
		cd "$repo_root/daemon/mndwd"
		export GOOS="$goos"
		export GOARCH="$goarch"
		if [ "$goarch" = mips ] || [ "$goarch" = mipsle ]; then
			export GOMIPS=softfloat
		else
			unset GOMIPS
		fi
		go build -o /dev/null ./cmd/mndwd
	); then
		printf 'mndwd %s build: ok\n' "$label"
	else
		printf 'mndwd %s build: FAIL\n' "$label"
		failed=1
	fi
}

for platform in $npm_platforms; do
	goos=${platform%/*}
	goarch=${platform#*/}
	build_mndwd "$goos" "$goarch" "$platform"
done

for target in arm64 mips mipsle; do
	case "$target" in
		arm64)
			goarch=arm64
			gomips=
			;;
		mips)
			goarch=mips
			gomips=softfloat
			;;
		mipsle)
			goarch=mipsle
			gomips=softfloat
			;;
	esac

	build_mndwd linux "$goarch" "device-$target"

	for module_file in "$repo_root/daemon/mndwd/go.mod" "$repo_root"/plugins/*/*/backend/go.mod; do
		if [ ! -f "$module_file" ]; then
			continue
		fi

		module_dir=${module_file%/go.mod}
		module_name=${module_dir##*/}
		if [ "$module_name" = backend ]; then
			module_name=${module_dir%/backend}
			module_name=${module_name##*/}
		fi

		if (
			cd "$module_dir"
			export GOOS=linux
			export GOARCH="$goarch"
			if [ -n "$gomips" ]; then
				export GOMIPS="$gomips"
			else
				unset GOMIPS
			fi
			go vet ./...
		); then
			printf '%s %s: ok\n' "$module_name" "$target"
		else
			printf '%s %s: FAIL\n' "$module_name" "$target"
			failed=1
		fi
	done
done

exit "$failed"
