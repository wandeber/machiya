#!/usr/bin/env sh
set -eu

links_only=false
if [ "${1:-}" = --links-only ]; then links_only=true; shift; fi
if [ "$#" -ne 0 ]; then echo 'Usage: install-machiya-link.sh [--links-only]' >&2; exit 2; fi

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PLUGIN_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
SOURCE="$PLUGIN_ROOT/mcp/agent-control/bin/machiya"
MCP_SOURCE="$PLUGIN_ROOT/mcp/agent-control/run-machiya-mcp.sh"
DESTINATION_DIR="${MACHIYA_BIN_DIR:-${AGENT_CONTROL_BIN_DIR:-$HOME/.local/bin}}"
SKILLS_LINK="${MACHIYA_SHARE_DIR:-$HOME/.local/share/machiya}/skills"

if [ ! -x "$SOURCE" ] || [ ! -x "$MCP_SOURCE" ]; then
  echo "Packaged Machiya CLI failed its startup check: $SOURCE" >&2
  exit 1
fi
# CLI startup opens its controller. Probe a private scratch installation so
# the startup check cannot migrate the user's existing SQLite database.
probe_home=$(mktemp -d "${TMPDIR:-/tmp}/machiya-cli-install.XXXXXXXX")
trap 'rm -rf "$probe_home"' 0 1 2 15
if ! MACHIYA_HOME="$probe_home" MACHIYA_DB="$probe_home/state.sqlite" AGENT_CONTROL_HOME="$probe_home" AGENT_CONTROL_DB="$probe_home/state.sqlite" "$SOURCE" --help >/dev/null; then
  echo "Packaged Machiya CLI failed its startup check: $SOURCE" >&2
  exit 1
fi
rm -rf "$probe_home"
trap - 0 1 2 15

# Check both names before replacing either. Existing integrations may still
# invoke agentctl through a saved command or a pinned execution snapshot.
for name in machiya agentctl machiya-mcp; do
  destination="$DESTINATION_DIR/$name"
  if [ -L "$destination" ]; then
    case "$(readlink "$destination")" in
      */mcp/agent-control/bin/machiya|*/mcp/agent-control/bin/agentctl|*/mcp/agent-control/run-machiya-mcp.sh) ;;
      *) echo "Refusing to replace unrelated CLI symlink: $destination" >&2; exit 1 ;;
    esac
  elif [ -e "$destination" ]; then
    if [ "$name" != agentctl ] || ! grep -Fq '/mcp/agent-control/bin/agentctl' "$destination"; then
      echo "Refusing to replace unrelated CLI executable: $destination" >&2
      exit 1
    fi
  fi
done
if [ -L "$SKILLS_LINK" ]; then
  case "$(readlink "$SKILLS_LINK")" in
    */plugins/cache/machiya/machiya/*/skills|*/plugins/cache/agent-control/agent-control/*/skills|"$PLUGIN_ROOT/skills") ;;
    *) echo "Refusing to replace unrelated Machiya skills symlink: $SKILLS_LINK" >&2; exit 1 ;;
  esac
elif [ -e "$SKILLS_LINK" ]; then
  echo "Refusing to replace unrelated Machiya skills directory: $SKILLS_LINK" >&2
  exit 1
fi

mkdir -p "$DESTINATION_DIR"
for name in machiya agentctl machiya-mcp; do
  destination="$DESTINATION_DIR/$name"
  target="$SOURCE"
  if [ "$name" = machiya-mcp ]; then target="$MCP_SOURCE"; fi
  if [ -L "$destination" ] && [ "$(readlink "$destination")" = "$target" ]; then continue; fi
  temporary_link="$destination.tmp.$$"
  trap 'rm -f "$temporary_link"' 0 1 2 15
  ln -s "$target" "$temporary_link"
  node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$temporary_link" "$destination"
  trap - 0 1 2 15
done
mkdir -p "$(dirname "$SKILLS_LINK")"
if [ ! -L "$SKILLS_LINK" ] || [ "$(readlink "$SKILLS_LINK")" != "$PLUGIN_ROOT/skills" ]; then
  temporary_link="$SKILLS_LINK.tmp.$$"
  trap 'rm -f "$temporary_link"' 0 1 2 15
  ln -s "$PLUGIN_ROOT/skills" "$temporary_link"
  # rename replaces the symlink itself even when it points to a directory.
  node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$temporary_link" "$SKILLS_LINK"
  trap - 0 1 2 15
fi

if [ "$links_only" = false ] && [ "$(uname -s)" = "Darwin" ]; then
  if [ -z "${MACHIYA_HOME:-}${MACHIYA_USER_DIR:-}${AGENT_CONTROL_HOME:-}${AGENT_CONTROL_USER_DIR:-}" ]; then
    node "$PLUGIN_ROOT/mcp/agent-control/service.mjs" alias-home >/dev/null
  fi
  service_status=$(node "$PLUGIN_ROOT/mcp/agent-control/service.mjs" install)
  case "$service_status" in
    *'"status":"deferred"'*) echo "Machiya MCP migration is pending until existing sessions close." >&2 ;;
  esac
fi

# A local development installation may have exposed these two skills through
# the previous project-name symlink. Point only those exact aliases at the
# same canonical checkout; keep the project alias for saved worker paths.
node - "${CODEX_HOME:-$HOME/.codex}/skills" <<'JS'
const fs = require("node:fs"), path = require("node:path"), { randomUUID } = require("node:crypto");
for (const name of ["agent-office", "agent-sprite"]) {
  const link = path.join(process.argv[2], name);
  if (!fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
  const target = path.resolve(path.dirname(link), fs.readlinkSync(link));
  const project = path.dirname(path.dirname(target));
  if (path.basename(project) !== "agent-control" || target !== path.join(project, "skills", name) || !fs.lstatSync(project, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
  if (!fs.existsSync(target)) continue;
  const canonical = fs.realpathSync(project);
  const replacement = path.join(canonical, "skills", name);
  if (path.basename(canonical) !== "machiya" || fs.realpathSync(target) !== fs.realpathSync(replacement)) continue;
  const temporary = `${link}.machiya-${randomUUID()}`;
  fs.symlinkSync(replacement, temporary);
  try { fs.renameSync(temporary, link); } finally { fs.rmSync(temporary, { force: true }); }
}
JS
node "$PLUGIN_ROOT/scripts/migrate-agent-catalog.mjs" >/dev/null
echo "$DESTINATION_DIR/machiya"
