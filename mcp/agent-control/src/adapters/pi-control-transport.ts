import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { REQUIRED_AGENT_CONTROL_MCP, isMachiyaPlugin } from "../core/agent-definitions.js";
import type { CompiledAgentConfiguration } from "../core/agent-definition-inventory.js";
import { ControllerError } from "../core/errors.js";
import { canonicalJson, containsPath } from "../core/portable-resources.js";
import { readServiceConfig } from "../service-config.js";
import type { CodexAppServerClient } from "./codex-thread-adapter.js";

type Json = Record<string, any>;
const object = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const array = (value: unknown): Json[] => Array.isArray(value) ? value.map(object) : [];
const fail = (message: string) => new ControllerError(message, "capability_unavailable", { capability_kind: "mcp_server", capability_id: REQUIRED_AGENT_CONTROL_MCP });
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

interface ControlTransportBinding { configuration: Json; hash: string; plugin_id?: string; verify(): void; }

/** Authenticate the local transport from host configuration/package provenance,
 * never from an MCP server's self-reported name, tool list or plugin claim. */
export async function resolvePiControlTransport(client: CodexAppServerClient, configured: CompiledAgentConfiguration, server: Json, effective: Json): Promise<ControlTransportBinding> {
  if (server.name !== REQUIRED_AGENT_CONTROL_MCP) throw fail("Agent Control aliases cannot establish a trusted worker authority transport.");
  const port = readServiceConfig().port, root = object(object(effective.mcp_servers)[server.name]);
  if (typeof root.url === "string" || typeof root.command === "string") {
    assertLocalService(root, port);
    return { configuration: root, hash: hash(canonicalJson(root)), verify: () => assertLocalService(root, readServiceConfig().port) };
  }
  const pluginId = server.pluginId;
  if (!isMachiyaPlugin(pluginId) ||
      !configured.plugins.some(plugin => plugin.id === pluginId && plugin.enabled) ||
      !configured.mcp_servers.some(entry => entry.name === server.name && entry.plugin_id === pluginId && entry.enabled) ||
      object(object(effective.plugins)[pluginId]).enabled !== true) throw fail("Pi could not verify the selected Agent Control plugin transport owner.");
  let row: Json | undefined, marketplace: Json | undefined, cursor: string | undefined;
  do {
    const response = object(await client.request("plugin/list", { cwds: [configured.repo_dir], forceRefetch: false, ...(cursor ? { cursor } : {}) }));
    for (const candidate of array(response.marketplaces)) {
      const selected = array(candidate.plugins).find(plugin => plugin.id === pluginId);
      if (selected) { if (row) throw fail("The selected Agent Control plugin provenance is ambiguous."); row = selected; marketplace = candidate; }
    }
    cursor = typeof response.nextCursor === "string" ? response.nextCursor : undefined;
  } while (cursor);
  if (!row || !marketplace || row.installed !== true || row.availability === "DISABLED_BY_ADMIN" || row.availability === "UNAVAILABLE") throw fail("The selected Agent Control plugin is not an installed, available host package.");
  const detail = object(object(await client.request("plugin/read", {
    pluginName: typeof marketplace.path !== "string" && typeof row.remotePluginId === "string" ? row.remotePluginId : row.name,
    ...(typeof marketplace.path === "string" ? { marketplacePath: marketplace.path } : { remoteMarketplaceName: marketplace.name })
  })).plugin);
  const summary = object(detail.summary);
  if (summary.id !== pluginId || summary.name !== row.name || !Array.isArray(detail.mcpServers) || !detail.mcpServers.includes(server.name)) throw fail("The host did not attest the selected plugin's Agent Control server declaration.");
  const version = summary.localVersion ?? row.localVersion ?? summary.version ?? row.version;
  const pluginName = String(row.name), marketplaceName = pluginId.slice(pluginId.lastIndexOf("@") + 1);
  const safe = (part: unknown): part is string => typeof part === "string" && /^[A-Za-z0-9._-]+$/.test(part) && ![".", ".."].includes(part);
  if (!safe(version) || !safe(pluginName) || !safe(marketplaceName)) throw fail("The host did not identify an exact installed Agent Control plugin version.");
  try {
    // Require the exact host-reported cache version, rather than picking an
    // arbitrary cached/source checkout with the same plugin name.
    const parent = realpathSync(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "plugins", "cache", marketplaceName, pluginName));
    const packageRoot = realpathSync(join(parent, version));
    if (!containsPath(parent, packageRoot) || packageRoot === parent) throw fail("The installed plugin root escaped its host cache namespace.");
    const manifestPath = realpathSync(join(packageRoot, ".codex-plugin", "plugin.json"));
    const manifestBytes = readFileSync(manifestPath), manifest = object(JSON.parse(manifestBytes.toString("utf8")));
    if (!containsPath(packageRoot, manifestPath) || manifest.name !== pluginName || manifest.version !== version) throw fail("The installed Agent Control plugin manifest does not match the host package identity.");
    if (typeof manifest.mcpServers !== "string") throw fail("The installed Agent Control plugin has no verifiable MCP configuration path.");
    const mcpPath = realpathSync(resolve(packageRoot, manifest.mcpServers));
    if (!containsPath(packageRoot, mcpPath) || !statSync(mcpPath).isFile()) throw fail("The installed plugin MCP configuration escaped its package.");
    const mcpBytes = readFileSync(mcpPath), transport = object(object(object(JSON.parse(mcpBytes.toString("utf8"))).mcpServers)[server.name]);
    const configuration = { ...transport, ...root };
    assertLocalService(configuration, port);
    const manifestHash = hash(manifestBytes), mcpHash = hash(mcpBytes);
    const verify = () => {
      if (realpathSync(join(parent, version)) !== packageRoot || realpathSync(join(packageRoot, ".codex-plugin", "plugin.json")) !== manifestPath ||
          realpathSync(resolve(packageRoot, manifest.mcpServers)) !== mcpPath || hash(readFileSync(manifestPath)) !== manifestHash || hash(readFileSync(mcpPath)) !== mcpHash) throw fail("The verified Agent Control plugin transport changed before forwarding a worker call.");
      assertLocalService(configuration, readServiceConfig().port);
    };
    verify();
    return { configuration, plugin_id: pluginId, hash: hash(canonicalJson({ plugin_id: pluginId, version, package_root: packageRoot, manifest_hash: manifestHash, mcp_hash: mcpHash, configuration })), verify };
  } catch (error) {
    if (error instanceof ControllerError) throw error;
    throw fail("The exact installed Agent Control plugin transport could not be verified.");
  }
}

function assertLocalService(configuration: Json, port: number): void {
  let url: URL;
  try { url = new URL(String(configuration.url)); } catch { throw fail("Pi requires the trusted shared HTTP Agent Control service transport."); }
  if (configuration.command !== undefined || (configuration.type !== undefined && !["http", "streamable-http"].includes(configuration.type)) ||
      url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.port !== String(port) || url.pathname !== "/mcp" || url.username || url.password || url.search || url.hash) throw fail("The selected Agent Control transport does not match the local service authority.");
}
