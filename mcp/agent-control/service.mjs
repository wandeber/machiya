#!/usr/bin/env node
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureMachiyaHomeAlias, installationHome, LEGACY_SERVICE_LABEL, MACHIYA_SERVICE_LABEL, normalizeMachiyaEnvironment } from "./dist/core/machiya-identity.js";
import { switchLaunchAgent } from "./runtime/launch-agent-migration.mjs";
import { ensureRuntime, withLock } from "./runtime/bootstrap.mjs";
import { backupLegacyState } from "./runtime/state-backup.mjs";

normalizeMachiyaEnvironment();
const packageDir = dirname(fileURLToPath(import.meta.url));
const home = installationHome();
const domain = `gui/${process.getuid()}`;
const plistFor = label => join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
const legacyPlist = plistFor(LEGACY_SERVICE_LABEL), canonicalPlist = plistFor(MACHIYA_SERVICE_LABEL);
const legacyBackup = legacyPlist + ".machiya-backup";
const configPath = join(home, "mcp-service.json");
const version = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
const xml = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const launchctl = args => execFileSync("launchctl", args, { stdio: ["ignore", "pipe", "pipe"] });
const command = process.argv[2] ?? "status";
if (process.platform !== "darwin") throw new Error("The local service installer currently supports macOS.");

function job(label) {
  try { return launchctl(["print", `${domain}/${label}`]).toString(); }
  catch (error) {
    if (error.status === 113) return undefined; // launchd: no such service
    throw new Error("The launch agent state could not be verified.");
  }
}
function registered(label) { return job(label) !== undefined; }
function selectedLabel() {
  const legacy = registered(LEGACY_SERVICE_LABEL), canonical = registered(MACHIYA_SERVICE_LABEL);
  if ((legacy && canonical) || (existsSync(legacyPlist) && existsSync(canonicalPlist))) {
    throw new Error("Both Machiya MCP launch agents exist; resolve the duplicate service before continuing.");
  }
  return legacy || existsSync(legacyPlist) ? LEGACY_SERVICE_LABEL : MACHIYA_SERVICE_LABEL;
}
function readConfig(create = false) {
  const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : create ? { port: 17662, token: randomBytes(32).toString("hex") } : null;
  if (!config || config.port !== 17662 || !/^[a-f0-9]{64}$/.test(config.token)) throw new Error("Invalid existing MCP service configuration.");
  return config;
}
function servicePlist(label) {
  const prefix = label === LEGACY_SERVICE_LABEL ? "AGENT_CONTROL" : "MACHIYA";
  const launcher = label === LEGACY_SERVICE_LABEL ? "run-agent-control-mcp.sh" : "run-machiya-mcp.sh";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>${xml(join(packageDir, launcher))}</string><string>--http</string></array>
<key>WorkingDirectory</key><string>${xml(resolve(packageDir, "../.."))}</string>
<key>EnvironmentVariables</key><dict><key>${prefix}_NODE_BIN</key><string>${xml(process.execPath)}</string><key>${prefix}_HOME</key><string>${xml(home)}</string><key>PATH</key><string>${xml(dirname(process.execPath))}:/usr/bin:/bin:/usr/sbin:/sbin:${xml(join(homedir(), ".local", "bin"))}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>${xml(join(home, "mcp-service.log"))}</string>
</dict></plist>\n`;
}
async function stop(label) {
  if (registered(label)) launchctl(["bootout", `${domain}/${label}`]);
  const deadline = Date.now() + 10_000;
  while (registered(label)) {
    if (Date.now() > deadline) throw new Error("The previous MCP service did not retire.");
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}
function start(plist) { launchctl(["bootstrap", domain, plist]); }
async function health(config, timeout = 1000) {
  const response = await fetch(`http://localhost:${config.port}/health`, { headers: { Authorization: `Bearer ${config.token}` }, redirect: "error", signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(`Service health failed (${response.status}).`);
  return response.json();
}
async function waitHealthy(label, config, expectedVersion = version) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const current = await health(config);
      const pid = Number(/^\s*pid = (\d+)$/m.exec(job(label) ?? "")?.[1]);
      if (current.pid === pid && (!expectedVersion || current.version === expectedVersion)) return current;
    } catch { /* Allow the packaged runner to prepare its native binding. */ }
    if (Date.now() > deadline) throw new Error("Service did not become healthy; inspect the private mcp-service.log.");
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}
function printHealth(label, current) { console.log(JSON.stringify({ installed: true, label, url: "http://localhost:17662/mcp", ...current })); }

class ActiveMcpSessions extends Error {
  constructor(current) { super("The MCP service still has active protocol sessions."); this.current = current; }
}

function writePrivate(path, text) {
  if (existsSync(path) && readFileSync(path, "utf8") === text) { chmodSync(path, 0o600); return; }
  const stage = `${path}.stage-${randomUUID()}`;
  try {
    writeFileSync(stage, text, { flag: "wx", mode: 0o600 });
    renameSync(stage, path);
  } finally { rmSync(stage, { force: true }); }
}
async function assertIdle(label, config) {
  const current = await waitHealthy(label, config, null);
  if (current.sessions !== 0) throw new ActiveMcpSessions(current);
}

async function install() {
  const label = selectedLabel(), plist = plistFor(label);
  if (label === LEGACY_SERVICE_LABEL) return migrate(true, true);
  const wasRegistered = registered(label);
  const config = readConfig(!wasRegistered);
  const contents = servicePlist(label);
  const unchanged = existsSync(plist) && readFileSync(plist, "utf8") === contents;
  if (!unchanged && wasRegistered) await assertIdle(label, config);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const [path, content] of [[configPath, config], [join(home, "mcp-headers.json"), { Authorization: `Bearer ${config.token}` }]]) {
    writePrivate(path, JSON.stringify(content) + "\n");
  }
  mkdirSync(dirname(plist), { recursive: true });
  if (!unchanged) {
    const previous = existsSync(plist) ? readFileSync(plist, "utf8") : undefined;
    if (previous && !previous.includes(`<string>${label}</string>`)) throw new Error("Refusing to replace an unrelated LaunchAgent.");
    if (wasRegistered && !previous) throw new Error("The running launch agent has no recoverable plist.");
    if (previous) writePrivate(plist + ".previous", previous);
    if (wasRegistered) await assertIdle(label, config);
    try {
      await stop(label);
      writePrivate(plist, contents);
      start(plist);
      printHealth(label, await waitHealthy(label, config));
      return;
    } catch (error) {
      try {
        await stop(label);
        if (previous) writePrivate(plist, previous);
        else rmSync(plist, { force: true });
        if (wasRegistered) { start(plist); await waitHealthy(label, config, null); }
      } catch (rollback) { throw new AggregateError([error, rollback], "Machiya service refresh and rollback failed."); }
      throw error;
    }
  }
  if (!registered(label)) start(plist);
  printHealth(label, await waitHealthy(label, config));
}

async function migrate(forward, idleOnly) {
  const from = forward ? LEGACY_SERVICE_LABEL : MACHIYA_SERVICE_LABEL;
  const to = forward ? MACHIYA_SERVICE_LABEL : LEGACY_SERVICE_LABEL;
  if (selectedLabel() === to) {
    printHealth(to, await waitHealthy(to, readConfig(), null));
    return;
  }
  if (!forward && !existsSync(legacyBackup)) throw new Error("No legacy launch agent backup is available.");
  const config = readConfig();
  const previous = registered(from) ? await waitHealthy(from, config, null) : undefined;
  if (idleOnly && previous && previous.sessions !== 0) throw new ActiveMcpSessions(previous);
  if (forward && existsSync(join(home, "state.sqlite"))) await backupLegacyState(home, await ensureRuntime());
  if (forward && existsSync(legacyBackup) && readFileSync(legacyBackup, "utf8") !== readFileSync(legacyPlist, "utf8")) {
    throw new Error("The legacy launch agent differs from the saved migration backup; review the previous activation before retrying.");
  }
  // The token, state path and loopback endpoint are unchanged by this switch.
  // Keep the complete previous plist for rollback, including its executable.
  await switchLaunchAgent({ from, to, fromPlist: plistFor(from), toPlist: plistFor(to),
    backup: forward ? (existsSync(legacyBackup) ? `${legacyBackup}-${Date.now()}` : legacyBackup) : `${canonicalPlist}.rollback-${Date.now()}`,
    contents: forward ? servicePlist(to) : readFileSync(legacyBackup, "utf8"), registered, stop, start,
    beforeStop: idleOnly ? async () => {
      if (registered(from)) await assertIdle(from, config);
    } : undefined,
    verify: label => waitHealthy(label, config, label === from ? previous?.version ?? null : forward ? version : null) });
  printHealth(to, await waitHealthy(to, config, null));
}

if (["install", "migrate", "rollback"].includes(command)) {
  try {
    await withLock(join(home, ".mcp-install.lock"), () => command === "install" ? install() : migrate(command === "migrate", false));
  } catch (error) {
    if (!(error instanceof ActiveMcpSessions)) throw error;
    console.log(JSON.stringify({ status: "deferred", reason: "active-mcp-sessions", sessions: error.current.sessions, label: selectedLabel() }));
  }
} else if (command === "alias-home") {
  console.log(JSON.stringify({ alias: ensureMachiyaHomeAlias(), home: installationHome() }));
} else if (command === "status") {
  const config = readConfig();
  console.log(JSON.stringify({ label: selectedLabel(), ...await health(config, 2000) }));
} else throw new Error("Use service.mjs install, status, alias-home, migrate or rollback.");
