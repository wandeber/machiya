import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileAgentConfiguration, compiledSnapshotHash, refreshCompiledAgentConfiguration, type AgentDefinitionInventory } from "../src/core/agent-definition-inventory.js";
import { AgentDefinitionCatalog, MACHIYA_PLUGIN_ID, REQUIRED_AGENT_CONTROL_MCP, REQUIRED_AGENT_CONTROL_PLUGIN, type AgentDefinition } from "../src/core/agent-definitions.js";
import { defaultWorkerBackend, definitionHarness, executionHarness, getHarness } from "../src/core/harnesses.js";
import { parseFlowConfig } from "../src/core/flow.js";
import { readConfiguredAgentExecutionSnapshot } from "../src/core/configured-agent-runtime.js";
import { resolveFlowAgentDefinitions } from "../src/core/flow-agent-definitions.js";
import { skillTreeHash } from "../src/core/portable-resources.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "agent-harness-")); roots.push(root);
  const skill = join(root, "skill"); mkdirSync(join(skill, "references"), { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: portable\ndescription: Portable fixture\n---\nRead references/marker.md.\n");
  writeFileSync(join(skill, "references", "marker.md"), "marker-before"); writeFileSync(join(root, "AGENTS.md"), "Project instructions sentinel.");
  const definition: AgentDefinition = { definition_id: "11111111-1111-4111-8111-111111111111", name: "Portable", description: "", instructions: "Own instructions sentinel.", model: "yoda", model_provider: "softec", reasoning_effort: "off", capabilities_mode: "custom", plugins: [], skills: [{ path: join(skill, "SKILL.md"), enabled: true }], mcp_servers: [], created_at: "2026-11-07T00:00:00.000Z", updated_at: "2026-11-07T00:00:00.000Z" };
  const runtime = { executable: process.execPath, version: "fixture", compatible: true };
  const inventory: AgentDefinitionInventory = { inventory_revision: "fixture", refreshed_at: definition.created_at, runtime, inherited_developer_instructions: "Inherited instructions sentinel.", harnesses: [{ id: "pi", name: "Pi", backend: "pi-rpc", runtime }, { id: "codex", name: "Codex", backend: "codex-cli", runtime }], tool_host_model: { model: "host-model", provider: "openai", effort: "high" }, providers: [{ id: "softec", available: true }], models: [{ id: "yoda", model_provider: "softec", supported_reasoning_efforts: ["high", "max"], reasoning_efforts_by_harness: { pi: ["off"], codex: ["high", "max"] }, compatibility: { pi: { supported: true }, codex: { supported: true } }, available: true, catalog_available: false, run_validation_required: true }], plugins: [{ id: REQUIRED_AGENT_CONTROL_PLUGIN, name: "Agent Control", required: true, available: true, enabled_by_default: true, bundled_skills: [], bundled_mcp_servers: [{ name: REQUIRED_AGENT_CONTROL_MCP }], bundled_apps: [] }], skills: [{ path: join(skill, "SKILL.md"), name: "Portable", required: false, available: true, enabled_by_default: true }], mcp_servers: [{ name: REQUIRED_AGENT_CONTROL_MCP, required: true, available: true, enabled_by_default: true }], apps: [] };
  return { root, skill, definition, inventory };
}

it("defaults only new work to Pi and preserves explicit Codex and historical snapshots", () => {
  expect(defaultWorkerBackend()).toBe("pi-rpc"); expect(defaultWorkerBackend("selected-profile")).toBe("codex-cli");
  expect(definitionHarness({})).toBe("pi"); expect(executionHarness({})).toBe("codex");
  expect(definitionHarness({ harness: "future" })).toBe("future"); expect(() => getHarness("future")).toThrow(/not supported/);
  expect(parseFlowConfig({ id: "default", initial_step: "work", roles: { worker: {} }, steps: { work: { role: "worker" } } }).roles?.worker.backend).toBe("pi-rpc");
  expect(() => parseFlowConfig({ id: "conflict", initial_step: "work", roles: { worker: { harness: "pi", backend: "codex-cli" } }, steps: { work: { role: "worker" } } })).toThrow(/conflict/);
});

it("retains the harness across catalog create/duplicate/update and keeps unknown selections", () => {
  const { root, definition } = fixture(), catalog = new AgentDefinitionCatalog(join(root, "catalog.json"));
  const { definition_id, created_at, updated_at, ...patch } = definition;
  const created = catalog.configure({ operation: "create", expected_revision: catalog.list().revision, patch });
  expect(created.definition.harness).toBe("pi");
  const duplicated = catalog.configure({ operation: "duplicate", expected_revision: created.revision, source_id: created.definition.definition_id, patch: { name: "Codex copy", harness: "codex" } });
  expect(duplicated.definition.harness).toBe("codex");
  const updated = catalog.configure({ operation: "update", expected_revision: duplicated.revision, definition_id: created.definition.definition_id, patch: { harness: "future-harness" } });
  expect(catalog.get({ definitionId: updated.definition.definition_id }).definition.harness).toBe("future-harness");
});

it("uses Pi's effort catalog even when a Codex alias has no catalog entry", () => {
  const { root, definition, inventory } = fixture();
  expect(compileAgentConfiguration(definition, "catalog", inventory, root)).toMatchObject({ harness: "pi", model: "yoda", reasoning_effort: "off", tool_host: { model: "host-model" } });
  expect(() => compileAgentConfiguration({ ...definition, reasoning_effort: "max" }, "catalog", inventory, root)).toThrow(/not supported/);
});

it("freezes inherited/own/project instructions and the entire selected skill tree", () => {
  const { root, skill, definition, inventory } = fixture();
  const snapshot = compileAgentConfiguration(definition, "catalog", inventory, root);
  expect(snapshot.developer_instructions).toContain("Inherited instructions sentinel."); expect(snapshot.developer_instructions).toContain("Own instructions sentinel."); expect(snapshot.developer_instructions).toContain("Project instructions sentinel.");
  writeFileSync(join(skill, "references", "marker.md"), "marker-after");
  expect(() => refreshCompiledAgentConfiguration(snapshot, inventory)).toThrow(/skill changed/);
  const outside = join(root, "outside.md"); writeFileSync(outside, "outside"); symlinkSync(outside, join(skill, "references", "outside.md"));
  expect(() => skillTreeHash(join(skill, "SKILL.md"))).toThrow(/outside its portable/);
});

it("validates historical execution hashes without adding a harness before hashing", () => {
  const { root, definition, inventory } = fixture();
  const snapshot = compileAgentConfiguration({ ...definition, harness: "codex", reasoning_effort: "high" }, "catalog", inventory, root);
  delete snapshot.harness;
  const saved = { ...snapshot, execution_agent_id: "historical-worker" }, hash = compiledSnapshotHash(saved), path = join(root, "historical.json");
  writeFileSync(path, JSON.stringify(saved));
  const loaded = readConfiguredAgentExecutionSnapshot(path, hash, "historical-worker");
  expect(executionHarness(loaded)).toBe("codex"); expect(compiledSnapshotHash(loaded)).toBe(hash); expect(loaded).not.toHaveProperty("harness");
  expect(refreshCompiledAgentConfiguration(loaded, inventory).model).toBe("yoda");
  expect(readFileSync(path, "utf8")).not.toContain('"harness"');
});

it("uses the renamed plugin for new work while keeping existing snapshots on their original transport", () => {
  const { root, definition, inventory } = fixture();
  const oldSkill = join(root, "agent-control", "skills", "control", "SKILL.md");
  const newSkill = join(root, "machiya", "skills", "control", "SKILL.md");
  for (const path of [oldSkill, newSkill]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "# Control instructions"); }
  inventory.plugins[0]!.bundled_skills = [{ path: oldSkill, name: "Control" }];
  const saved = { ...definition, harness: "codex", reasoning_effort: "high",
    plugins: [{ id: REQUIRED_AGENT_CONTROL_PLUGIN, enabled: true, skills: [{ path: oldSkill, enabled: true }] }] };
  const snapshot = compileAgentConfiguration(saved, "catalog", inventory, root);
  const old = { ...inventory.plugins[0]!, required: false, enabled_by_default: false };
  const canonical = { ...old, id: MACHIYA_PLUGIN_ID, name: "Machiya", required: true, enabled_by_default: true,
    bundled_skills: [{ path: newSkill, name: "Control" }] };
  const upgraded = { ...inventory, plugins: [old, canonical] };
  const next = compileAgentConfiguration(saved, "catalog", upgraded, root);
  expect(next.plugins.filter(plugin => plugin.enabled)).toEqual([expect.objectContaining({ id: MACHIYA_PLUGIN_ID,
    bundled_skills: [expect.objectContaining({ path: newSkill, enabled: true })] })]);
  expect(next.mcp_servers.find(server => server.name === REQUIRED_AGENT_CONTROL_MCP)).toMatchObject({ plugin_id: MACHIYA_PLUGIN_ID, enabled: true });
  const resumed = refreshCompiledAgentConfiguration(snapshot, upgraded);
  expect(resumed.plugins.filter(plugin => plugin.enabled)).toEqual([expect.objectContaining({ id: REQUIRED_AGENT_CONTROL_PLUGIN,
    bundled_skills: [expect.objectContaining({ path: oldSkill, enabled: true })] })]);
  expect(resumed.mcp_servers.find(server => server.name === REQUIRED_AGENT_CONTROL_MCP)).toMatchObject({ plugin_id: REQUIRED_AGENT_CONTROL_PLUGIN, enabled: true });
});

it("routes saved flow agents by harness without converting an explicit backend", () => {
  const { definition } = fixture();
  const config = parseFlowConfig({ id: "saved", initial_step: "work", roles: { worker: { agent_ref: "portable" } }, steps: { work: { role: "worker" } } });
  const catalog = { resolve: () => ({ definition, revision: "catalog" }) };
  expect(resolveFlowAgentDefinitions(config, catalog).roles?.worker.backend).toBe("pi-rpc");
  expect(resolveFlowAgentDefinitions({ ...config, roles: { worker: { agent_ref: "portable", harness: "codex" } } }, catalog).roles?.worker.backend).toBe("codex-cli");
  expect(() => resolveFlowAgentDefinitions({ ...config, roles: { worker: { agent_ref: "portable", backend: "codex-thread" } } }, catalog)).toThrow(/conflicts/);
});

it("preserves nested selection order and ignores incompatible disabled children", () => {
  const { root, definition, inventory } = fixture();
  const plugin = { id: "portable@fixture", name: "Portable plugin", required: false, available: true, enabled_by_default: true,
    bundled_skills: [], bundled_mcp_servers: [{ name: "first" }, { name: "second" }, { name: "codex_app" }], bundled_apps: [{ id: "one", name: "One" }, { id: "two", name: "Two" }] };
  inventory.plugins.push(plugin);
  const selected = { ...definition, plugins: [{ id: plugin.id, enabled: true, mcp_servers: [{ name: "second", enabled: true }, { name: "first", enabled: false }, { name: "codex_app", enabled: false }], apps: [{ id: "two", enabled: true }, { id: "one", enabled: false }] }] };
  const snapshot = compileAgentConfiguration(selected, "catalog", inventory, root);
  expect(snapshot.mcp_servers.filter(server => server.plugin_id === plugin.id).map(server => [server.name, server.enabled])).toEqual([["second", true], ["first", false], ["codex_app", false]]);
  expect(snapshot.apps.map(app => [app.id, app.enabled])).toEqual([["two", true], ["one", false]]);
  selected.plugins[0]!.mcp_servers![2]!.enabled = true;
  expect(() => compileAgentConfiguration(selected, "catalog", inventory, root)).toThrow(/desktop/);
});
