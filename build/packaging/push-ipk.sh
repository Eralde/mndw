#!/bin/sh
set -eu

fail() {
  printf 'push-ipk: %s\n' "$*" >&2
  exit 1
}

if [ "$#" -ne 1 ] || [ -z "${1:-}" ]; then
  printf 'push-ipk: usage: pnpm push-ipk <host>\n' >&2
  exit 2
fi

HOST=$1
SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd)
ROOT=$(CDPATH= cd "$SCRIPT_DIR/../.." && pwd)
cd "$ROOT"

VERSION=$(node -p "require('./package.json').version") || fail 'could not read root package.json version'
case "$VERSION" in
  ''|*[!A-Za-z0-9._+-]*) fail "root package.json has unsafe version: $VERSION" ;;
esac

REMOTE_PATH_PREFIX='export PATH=/opt/sbin:/opt/bin:$PATH; '
if ARCH_OUTPUT=$(ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" "${REMOTE_PATH_PREFIX}opkg print-architecture"); then
  :
else
  SSH_STATUS=$?
  if [ "$SSH_STATUS" -eq 255 ]; then
    printf "push-ipk: cannot log in to %s with an ssh key (BatchMode). Set up key login on the device's Entware ssh server first.\n" "$HOST" >&2
  else
    printf 'push-ipk: opkg print-architecture failed on %s (exit %s)\n' "$HOST" "$SSH_STATUS" >&2
  fi
  exit "$SSH_STATUS"
fi
DEVICE_ARCH=$(printf '%s\n' "$ARCH_OUTPUT" | awk '$1 == "arch" && ($2 == "aarch64-3.10" || $2 == "mips-3.4" || $2 == "mipsel-3.4") {print $2; exit}')

case "$DEVICE_ARCH" in
  aarch64-3.10) ARCH=aarch64 ;;
  mips-3.4) ARCH=mips ;;
  mipsel-3.4) ARCH=mipsel ;;
  *) fail 'device has no supported opkg architecture' ;;
esac

printf 'push-ipk: arch: %s → %s\n' "$DEVICE_ARCH" "$ARCH"
if pnpm build-ipk --arch "$ARCH"; then
  :
else
  BUILD_STATUS=$?
  printf 'push-ipk: build failed (exit %s)\n' "$BUILD_STATUS" >&2
  exit "$BUILD_STATUS"
fi

IPK_NAME=mndw_${VERSION}_${DEVICE_ARCH}.ipk
IPK_PATH=out/$IPK_NAME
[ -f "$IPK_PATH" ] || fail "build did not produce $IPK_PATH"
printf 'push-ipk: built: %s\n' "$IPK_PATH"

if scp -o BatchMode=yes -o ConnectTimeout=10 -O "$IPK_PATH" "$HOST:/opt/tmp/$IPK_NAME"; then
  :
else
  SCP_STATUS=$?
  printf 'push-ipk: upload to %s:/opt/tmp/%s failed (exit %s)\n' "$HOST" "$IPK_NAME" "$SCP_STATUS" >&2
  exit "$SCP_STATUS"
fi
printf 'push-ipk: uploaded: %s:/opt/tmp/%s\n' "$HOST" "$IPK_NAME"

if ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" "${REMOTE_PATH_PREFIX}opkg install --force-reinstall /opt/tmp/$IPK_NAME"; then
  :
else
  INSTALL_STATUS=$?
  printf 'push-ipk: install failed; package left at %s:/opt/tmp/%s\n' "$HOST" "$IPK_NAME" >&2
  exit "$INSTALL_STATUS"
fi

if ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" "${REMOTE_PATH_PREFIX}rm -f /opt/tmp/$IPK_NAME"; then
  :
else
  printf 'push-ipk: warning: installed but could not remove %s:/opt/tmp/%s\n' "$HOST" "$IPK_NAME" >&2
fi
printf 'push-ipk: installed\n'
