import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const deferred = reason => ({ status: "deferred", reason });

function needsVersionUpgrade(plugin, expected) {
  if (!plugin.canonicalInstalled || !plugin.canonicalEnabled || !expected) return false;
  const parse = version => {
    if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error("An installed stable Machiya plugin version could not be verified.");
    return version.split(".").map(Number);
  };
  const installed = parse(plugin.canonicalVersion), required = parse(expected);
  const difference = installed.map((value, index) => value - required[index]).find(value => value !== 0);
  return difference < 0;
}

/** Advance only the installed integrations affected by the old identity.
 * A busy MCP listener or OpenCode process is left in place for the next attempt. */
export async function advanceIdentityUpgrade({ codexPlan, prepareCodex, activateCodex, expectedVersion, upgradeCodex, serviceStatus, installLinks, installService, openCodePlan, openCodeRunning, activateOpenCode }) {
  let plugin = await codexPlan();
  const service = await serviceStatus();
  if (!plugin.legacyInstalled && !plugin.canonicalInstalled) {
    return service?.label === "dev.agent-control.mcp" ? deferred("legacy-service-without-plugin") : { status: "complete" };
  }
  const needsCodex = plugin.legacyInstalled && (!plugin.canonicalInstalled || plugin.legacyEnabled);
  if (service && (needsCodex || needsVersionUpgrade(plugin, expectedVersion) || service.label === "dev.agent-control.mcp") && service.sessions !== 0) {
    return deferred("active-mcp-sessions");
  }
  if (needsCodex) {
    const wasEnabled = plugin.legacyEnabled;
    if (plugin.canonicalInstalled && !plugin.legacyNeedsFreeze) await activateCodex();
    else await prepareCodex();
    plugin = await codexPlan();
    if (!plugin.canonicalInstalled || plugin.legacyEnabled || plugin.canonicalEnabled !== wasEnabled) throw new Error("Codex plugin migration did not verify.");
  }
  if (needsVersionUpgrade(plugin, expectedVersion)) {
    await upgradeCodex();
    plugin = await codexPlan();
    if (!plugin.canonicalEnabled || needsVersionUpgrade(plugin, expectedVersion)) throw new Error("The required Machiya plugin version was not installed.");
  }
  // A pre-existing disabled plugin remains disabled; it does not justify
  // creating a new background service where there was none.
  if (!plugin.canonicalEnabled && !service) return { status: "complete" };
  await installLinks(plugin.canonicalVersion);
  const installed = await installService(plugin.canonicalVersion);
  if (installed.status === "deferred") return deferred(installed.reason);
  if (installed.label !== "dev.machiya.mcp") throw new Error("The Machiya service identity did not verify.");
  const openCode = await openCodePlan();
  if (openCode?.needsConfigMigration || openCode?.needsSkillsMigration) {
    if (await openCodeRunning()) return deferred("active-opencode");
    await activateOpenCode();
    const verified = await openCodePlan();
    if (verified?.needsConfigMigration || verified?.needsSkillsMigration) throw new Error("OpenCode migration did not verify.");
  }
  return { status: "complete" };
}

async function upgradeInstalledIdentities(root) {
  const { ensureMachiyaHomeAlias, installationHome, normalizeMachiyaEnvironment } = await import(join(root, "mcp/agent-control/dist/core/machiya-identity.js"));
  const { findCodexExecutable } = await import(join(root, "mcp/agent-control/dist/core/executables.js"));
  const { withLock } = await import(join(root, "mcp/agent-control/runtime/bootstrap.mjs"));
  normalizeMachiyaEnvironment();
  if (!process.env.AGENT_CONTROL_HOME && !process.env.AGENT_CONTROL_USER_DIR) ensureMachiyaHomeAlias();
  const home = installationHome();
  const statusPath = join(home, "identity-upgrade.json");
  const status = result => {
    const temporary = `${statusPath}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify({ ...result, checkedAt: new Date().toISOString() }) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temporary, statusPath);
    return result;
  };
  return withLock(join(home, ".identity-upgrade.lock"), async () => {
    try {
      const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
      if (!existsSync(join(codexHome, "config.toml"))) {
        return status(existsSync(join(homedir(), "Library/LaunchAgents/dev.agent-control.mcp.plist"))
          ? deferred("legacy-service-without-plugin") : { status: "complete" });
      }
      const codex = findCodexExecutable();
      if (!codex) return status(deferred("codex-cli-unavailable"));
      const launchAgents = join(homedir(), "Library", "LaunchAgents");
      const labels = ["dev.machiya.mcp", "dev.agent-control.mcp"];
      const existingPlists = labels.filter(label => existsSync(join(launchAgents, `${label}.plist`)));
      if (existingPlists.length > 1) throw new Error("Conflicting MCP launch agents.");
      const label = existingPlists[0];
      let node = process.execPath;
      if (label) {
        const prefix = label === labels[0] ? "MACHIYA" : "AGENT_CONTROL";
        const { stdout } = await run("/usr/bin/plutil", ["-extract", `EnvironmentVariables.${prefix}_NODE_BIN`, "raw", "-o", "-", join(launchAgents, `${label}.plist`)]);
        node = stdout.trim(); accessSync(node, constants.X_OK);
      }
      // Keep the existing Node/PNPM installation that the launch agent uses;
      // Finder's environment may not contain the user's shell toolchain.
      const env = { ...process.env, MACHIYA_CODEX_BIN: codex, MACHIYA_NODE_BIN: node, PATH: `${dirname(node)}:${process.env.PATH ?? ""}` };
      const invoke = async (executable, args) => (await run(executable, args, { env, timeout: 300_000, maxBuffer: 1024 * 1024 })).stdout.trim();
      const codexScript = join(root, "scripts/migrate-codex-identity.mjs");
      const openCodeScript = join(root, "scripts/migrate-opencode-identity.mjs");
      const packageRoot = version => {
        if (typeof version !== "string" || !/^[A-Za-z0-9._-]+$/.test(version) || [".", ".."].includes(version)) throw new Error("Invalid installed plugin version.");
        const path = join(codexHome, "plugins/cache/machiya/machiya", version);
        const manifest = JSON.parse(readFileSync(join(path, ".codex-plugin/plugin.json"), "utf8"));
        if (manifest.name !== "machiya" || manifest.version !== version) throw new Error("Unexpected Machiya plugin cache.");
        return path;
      };
      const readService = async () => {
        if (!label) return undefined;
        const job = spawnSync("/bin/launchctl", ["print", `gui/${process.getuid()}/${label}`], { encoding: "utf8" });
        if (job.status === 113) return { label, sessions: 0 }; // launchd: no such service
        if (job.status !== 0) throw new Error("MCP launch agent state unavailable.");
        const config = JSON.parse(readFileSync(join(home, "mcp-service.json"), "utf8"));
        if (config.port !== 17662 || !/^[a-f0-9]{64}$/.test(config.token)) throw new Error("Invalid service configuration.");
        const response = await fetch("http://localhost:17662/health", { headers: { Authorization: `Bearer ${config.token}` }, redirect: "error", signal: AbortSignal.timeout(2000) });
        if (!response.ok) throw new Error("MCP health request failed.");
        const health = await response.json();
        const pid = Number(/^\s*pid = (\d+)$/m.exec(job.stdout)?.[1]);
        if (!pid || health.pid !== pid) throw new Error("MCP listener ownership could not be verified.");
        if (!Number.isSafeInteger(health.sessions) || health.sessions < 0) throw new Error("MCP session state unavailable.");
        return { label, sessions: health.sessions };
      };
      const openCodeConfig = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode/opencode.json");
      const result = await advanceIdentityUpgrade({
        codexPlan: async () => JSON.parse(await invoke(process.execPath, [codexScript, "plan"])),
        prepareCodex: () => invoke(process.execPath, [codexScript, "prepare"]),
        activateCodex: () => invoke(process.execPath, [codexScript, "activate"]),
        expectedVersion: JSON.parse(readFileSync(join(root, "mcp/agent-control/package.json"), "utf8")).version,
        upgradeCodex: async () => {
          await invoke(codex, ["plugin", "marketplace", "upgrade", "machiya"]);
          await invoke(codex, ["plugin", "add", "machiya@machiya"]);
        },
        serviceStatus: readService,
        installLinks: version => invoke("/bin/sh", [join(packageRoot(version), "scripts/install-machiya-link.sh"), "--links-only"]),
        installService: async version => JSON.parse(await invoke(node, [join(packageRoot(version), "mcp/agent-control/service.mjs"), "install"])),
        openCodePlan: async () => existsSync(openCodeConfig) ? JSON.parse(await invoke(process.execPath, [openCodeScript, "plan"])) : undefined,
        openCodeRunning: () => ["OpenCode", "OpenChamber"].some(name => {
          const result = spawnSync("/usr/bin/pgrep", ["-ix", name], { stdio: "ignore" });
          if (result.status !== 0 && result.status !== 1) throw new Error("Could not establish OpenCode process state.");
          return result.status === 0;
        }),
        activateOpenCode: () => invoke(process.execPath, [openCodeScript, "activate"])
      });
      return status(result);
    } catch {
      // Child output can include local configuration details. Keep the retry
      // status private and generic; the previous integration is retained.
      return status(deferred("integration-upgrade-incomplete"));
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform !== "darwin") process.exit(0);
  const result = await upgradeInstalledIdentities(dirname(fileURLToPath(import.meta.url)));
  process.exitCode = result.status === "complete" ? 0 : 75;
}
