#!/bin/sh
chmod 755 "$MNDW_PLUGIN_DIR/backend/guest" || exit 1
exec "$(readlink /proc/$PPID/exe)" backend host --guest "$MNDW_PLUGIN_DIR/backend/guest"
