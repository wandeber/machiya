import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { installationHome, installationHomes, ensureMachiyaHomeAlias, normalizeMachiyaEnvironment } from "./mcp/agent-control/dist/core/machiya-identity.js";
import { assertPhysicalHomeQuiescent } from "./mcp/agent-control/dist/core/physical-home-migration.js";
import { backupLegacyState } from "./mcp/agent-control/runtime/state-backup.mjs";
import { migratePhysicalHome } from "./mcp/agent-control/runtime/physical-home-migration.mjs";

// The physical move is safe at startup only if a stopped installation has
// already updated its external launchers to a runtime that supports the new layout.
function canMoveAtStartup(home) {
  if (process.platform !== "darwin") return false;
  const launchAgents = join(homedir(), "Library", "LaunchAgents");
  const legacyLabel = "dev.agent-control.mcp", canonicalLabel = "dev.machiya.mcp";
  if (existsSync(join(launchAgents, `${legacyLabel}.plist`))) return false;
  for (const label of [legacyLabel, canonicalLabel]) {
    const result = spawnSync("/bin/launchctl", ["print", `gui/${process.getuid()}/${label}`], { stdio: "ignore" });
    if (result.status !== 113) return false;
  }
  for (const name of ["OpenChamber", "OpenCode"]) {
    if (spawnSync("/usr/bin/pgrep", ["-ix", name], { stdio: "ignore" }).status !== 1) return false;
  }
  const canonicalPlist = join(launchAgents, `${canonicalLabel}.plist`);
  const launcher = join(process.env.AGENT_CONTROL_BIN_DIR ?? join(homedir(), ".local", "bin"), "machiya-mcp");
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  if (existsSync(launcher)) {
    try {
      const target = realpathSync(launcher);
      const packageDir = dirname(target), root = resolve(packageDir, "../..");
      const manifest = JSON.parse(readFileSync(join(root, ".codex-plugin/plugin.json"), "utf8"));
      if (manifest.name !== "machiya" || !existsSync(join(packageDir, "runtime/physical-home-migration.mjs"))) return false;
      if (existsSync(canonicalPlist)) {
        const result = spawnSync("/usr/bin/plutil", ["-extract", "ProgramArguments.1", "raw", "-o", "-", canonicalPlist], { encoding: "utf8" });
        if (result.status !== 0 || realpathSync(result.stdout.trim()) !== target) return false;
      }
    } catch { return false; }
  } else if (existsSync(canonicalPlist) || existsSync(join(codexHome, "plugins/cache/agent-control")) || existsSync(join(codexHome, "plugins/cache/machiya"))) {
    return false;
  }
  const openCodeConfig = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode/opencode.json");
  if (existsSync(openCodeConfig)) {
    try {
      const control = JSON.parse(readFileSync(openCodeConfig, "utf8")).mcp?.agent_control;
      if (control && !control.command?.includes(launcher)) return false;
    } catch { return false; }
  }
  try { assertPhysicalHomeQuiescent(home); } catch { return false; }
  return true;
}

normalizeMachiyaEnvironment();
// Explicit isolated/custom homes retain their own paths and credential scopes.
if (!process.env.AGENT_CONTROL_HOME && !process.env.AGENT_CONTROL_USER_DIR && !process.env.AGENT_CONTROL_DB) {
  try {
    ensureMachiyaHomeAlias();
    const home = installationHome();
    if (home === installationHomes().legacy) {
      await backupLegacyState(home);
      if (canMoveAtStartup(home)) await migratePhysicalHome(homedir(), { useBundledRuntime: true });
    }
  } catch (error) {
    console.error(`Could not prepare the existing Machiya data: ${error.message}`);
    process.exitCode = 1;
  }
}
