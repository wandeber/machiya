#!/usr/bin/env sh
set -eu

LAUNCHER_PATH="$0"
symlink_depth=0
while [ -L "$LAUNCHER_PATH" ]; do
  symlink_depth=$((symlink_depth + 1))
  if [ "$symlink_depth" -gt 40 ]; then exit 1; fi
  launcher_dir="$(CDPATH= cd -P -- "$(dirname -- "$LAUNCHER_PATH")" && pwd)"
  link_target="$(readlink "$LAUNCHER_PATH")"
  case "$link_target" in
    /*) LAUNCHER_PATH="$link_target" ;;
    *) LAUNCHER_PATH="$launcher_dir/$link_target" ;;
  esac
done
SCRIPT_DIR="$(CDPATH= cd -P -- "$(dirname -- "$LAUNCHER_PATH")" && pwd)"
PACKAGE_DIR="$SCRIPT_DIR"

# Each process loads an immutable SQLite addon for its own Node ABI.
NODE_BIN="${MACHIYA_NODE_BIN:-${AGENT_CONTROL_NODE_BIN:-$(node -p 'process.execPath')}}"
AGENT_CONTROL_SQLITE_BINDING="$("$NODE_BIN" "$PACKAGE_DIR/runtime/bootstrap.mjs")"
export AGENT_CONTROL_SQLITE_BINDING

if [ -f "$PACKAGE_DIR/dist/index.js" ]; then
  exec "$NODE_BIN" "$PACKAGE_DIR/dist/index.js" "$@"
fi

exec "$NODE_BIN" "$PACKAGE_DIR/node_modules/tsx/dist/cli.mjs" "$PACKAGE_DIR/src/index.ts" "$@"
