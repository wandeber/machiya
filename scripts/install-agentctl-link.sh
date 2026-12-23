#!/usr/bin/env sh
# Compatibility entrypoint used by existing plugin installers.
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
"$SCRIPT_DIR/install-machiya-link.sh" "$@" >/dev/null
echo "${MACHIYA_BIN_DIR:-${AGENT_CONTROL_BIN_DIR:-$HOME/.local/bin}}/agentctl"
