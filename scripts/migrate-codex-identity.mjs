#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(new URL("../mcp/agent-control/package.json", import.meta.url));
const { parse, stringify } = require("smol-toml");
const legacyId = "agent-control@agent-control", machiyaId = "machiya@machiya";
const clone = value => structuredClone(value);
const stable = value => value instanceof Date ? { date: value.toISOString() } : typeof value === "bigint" ? { bigint: String(value) } : value && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
  : Array.isArray(value) ? value.map(stable) : value;
const equal = (left, right) => JSON.stringify(stable(left)) === JSON.stringify(stable(right));

function setEnabled(text, id, enabled) {
  const lines = text.split("\n");
  const header = new RegExp(`^\\s*\\[plugins\\.(?:"${id}"|'${id}')\\]\\s*(?:#.*)?$`);
  const start = lines.findIndex(line => header.test(line));
  if (start < 0) {
    return text + `\n\n[plugins."${id}"]\nenabled = ${enabled}\n`;
  }
  const end = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line));
  const limit = end < 0 ? lines.length : end;
  const field = lines.findIndex((line, index) => index > start && index < limit && /^\s*enabled\s*=/.test(line));
  if (field < 0) lines.splice(start + 1, 0, `enabled = ${enabled}`);
  else {
    if (!/^\s*enabled\s*=\s*(true|false)\s*(?:#.*)?$/.test(lines[field])) throw new Error("Review the plugin enablement syntax before migrating.");
    lines[field] = lines[field].replace(/^(\s*enabled\s*=\s*)(true|false)/, `$1${enabled}`);
  }
  return lines.join("\n");
}

/** Transfer the existing plugin-specific policy exactly, retaining the old
 * configuration/cache for pinned executions and a reversible switch. */
export function migrateCodexIdentity(text, direction = "activate", enabled = true) {
  const original = parse(text);
  const legacy = original.plugins?.[legacyId], current = original.plugins?.[machiyaId];
  if (!legacy || !current) throw new Error("Install both verified Machiya packages before switching plugin identity.");
  const expected = clone(original);
  let updated = text;
  if (direction === "activate") {
    const policy = { ...legacy }; delete policy.enabled;
    const existing = { ...current }; delete existing.enabled;
    if (!equal(existing, policy)) {
      if (Object.keys(existing).length) throw new Error("The new plugin already has a different policy; review it before merging.");
      const block = stringify({ plugins: { [machiyaId]: policy } });
      if (/^\[plugins\."machiya@machiya"\]$/m.test(block)) throw new Error("A non-table plugin policy requires an explicit migration review.");
      updated += "\n\n" + block;
    }
    expected.plugins[machiyaId] = { ...clone(legacy), enabled };
    expected.plugins[legacyId].enabled = false;
    if (current.enabled !== enabled) updated = setEnabled(updated, machiyaId, enabled);
    if (legacy.enabled !== false) updated = setEnabled(updated, legacyId, false);
  } else if (direction === "rollback") {
    expected.plugins[machiyaId].enabled = false;
    expected.plugins[legacyId].enabled = true;
    if (current.enabled !== false) updated = setEnabled(updated, machiyaId, false);
    if (legacy.enabled !== true) updated = setEnabled(updated, legacyId, true);
  } else throw new Error("Unknown Codex identity migration direction.");
  if (!equal(parse(updated), expected)) throw new Error("The migration would change unrelated Codex configuration; no changes were saved.");
  return updated;
}

const codexBinary = process.env.MACHIYA_CODEX_BIN || process.env.AGENT_CONTROL_CODEX_CLI_BIN || "codex";
function installedPackage(id) {
  const marketplace = id.split("@")[1];
  const listing = JSON.parse(execFileSync(codexBinary, ["plugin", "list", "--marketplace", marketplace, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  return listing.installed?.find(entry => entry.pluginId === id && entry.installed === true);
}

// Codex can stop listing the old plugin as soon as a local marketplace
// checkout switches names, before the user has upgraded its installed cache.
// Recover only a single matching cached version with explicit configuration.
export function cachedLegacyPackage(codexHome, config) {
  const enabled = config.plugins?.[legacyId]?.enabled;
  if (typeof enabled !== "boolean") return;
  const base = join(codexHome, "plugins/cache/agent-control/agent-control");
  if (!existsSync(base)) return;
  const candidates = readdirSync(base, { withFileTypes: true }).filter(entry =>
    entry.isDirectory() && /^[A-Za-z0-9._-]+$/.test(entry.name) && existsSync(join(base, entry.name, ".codex-plugin/plugin.json")));
  if (candidates.length !== 1) throw new Error("The installed legacy plugin version is ambiguous. Preserve the existing cache.");
  const version = candidates[0].name;
  const plugin = JSON.parse(readFileSync(join(base, version, ".codex-plugin/plugin.json"), "utf8"));
  if (plugin.name !== "agent-control" || plugin.version !== version) throw new Error("Unexpected legacy plugin cache.");
  const frozen = join(codexHome, "marketplace-compat/agent-control", version);
  if (!config.marketplaces?.["agent-control"] && !existsSync(frozen + ".source.json")) return;
  return { enabled, version, needsFreeze: true };
}

/** Freeze the old marketplace without removing its installed cache. Codex
 * associates its configured marketplace name with the source, so simply
 * refreshing the same source under the new name is insufficient. */
export function prepareCodexMarketplaces({ codexHome, legacyVersion, source, ref, codex, configuredSource }) {
  if (!/^[A-Za-z0-9._-]+$/.test(legacyVersion) || [".", ".."].includes(legacyVersion)) throw new Error("Invalid legacy plugin version.");
  const cache = join(codexHome, "plugins", "cache", "agent-control", "agent-control", legacyVersion);
  const frozen = join(codexHome, "marketplace-compat", "agent-control", legacyVersion);
  const manifest = root => JSON.parse(readFileSync(join(root, ".agents", "plugins", "marketplace.json"), "utf8"));
  if (manifest(cache).name !== "agent-control") throw new Error("The installed legacy cache is not the expected marketplace.");
  if (!existsSync(frozen)) {
    mkdirSync(dirname(frozen), { recursive: true, mode: 0o700 });
    const staged = `${frozen}.stage-${randomUUID()}`;
    // Keep plugin resources and manifests, never transient dependencies or
    // the user's controller state. Do not edit the installed legacy cache.
    cpSync(cache, staged, { recursive: true, verbatimSymlinks: true, filter: path => {
      const name = basename(path); return name !== "node_modules" && name !== ".git" && !name.startsWith(".deps-") && name !== ".runtime-deps.lock";
    } });
    if (manifest(staged).name !== "agent-control") throw new Error("Frozen marketplace verification failed.");
    renameSync(staged, frozen);
  }
  if (manifest(frozen).name !== "agent-control") throw new Error("The saved compatibility marketplace is unrelated.");
  // Once the old registration points at the frozen cache, it no longer
  // records the remote. Keep its location privately across interrupted adds.
  const receipt = frozen + ".source.json";
  if (source === frozen) {
    if (!existsSync(receipt)) throw new Error("Provide the original marketplace source to resume this migration.");
    ({ source, ref } = JSON.parse(readFileSync(receipt, "utf8")));
  }
  if (typeof source !== "string" || !source || source === frozen || source.startsWith("-")) {
    throw new Error("The Machiya marketplace source could not be verified.");
  }
  const origin = JSON.stringify({ source, ref });
  if (!existsSync(receipt) || readFileSync(receipt, "utf8") !== origin) {
    const stage = receipt + "." + randomUUID();
    writeFileSync(stage, origin, { flag: "wx", mode: 0o600, flush: true });
    renameSync(stage, receipt);
  }
  const list = () => JSON.parse(codex(["plugin", "marketplace", "list", "--json"])).marketplaces;
  const old = list().find(entry => entry.name === "agent-control") ??
    (configuredSource ? { marketplaceSource: { source: configuredSource } } : undefined);
  if (old?.marketplaceSource?.source !== frozen) {
    if (old) codex(["plugin", "marketplace", "remove", "agent-control"]);
    try { codex(["plugin", "marketplace", "add", frozen]); }
    catch (error) {
      // The old package is still installed. Try to restore its prior source
      // registration if the compatibility registration itself was rejected.
      if (old?.marketplaceSource?.source) codex(["plugin", "marketplace", "add", old.marketplaceSource.source]);
      throw error;
    }
  }
  // The canonical package can now register the original source without
  // replacing the old marketplace or its pinned installed resources.
  if (!list().some(entry => entry.name === "machiya")) codex(["plugin", "marketplace", "add", source, ...(ref ? ["--ref", ref] : [])]);
  if (!list().some(entry => entry.name === "machiya")) throw new Error("The source does not publish the Machiya marketplace yet.");
  codex(["plugin", "add", machiyaId]);
  if (!existsSync(cache)) throw new Error("The legacy installed package disappeared during migration.");
  return frozen;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const action = process.argv[2] ?? "plan";
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const configPath = join(codexHome, "config.toml");
  const config = existsSync(configPath) ? parse(readFileSync(configPath, "utf8")) : {};
  const legacy = installedPackage(legacyId) ?? cachedLegacyPackage(codexHome, config);
  const canonical = installedPackage(machiyaId);
  if (action === "plan") {
    console.log(JSON.stringify({ legacyInstalled: !!legacy, legacyNeedsFreeze: legacy?.needsFreeze, canonicalInstalled: !!canonical, legacyEnabled: legacy?.enabled, canonicalEnabled: canonical?.enabled, legacyVersion: legacy?.version, canonicalVersion: canonical?.version }));
  } else if (["prepare", "activate", "rollback"].includes(action)) {
    if (!legacy || !existsSync(configPath)) throw new Error("The exact legacy installed package must remain available.");
    const path = realpathSync(configPath);
    let original = readFileSync(path, "utf8");
    if (action === "prepare") {
      const configured = parse(original).marketplaces?.["agent-control"];
      const source = process.argv[3] ?? configured?.source ?? join(codexHome, "marketplace-compat/agent-control", legacy.version);
      // A network outage can cause many automatic retries of the same step.
      const backup = path + ".machiya-before-marketplace-" + createHash("sha256").update(original).digest("hex") + ".backup";
      if (!existsSync(backup)) writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
      else if (readFileSync(backup, "utf8") !== original) throw new Error("Invalid previous Codex configuration backup.");
      const frozen = prepareCodexMarketplaces({ codexHome, legacyVersion: legacy.version, source, configuredSource: configured?.source,
        ref: configured?.source_type === "git" ? configured.ref ?? "main" : undefined,
        codex: args => execFileSync(codexBinary, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) });
      if (!installedPackage(legacyId) || !installedPackage(machiyaId)) throw new Error("Both installed plugin identities were not verified.");
      // A prepared package is enabled by Codex. Apply the exact existing
      // policy and disable the legacy identity before opening a fresh task.
      original = readFileSync(path, "utf8");
      console.log(JSON.stringify({ status: "marketplaces-prepared", frozen, backup }));
    } else if (!canonical) throw new Error("Install the canonical package before switching identity. Do not remove the legacy cache.");
    const direction = action === "prepare" ? "activate" : action;
    const updated = migrateCodexIdentity(original, direction, action === "prepare" && !canonical ? legacy.enabled !== false : true);
    if (updated === original) console.log(JSON.stringify({ status: "unchanged", direction: action }));
    else {
      const fingerprint = text => createHash("sha256").update(text).digest("hex");
      const mode = statSync(path).mode & 0o777;
      const backup = `${path}.machiya-${randomUUID()}.backup`;
      const staged = `${path}.machiya-${randomUUID()}.tmp`;
      writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
      writeFileSync(staged, updated, { flag: "wx", mode }); chmodSync(staged, mode);
      if (fingerprint(readFileSync(path, "utf8")) !== fingerprint(original)) throw new Error("Codex configuration changed during migration; the backup and candidate are retained for review.");
      renameSync(staged, path);
      console.log(JSON.stringify({ status: "updated", direction: action, backup }));
    }
  } else throw new Error("Use migrate-codex-identity.mjs plan, prepare, activate or rollback.");
}
