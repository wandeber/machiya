import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { compiledSnapshotHash, loadAgentDefinitionInventory, refreshCompiledAgentConfiguration } from "../core/agent-definition-inventory.js";
import { readConfiguredAgentExecutionSnapshot, verifyConfiguredAgentThread } from "../core/configured-agent-runtime.js";
import { REQUIRED_AGENT_CONTROL_MCP } from "../core/agent-definitions.js";
import { executionHarness } from "../core/harnesses.js";
import { canonicalJson } from "../core/portable-resources.js";
import { resolvePiControlTransport } from "./pi-control-transport.js";
import { PI_BRIDGE_SERVER, piMcpToolName } from "./pi-tool-selection.js";
import { ControllerError } from "../core/errors.js";
import { CodexAppServerClient } from "./codex-thread-adapter.js";
import { brokerResourceUri, brokerToolFingerprint, brokerToolName, controlTools, startPiMcpBroker } from "./pi-mcp-broker.js";
const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const array = (value) => Array.isArray(value) ? value.map(object) : [];
const fail = (kind, id, reason) => new ControllerError(reason, "capability_unavailable", { capability_kind: kind, capability_id: id });
/** A separate host owns authenticated MCP transports, never a model turn. */
export async function preparePiConfiguredRuntime(input) {
    input.signal?.throwIfAborted();
    const snapshot = readConfiguredAgentExecutionSnapshot(input.snapshot_path, input.snapshot_hash, input.principal.agent_id);
    if (executionHarness(snapshot) !== "pi" || !snapshot.tool_host)
        throw fail("harness", executionHarness(snapshot), "The execution snapshot does not belong to Pi.");
    const inventory = await loadAgentDefinitionInventory(snapshot.repo_dir, true, snapshot.tool_host.executable, { signal: input.signal });
    const configured = refreshCompiledAgentConfiguration(snapshot, inventory);
    const host = snapshot.tool_host;
    const client = new CodexAppServerClient("stdio://", undefined, { executable: host.executable,
        args: ["app-server", "--listen", "stdio://", ...configured.app_server_overrides.flatMap(value => ["-c", value])], cwd: snapshot.repo_dir, detached: true });
    let bridge;
    let threadId;
    const timeout = setTimeout(() => client.close(true), 90_000);
    const cancel = () => client.close(true);
    input.signal?.addEventListener("abort", cancel, { once: true });
    client.onServerRequest(request => {
        // No native desktop/UI or approval interaction can be accepted on behalf
        // of the user. Raw tool approvals are checked separately in the broker.
        client.respond(request.id, request.method === "mcpServer/elicitation/request"
            ? { action: "cancel", content: null, _meta: null } : { decision: "decline" });
    });
    try {
        input.signal?.throwIfAborted();
        await client.initialize();
        // Read and pin package transport provenance before thread/start can launch
        // any MCP process; re-read hashes after startup and before authority use.
        const beforeConfig = object(object(await client.request("config/read", { cwd: snapshot.repo_dir, includeLayers: true })).config);
        const controlSelection = configured.mcp_servers.find(server => server.name === REQUIRED_AGENT_CONTROL_MCP && server.enabled);
        if (!controlSelection)
            throw fail("mcp_server", REQUIRED_AGENT_CONTROL_MCP, "The required worker control transport was not selected.");
        const controlTransport = await resolvePiControlTransport(client, configured, { name: REQUIRED_AGENT_CONTROL_MCP, pluginId: controlSelection.plugin_id }, beforeConfig);
        const response = object(await client.request("thread/start", { cwd: snapshot.repo_dir, ephemeral: true,
            approvalPolicy: "never", sandbox: "read-only", developerInstructions: configured.developer_instructions }));
        threadId = object(response.thread).id;
        if (!threadId)
            throw fail("tool_host", "codex", "The tool host did not return its own conversation identity.");
        input.bindThread(threadId);
        const projected = { ...configured, harness: "codex", executable: host.executable, executable_version: host.version,
            model: host.model, model_provider: host.provider, reasoning_effort: host.effort };
        const readiness = await verifyConfiguredAgentThread(client, projected, inventory, response, threadId, snapshot.repo_dir, { resources: true });
        if (readiness.length)
            throw fail(readiness[0].kind, readiness[0].id, `Selected resource '${readiness[0].id}' is ${readiness[0].status}; no Pi prompt was sent.`);
        const config = object(object(await client.request("config/read", { cwd: snapshot.repo_dir, includeLayers: true })).config);
        const servers = [];
        let cursor;
        do {
            const page = object(await client.request("mcpServerStatus/list", { threadId, detail: "full", ...(cursor ? { cursor } : {}) }));
            servers.push(...array(page.data));
            cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
        } while (cursor);
        const selectedApps = configured.apps.filter(app => app.enabled);
        const appTools = new Map();
        if (selectedApps.length) {
            const response = object(await client.request("app/read", { threadId, appIds: selectedApps.map(app => app.id), includeTools: true }));
            for (const app of array(response.apps))
                appTools.set(app.id, new Map(array(app.toolSummaries).filter(tool => tool.isEnabled !== false).map(tool => [tool.name, tool])));
            for (const app of selectedApps)
                if (!appTools.get(app.id)?.size)
                    throw fail("app", app.id, "The selected app has no verified callable tool catalog.");
        }
        const selectedServers = new Set(configured.mcp_servers.filter(server => server.enabled).map(server => server.name));
        const controlTransports = new Map();
        const tools = [], resources = [], templates = [];
        for (const server of servers) {
            if (!selectedServers.has(server.name) && !(server.name === "codex_apps" && selectedApps.length))
                continue;
            const definitions = Object.values(object(server.tools)).map(object);
            const claimsControl = object(server.serverInfo).name === "agent_control" || ["question_ask", "backend_list", "flow_step_report"].every(name => definitions.some(tool => tool.name === name));
            if (claimsControl && server.name !== REQUIRED_AGENT_CONTROL_MCP)
                throw fail("mcp_server", server.name, "Agent Control aliases cannot establish a trusted worker authority transport.");
            const control = server.name === REQUIRED_AGENT_CONTROL_MCP;
            if (control) {
                if (controlTransport.plugin_id && server.pluginId !== controlTransport.plugin_id)
                    throw fail("mcp_server", server.name, "The loaded Agent Control transport belongs to a different plugin than its pinned host package.");
                controlTransport.verify();
                controlTransports.set(server.name, controlTransport);
            }
            if (server.name === "codex_apps") {
                // Codex publishes its global plugin/skill discovery catalog through
                // this aggregate transport, including packages this worker excluded.
                // Portable instructions and skills already come from the pinned local
                // selection; this host catalog is never an app data resource grant.
                if (array(server.resources).some(definition => !isHostDiscoveryResource(definition)) || array(server.resourceTemplates).length) {
                    throw fail("app", "codex_apps", "App data resources require verified connector, account and originating-call attribution, which the Pi bridge cannot provide.");
                }
            }
            else {
                resources.push(...array(server.resources).map(definition => ({ server: server.name, definition })));
                templates.push(...array(server.resourceTemplates).map(definition => ({ server: server.name, definition })));
            }
            if ((!definitions.length && !array(server.resources).length && !array(server.resourceTemplates).length && !object(server.serverCapabilities).resources) || ["failed", "disabled", "authenticationRequired"].includes(server.runtimeStatus))
                throw fail("mcp_server", server.name, `Selected MCP server '${server.name}' is unavailable; no Pi prompt was sent.`);
            for (const definition of definitions) {
                const originalName = String(definition.name ?? "");
                const toolMeta = object(definition._meta);
                const appId = server.name === "codex_apps" && typeof toolMeta.connector_id === "string" && appTools.has(toolMeta.connector_id) ? toolMeta.connector_id : undefined;
                const appToolName = originalName.slice(originalName.indexOf(".") + 1);
                // The aggregate transport also publishes private UI helpers and tools
                // outside app/read's public enabled catalog. They were not selected:
                // never expose or forward them, even if their connector matches.
                if (server.name === "codex_apps" && (!appId || !appTools.get(appId)?.has(appToolName)))
                    continue;
                if (!originalName || !definition.inputSchema || object(definition.inputSchema).type !== "object")
                    throw fail("mcp_server", server.name, "The selected MCP tool has no portable input schema.");
                const root = controlTransports.get(server.name)?.configuration ?? object(object(config.mcp_servers)[server.name]);
                const plugin = object(object(object(config.plugins)[server.pluginId]).mcp_servers);
                const app = appId ? object(object(config.apps)[appId]) : {};
                const pluginServer = object(plugin[server.name]);
                const perTool = { ...object(object(root.tools)[originalName]), ...object(object(pluginServer.tools)[originalName]), ...object(object(app.tools)[appToolName]), ...object(object(app.tools)[originalName]) };
                const link = appId && typeof toolMeta.link_id === "string" ? object(object(app.links)[toolMeta.link_id]) : {};
                if (appId && Object.keys(object(app.links)).length && typeof toolMeta.link_id !== "string")
                    throw fail("app", appId, "The app tool has no verified account identity for its link policy.");
                const policy = { ...pickPolicy(appId ? object(object(config.apps)._default) : root), ...pickPolicy(appId ? app : pluginServer), ...pickPolicy(link), ...pickPolicy(perTool),
                    transport_hash: createHash("sha256").update(canonicalJson({ root, pluginServer, ...(controlTransports.has(server.name) ? { verified_transport_hash: controlTransports.get(server.name).hash } : {}), ...(appId ? { app_id: appId, link_id: toolMeta.link_id } : {}) })).digest("hex") };
                policy.enabled = perTool.enabled ?? (appId ? app.default_tools_enabled : undefined) ?? true;
                if (root.enabled === false || pluginServer.enabled === false || (appId && app.enabled === false))
                    policy.enabled = false;
                // Link/account policy cannot be reconstructed without the actual link
                // chosen by a raw call. Reject it instead of widening its permissions.
                if (control && !controlTools.has(originalName))
                    continue;
                const publicDefinition = { ...definition, inputSchema: control ? withoutAuthority(object(definition.inputSchema)) : definition.inputSchema };
                tools.push({ name: brokerToolName(server.name, originalName), original_name: originalName, server: server.name, definition: publicDefinition, config: policy, control, ...(appId ? { app_id: appId } : {}) });
            }
        }
        for (const app of selectedApps)
            if (!tools.some(tool => tool.app_id === app.id))
                throw fail("app", app.id, "The selected app's tool identities could not be matched to the authenticated transport.");
        bridge = await startPiMcpBroker({ tools, resources, templates, validate: tool => { if (tool.control)
                controlTransports.get(tool.server).verify(); }, readResource: (server, uri) => client.request("mcpServer/resource/read", { server, uri, threadId }), principal: input.principal,
            call: async (tool, args) => {
                const result = object(await client.request("mcpServer/tool/call", { server: tool.server, threadId, tool: tool.original_name, arguments: args }));
                if (object(result._meta).ui || object(result._meta)["openai/outputTemplate"] || array(result.content).some(part => (part.type === "resource_link" && String(part.uri).startsWith("ui://")) || (part.type === "resource" && (String(object(part.resource).uri).startsWith("ui://") || /(?:text\/html|mcp-app)/i.test(String(object(part.resource).mimeType))))))
                    return { isError: true, content: [{ type: "text", text: "This tool returned an MCP App UI, which the Pi bridge cannot render." }] };
                if (tool.server === "codex_apps" && array(result.content).some(part => part.type === "resource_link")) {
                    // A raw response does not expose the originating call needed for
                    // account-scoped app resource reads. Never turn server+URI alone
                    // into a grant that could resolve through a different app/account.
                    return { isError: true, content: [{ type: "text", text: "This app returned a resource link whose connector, account and originating call cannot be preserved by the Pi bridge. Use a compatible app resource harness." }] };
                }
                // Hidden app metadata belongs to the host; it is not a portable UI.
                const { _meta, ...portable } = result;
                if (Array.isArray(portable.content))
                    portable.content = portable.content.map(part => {
                        if (tool.app_id) {
                            const { _meta, ...publicPart } = part;
                            part = publicPart;
                            if (part.type === "resource") {
                                const { _meta, ...publicResource } = object(part.resource);
                                part = { ...part, resource: publicResource };
                            }
                        }
                        if (part.type === "resource_link" && typeof part.uri === "string") {
                            if (!resources.some(resource => resource.server === tool.server && resource.definition.uri === part.uri))
                                resources.push({ server: tool.server, definition: { uri: part.uri, name: part.name ?? part.uri, mimeType: part.mimeType } });
                            return { ...part, uri: brokerResourceUri(tool.server, part.uri) };
                        }
                        if (part.type === "resource" && typeof object(part.resource).uri === "string")
                            return { ...part, resource: { ...object(part.resource), uri: brokerResourceUri(tool.server, object(part.resource).uri) } };
                        return part;
                    });
                if (portable.structuredContent !== undefined) {
                    const publicJson = JSON.stringify(portable.structuredContent), canonical = canonicalJson(portable.structuredContent);
                    const content = Array.isArray(portable.content) ? portable.content : [];
                    const alreadyRendered = content.some(part => {
                        if (part.type !== "text" || typeof part.text !== "string")
                            return false;
                        try {
                            return canonicalJson(JSON.parse(part.text)) === canonical;
                        }
                        catch {
                            return false;
                        }
                    });
                    // Pi 1.5 sends only content blocks to the model when any exist. Keep
                    // public structured data visible alongside boilerplate text, without
                    // serializing hidden protocol metadata or duplicating equivalent JSON.
                    // Pi's normal output limit retains large results in its output file.
                    if (publicJson !== undefined && !alreadyRendered)
                        portable.content = [...content, { type: "text", text: publicJson }];
                }
                return portable;
            } });
        const deferred = tools.length > 40;
        const mcp = { mcpServers: { [PI_BRIDGE_SERVER]: { url: bridge.url, headers: { Authorization: `Bearer ${bridge.token}` }, exposure: deferred ? "deferred" : "direct", ...(deferred ? { toolExposure: Object.fromEntries(tools.filter(tool => tool.control).map(tool => [tool.name, "direct"])) } : {}), timeout: 3600,
                    description: "Selected authenticated tools. Agent Control authority is restricted to this worker's own questions and assigned flow." } } };
        writeFileSync(join(input.dir, "pi-config", "mcp.json"), JSON.stringify(mcp), { mode: 0o600 });
        const skills = [...new Set([...configured.skills.filter(skill => skill.enabled).map(skill => skill.path),
                ...configured.plugins.flatMap(plugin => plugin.bundled_skills.filter(skill => skill.enabled).map(skill => skill.path))])];
        clearTimeout(timeout);
        input.signal?.throwIfAborted();
        const projectedNames = new Map(), taken = new Set();
        for (const tool of tools) {
            const name = piMcpToolName(PI_BRIDGE_SERVER, tool.name, name => taken.has(name));
            if (taken.has(name))
                throw fail("mcp_server", tool.server, "Selected MCP tools collide after Pi name normalization.");
            projectedNames.set(tool.name, name);
            taken.add(name);
        }
        return { instructions: configured.developer_instructions, skills, tools: tools.map(tool => projectedNames.get(tool.name)),
            direct_tools: tools.filter(tool => !deferred || tool.control).map(tool => projectedNames.get(tool.name)),
            deferred, resources: true, catalog_hash: createHash("sha256").update(brokerToolFingerprint(tools)).update(canonicalJson({ resources: [...resources].sort((a, b) => `${a.server}\0${a.definition.uri}`.localeCompare(`${b.server}\0${b.definition.uri}`)), templates: [...templates].sort((a, b) => `${a.server}\0${a.definition.uriTemplate}`.localeCompare(`${b.server}\0${b.definition.uriTemplate}`)) })).digest("hex"), snapshot_hash: compiledSnapshotHash(snapshot),
            async close() {
                input.signal?.removeEventListener("abort", cancel);
                let bridgeError;
                try {
                    await bridge?.close();
                }
                catch (error) {
                    bridgeError = error;
                }
                try {
                    await client.closeAndWait();
                }
                catch {
                    throw unconfirmedToolHost();
                }
                if (bridgeError)
                    throw unconfirmedToolHost();
            } };
    }
    catch (error) {
        clearTimeout(timeout);
        input.signal?.removeEventListener("abort", cancel);
        try {
            await bridge?.close();
        }
        finally {
            try {
                await client.closeAndWait();
            }
            catch {
                throw unconfirmedToolHost();
            }
        }
        throw error;
    }
}
function pickPolicy(config) {
    return Object.fromEntries(["enabled", "default_tools_enabled", "approval_mode", "default_tools_approval_mode", "destructive_enabled", "open_world_enabled"]
        .filter(key => config[key] !== undefined && config[key] !== null).map(key => [key, config[key]]));
}
function isHostDiscoveryResource(definition) {
    return (definition.mimeType === "mcp/plugin" && typeof definition.uri === "string" && definition.uri.startsWith("plugin://")) ||
        (definition.mimeType === "mcp/skill" && typeof definition.uri === "string" && definition.uri.startsWith("skill://"));
}
function withoutAuthority(schema) {
    const names = new Set(["admin_key", "agent_token", "bridge_token", "requester_thread_id", "requester_thread_title"]);
    return { ...schema, properties: Object.fromEntries(Object.entries(object(schema.properties)).filter(([key]) => !names.has(key))),
        ...(Array.isArray(schema.required) ? { required: schema.required.filter(key => !names.has(key)) } : {}) };
}
/** Controlled extension verifies Pi's effective resources without a model call. */
export function piVerificationExtension(input) {
    return `import { createHash } from "node:crypto";
import { getCurrentTools } from "@earendil-works/pi-ai";
const hash = text => createHash("sha256").update(text).digest("hex");
const allowed = new Set(${JSON.stringify(input.allowed)}), required = ${JSON.stringify(input.registered)}, restorable = new Set(${JSON.stringify(input.restorable)});
export default function (pi) {
  pi.registerCommand("agent-control-verify", { description: "Verify managed runtime resources", handler: async (_args, ctx) => {
    const options = ctx.getSystemPromptOptions();
    // Explicit --tools disables Pi's native transcript restoration. Replay the
    // current branch through the same public API, respecting removals and
    // the frozen read-only/selected capability boundary.
    const invalidSearchHistory = [];
    const loadout = ctx.sessionManager.getBranch().flatMap(entry => {
      if (entry.type !== "message") return [];
      const message = entry.message;
      if (message.role === "system") return [message];
      // An interrupted next-turn preparation may persist a successful search
      // before its system declaration. Replay only native structured metadata;
      // later system removals still win, and content never grants tools.
      if (message.role !== "toolResult" || message.toolName !== "tool_search" || message.isError !== false) return [];
      const loaded = message.details?.loaded;
      if (!Array.isArray(loaded) || loaded.some(name => typeof name !== "string")) { invalidSearchHistory.push("invalid_tool_search_history"); return []; }
      return [{ role: "system", toolsAdded: loaded.map(name => ({ name })) }];
    });
    const history = getCurrentTools(loadout).map(tool => tool.name);
    const invalidHistory = [...invalidSearchHistory, ...history.filter(name => !allowed.has(name))], restored = history.filter(name => restorable.has(name));
    const registered = pi.getAllTools().map(tool => tool.name), ready = required.every(name => registered.includes(name));
    const applied = invalidHistory.length === 0 && ready;
    if (applied) pi.setActiveTools([...new Set([...pi.getActiveTools(), ...restored])]);
    ctx.ui.notify(JSON.stringify({ kind: "agent-control-resource-attestation", append_hash: hash(options.appendSystemPrompt || ""),
      catalog_hash: ${JSON.stringify(input.catalog_hash)}, session_id: ctx.sessionManager.getSessionId(), session_file: ctx.sessionManager.getSessionFile(),
      restored_tools: restored, invalid_history_tools: invalidHistory, restoration_applied: applied, restore_source: "pi_transcript",
      skills: (options.skills || []).map(skill => skill.filePath), tools: pi.getActiveTools(), all_tools: registered,
      context_paths: (options.contextFiles || []).map(file => file.path) }), "info");
  } });
}
`;
}
export const piInstructionsHash = (text) => createHash("sha256").update(text).digest("hex");
function unconfirmedToolHost() {
    return new ControllerError("The Pi tool host did not confirm process exit; no replacement host may be started.", "backend_unavailable", { writer_exit_unconfirmed: true, owner: "tool_host" });
}
