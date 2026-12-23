import { cliEnvironment } from "../usage/codex-cli-profiles.js";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { CodexAppServerClient } from "../adapters/codex-thread-adapter.js";
import { capabilityIcon } from "./capability-icons.js";
import {
  REQUIRED_AGENT_CONTROL_MCP,
  REQUIRED_AGENT_CONTROL_PLUGIN,
  MACHIYA_PLUGIN_ID,
  isMachiyaPlugin,
  type AgentDefinition
} from "./agent-definitions.js";
import { ControllerError } from "./errors.js";
import { findCodexExecutable, findExecutable } from "./executables.js";
import { capabilityCompatibility, definitionHarness, discoverHarnessRuntime, executionHarness, getHarness, listHarnesses, type HarnessCompatibility, type HarnessRuntime } from "./harnesses.js";
import { readPiModels } from "./pi-inventory.js";
import { portableProjectInstructions, projectInstructionsText, skillTreeHash, type ProjectInstruction } from "./portable-resources.js";

type JsonObject = Record<string, any>;

interface CapabilityBase {
  compatibility?: Record<string, HarnessCompatibility>;
  icon_url?: string;
  icon_dark_url?: string;
  required: boolean;
  available: boolean;
  enabled_by_default: boolean;
}

export interface PluginInventory extends CapabilityBase {
  blocked_by_policy?: boolean;
  /** Declared executable surfaces without a thread-scoped readiness API. */
  unverified_runtime_surfaces?: string[];
  id: string;
  name: string;
  description?: string;
  version?: string;
  bundled_skills: Array<{ path: string; name: string; runtime_available?: boolean; installed_available?: boolean; enabled_by_default?: boolean; compatibility?: Record<string, HarnessCompatibility> }>;
  bundled_mcp_servers: Array<{ name: string; root_transport?: boolean; enabled_by_default?: boolean; compatibility?: Record<string, HarnessCompatibility> }>;
  bundled_apps: Array<{ id: string; name: string; compatibility?: Record<string, HarnessCompatibility> }>;
}

export interface AgentDefinitionInventory {
  harnesses?: Array<{ id: string; name: string; backend: string; runtime: HarnessRuntime }>;
  tool_host_model?: { model: string; provider: string; effort: string };
  inventory_revision: string;
  refreshed_at: string;
  runtime: {
    executable: string;
    version: string;
    compatible: boolean;
    compatibility_reason?: string;
  };
  inherited_developer_instructions: string;
  providers: Array<{ id: string; name?: string; available: boolean }>;
  models: Array<{
    id: string;
    display_name?: string;
    model_provider: string;
    supported_reasoning_efforts: string[];
    available: boolean;
    catalog_available: boolean;
    run_validation_required: boolean;
    compatibility?: Record<string, HarnessCompatibility>;
    reasoning_efforts_by_harness?: Record<string, string[]>;
  }>;
  plugins: PluginInventory[];
  skills: Array<CapabilityBase & { path: string; name: string; description?: string; scope?: string }>;
  mcp_servers: Array<CapabilityBase & { name: string; display_name?: string }>;
  apps: Array<{ id: string; name: string; available: boolean; enabled_by_default: boolean; compatibility?: Record<string, HarnessCompatibility> }>;
}

function preferredMachiyaPlugin(plugins: PluginInventory[]): string {
  const available = plugins.filter(plugin => isMachiyaPlugin(plugin.id) && plugin.available && !plugin.blocked_by_policy);
  return available.find(plugin => plugin.required)?.id ??
    available.find(plugin => plugin.id === MACHIYA_PLUGIN_ID && plugin.enabled_by_default)?.id ??
    available.find(plugin => plugin.enabled_by_default)?.id ??
    available.find(plugin => plugin.id === MACHIYA_PLUGIN_ID)?.id ?? available[0]?.id ?? REQUIRED_AGENT_CONTROL_PLUGIN;
}

function migrateControlSelection(definition: AgentDefinition, inventory: AgentDefinitionInventory, id: string): AgentDefinition["plugins"] {
  const selection = definition.plugins.find(plugin => plugin.id === id) ?? definition.plugins.find(plugin => isMachiyaPlugin(plugin.id) && plugin.enabled);
  const others = definition.plugins.filter(plugin => !isMachiyaPlugin(plugin.id));
  if (!selection) return [{ id, enabled: true }, ...others];
  const target = inventory.plugins.find(plugin => plugin.id === id);
  // Saved definitions describe a new execution, unlike immutable snapshots.
  // Match relocated bundled skills by their package-relative skill paths.
  const suffix = (path: string) => {
    const normalized = path.replaceAll("\\", "/");
    const index = normalized.lastIndexOf("/skills/");
    return index < 0 ? normalized : normalized.slice(index);
  };
  const skills = selection.id === id ? selection.skills : selection.skills?.map(skill => ({ ...skill,
    path: target?.bundled_skills.find(candidate => suffix(candidate.path) === suffix(skill.path))?.path ?? skill.path }));
  const control = { ...selection, id, enabled: true, ...(skills ? { skills } : {}) };
  return definition.plugins.flatMap(plugin => plugin === selection ? [control] : isMachiyaPlugin(plugin.id) ? [] : [plugin]);
}

export interface CompiledAgentConfiguration {
  harness?: string;
  tool_host?: { executable: string; executable_hash?: string; version: string; model: string; provider: string; effort: string };
  resource_fingerprints?: Array<{ path: string; sha256: string; tree?: boolean }>;
  project_instructions?: ProjectInstruction[];
  snapshot_version: 1;
  definition_id: string;
  definition_name: string;
  catalog_revision: string;
  inherited_instructions: string;
  definition_instructions: string;
  developer_instructions: string;
  instructions_hash: string;
  model: string;
  model_provider: string;
  reasoning_effort: string;
  skills_catalog_token_budget?: number;
  executable: string;
  executable_version: string;
  repo_dir: string;
  plugins: Array<{
    id: string;
    enabled: boolean;
    required: boolean;
    bundled_skills: Array<{ path: string; name: string; enabled: boolean }>;
  }>;
  skills: Array<{ path: string; enabled: boolean; plugin_id?: string }>;
  mcp_servers: Array<{ name: string; enabled: boolean; plugin_id?: string; root_transport?: boolean }>;
  apps: Array<{ id: string; name: string; enabled: boolean; plugin_ids?: string[] }>;
  app_server_overrides: string[];
  inventory_revision: string;
}

interface PluginManifestInfo {
  root: string | null;
  skills: Array<{ path: string; name: string; installed_available?: boolean; enabled_by_default?: boolean }>;
  mcpServers: string[];
  apps: Array<{ id: string; name: string }>;
}

interface RuntimeRead {
  config: JsonObject;
  skills: JsonObject;
  plugins: JsonObject;
  modelCatalogs: Array<{ provider: string; models: JsonObject }>;
  pluginDetails: Map<string, JsonObject>;
  appMetadata: JsonObject[];
}

const inventoryCache = new Map<string, AgentDefinitionInventory>();

export async function loadAgentDefinitionInventory(
  repoDir: string,
  refresh = false,
  selectedExecutable?: string,
  options: { signal?: AbortSignal } = {}
): Promise<AgentDefinitionInventory> {
  const executable = selectedExecutable
    ? resolveExecutable(selectedExecutable)
    : resolveCodexExecutable();
  const cwd = resolve(repoDir);
  const key = executable + "\0" + cwd;
  if (!refresh) {
    const cached = inventoryCache.get(key);
    if (cached) return cached;
  }
  options.signal?.throwIfAborted();
  const raw = await readRuntime(executable, cwd, false, options.signal);
  const inventory = buildInventory(executable, cwd, raw);
  const hostConfig = object(raw.config.config);
  inventory.tool_host_model = { model: string(hostConfig.model) || "gpt-6-luna", provider: string(hostConfig.model_provider) || "openai", effort: string(hostConfig.model_reasoning_effort) || "medium" };
  await qualifyRuntime(inventory, cwd, options.signal);
  inventory.harnesses = listHarnesses().map(harness => ({ id: harness.id, name: harness.name, backend: harness.backend,
    runtime: harness.id === "codex" ? inventory.runtime : discoverHarnessRuntime(harness.id) }));
  const piRuntime = inventory.harnesses.find(harness => harness.id === "pi")!.runtime;
  const piModels = await readPiModels(piRuntime, cwd, options.signal);
  for (const model of inventory.models) {
    model.compatibility = { codex: { supported: model.available }, pi: { supported: false, reason: "This model is not available in the configured Pi provider catalog." } };
    model.reasoning_efforts_by_harness = { codex: model.supported_reasoning_efforts };
  }
  for (const piModel of piModels) {
    let existing = inventory.models.find(model => model.id === piModel.id && model.model_provider === piModel.model_provider);
    if (!existing) { existing = { ...piModel, compatibility: { codex: { supported: false, reason: "This model is not configured for Codex." } }, reasoning_efforts_by_harness: {} }; inventory.models.push(existing); }
    existing.available ||= piModel.available;
    existing.compatibility = { ...existing.compatibility, pi: { supported: true } };
    existing.reasoning_efforts_by_harness = { ...existing.reasoning_efforts_by_harness, pi: piModel.supported_reasoning_efforts };
  }
  for (const provider of [...new Set(piModels.map(model => model.model_provider))]) if (!inventory.providers.some(entry => entry.id === provider)) inventory.providers.push({ id: provider, available: true });
  for (const [kind, values] of [["plugin", inventory.plugins], ["skill", inventory.skills], ["mcp_server", inventory.mcp_servers], ["app", inventory.apps]] as const) {
    for (const capability of values) capability.compatibility = Object.fromEntries(listHarnesses().map(harness => [harness.id, capabilityCompatibility(harness.id, kind, capability)]));
  }
  for (const plugin of inventory.plugins) {
    for (const [kind, children] of [["skill", plugin.bundled_skills], ["mcp_server", plugin.bundled_mcp_servers], ["app", plugin.bundled_apps]] as const) {
      for (const child of children) child.compatibility = Object.fromEntries(listHarnesses().map(harness => [harness.id,
        kind === "skill" && "runtime_available" in child && child.runtime_available === false && !("installed_available" in child && child.installed_available === true) && harness.portableResources
          ? { supported: false, reason: "This bundled skill is not available in the effective runtime catalog." }
          : capabilityCompatibility(harness.id, kind, child)]));
    }
  }
  inventory.inventory_revision = hashJson({
    runtime: inventory.runtime,
    providers: inventory.providers,
    models: inventory.models,
    plugins: inventory.plugins,
    skills: inventory.skills,
    mcp_servers: inventory.mcp_servers,
    apps: inventory.apps,
    harnesses: inventory.harnesses
  });
  inventoryCache.set(key, inventory);
  return inventory;
}

export function compileAgentConfiguration(
  definition: AgentDefinition,
  catalogRevision: string,
  inventory: AgentDefinitionInventory,
  repoDir: string
): CompiledAgentConfiguration {
  const harnessId = definitionHarness(definition), harness = getHarness(harnessId);
  const runtime = inventory.harnesses?.find(entry => entry.id === harnessId)?.runtime ?? (harnessId === "codex" ? inventory.runtime : undefined);
  if (!runtime?.compatible) throw capabilityUnavailable("harness", harnessId, runtime?.compatibility_reason ?? "The selected harness runtime is unavailable.");
  if (harness.portableResources && definition.skills_catalog_token_budget !== undefined) throw capabilityUnavailable("harness_option", "skills_catalog_token_budget", "Pi does not implement Codex's skill-catalog token budget.");
  const inherit = definition.capabilities_mode === "inherit";
  const model = inventory.models.find((entry) =>
    entry.id === definition.model && entry.model_provider === definition.model_provider
  );
  if (!model?.available || model.compatibility?.[harnessId]?.supported === false) {
    throw capabilityUnavailable("model", definition.model);
  }
  const efforts = model.reasoning_efforts_by_harness?.[harnessId] ?? model.supported_reasoning_efforts;
  if ((harness.portableResources || model.catalog_available) && !efforts.includes(definition.reasoning_effort)) {
    throw capabilityUnavailable(
      "model",
      definition.model,
      "The selected reasoning effort is not supported by this catalog model."
    );
  }

  const requiredPlugin = preferredMachiyaPlugin(inventory.plugins);
  const definitionPlugins = migrateControlSelection(definition, inventory, requiredPlugin);
  const selectedPlugins = new Map((inherit ? inventory.plugins.map(entry => ({ id: entry.id, enabled: entry.enabled_by_default })) : definitionPlugins).map((entry) => [entry.id, entry.enabled]));
  for (const id of selectedPlugins.keys()) if (isMachiyaPlugin(id)) selectedPlugins.set(id, id === requiredPlugin);
  selectedPlugins.set(requiredPlugin, true);
  for (const [id, enabled] of selectedPlugins) {
    if (enabled && !inventory.plugins.some((entry) => entry.id === id && !entry.blocked_by_policy &&
      (!(entry.required || id === requiredPlugin) || entry.available))) {
      throw capabilityUnavailable("plugin", id);
    }
  }
  const selectedSkills = new Map((inherit ? inventory.skills.map(entry => ({ path: entry.path, enabled: entry.enabled_by_default })) : definition.skills).map((entry) => [entry.path, entry.enabled]));
  for (const [path, enabled] of selectedSkills) {
    if (enabled && !inventory.skills.some((entry) => entry.path === path && entry.available)) {
      throw capabilityUnavailable("skill", path);
    }
  }
  const selectedMcp = new Map((inherit ? inventory.mcp_servers.map(entry => ({ name: entry.name, enabled: entry.enabled_by_default })) : definition.mcp_servers).map((entry) => [entry.name, entry.enabled]));
  selectedMcp.set(REQUIRED_AGENT_CONTROL_MCP, true);
  for (const [name, enabled] of selectedMcp) {
    if (enabled && !inventory.mcp_servers.some((entry) => entry.name === name && entry.available)) {
      throw capabilityUnavailable("mcp_server", name);
    }
  }

  const inventoryPluginById = new Map(inventory.plugins.map((entry) => [entry.id, entry]));
  const customPlugins = new Map((inherit ? [] : definitionPlugins).map(plugin => [plugin.id, plugin]));
  for (const selection of customPlugins.values()) {
    if (!selection.enabled) continue;
    const plugin = inventoryPluginById.get(selection.id);
    for (const skill of selection.skills ?? []) if (skill.enabled && !plugin?.bundled_skills.some(item => item.path === skill.path)) throw capabilityUnavailable("skill", skill.path);
    for (const server of selection.mcp_servers ?? []) if (server.enabled && !plugin?.bundled_mcp_servers.some(item => item.name === server.name)) throw capabilityUnavailable("mcp_server", server.name);
    for (const app of selection.apps ?? []) if (app.enabled && !plugin?.bundled_apps.some(item => item.id === app.id)) throw capabilityUnavailable("plugin", selection.id, "Bundled app " + app.id + " is unavailable.");
  }
  const pluginIds = orderedUnique([
    ...(inherit ? [] : definitionPlugins.filter((entry) => inventoryPluginById.has(entry.id)).map((entry) => entry.id)),
    ...inventory.plugins.map((entry) => entry.id).sort()
  ]);
  const plugins = pluginIds.map((id) => {
    const enabled = id === requiredPlugin || selectedPlugins.get(id) === true;
    return {
      id,
      enabled,
      required: id === requiredPlugin || (!isMachiyaPlugin(id) && inventoryPluginById.get(id)?.required === true),
      bundled_skills: orderedUnique([...(inherit ? [] : customPlugins.get(id)?.skills?.map(skill => skill.path) ?? []), ...(inventoryPluginById.get(id)?.bundled_skills ?? []).map(skill => skill.path)])
        .map(path => inventoryPluginById.get(id)?.bundled_skills.find(skill => skill.path === path)).filter((skill): skill is PluginInventory["bundled_skills"][number] => Boolean(skill)).map((skill) => ({
        ...skill,
        enabled: enabled && (inherit ? skill.enabled_by_default !== false : customPlugins.get(id)?.skills?.some(item => item.path === skill.path && item.enabled) ?? true)
      }))
    };
  });
  const pluginEnabled = new Map(plugins.map((entry) => [entry.id, entry.enabled]));
  const skillPaths = orderedUnique([
    ...(inherit ? [] : definition.skills.filter((entry) => inventory.skills.some((skill) => skill.path === entry.path))
      .map((entry) => entry.path)),
    ...inventory.skills.map((entry) => entry.path).sort()
  ]);
  const skills = skillPaths.map((path) => ({ path, enabled: selectedSkills.get(path) === true }));
  const bundledMcp = new Map<string, { pluginId: string; rootTransport: boolean; enabledByDefault: boolean }>();
  const bundledApps = new Map<string, { name: string; pluginIds: string[] }>();
  for (const configuredPlugin of plugins) {
    const plugin = inventoryPluginById.get(configuredPlugin.id);
    if (!plugin) continue;
    if (isMachiyaPlugin(plugin.id) && plugin.id !== requiredPlugin) continue;
    const serverNames = orderedUnique([...(inherit ? [] : customPlugins.get(plugin.id)?.mcp_servers?.map(server => server.name) ?? []), ...plugin.bundled_mcp_servers.map(server => server.name)]);
    for (const name of serverNames) {
      const server = plugin.bundled_mcp_servers.find(server => server.name === name); if (!server) continue;
      bundledMcp.set(server.name, { pluginId: plugin.id, rootTransport: server.root_transport === true, enabledByDefault: server.enabled_by_default !== false });
    }
    const appIds = orderedUnique([...(inherit ? [] : customPlugins.get(plugin.id)?.apps?.map(app => app.id) ?? []), ...plugin.bundled_apps.map(app => app.id)]);
    for (const id of appIds) {
      const app = plugin.bundled_apps.find(app => app.id === id); if (!app) continue;
      const bundle = bundledApps.get(app.id) ?? { name: app.name, pluginIds: [] };
      if (!bundle.pluginIds.includes(plugin.id)) bundle.pluginIds.push(plugin.id);
      bundledApps.set(app.id, bundle);
    }
  }
  const knownMcpNames = new Set([...bundledMcp.keys(), ...inventory.mcp_servers.map((entry) => entry.name)]);
  const mcpNames = orderedUnique([
    ...(inherit ? [] : definition.mcp_servers.filter((entry) => knownMcpNames.has(entry.name)).map((entry) => entry.name)),
    ...bundledMcp.keys(),
    ...inventory.mcp_servers.map((entry) => entry.name).sort()
  ]);
  const mcpServers = mcpNames.map((name) => {
    const bundle = bundledMcp.get(name);
    return {
      name,
      enabled: name === REQUIRED_AGENT_CONTROL_MCP ||
        (bundle ? pluginEnabled.get(bundle.pluginId) === true && (inherit ? bundle.enabledByDefault : customPlugins.get(bundle.pluginId)?.mcp_servers?.some(item => item.name === name && item.enabled) ?? true) : selectedMcp.get(name) === true),
      ...(bundle ? { plugin_id: bundle.pluginId, ...(bundle.rootTransport ? { root_transport: true } : {}) } : {})
    };
  });
  const inventoryAppById = new Map(inventory.apps.map((entry) => [entry.id, entry]));
  const appIds = orderedUnique([...bundledApps.keys(), ...inventory.apps.map((entry) => entry.id).sort()]);
  const apps = appIds.map((id) => {
    const bundle = bundledApps.get(id);
    const entry = inventoryAppById.get(id);
    return {
      id,
      name: bundle?.name ?? entry?.name ?? id,
      enabled: bundle ? bundle.pluginIds.some((pluginId) => pluginEnabled.get(pluginId) === true && (inherit ? entry?.enabled_by_default === true : customPlugins.get(pluginId)?.apps?.some(item => item.id === id && item.enabled) ?? true)) : inherit && entry?.enabled_by_default === true,
      ...(bundle ? { plugin_ids: bundle.pluginIds } : {})
    };
  });
  // Installed manifests/configuration establish selection; app metadata and
  // connector authentication describe readiness, which is checked at use time.
  const inherited = inventory.inherited_developer_instructions;
  for (const [kind, selected, available] of [
    ["plugin", plugins.filter(entry => entry.enabled).map(entry => entry.id), inventory.plugins.map(entry => ({ id: entry.id, entry }))],
    ["skill", [...skills.filter(entry => entry.enabled).map(entry => entry.path), ...plugins.flatMap(entry => entry.bundled_skills.filter(skill => skill.enabled).map(skill => skill.path))], inventory.skills.map(entry => ({ id: entry.path, entry }))],
    ["mcp_server", mcpServers.filter(entry => entry.enabled).map(entry => entry.name), inventory.mcp_servers.map(entry => ({ id: entry.name, entry }))],
    ["app", apps.filter(entry => entry.enabled).map(entry => entry.id), inventory.apps.map(entry => ({ id: entry.id, entry }))]
  ] as const) for (const id of selected) {
    const child = inventory.plugins.flatMap(plugin => kind === "skill" ? plugin.bundled_skills.map(skill => ({ id: skill.path, compatibility: skill.compatibility })) : kind === "mcp_server" ? plugin.bundled_mcp_servers.map(server => ({ id: server.name, compatibility: server.compatibility })) : kind === "app" ? plugin.bundled_apps.map(app => ({ id: app.id, compatibility: app.compatibility })) : []).find(child => child.id === id);
    const compatibility = available.find(candidate => candidate.id === id)?.entry.compatibility?.[harnessId] ?? child?.compatibility?.[harnessId] ?? capabilityCompatibility(harnessId, kind, { name: id });
    if (compatibility?.supported === false) throw capabilityUnavailable(kind, id, compatibility.reason);
  }
  const projectInstructions = harness.portableResources ? portableProjectInstructions(repoDir) : [];
  const developerInstructions = composeDeveloperInstructions([inherited, projectInstructionsText(projectInstructions)].filter(Boolean).join("\n\n"), definition.instructions);
  const overrides = compileOverrides({
    model: harness.portableResources ? inventory.tool_host_model?.model ?? definition.model : definition.model,
    modelProvider: harness.portableResources ? inventory.tool_host_model?.provider ?? definition.model_provider : definition.model_provider,
    reasoningEffort: harness.portableResources ? inventory.tool_host_model?.effort ?? definition.reasoning_effort : definition.reasoning_effort,
    budget: definition.skills_catalog_token_budget,
    developerInstructions,
    plugins,
    skills,
    mcpServers,
    apps
  });
  return {
    snapshot_version: 1,
    harness: harnessId,
    ...(harness.portableResources ? { tool_host: { executable: inventory.runtime.executable, ...(existsSync(inventory.runtime.executable) ? { executable_hash: createHash("sha256").update(readFileSync(inventory.runtime.executable)).digest("hex") } : {}), version: inventory.runtime.version,
      model: inventory.tool_host_model?.model ?? definition.model, provider: inventory.tool_host_model?.provider ?? definition.model_provider, effort: inventory.tool_host_model?.effort ?? definition.reasoning_effort },
      project_instructions: projectInstructions,
      resource_fingerprints: orderedUnique([...skills.filter(entry => entry.enabled).map(entry => entry.path), ...plugins.flatMap(entry => entry.bundled_skills.filter(skill => skill.enabled).map(skill => skill.path))]).map(path => { try { return { path, sha256: skillTreeHash(path), tree: true }; } catch (error) { throw capabilityUnavailable("skill", path, error instanceof Error ? error.message : "The selected portable skill is unavailable."); } }) } : {}),
    definition_id: definition.definition_id,
    definition_name: definition.name,
    catalog_revision: catalogRevision,
    inherited_instructions: inherited,
    definition_instructions: definition.instructions,
    developer_instructions: developerInstructions,
    instructions_hash: createHash("sha256").update(developerInstructions).digest("hex"),
    model: definition.model,
    model_provider: definition.model_provider,
    reasoning_effort: definition.reasoning_effort,
    ...(definition.skills_catalog_token_budget
      ? { skills_catalog_token_budget: definition.skills_catalog_token_budget }
      : {}),
    executable: runtime.executable,
    executable_version: runtime.version,
    repo_dir: resolve(repoDir),
    plugins,
    skills,
    mcp_servers: mcpServers,
    apps,
    app_server_overrides: overrides,
    inventory_revision: inventory.inventory_revision
  };
}

export function composeDeveloperInstructions(inherited: string, definition: string): string {
  const parts: string[] = [];
  if (inherited.trim()) parts.push(inherited.trim());
  if (definition.trim()) {
    parts.push(
      "<agent-control-definition-instructions>\n" +
      definition.trim() +
      "\n</agent-control-definition-instructions>"
    );
  }
  return parts.join("\n\n");
}

export function compiledSnapshotHash(snapshot: CompiledAgentConfiguration): string {
  return hashJson(snapshot);
}

export function refreshCompiledAgentConfiguration(
  snapshot: CompiledAgentConfiguration,
  inventory: AgentDefinitionInventory
): CompiledAgentConfiguration {
  const harnessId = executionHarness(snapshot), harness = getHarness(harnessId);
  const runtime = inventory.harnesses?.find(entry => entry.id === harnessId)?.runtime ?? (harnessId === "codex" ? inventory.runtime : undefined);
  if (
    runtime?.executable !== snapshot.executable ||
    runtime?.version !== snapshot.executable_version
  ) {
    throw new ControllerError(
      "Configured-agent continuation runtime changed from its immutable snapshot.",
      "unsupported_runtime",
      {
        expected_executable: snapshot.executable,
        actual_executable: runtime?.executable,
        expected_version: snapshot.executable_version,
        actual_version: runtime?.version
      }
    );
  }
  const model = inventory.models.find((entry) =>
    entry.id === snapshot.model && entry.model_provider === snapshot.model_provider && entry.available
  );
  if (!model || model.compatibility?.[harnessId]?.supported === false) throw capabilityUnavailable("model", snapshot.model);
  if ((harness.portableResources || model.catalog_available) && !(model.reasoning_efforts_by_harness?.[harnessId] ?? model.supported_reasoning_efforts).includes(snapshot.reasoning_effort)) {
    throw capabilityUnavailable(
      "model",
      snapshot.model,
      "The selected reasoning effort is no longer supported by this catalog model."
    );
  }
  if (harness.portableResources) {
    if (!snapshot.tool_host || snapshot.tool_host.executable !== inventory.runtime.executable || snapshot.tool_host.version !== inventory.runtime.version) throw capabilityUnavailable("tool_host", "codex", "The pinned tool host is unavailable or changed.");
    if (snapshot.tool_host.executable_hash && (!existsSync(snapshot.tool_host.executable) || createHash("sha256").update(readFileSync(snapshot.tool_host.executable)).digest("hex") !== snapshot.tool_host.executable_hash)) throw capabilityUnavailable("tool_host", "codex", "The pinned tool host executable changed.");
    for (const fingerprint of snapshot.resource_fingerprints ?? []) {
      if (!existsSync(fingerprint.path) || (fingerprint.tree ? skillTreeHash(fingerprint.path) : createHash("sha256").update(readFileSync(fingerprint.path)).digest("hex")) !== fingerprint.sha256) throw capabilityUnavailable("skill", fingerprint.path, "The selected skill changed after the execution snapshot was created.");
    }
    for (const server of snapshot.mcp_servers.filter(entry => entry.enabled)) {
      const compatibility = capabilityCompatibility(harnessId, "mcp_server", server);
      if (!compatibility.supported) throw capabilityUnavailable("mcp_server", server.name, compatibility.reason);
    }
    for (const plugin of snapshot.plugins.filter(entry => entry.enabled)) {
      const compatibility = inventory.plugins.find(entry => entry.id === plugin.id)?.compatibility?.[harnessId];
      if (compatibility?.supported === false) throw capabilityUnavailable("plugin", plugin.id, compatibility.reason);
    }
  }
  const previousPlugins = new Map(snapshot.plugins.map((entry) => [entry.id, entry.enabled]));
  const requiredPlugin = snapshot.plugins.find(entry => isMachiyaPlugin(entry.id) && entry.enabled)?.id ?? preferredMachiyaPlugin(inventory.plugins);
  const inventoryPluginById = new Map(inventory.plugins.map((entry) => [entry.id, entry]));
  const plugins = orderedUnique([
    ...snapshot.plugins.filter((entry) => inventoryPluginById.has(entry.id)).map((entry) => entry.id),
    ...inventory.plugins.map((entry) => entry.id).sort()
  ]).map((id) => {
    const previous = snapshot.plugins.find((entry) => entry.id === id);
    const enabled = id === requiredPlugin || (!isMachiyaPlugin(id) && previousPlugins.get(id) === true);
    return {
      id,
      enabled,
      required: id === requiredPlugin || (!isMachiyaPlugin(id) && inventoryPluginById.get(id)?.required === true),
      bundled_skills: previous?.bundled_skills ?? (inventoryPluginById.get(id)?.bundled_skills ?? []).map((skill) => ({
        ...skill,
        enabled: false
      }))
    };
  });
  for (const entry of snapshot.plugins) {
    if (entry.enabled && !inventory.plugins.some((candidate) => candidate.id === entry.id && !candidate.blocked_by_policy &&
      (!entry.required || candidate.available))) {
      throw capabilityUnavailable("plugin", entry.id);
    }
    const current = inventoryPluginById.get(entry.id);
    for (const skill of entry.bundled_skills) {
      if (skill.enabled && !current?.bundled_skills.some((candidate) => candidate.path === skill.path)) {
        throw capabilityUnavailable("skill", skill.path);
      }
    }
  }
  const previousSkills = new Map(snapshot.skills.map((entry) => [entry.path, entry.enabled]));
  const previousSkillByPath = new Map(snapshot.skills.map((entry) => [entry.path, entry]));
  const knownBundledSkillPaths = new Set(snapshot.plugins.flatMap((entry) =>
    entry.bundled_skills.map((skill) => skill.path)
  ));
  const newlyBundledSkills = inventory.plugins.flatMap((plugin) => plugin.bundled_skills
    .filter((skill) => !knownBundledSkillPaths.has(skill.path))
    .map((skill) => ({ ...skill, pluginId: plugin.id }))
  );
  const availableStandaloneSkillPaths = new Set(inventory.skills.map((entry) => entry.path));
  const skills = orderedUnique([
    ...snapshot.skills.filter((entry) => availableStandaloneSkillPaths.has(entry.path) ||
      newlyBundledSkills.some((skill) => skill.path === entry.path)).map((entry) => entry.path),
    ...newlyBundledSkills.map((entry) => entry.path),
    ...inventory.skills.map((entry) => entry.path).sort()
  ]).map((path) => {
    const previous = previousSkillByPath.get(path);
    const bundled = newlyBundledSkills.find((entry) => entry.path === path);
    return {
      path,
      enabled: previousSkills.get(path) === true,
      ...(previous?.plugin_id ? { plugin_id: previous.plugin_id } : bundled ? { plugin_id: bundled.pluginId } : {})
    };
  });
  for (const entry of snapshot.skills) {
    if (entry.enabled && !inventory.skills.some((candidate) => candidate.path === entry.path && candidate.available)) {
      throw capabilityUnavailable("skill", entry.path);
    }
  }
  const previousMcp = new Map(snapshot.mcp_servers.map((entry) => [entry.name, entry.enabled]));
  const bundledMcp = inventory.plugins.filter(plugin => !isMachiyaPlugin(plugin.id) || plugin.id === requiredPlugin).flatMap((plugin) =>
    plugin.bundled_mcp_servers.map((server) => ({
      name: server.name,
      pluginId: plugin.id,
      rootTransport: server.root_transport === true
    }))
  );
  const availableMcpNames = new Set([
    ...inventory.mcp_servers.filter((entry) => entry.available).map((entry) => entry.name),
    ...bundledMcp.map((entry) => entry.name)
  ]);
  const mcpNames = orderedUnique([
    ...snapshot.mcp_servers.filter((entry) => availableMcpNames.has(entry.name)).map((entry) => entry.name),
    ...bundledMcp.map((entry) => entry.name),
    ...inventory.mcp_servers.map((entry) => entry.name).sort()
  ]);
  const mcpServers = mcpNames.map((name) => {
    const bundle = bundledMcp.find((entry) => entry.name === name);
    return {
      name,
      enabled: name === REQUIRED_AGENT_CONTROL_MCP || previousMcp.get(name) === true,
      ...(bundle ? {
        plugin_id: bundle.pluginId,
        ...(bundle.rootTransport ? { root_transport: true } : {})
      } : {})
    };
  });
  for (const entry of snapshot.mcp_servers) {
    if (entry.enabled && !availableMcpNames.has(entry.name)) throw capabilityUnavailable("mcp_server", entry.name);
  }
  const previousApps = new Map(snapshot.apps.map((entry) => [entry.id, entry.enabled]));
  const currentBundledApps = new Map<string, { name: string; pluginIds: string[] }>();
  for (const plugin of inventory.plugins) {
    for (const app of plugin.bundled_apps) {
      const bundle = currentBundledApps.get(app.id) ?? { name: app.name, pluginIds: [] };
      if (!bundle.pluginIds.includes(plugin.id)) bundle.pluginIds.push(plugin.id);
      currentBundledApps.set(app.id, bundle);
    }
  }
  const currentApps = new Map(inventory.apps.map((entry) => [entry.id, entry]));
  const apps = orderedUnique([
    ...snapshot.apps.map((entry) => entry.id),
    ...currentBundledApps.keys(),
    ...inventory.apps.map((entry) => entry.id).sort()
  ]).map((id) => {
    const previous = snapshot.apps.find((candidate) => candidate.id === id);
    const bundled = currentBundledApps.get(id);
    return {
      id,
      name: previous?.name ?? bundled?.name ?? currentApps.get(id)?.name ?? id,
      enabled: previousApps.get(id) === true,
      ...(bundled ? { plugin_ids: bundled.pluginIds } : previous?.plugin_ids ? { plugin_ids: previous.plugin_ids } : {})
    };
  });
  for (const entry of snapshot.apps) {
    if (entry.enabled && !currentApps.has(entry.id) && !currentBundledApps.has(entry.id)) {
      throw capabilityUnavailable("app", entry.id);
    }
  }
  const appServerOverrides = compileOverrides({
    model: snapshot.tool_host?.model ?? snapshot.model,
    modelProvider: snapshot.tool_host?.provider ?? snapshot.model_provider,
    reasoningEffort: snapshot.tool_host?.effort ?? snapshot.reasoning_effort,
    budget: snapshot.skills_catalog_token_budget,
    developerInstructions: snapshot.developer_instructions,
    plugins,
    skills,
    mcpServers,
    apps
  });
  return {
    ...snapshot,
    plugins,
    skills,
    mcp_servers: mcpServers,
    apps,
    app_server_overrides: appServerOverrides,
    inventory_revision: inventory.inventory_revision
  };
}

function compileOverrides(input: {
  model: string;
  modelProvider: string;
  reasoningEffort: string;
  budget?: number;
  developerInstructions: string;
  plugins: CompiledAgentConfiguration["plugins"];
  skills: CompiledAgentConfiguration["skills"];
  mcpServers: CompiledAgentConfiguration["mcp_servers"];
  apps: CompiledAgentConfiguration["apps"];
}): string[] {
  const skills = new Map(input.skills.map((entry) => [entry.path, entry]));
  for (const plugin of input.plugins) {
    for (const skill of plugin.bundled_skills) {
      const previous = skills.get(skill.path);
      if (previous && previous.enabled !== skill.enabled) {
        throw new ControllerError("Configured-agent skill selection is inconsistent.", "validation", {
          capability_kind: "skill",
          capability_id: skill.path
        });
      }
      skills.set(skill.path, { path: skill.path, enabled: skill.enabled, plugin_id: plugin.id });
    }
  }
  const bundledMcpByPlugin = new Map<string, Array<{ name: string; enabled: boolean }>>();
  for (const server of input.mcpServers) {
    if (!server.plugin_id) continue;
    const entries = bundledMcpByPlugin.get(server.plugin_id) ?? [];
    entries.push({ name: server.name, enabled: server.enabled });
    bundledMcpByPlugin.set(server.plugin_id, entries);
  }
  const plugins = Object.fromEntries(input.plugins.map((entry) => [entry.id, {
    enabled: entry.enabled,
    ...(bundledMcpByPlugin.has(entry.id) ? {
      mcp_servers: Object.fromEntries(bundledMcpByPlugin.get(entry.id)!.map((server) => [
        server.name,
        { enabled: server.enabled }
      ]))
    } : {})
  }]));
  const mcpServers: Record<string, { enabled: boolean; command?: string; args?: string[] }> = Object.fromEntries(input.mcpServers.flatMap((entry) => {
    if (!entry.plugin_id || entry.root_transport) {
      return [[entry.name, { enabled: entry.enabled }]];
    }
    if (entry.enabled) return [];
    // Native plugin MCP disable flags may take effect after the server starts.
    // A complete inert root definition shadows that late activation without
    // copying the bundled transport or any of its credentials.
    return [[entry.name, {
      enabled: false,
      command: process.execPath,
      args: ["-e", "process.exit(0)"]
    }]];
  }));
  if (!input.apps.some((entry) => entry.enabled)) {
    // Codex's built-in app transport may publish every connected app tool even
    // when every app row is disabled, so shadow it when this agent selects none.
    mcpServers.codex_apps = {
      enabled: false,
      command: process.execPath,
      args: ["-e", "process.exit(0)"]
    };
  }
  const apps = Object.fromEntries([
    ["_default", { enabled: false }],
    ...input.apps.map((entry) => [entry.id, { enabled: entry.enabled }] as const)
  ]);
  const result = [
    "plugins=" + toTomlInline(plugins),
    "skills.config=" + toTomlInline([...skills.values()]),
    "mcp_servers=" + toTomlInline(mcpServers),
    "apps=" + toTomlInline(apps),
    "model=" + toTomlInline(input.model),
    "model_provider=" + toTomlInline(input.modelProvider),
    "model_reasoning_effort=" + toTomlInline(input.reasoningEffort),
    "developer_instructions=" + toTomlInline(input.developerInstructions)
  ];
  if (input.budget !== undefined) {
    result.push("skills.max_context_tokens=" + input.budget);
  }
  return result;
}

async function runtimeModelCatalogs(executable: string, cwd: string, config: JsonObject, modelResponse: JsonObject, signal?: AbortSignal, home?: string) {
  const provider = string(config.model_provider) || "openai";
  const modelCatalogs = [{ provider, models: modelResponse }];
  if (provider !== "openai") {
    // A personal default provider must not hide the public Codex agent defaults.
    // Probe that provider in a separate process; keep capability discovery on
    // the user's effective configuration and never rewrite their config.
    const models = await withAppServer(executable, cwd, ['model_provider="openai"'],
      client => collectPages(client, "model/list", {}, "data"), signal, home);
    modelCatalogs.push({ provider: "openai", models });
  }
  return modelCatalogs;
}

function codexModelInventory(config: JsonObject, catalogs: RuntimeRead["modelCatalogs"], home?: string) {
  const configuredModels: Array<{ model: string; provider: string }> = [];
  const addConfiguredModel = (value: JsonObject) => {
    const model = string(value.model);
    const provider = string(value.model_provider);
    if (model && provider && !configuredModels.some((entry) => entry.model === model && entry.provider === provider)) {
      configuredModels.push({ model, provider });
    }
  };
  addConfiguredModel(config);
  for (const profile of Object.values(object(config.profiles))) addConfiguredModel(object(profile));
  for (const profile of configuredProfileModels(home)) addConfiguredModel(profile);
  const defaultProvider = string(config.model_provider) || "openai";
  const providerConfig = object(config.model_providers);
  const providerIds = new Set([defaultProvider, ...catalogs.map(catalog => catalog.provider), ...Object.keys(providerConfig), ...configuredModels.map((entry) => entry.provider)]);
  const nativeModels = catalogs.flatMap(catalog => array(catalog.models.data).map(object).map((row) => ({
    id: string(row.model) || string(row.id),
    ...(string(row.displayName) ? { display_name: string(row.displayName) } : {}),
    model_provider: catalog.provider,
    supported_reasoning_efforts: array(row.supportedReasoningEfforts)
      .map((effort) => string(object(effort).reasoningEffort))
      .filter(Boolean),
    available: row.hidden !== true,
    catalog_available: true,
    run_validation_required: false
  }))).filter((entry) => entry.id);
  for (const configured of configuredModels) {
    if (!nativeModels.some((entry) => entry.id === configured.model && entry.model_provider === configured.provider)) {
      nativeModels.push({
        id: configured.model,
        model_provider: configured.provider,
        supported_reasoning_efforts: [],
        available: true,
        catalog_available: false,
        run_validation_required: true
      });
    }
  }
  return { nativeModels, providerIds, providerConfig };
}

// The composer only needs model discovery. Avoid enumerating plugins, loading
// application metadata or qualifying configured workers on every chat open.
export async function readCodexChatCatalog(cwd: string, executable?: string, home?: string) {
  const binary = executable ? resolveExecutable(executable) : resolveCodexExecutable();
  const signal = AbortSignal.timeout(15_000);
  return withAppServer(binary, cwd, [], async client => {
    const [response, models] = await Promise.all([
      client.request("config/read", { cwd, includeLayers: false }),
      collectPages(client, "model/list", {}, "data")
    ]);
    const config = object(object(response).config);
    const catalogs = await runtimeModelCatalogs(binary, cwd, config, models, signal, home);
    const { nativeModels } = codexModelInventory(config, catalogs, home);
    const provider = string(config.model_provider) || "openai";
    return {
      models: nativeModels.filter(model => model.available && (model.model_provider === provider ||
        model.model_provider === "openai" || model.model_provider in object(config.model_providers))),
      provider, model: string(config.model), effort: string(config.model_reasoning_effort)
    };
  }, signal, home);
}

async function readRuntime(executable: string, cwd: string, refresh: boolean, signal?: AbortSignal): Promise<RuntimeRead> {
  return withAppServer(executable, cwd, [], async (client) => {
    const [configResponse, skillsResponse, pluginResponse, modelResponse] = await Promise.all([
      inventoryPhase("config/read", () => client.request("config/read", { cwd, includeLayers: true })),
      inventoryPhase("skills/list", () => client.request("skills/list", { cwds: [cwd], forceReload: refresh })),
      // Use Codex's effective catalog; forcing local resurrects legacy curated installs.
      inventoryPhase("plugin/list", () => collectPages(client, "plugin/list", {
        cwds: [cwd],
        forceRefetch: refresh
      }, "marketplaces")),
      inventoryPhase("model/list", () => collectPages(client, "model/list", {}, "data"))
    ]);
    const config = object(object(configResponse).config);
    const modelCatalogs = await runtimeModelCatalogs(executable, cwd, config, modelResponse, signal);
    const skills = array(object(skillsResponse).data).flatMap((entry) => array(object(entry).skills));
    const marketplaces = array(pluginResponse.marketplaces).map(object);
    const pluginRows = marketplaces.flatMap((entry) => array(entry.plugins).map(object));
    const pluginDetails = new Map<string, JsonObject>();
    const installed = marketplaces.flatMap(marketplace => array(marketplace.plugins).map(object).filter(plugin => plugin.installed === true).map(plugin => ({ marketplace, plugin })));
    let nextPlugin = 0;
    // Discovery calls are independent, but keep a small bound rather than
    // serializing dozens of remote reads or flooding the account service.
    await Promise.all(Array.from({ length: Math.min(4, installed.length) }, async () => {
      for (;;) {
        const item = installed[nextPlugin++]; if (!item) return;
        const { marketplace, plugin } = item;
        const response = object(await inventoryPhase(`plugin/read:${string(plugin.id)}`, () => client.request("plugin/read", {
          pluginName: !string(marketplace.path) && string(plugin.remotePluginId) ? string(plugin.remotePluginId) : string(plugin.name),
          ...(string(marketplace.path) ? { marketplacePath: string(marketplace.path) } : {}),
          ...(!string(marketplace.path) && string(marketplace.name) ? { remoteMarketplaceName: string(marketplace.name) } : {})
        })));
        pluginDetails.set(string(plugin.id), object(response.plugin));
      }
    }));
    // Plugin discovery can materialize native/remote skills after the parallel
    // initial skills/list. Build exclusions from the settled effective catalog.
    const settledSkills = object(await inventoryPhase("skills/list:after-plugin-discovery", () => client.request("skills/list", { cwds: [cwd], forceReload: true })));
    const appIds = new Set(Object.keys(object(config.apps)).filter((id) => id !== "_default"));
    for (const plugin of pluginRows) {
      for (const app of manifestInfo(object(plugin), skills, pluginDetails.get(string(plugin.id))).apps) appIds.add(app.id);
    }
    const appMetadata: JsonObject[] = [];
    const ids = [...appIds];
    for (let index = 0; index < ids.length; index += 100) {
      try {
        const response = object(await client.request("app/read", {
          appIds: ids.slice(index, index + 100),
          includeTools: false
        }));
        appMetadata.push(...array(response.apps).map(object));
      } catch {
        // Optional display metadata is not an authentication prerequisite.
        // Manifest/config IDs retain selection; thread app/list still verifies
        // that unselected apps are not exposed before the first prompt.
      }
    }
    return {
      config: object(configResponse),
      skills: settledSkills,
      plugins: pluginResponse,
      modelCatalogs,
      pluginDetails,
      appMetadata
    };
  }, signal);
}

function buildInventory(executable: string, cwd: string, raw: RuntimeRead): AgentDefinitionInventory {
  const config = object(raw.config.config);
  const skills = array(raw.skills.data).flatMap((entry) => array(object(entry).skills)).map(object);
  const pluginRows = array(raw.plugins.marketplaces).flatMap((entry) => array(object(entry).plugins)).map(object);
  const plugins = pluginRows.map((row) => pluginInventory(row, skills, raw.pluginDetails.get(string(row.id))))
    .filter((entry): entry is PluginInventory => Boolean(entry));
  const requiredPlugin = preferredMachiyaPlugin(plugins);
  for (const plugin of plugins.filter(plugin => isMachiyaPlugin(plugin.id))) {
    plugin.required = plugin.id === requiredPlugin;
    plugin.enabled_by_default = plugin.required;
  }
  const bundledSkillPaths = new Set(plugins.flatMap((entry) => entry.bundled_skills.map((skill) => skill.path)));
  const bundledMcpNames = new Set(plugins.flatMap((entry) => entry.bundled_mcp_servers.map((server) => server.name)));
  const mcpConfig = object(config.mcp_servers);
  for (const plugin of plugins) {
    for (const skill of plugin.bundled_skills) {
      // Keep actual pre-thread exposure separate from installed declarations:
      // remote plugins can materialize their skills only at thread/start. The
      // managed host verifies all selected/excluded skills after that boundary.
      const runtimeSkill = skills.find(entry => string(entry.path) === skill.path);
      skill.runtime_available = Boolean(runtimeSkill);
      const explicit = array(object(config.skills).config).map(object).find(entry => entry.path === skill.path);
      skill.enabled_by_default = typeof explicit?.enabled === "boolean" ? explicit.enabled : runtimeSkill ? runtimeSkill.enabled !== false : skill.installed_available === true && skill.enabled_by_default !== false;
    }
    for (const server of plugin.bundled_mcp_servers) {
      if (hasMcpTransport(object(mcpConfig[server.name]))) server.root_transport = true;
      server.enabled_by_default = object(object(object(config.plugins)[plugin.id]).mcp_servers)[server.name]?.enabled !== false && object(mcpConfig[server.name]).enabled !== false;
    }
  }
  const mcpNames = Object.keys(mcpConfig).filter((name) => !bundledMcpNames.has(name));
  if (!mcpNames.includes(REQUIRED_AGENT_CONTROL_MCP)) mcpNames.unshift(REQUIRED_AGENT_CONTROL_MCP);

  const { nativeModels, providerIds, providerConfig } = codexModelInventory(config, raw.modelCatalogs);

  const appConfig = object(config.apps);
  const metadataById = new Map(raw.appMetadata.map((entry) => [string(entry.id), entry]));
  const appIds = new Set(Object.keys(appConfig).filter((id) => id !== "_default"));
  for (const plugin of plugins) for (const app of plugin.bundled_apps) appIds.add(app.id);
  return {
    inventory_revision: "",
    refreshed_at: new Date().toISOString(),
    runtime: { executable, version: executableVersion(executable), compatible: true },
    inherited_developer_instructions: string(config.developer_instructions),
    providers: [...providerIds].map((id) => ({
      id,
      ...(string(object(providerConfig[id]).name) ? { name: string(object(providerConfig[id]).name) } : {}),
      available: true
    })).sort((left, right) => left.id.localeCompare(right.id)),
    models: nativeModels,
    plugins,
    skills: skills.filter((entry) => string(entry.path) && !bundledSkillPaths.has(string(entry.path))).map((entry) => ({
      path: string(entry.path),
      name: string(entry.name) || basename(dirname(string(entry.path))),
      ...(string(entry.description) ? { description: string(entry.description) } : {}),
      ...(string(entry.scope) ? { scope: string(entry.scope) } : {}),
      icon_url: capabilityIcon([object(entry.interface).iconSmall, object(entry.interface).iconLarge], [dirname(string(entry.path))]),
      required: false,
      available: true,
      enabled_by_default: entry.enabled !== false
    })).sort((left, right) => left.name.localeCompare(right.name)),
    mcp_servers: mcpNames.map((name) => ({
      name,
      required: name === REQUIRED_AGENT_CONTROL_MCP,
      available: name === REQUIRED_AGENT_CONTROL_MCP
        ? plugins.some((entry) => entry.id === requiredPlugin && entry.available)
        : true,
      enabled_by_default: name === REQUIRED_AGENT_CONTROL_MCP || object(mcpConfig[name]).enabled !== false
    })).sort((left, right) => Number(right.required) - Number(left.required) || left.name.localeCompare(right.name)),
    apps: [...appIds].map((id) => {
      const metadata = metadataById.get(id);
      const manifestApp = plugins.flatMap((plugin) => plugin.bundled_apps).find((app) => app.id === id);
      return {
        id,
        name: string(metadata?.name) || manifestApp?.name || id,
        available: Boolean(metadata),
        enabled_by_default: (object(appConfig[id]).enabled ?? object(appConfig._default).enabled) !== false
      };
    }).sort((left, right) => left.name.localeCompare(right.name))
  };
}

function pluginInventory(row: JsonObject, skills: JsonObject[], detail?: JsonObject): PluginInventory | null {
  const id = string(row.id);
  const name = string(row.name);
  if (!id || !name || row.installed !== true) return null;
  const manifest = manifestInfo(row, skills, detail);
  const roots = [installedPluginRoot(row), pluginRoot(row)].filter((root): root is string => Boolean(root));
  const artwork = [object(row.interface), object(object(detail?.summary).interface), object(roots[0] ? readJson(join(roots[0], ".codex-plugin", "plugin.json")).interface : {})];
  return {
    id,
    icon_url: capabilityIcon(artwork.flatMap(entry => [entry.composerIcon, entry.logo]), roots),
    icon_dark_url: capabilityIcon(artwork.map(entry => entry.logoDark), roots),
    name: string(object(row.interface).displayName) || name,
    ...(string(object(row.interface).shortDescription)
      ? { description: string(object(row.interface).shortDescription) }
      : {}),
    ...(string(row.localVersion) || string(row.version)
      ? { version: string(row.localVersion) || string(row.version) }
      : {}),
    bundled_skills: manifest.skills,
    bundled_mcp_servers: manifest.mcpServers.map((serverName) => ({ name: serverName })),
    bundled_apps: manifest.apps,
    unverified_runtime_surfaces: unverifiedPluginRuntimeSurfaces(detail, roots[0]),
    required: false,
    available: row.availability !== "UNAVAILABLE" && row.availability !== "DISABLED_BY_ADMIN",
    ...(row.availability === "DISABLED_BY_ADMIN" ? { blocked_by_policy: true } : {}),
    enabled_by_default: row.enabled === true
  };
}

function unverifiedPluginRuntimeSurfaces(detail: JsonObject | undefined, root: string | undefined): string[] {
  const manifest = root ? readJson(join(root, ".codex-plugin", "plugin.json")) : {};
  const surfaces: string[] = [];
  if (!detail || !("hooks" in detail) || !("scheduledTasks" in detail)) surfaces.push("plugin_metadata");
  for (const [name, values] of [
    ["hooks", [detail?.hooks, manifest.hooks]],
    ["scheduled_tasks", [detail?.scheduledTasks, manifest.scheduledTasks]]
  ] as const) {
    if (values.some((value) => value !== undefined && value !== null && (
      Array.isArray(value) ? value.length > 0 :
        typeof value === "object" ? Object.keys(object(value)).length > 0 : true
    ))) surfaces.push(name);
  }
  return orderedUnique(surfaces);
}

function manifestInfo(row: JsonObject, skills: JsonObject[], detail?: JsonObject): PluginManifestInfo {
  if (detail && Object.keys(detail).length > 0) {
    const sourceRoot = pluginRoot(row);
    const installedRoot = installedPluginRoot(row) ?? sourceRoot;
    const detailSkills = array(detail.skills).map(object).filter((entry) => string(entry.path)).map((entry) => {
      const detailPath = string(entry.path);
      const name = string(entry.name) || basename(dirname(detailPath));
      const runtimeSkill = skills.find((candidate) =>
        string(candidate.name) === name && Boolean(installedRoot) && isInside(string(candidate.path), installedRoot!)
      );
      const installedPath = sourceRoot && installedRoot && isInside(detailPath, sourceRoot)
        ? resolve(installedRoot, relative(sourceRoot, detailPath))
        : undefined;
      return {
        path: string(runtimeSkill?.path) || (installedPath && existsSync(installedPath) ? installedPath : detailPath),
        name
      };
    });
    const detailApps = array(detail.apps).map(object).filter((entry) => string(entry.id)).map((entry) => ({
      id: string(entry.id),
      name: string(entry.name) || string(entry.id)
    }));
    for (const template of array(detail.appTemplates).map(object)) {
      for (const id of array(template.materializedAppIds).map(string).filter(Boolean)) {
        if (!detailApps.some((entry) => entry.id === id)) {
          detailApps.push({ id, name: string(template.name) || id });
        }
      }
    }
    return {
      root: null,
      skills: mergePluginSkills(row, installedRoot, detailSkills, skills, array(detail.skills).map(object)),
      mcpServers: array(detail.mcpServers).map(string).filter(Boolean),
      apps: detailApps
    };
  }
  const root = installedPluginRoot(row) ?? pluginRoot(row);
  if (!root) return { root: null, skills: mergePluginSkills(row, null, [], skills), mcpServers: [], apps: [] };
  const manifest = readJson(join(root, ".codex-plugin", "plugin.json"));
  const pluginSkills = mergePluginSkills(row, root, [], skills);
  const mcpPath = string(manifest.mcpServers)
    ? resolve(root, string(manifest.mcpServers))
    : join(root, ".mcp.json");
  const appPath = string(manifest.apps)
    ? resolve(root, string(manifest.apps))
    : join(root, ".app.json");
  const mcpServers = Object.keys(object(readJson(mcpPath).mcpServers));
  const apps = Object.entries(object(readJson(appPath).apps)).map(([name, value]) => ({
    id: string(object(value).id) || name,
    name
  }));
  return { root, skills: pluginSkills, mcpServers, apps };
}

/** Native plugin summaries can omit skills even when the installed package and
 * runtime expose them. Keep those exact paths in the plugin allowlist so a
 * disabled plugin also receives individual skills.config=false overrides. */
function mergePluginSkills(row: JsonObject, root: string | null, declared: Array<{ path: string; name: string; installed_available?: boolean; enabled_by_default?: boolean }>, runtime: JsonObject[], metadata: JsonObject[] = []) {
  const result = new Map(declared.map(skill => [skill.path, skill]));
  const manifest = root ? readJson(join(root, ".codex-plugin", "plugin.json")) : {};
  const roots = root ? (typeof manifest.skills === "string" ? [manifest.skills] : array(manifest.skills).filter((value): value is string => typeof value === "string"))
    .map(path => resolve(root, path)).filter(path => isInside(path, root)) : [];
  for (const skill of runtime) {
    const path = string(skill.path);
    const owned = skill.pluginId === row.id || (!skill.pluginId && roots.some(root => isInside(path, root)));
    if (path && owned) result.set(path, { path, name: string(skill.name) || basename(dirname(path)) });
  }
  const visited = new Set<string>();
  const scan = (path: string) => {
    if (!root || !existsSync(path)) return;
    let canonical: string;
    try { canonical = realpathSync(path); } catch { return; }
    if (!isInside(canonical, realpathSync(root)) || visited.has(canonical)) return;
    visited.add(canonical);
    const file = statSync(path).isFile(); if (file && basename(path) !== "SKILL.md") return;
    const skillPath = file ? path : join(path, "SKILL.md");
    if (existsSync(skillPath) && statSync(skillPath).isFile() && isInside(realpathSync(skillPath), realpathSync(root))) {
      if (!result.has(skillPath)) result.set(skillPath, { path: skillPath, name: basename(path) });
      return;
    }
    let children;
    try { children = readdirSync(path, { withFileTypes: true }); } catch { return; }
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) if (child.isDirectory() || child.isSymbolicLink()) scan(join(path, child.name));
  };
  for (const path of roots) scan(path);
  return [...result.values()].map(skill => {
    const declaration = metadata.find(entry => entry.path === skill.path || [skill.name, basename(dirname(skill.path))].includes(string(entry.name)));
    const installed = Boolean(root && existsSync(skill.path) && statSync(skill.path).isFile() && isInside(realpathSync(skill.path), realpathSync(root)));
    return { ...skill, installed_available: installed, ...(declaration ? { enabled_by_default: declaration.enabled !== false } : {}) };
  });
}

async function inventoryPhase<T>(phase: string, read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch { throw new ControllerError(`Could not read configured-agent inventory during ${phase}.`, "unsupported_runtime", { phase }); }
}

async function qualifyRuntime(inventory: AgentDefinitionInventory, cwd: string, signal?: AbortSignal): Promise<void> {
  const candidates = inventory.plugins.filter((entry) =>
    entry.enabled_by_default && entry.bundled_skills.some(skill => skill.enabled_by_default)
  );
  const candidate = candidates.find((entry) => !entry.required) ?? candidates[0];
  if (!candidate) {
    throw new ControllerError(
      "Codex executable could not be qualified because no enabled plugin skill is available for the isolation probe.",
      "unsupported_runtime",
      { executable: inventory.runtime.executable, version: inventory.runtime.version }
    );
  }
  const disabled = await withAppServer(
    inventory.runtime.executable,
    cwd,
    ["plugins=" + toTomlInline({ [candidate.id]: { enabled: false } })],
    async (client) => {
      const [config, skills] = await Promise.all([
        client.request("config/read", { cwd }),
        client.request("skills/list", { cwds: [cwd], forceReload: true })
      ]);
      return { config: object(object(config).config), skills: object(skills) };
    },
    signal
  );
  const pluginDisabled = object(object(disabled.config.plugins)[candidate.id]).enabled === false;
  const returnedSkills = array(disabled.skills.data).flatMap((entry) => array(object(entry).skills)).map(object);
  const skillsDisabled = candidate.bundled_skills.every((skill) => {
    const returned = returnedSkills.find((entry) => string(entry.path) === skill.path);
    return !returned || returned.enabled === false;
  });
  if (!pluginDisabled || !skillsDisabled) {
    inventory.runtime.compatible = false;
    inventory.runtime.compatibility_reason = "Root plugin isolation failed for " + candidate.id + ".";
    throw new ControllerError(
      "Codex executable is incompatible with configured-agent plugin isolation.",
      "unsupported_runtime",
      {
        executable: inventory.runtime.executable,
        version: inventory.runtime.version,
        plugin_id: candidate.id
      }
    );
  }
}

async function withAppServer<T>(
  executable: string,
  cwd: string,
  overrides: string[],
  action: (client: CodexAppServerClient) => Promise<T>,
  signal?: AbortSignal, home?: string
): Promise<T> {
  const args = [
    "app-server",
    "--listen",
    "stdio://",
    ...overrides.flatMap((entry) => ["-c", entry])
  ];
  const client = new CodexAppServerClient("stdio://", undefined, {
    executable,
    args,
    cwd,
    ...(home ? { env: cliEnvironment(home) } : {}),
    detached: true
  });
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; client.close(true); }, 90_000);
  const cancel = () => client.close(true);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    await client.initialize();
    return await action(client);
  } catch (error) {
    if (timedOut) throw new ControllerError("Configured-agent inventory exceeded its 90-second discovery deadline.", "timeout", { phase: error instanceof ControllerError ? error.details.phase : "initialize" });
    if (error instanceof ControllerError) throw error;
    throw new ControllerError(
      "Could not read configured-agent inventory from Codex app-server.",
      "unsupported_runtime",
      { executable, error: error instanceof Error ? error.message : String(error) }
    );
  } finally {
    clearTimeout(timeout); signal?.removeEventListener("abort", cancel);
    await client.closeAndWait();
  }
}

async function collectPages(
  client: CodexAppServerClient,
  method: string,
  params: JsonObject,
  field: string
): Promise<JsonObject> {
  const values: unknown[] = [];
  let cursor: string | undefined;
  do {
    const response = object(await client.request(method, {
      ...params,
      ...(cursor ? { cursor, ...(params.forceRefetch === true ? { forceRefetch: false } : {}) } : {})
    }));
    values.push(...array(response[field]));
    cursor = string(response.nextCursor) || undefined;
  } while (cursor);
  return { [field]: values, nextCursor: null };
}

function resolveCodexExecutable(): string {
  const executable = findCodexExecutable(undefined, true);
  if (!executable) throw new ControllerError("Codex executable was not found. Set AGENT_CONTROL_CODEX_CLI_BIN to the installed native executable.", "unsupported_runtime");
  return executable;
}

function resolveExecutable(value: string): string {
  const executable = findExecutable(value);
  if (!executable) throw new ControllerError("Codex executable was not found: " + value + ".", "unsupported_runtime");
  return executable;
}

function executableVersion(executable: string): string {
  const result = spawnSync(executable, ["--version"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  if (result.status !== 0) {
    throw new ControllerError("Could not determine Codex executable version.", "unsupported_runtime", { executable });
  }
  return result.stdout.trim() || result.stderr.trim();
}

function configuredProfileModels(home = process.env.CODEX_HOME ?? join(homedir(), ".codex")): JsonObject[] {
  try {
    return readdirSync(home)
      .filter((name) => name.endsWith(".config.toml"))
      .map((name) => {
        try { return object(parseToml(readFileSync(join(home, name), "utf8"))); }
        catch { return {}; }
      });
  } catch {
    return [];
  }
}

function pluginRoot(row: JsonObject): string | null {
  const source = object(row.source);
  const name = string(row.name);
  const roots = [string(source.path), string(source.url)].filter(Boolean);
  const candidates = roots.flatMap((path) => [path, join(path, "plugins", name)]);
  return candidates.find((candidate) => existsSync(join(candidate, ".codex-plugin", "plugin.json"))) ?? null;
}

function installedPluginRoot(row: JsonObject): string | null {
  const id = string(row.id);
  const separator = id.lastIndexOf("@");
  const pluginName = string(row.name);
  const marketplace = separator > 0 ? id.slice(separator + 1) : "";
  const version = string(row.localVersion) || string(row.version);
  if (!pluginName || !marketplace) return null;
  const parent = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "plugins", "cache", marketplace, pluginName);
  let candidates: string[];
  try {
    candidates = readdirSync(parent).map((name) => join(parent, name))
      .filter((root) => existsSync(join(root, ".codex-plugin", "plugin.json")));
  } catch {
    return null;
  }
  const exactDirectory = version ? candidates.find((root) => basename(root) === version) : undefined;
  if (exactDirectory) return exactDirectory;
  const versionMatches = version ? candidates.filter((root) =>
    string(readJson(join(root, ".codex-plugin", "plugin.json")).version) === version
  ) : [];
  return (versionMatches.length > 0 ? versionMatches : candidates).sort()[0] ?? null;
}

function readJson(path: string): JsonObject {
  try {
    return object(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return {};
  }
}

function isInside(path: string, root: string): boolean {
  if (!path) return false;
  const candidate = resolve(path);
  const boundary = resolve(root);
  return candidate === boundary || candidate.startsWith(boundary + "/");
}

function capabilityUnavailable(
  kind: string,
  id: string,
  message = "An enabled configured-agent capability is unavailable."
): ControllerError {
  return new ControllerError(message, "capability_unavailable", {
    capability_kind: kind,
    capability_id: id
  });
}

function toTomlInline(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(toTomlInline).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value)
      .map(([key, item]) => JSON.stringify(key) + "=" + toTomlInline(item))
      .join(",") + "}";
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  throw new ControllerError("Unsupported configured-agent runtime value.", "validation");
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : {};
}

function hasMcpTransport(value: JsonObject): boolean {
  return typeof value.command === "string" || typeof value.url === "string";
}

function array(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function orderedUnique(values: Iterable<string>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}
