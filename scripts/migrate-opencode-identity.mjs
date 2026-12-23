#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const skills = ["configured-agents", "converse-with-task", "development-flow", "flow-author", "flow-configurator", "flow-runner"];
const fingerprint = text => createHash("sha256").update(text).digest("hex");
const legacyLauncher = /[/\\]mcp[/\\]agent-control[/\\]run-agent-control-mcp\.sh$/;

/** Replace just the known MCP object in strict JSON, preserving the user's
 * providers, credentials, permissions, formatting and other MCP servers. */
export function migrateOpenCodeConfig(text, launcher, cwd, previous) {
  const parsed = JSON.parse(text), current = parsed.mcp?.agent_control;
  if (!current || current.type !== "local" || !Array.isArray(current.command)) throw new Error("OpenCode does not have the expected local control MCP entry.");
  const [shell, script] = current.command;
  if (current.command.length !== 2 || !["sh", "/bin/sh"].includes(shell) || typeof script !== "string" ||
      !(legacyLauncher.test(script) || script === launcher)) {
    throw new Error("OpenCode uses a custom control MCP command; review it before migrating.");
  }
  const replacement = previous ? { ...current, command: previous.command, ...(previous.cwd === undefined ? {} : { cwd: previous.cwd }) }
    : { ...current, command: ["sh", launcher], cwd };
  if (previous && previous.cwd === undefined) delete replacement.cwd;
  const expected = structuredClone(parsed); expected.mcp.agent_control = replacement;
  if (JSON.stringify(parsed) === JSON.stringify(expected)) return text;
  const matches = [...text.matchAll(/"agent_control"\s*:\s*\{/g)];
  if (matches.length !== 1) throw new Error("The OpenCode MCP entry is ambiguous.");
  const start = matches[0].index + matches[0][0].lastIndexOf("{");
  let end = start, depth = 0, quoted = false, escaped = false;
  for (; end < text.length; end++) {
    const char = text[end];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) { end++; break; }
  }
  if (JSON.stringify(JSON.parse(text.slice(start, end))) !== JSON.stringify(current)) throw new Error("The selected OpenCode entry could not be verified.");
  const indent = /^\s*/.exec(text.slice(text.lastIndexOf("\n", start) + 1, start))[0];
  const updated = text.slice(0, start) + JSON.stringify(replacement, null, 2).replaceAll("\n", "\n" + indent) + text.slice(end);
  if (JSON.stringify(JSON.parse(updated)) !== JSON.stringify(expected)) throw new Error("The migration would change unrelated OpenCode configuration.");
  return updated;
}

function replaceLink(path, expected, target) {
  if (!lstatSync(path).isSymbolicLink() || readlinkSync(path) !== expected) throw new Error(`The skill link changed: ${path}`);
  const stage = `${path}.machiya-${randomUUID()}`;
  symlinkSync(target, stage, "dir");
  renameSync(stage, path);
}

function linkPlan(configHome, stableSkills, verifyTarget = true) {
  return skills.flatMap(name => {
    const path = join(configHome, "skills", name), target = join(stableSkills, name);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return [];
    const previous = readlinkSync(path);
    const normalized = previous.replaceAll("\\", "/");
    if (previous === target || !normalized.includes("/plugins/cache/agent-control/agent-control/") || !normalized.endsWith(`/skills/${name}`)) return [];
    if (verifyTarget && !existsSync(join(target, "SKILL.md"))) throw new Error(`The replacement skill is unavailable: ${name}`);
    return [{ path, previous, target }];
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const configHome = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode");
  const path = realpathSync(join(configHome, "opencode.json"));
  const launcher = join(process.env.MACHIYA_BIN_DIR ?? join(homedir(), ".local", "bin"), "machiya-mcp");
  const stableSkills = join(process.env.MACHIYA_SHARE_DIR ?? join(homedir(), ".local", "share", "machiya"), "skills");
  const original = readFileSync(path, "utf8");
  const action = process.argv[2] ?? "plan";
  if (action === "plan") {
    console.log(JSON.stringify({ launcher, launcherAvailable: existsSync(launcher), stableSkillsAvailable: existsSync(stableSkills),
      needsConfigMigration: !!JSON.parse(original).mcp?.agent_control && migrateOpenCodeConfig(original, launcher, configHome) !== original,
      needsSkillsMigration: linkPlan(configHome, stableSkills, false).length !== 0 }));
  } else if (action === "activate" || action === "rollback") {
    const previous = action === "rollback" ? JSON.parse(readFileSync(process.argv[3], "utf8")) : undefined;
    if (previous && (previous.path !== path || previous.launcher !== launcher)) throw new Error("The rollback record belongs to another OpenCode installation.");
    if (!previous && (!existsSync(launcher) || !existsSync(stableSkills))) throw new Error("Install the stable Machiya launcher and skills link before moving OpenCode.");
    // A skills-only installation has no MCP object to replace or restore.
    const control = JSON.parse(original).mcp?.agent_control;
    const editConfig = previous ? !!previous.control : !!control;
    const updated = editConfig ? migrateOpenCodeConfig(original, launcher, configHome, previous?.control) : original;
    const links = previous ? previous.links.map(link => ({ path: link.path, previous: link.target, target: link.previous })) : linkPlan(configHome, stableSkills);
    const backup = `${path}.machiya-${randomUUID()}.backup`;
    const record = backup + ".json";
    writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
    writeFileSync(record, JSON.stringify({ path, launcher, control: editConfig ? { command: control.command, cwd: control.cwd } : undefined, links }), { flag: "wx", mode: 0o600 });
    const staged = `${path}.machiya-${randomUUID()}.tmp`;
    const mode = statSync(path).mode & 0o777;
    if (updated !== original) {
      writeFileSync(staged, updated, { flag: "wx", mode }); chmodSync(staged, mode);
    }
    const changed = [];
    try {
      for (const link of links) { replaceLink(link.path, link.previous, link.target); changed.push(link); }
      if (fingerprint(readFileSync(path, "utf8")) !== fingerprint(original)) throw new Error("OpenCode configuration changed during migration.");
      if (updated !== original) renameSync(staged, path);
    } catch (error) {
      for (const link of changed.reverse()) replaceLink(link.path, link.target, link.previous);
      throw error;
    }
    console.log(JSON.stringify({ status: "updated", direction: action, backup, rollbackRecord: record, skills: links.length }));
  } else throw new Error("Use migrate-opencode-identity.mjs plan, activate or rollback <record>.");
}
