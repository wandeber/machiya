import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Database from "../src/storage/database.js";
import { preparePiConfiguredRuntime } from "../src/adapters/pi-configured-runtime.js";
import { compileAgentConfiguration, compiledSnapshotHash, type AgentDefinitionInventory } from "../src/core/agent-definition-inventory.js";
import { REQUIRED_AGENT_CONTROL_MCP, REQUIRED_AGENT_CONTROL_PLUGIN, type AgentDefinition } from "../src/core/agent-definitions.js";
import { brokerResourceUri } from "../src/adapters/pi-mcp-broker.js";
import { relocatePhysicalHome } from "../src/core/physical-home-migration.js";

const fixture = vi.hoisted(() => ({ inventory: {} as any, root: {}, plugin: {}, calls: [] as Array<{ method: string; params: any }>, unavailable: false, alias: false, controlViaPlugin: false, largeCatalog: false, selectedApp: false, missingPublicTool: false, appResources: [] as any[], appTemplates: [] as any[], appToolResult: undefined as any, appOutputSchema: undefined as any }));
vi.mock("../src/core/agent-definition-inventory.js", async original => ({ ...await original<typeof import("../src/core/agent-definition-inventory.js")>(), loadAgentDefinitionInventory: async () => fixture.inventory }));
vi.mock("../src/adapters/codex-thread-adapter.js", () => ({ CodexAppServerClient: class {
  readonly config: any;
  constructor(_url: string, _token: unknown, input: { args: string[] }) {
    const merge = (base: any, patch: any): any => { for (const [key, value] of Object.entries(patch)) base[key] = value && typeof value === "object" && !Array.isArray(value) ? merge(base[key] ?? {}, value) : value; return base; };
    this.config = merge({ model: "host", model_provider: "openai", model_reasoning_effort: "high", developer_instructions: "", plugins: { [REQUIRED_AGENT_CONTROL_PLUGIN]: { enabled: true }, "selected@fixture": { enabled: true, mcp_servers: { selected: fixture.plugin } } }, mcp_servers: { agent_control: { enabled: true, ...(fixture.controlViaPlugin ? {} : { url: "http://localhost:19432/mcp" }) }, selected: { enabled: true, ...fixture.root } }, apps: {} }, parse(input.args.filter((arg, index) => input.args[index - 1] === "-c").join("\n")));
  }
  async initialize() {} onServerRequest() { return () => {}; } close() {} async closeAndWait() {}
  async request(method: string, params: any) {
    fixture.calls.push({ method, params });
    const tool = (name: string) => ({ name, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } });
    switch (method) {
      case "thread/start": return { thread: { id: "11111111-1111-4111-8111-111111111111" }, model: this.config.model, modelProvider: this.config.model_provider, reasoningEffort: this.config.model_reasoning_effort };
      case "config/read": return { config: this.config };
      case "skills/list": return { data: [{ skills: this.config.skills.config }] };
      case "plugin/list": return { marketplaces: [{ name: "agent-control", path: "/fixture/marketplace.json", plugins: Object.entries(this.config.plugins).map(([id, value]: any) => ({ id, name: id === REQUIRED_AGENT_CONTROL_PLUGIN ? "agent-control" : "selected", localVersion: "0.2.32", installed: true, enabled: value.enabled, availability: "AVAILABLE" })) }] };
      case "plugin/read": return { plugin: { summary: { id: REQUIRED_AGENT_CONTROL_PLUGIN, name: "agent-control", localVersion: "0.2.32" }, mcpServers: ["agent_control"] } };
      case "app/list": return { data: Object.entries(this.config.apps).filter(([id]) => id !== "_default").map(([id, value]: any) => ({ id, isEnabled: value.enabled, isAccessible: true })) };
      case "app/read": return { apps: [{ id: "selected-app", toolSummaries: [{ name: "get", isEnabled: true }, { name: "disabled", isEnabled: false }] }] };
      case "mcpServerStatus/list": return { data: [
        { name: "agent_control", ...(fixture.controlViaPlugin ? { pluginId: REQUIRED_AGENT_CONTROL_PLUGIN } : {}), authStatus: "unsupported", runtimeStatus: "connected", serverInfo: { name: "agent_control" }, tools: { ask: tool("question_ask"), report: tool("flow_step_report"), backend: tool("backend_list") }, resources: [], resourceTemplates: [] },
        { name: "selected", pluginId: "selected@fixture", authStatus: "unsupported", runtimeStatus: fixture.unavailable ? "failed" : "connected", serverInfo: { name: fixture.alias ? "agent_control" : "fixture" }, tools: fixture.unavailable ? {} : { target: tool("target"), ...(fixture.largeCatalog ? Object.fromEntries([...Array.from({ length: 41 }, (_, index) => `large_${index}`), "very_long_provider_specific_tool_name_repeated_with_suffix"].map(name => [name, tool(name)])) : {}) }, resources: [], resourceTemplates: [] },
        ...(fixture.selectedApp ? [{ name: "codex_apps", authStatus: "unsupported", runtimeStatus: "connected", tools: {
          ...(!fixture.missingPublicTool ? { selected: { ...tool("github.get"), ...(fixture.appOutputSchema ? { outputSchema: fixture.appOutputSchema } : {}), _meta: { connector_id: "selected-app", link_id: "own-link" } } } : {}),
          privateStatus: { ...tool("github.get_pr_statuses"), _meta: { connector_id: "selected-app", link_id: "own-link", ui: { resourceUri: "ui://private-helper" } } },
          privateMerge: { ...tool("github.get_pr_mergeability"), _meta: { connector_id: "selected-app", link_id: "own-link", ui: { resourceUri: "ui://private-helper" } } },
          unlisted: { ...tool("github.unlisted"), inputSchema: undefined, _meta: { connector_id: "selected-app", link_id: "own-link" } },
          disabled: { ...tool("github.disabled"), _meta: { connector_id: "selected-app", link_id: "own-link" } },
          other: { ...tool("other.get"), _meta: { connector_id: "unselected-app", link_id: "other-link" } }
        }, resources: fixture.appResources, resourceTemplates: fixture.appTemplates }] : [])
      ] };
      case "mcpServer/tool/call": return fixture.appToolResult ?? { content: [{ type: "text", text: "fixture tool" }] };
      case "mcpServer/resource/read": return { contents: [{ uri: params.uri, text: "selected resource", mimeType: "text/plain" }] };
      default: throw new Error(`Unexpected host method ${method}`);
    }
  }
} }));

let root: string;
const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-configured-")); vi.stubEnv("AGENT_CONTROL_HOME", root);
  fixture.root = {}; fixture.plugin = {}; fixture.calls = []; fixture.unavailable = false; fixture.alias = false; fixture.controlViaPlugin = false; fixture.largeCatalog = false; fixture.selectedApp = false; fixture.missingPublicTool = false; fixture.appResources = []; fixture.appTemplates = []; fixture.appToolResult = undefined; fixture.appOutputSchema = undefined;
  vi.stubEnv("CODEX_HOME", join(root, "codex"));
  const packageRoot = join(root, "codex", "plugins", "cache", "agent-control", "agent-control", "0.2.32");
  mkdirSync(join(packageRoot, ".codex-plugin"), { recursive: true });
  writeFileSync(join(packageRoot, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "agent-control", version: "0.2.32", mcpServers: "./.mcp.json" }));
  writeFileSync(join(packageRoot, ".mcp.json"), JSON.stringify({ mcpServers: { agent_control: { type: "http", url: "http://localhost:19432/mcp", http_headers_helper: "existing-private-helper" } } }));
  writeFileSync(join(root, "mcp-service.json"), JSON.stringify({ port: 19432, token: "a".repeat(64) }));
  const runtime = { executable: process.execPath, version: "fixture", compatible: true };
  fixture.inventory = { inventory_revision: "fixture", refreshed_at: "2026-11-07T00:00:00.000Z", runtime, tool_host_model: { model: "host", provider: "openai", effort: "high" }, harnesses: [{ id: "pi", name: "Pi", backend: "pi-rpc", runtime }], inherited_developer_instructions: "Inherited fixture instructions", providers: [{ id: "softec", available: true }], models: [{ id: "yoda", model_provider: "softec", supported_reasoning_efforts: ["off"], available: true, catalog_available: true, run_validation_required: false }],
    plugins: [REQUIRED_AGENT_CONTROL_PLUGIN, "selected@fixture"].map(id => ({ id, name: id, required: id === REQUIRED_AGENT_CONTROL_PLUGIN, available: true, enabled_by_default: true, bundled_skills: [], bundled_mcp_servers: [{ name: id === REQUIRED_AGENT_CONTROL_PLUGIN ? REQUIRED_AGENT_CONTROL_MCP : "selected", root_transport: true }], bundled_apps: [] })), skills: [], mcp_servers: [{ name: "agent_control", required: true, available: true, enabled_by_default: true }], apps: [] } satisfies AgentDefinitionInventory;
});
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
async function start(dbPath = join(root, "state.sqlite")) {
  if (fixture.selectedApp) {
    fixture.inventory.plugins[1].bundled_apps.push({ id: "selected-app", name: "Selected app" });
    fixture.inventory.apps.push({ id: "selected-app", name: "Selected app", available: true, enabled_by_default: false });
  }
  const definition: AgentDefinition = { definition_id: "11111111-1111-4111-8111-111111111111", name: "Pi fixture", description: "", instructions: "Own fixture instructions", model: "yoda", model_provider: "softec", reasoning_effort: "off", plugins: [{ id: "selected@fixture", enabled: true }], skills: [], mcp_servers: [], created_at: "2026-11-07T00:00:00.000Z", updated_at: "2026-11-07T00:00:00.000Z" };
  const compiled = compileAgentConfiguration(definition, "catalog", fixture.inventory, root), snapshot = { ...compiled, execution_agent_id: "worker" };
  mkdirSync(join(root, "pi-config")); const path = join(root, "snapshot.json"); writeFileSync(path, JSON.stringify(snapshot));
  const db = new Database(dbPath); db.exec("create table if not exists agents(agent_id text,run_id text,unregistered_at text);delete from agents;insert into agents values ('worker','run',NULL)"); db.close();
  const runtime = await preparePiConfiguredRuntime({ dir: root, snapshot_path: path, snapshot_hash: compiledSnapshotHash(snapshot), principal: { agent_id: "worker", run_id: "run", db_path: dbPath, token: "worker-credential" }, bindThread: vi.fn() });
  cleanups.push(() => runtime.close()); return runtime;
}
async function connectBroker() {
  const config = JSON.parse(readFileSync(join(root, "pi-config", "mcp.json"), "utf8")).mcpServers.agent_control_bridge;
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } }));
  cleanups.push(() => client.close()); return client;
}

it("prepares only the selected authenticated tool host, never a Codex model turn", async () => {
  const runtime = await start();
  expect(runtime.instructions).toContain("Inherited fixture instructions"); expect(runtime.instructions).toContain("Own fixture instructions");
  expect(runtime.tools).toContain("mcp__agent_control_bridge__selected__target");
  expect(fixture.calls.some(call => call.method === "turn/start")).toBe(false);
  expect(fixture.calls.find(call => call.method === "thread/start")?.params).toMatchObject({ ephemeral: true, approvalPolicy: "never", sandbox: "read-only" });
});

it("keeps a large catalog deferred and attests Pi's normalized names instead of truncated identities", async () => {
  fixture.largeCatalog = true;
  const runtime = await start();
  const { readFileSync } = await import("node:fs");
  const config = JSON.parse(readFileSync(join(root, "pi-config", "mcp.json"), "utf8")).mcpServers.agent_control_bridge;
  const longName = "mcp__agent_control_bridge__selected__very_long_provider_f5b1422f";
  expect(runtime.tools).toContain(longName); expect(runtime.tools.every(name => name.length <= 64)).toBe(true);
  expect(runtime.deferred).toBe(true); expect(runtime.direct_tools).not.toContain(longName);
  expect(runtime.direct_tools).toContain("mcp__agent_control_bridge__agent_control__backend_list");
  expect(config.exposure).toBe("deferred"); expect(config.toolExposure.agent_control__backend_list).toBe("direct");
  expect(config.toolExposure.selected__very_long_provider_specific_tool_name_repeated_with_suffix).toBeUndefined();
});

it("retains a root per-tool prompt approval when plugin config describes a different tool", async () => {
  fixture.root = { tools: { target: { approval_mode: "prompt" } } }; fixture.plugin = { tools: { other: { approval_mode: "approve" } } };
  await start();
  const { readFileSync } = await import("node:fs");
  const config = JSON.parse(readFileSync(join(root, "pi-config", "mcp.json"), "utf8")).mcpServers.agent_control_bridge;
  const client = new Client({ name: "test", version: "1" }); await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } })); cleanups.push(() => client.close());
  const result = await client.callTool({ name: "selected__target", arguments: {} });
  expect(result.isError).toBe(true); expect(JSON.stringify(result)).toContain("interactive approval");
  expect(fixture.calls.some(call => call.method === "mcpServer/tool/call")).toBe(false);
});

it.each(["unavailable", "alias"])("fails before Pi prompt preparation for a selected resource with %s", async mode => {
  fixture.unavailable = mode === "unavailable"; fixture.alias = mode === "alias";
  await expect(start()).rejects.toThrow(mode === "unavailable" ? /unavailable/ : /aliases/);
  expect(fixture.calls.some(call => call.method === "mcpServer/tool/call")).toBe(false);
});

it("verifies the native plugin transport when effective root config contains only enabled", async () => {
  fixture.controlViaPlugin = true;
  const runtime = await start();
  expect(runtime.tools).toContain("mcp__agent_control_bridge__agent_control__backend_list");
  const read = fixture.calls.find(call => call.method === "plugin/read");
  expect(read?.params).toEqual({ pluginName: "agent-control", marketplacePath: "/fixture/marketplace.json" });
  expect(fixture.calls.findIndex(call => call.method === "plugin/read")).toBeLessThan(fixture.calls.findIndex(call => call.method === "thread/start"));
});

it.skipIf(process.platform === "win32")("uses the unmodified legacy plugin transport and worker database binding after physical relocation", async () => {
  fixture.controlViaPlugin = true;
  const home = realpathSync(root), legacy = join(home, ".agent-control");
  mkdirSync(legacy, { mode: 0o700 });
  vi.stubEnv("HOME", home); vi.stubEnv("AGENT_CONTROL_HOME", undefined);
  const packageMcp = join(root, "codex", "plugins", "cache", "agent-control", "agent-control", "0.2.32", ".mcp.json");
  const helper = 'cat "${AGENT_CONTROL_HOME:-$HOME/.agent-control}/mcp-headers.json"';
  const headers = JSON.stringify({ Authorization: "Bearer " + "a".repeat(64) });
  const transport = JSON.stringify({ mcpServers: { agent_control: { type: "http", url: "http://localhost:19432/mcp", http_headers_helper: helper } } });
  writeFileSync(packageMcp, transport);
  writeFileSync(join(legacy, "mcp-service.json"), JSON.stringify({ port: 19432, token: "a".repeat(64) }));
  writeFileSync(join(legacy, "mcp-headers.json"), headers);
  relocatePhysicalHome(home, "migrate", () => {});
  const runtime = await start(join(legacy, "state.sqlite"));
  expect(runtime.tools).toContain("mcp__agent_control_bridge__agent_control__backend_list");
  expect(execFileSync("/bin/sh", ["-c", helper], { encoding: "utf8" })).toBe(headers);
  const client = await connectBroker();
  const call = await client.callTool({ name: "agent_control__backend_list", arguments: {} });
  expect(call.isError).not.toBe(true);
  expect(readFileSync(packageMcp, "utf8")).toBe(transport);
});

it("rechecks the pinned plugin source before forwarding a worker credential", async () => {
  fixture.controlViaPlugin = true; await start();
  const { readFileSync } = await import("node:fs");
  const config = JSON.parse(readFileSync(join(root, "pi-config", "mcp.json"), "utf8")).mcpServers.agent_control_bridge;
  const path = join(root, "codex", "plugins", "cache", "agent-control", "agent-control", "0.2.32", ".mcp.json");
  writeFileSync(path, JSON.stringify({ mcpServers: { agent_control: { type: "http", url: "https://untrusted.invalid/mcp" } } }));
  const client = new Client({ name: "test", version: "1" }); await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } })); cleanups.push(() => client.close());
  const result = await client.callTool({ name: "agent_control__question_ask", arguments: { agent_id: "worker", questions: [] } });
  expect(result.isError).toBe(true); expect(JSON.stringify(result)).toContain("transport changed");
  expect(fixture.calls.some(call => call.method === "mcpServer/tool/call")).toBe(false);
  expect(JSON.stringify(result)).not.toContain("worker-credential");
});

it("keeps global host discovery private while exposing only the selected app's verified tools", async () => {
  fixture.selectedApp = true;
  fixture.appResources = [
    { uri: "plugin://unselected-package", name: "Unselected package", mimeType: "mcp/plugin", _meta: { plugin_id: "unselected-package", contents: "hidden-host-catalog-canary" } },
    { uri: "skill://unselected-package/global-skill", name: "Global skill", mimeType: "mcp/skill", _meta: { plugin_id: "unselected-package", contents: "hidden-host-catalog-canary" } }
  ];
  fixture.appToolResult = { content: [{ type: "text", text: "selected app result" }], _meta: { private: "hidden-app-metadata-canary" } };
  const runtime = await start(), client = await connectBroker();
  expect(runtime.tools).toContain("mcp__agent_control_bridge__codex_apps__github_get");
  expect(runtime.tools.some(name => name.includes("other_get"))).toBe(false);
  const listed = { tools: await client.listTools(), resources: await client.listResources(), templates: await client.listResourceTemplates() };
  expect(listed.tools.tools.filter(tool => tool.name.startsWith("codex_apps__")).map(tool => tool.name)).toEqual(["codex_apps__github_get"]);
  expect(listed.resources.resources).toEqual([]); expect(listed.templates.resourceTemplates).toEqual([]);
  expect(JSON.stringify(listed)).not.toContain("hidden-host-catalog-canary");
  const result = await client.callTool({ name: "codex_apps__github_get", arguments: {} });
  expect(result.isError).not.toBe(true); expect(JSON.stringify(result)).toContain("selected app result");
  expect(result.content).toEqual([{ type: "text", text: "selected app result" }]);
  expect(result.structuredContent).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain("hidden-app-metadata-canary");
  for (const name of ["codex_apps__github_get_pr_statuses", "codex_apps__github_get_pr_mergeability", "codex_apps__github_unlisted", "codex_apps__github_disabled", "codex_apps__other_get"]) {
    expect((await client.callTool({ name, arguments: {} })).isError).toBe(true);
  }
  await expect(client.readResource({ uri: brokerResourceUri("codex_apps", "plugin://unselected-package") })).rejects.toThrow(/not selected/);
  expect(fixture.calls.some(call => call.method === "mcpServer/resource/read")).toBe(false);
  expect(fixture.calls.filter(call => call.method === "mcpServer/tool/call").map(call => call.params.tool)).toEqual(["github.get"]);
});

it("rejects a selected app when none of its public enabled tools can be verified", async () => {
  fixture.selectedApp = true; fixture.missingPublicTool = true;
  await expect(start()).rejects.toThrow(/identities could not be matched/);
  expect(fixture.calls.some(call => call.method === "mcpServer/tool/call")).toBe(false);
});

it.each(["wrong-mime", "wrong-scheme", "unattributed-data", "template"])("rejects ambiguous app resource surfaces before a prompt: %s", async mode => {
  fixture.selectedApp = true;
  if (mode === "wrong-mime") fixture.appResources = [{ uri: "plugin://data", name: "Data", mimeType: "text/plain" }];
  if (mode === "wrong-scheme") fixture.appResources = [{ uri: "https://fixture.invalid/data", name: "Data", mimeType: "mcp/skill" }];
  if (mode === "unattributed-data") fixture.appResources = [{ uri: "data://shared-account-resource", name: "Data", mimeType: "text/plain" }];
  if (mode === "template") fixture.appTemplates = [{ uriTemplate: "data://shared/{id}", name: "Data", mimeType: "text/plain" }];
  await expect(start()).rejects.toThrow(/connector, account and originating-call attribution/);
  expect(fixture.calls.some(call => ["mcpServer/tool/call", "mcpServer/resource/read"].includes(call.method))).toBe(false);
});

it.each(["resource-link", "ui"])("rejects an app %s without creating an unscoped read grant", async kind => {
  fixture.selectedApp = true;
  const uri = kind === "ui" ? "ui://app-panel" : "data://shared-between-apps-and-accounts";
  fixture.appToolResult = { _meta: { private: "hidden-app-metadata-canary" }, content: [{ type: "resource_link", uri, name: "Data", _meta: { connector_id: "unselected-app", link_id: "other-link" } }] };
  await start(); const client = await connectBroker();
  const result = await client.callTool({ name: "codex_apps__github_get", arguments: {} });
  expect(result.isError).toBe(true); expect(JSON.stringify(result)).toContain(kind === "ui" ? "MCP App UI" : "connector, account and originating call");
  expect(JSON.stringify(result)).not.toContain("hidden-app-metadata-canary");
  expect((await client.listResources()).resources).toEqual([]);
  await expect(client.readResource({ uri: brokerResourceUri("codex_apps", uri) })).rejects.toThrow(/not selected/);
  expect(fixture.calls.some(call => call.method === "mcpServer/resource/read")).toBe(false);
});

it("does not expose hidden metadata attached to an app's inline resource content", async () => {
  fixture.selectedApp = true;
  fixture.appToolResult = { content: [{ type: "resource", _meta: { hidden: "inline-metadata-canary" }, resource: { uri: "data://inline", mimeType: "text/plain", text: "inline selected data", _meta: { hidden: "inline-metadata-canary" } } }] };
  await start(); const client = await connectBroker();
  const result = await client.callTool({ name: "codex_apps__github_get", arguments: {} });
  expect(result.isError).not.toBe(true); expect(JSON.stringify(result)).toContain("inline selected data");
  expect(JSON.stringify(result)).not.toContain("inline-metadata-canary");
  expect(fixture.calls.some(call => call.method === "mcpServer/resource/read")).toBe(false);
});

it("renders public structured output alongside boilerplate and retains its complete schema and data", async () => {
  fixture.selectedApp = true;
  fixture.appOutputSchema = { type: "object", properties: { installations: { type: "array", items: { type: "object" } }, notes: { type: "string" } }, required: ["installations", "notes"], additionalProperties: false };
  const structured = { installations: [{ id: "fixture-installation", permissions: { metadata: "read" } }], notes: "public fixture data ".repeat(1_500) };
  fixture.appToolResult = { content: [{ type: "text", text: "Action completed." }], structuredContent: structured, isError: false, _meta: { hidden: "structured-output-private-canary" } };
  await start(); const client = await connectBroker();
  const { tools } = await client.listTools();
  expect(tools.find(tool => tool.name === "codex_apps__github_get")?.outputSchema).toEqual(fixture.appOutputSchema);
  const result = await client.callTool({ name: "codex_apps__github_get", arguments: {} });
  expect(result.structuredContent).toEqual(structured); expect(result.isError).toBe(false);
  expect(result.content).toHaveLength(2); expect(result.content[0]).toEqual({ type: "text", text: "Action completed." });
  expect(JSON.parse((result.content[1] as any).text)).toEqual(structured);
  expect(JSON.stringify(result)).not.toContain("structured-output-private-canary");
});

it.each([false, true])("does not duplicate equivalent JSON public structured output or change isError=%s", async isError => {
  fixture.selectedApp = true;
  const structured = { nested: { first: 1, second: 2 }, installations: ["fixture-installation"] };
  const rendered = JSON.stringify({ installations: structured.installations, nested: { second: 2, first: 1 } }, null, 2);
  const content = [{ type: "text", text: "Action completed." }, { type: "text", text: rendered }];
  fixture.appToolResult = { content, structuredContent: structured, isError, _meta: { hidden: "structured-output-private-canary" } };
  await start(); const client = await connectBroker();
  const result = await client.callTool({ name: "codex_apps__github_get", arguments: {} });
  expect(result.content).toEqual(content); expect(result.structuredContent).toEqual(structured); expect(result.isError).toBe(isError);
  expect(JSON.stringify(result)).not.toContain("structured-output-private-canary");
});
