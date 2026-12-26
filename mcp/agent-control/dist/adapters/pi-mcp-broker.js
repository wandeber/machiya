import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { installationPath } from "../core/machiya-identity.js";
import { createServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import Database from "../storage/database.js";
import { UriTemplate } from "@modelcontextprotocol/sdk/shared/uriTemplate.js";
import { canonicalJson } from "../core/portable-resources.js";
import { ControllerError } from "../core/errors.js";
import { REQUIRED_AGENT_CONTROL_MCP } from "../core/agent-definitions.js";
import { coordinationOperations } from "../core/coordination.js";
const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const denied = (message) => new ControllerError(message, "permission_required");
export const controlTools = new Set(["backend_list", "inbox_send", "question_ask", "question_get", "question_list", "question_wait", "flow_get", "flow_step_report", "flow_evidence", "flow_packages", ...coordinationOperations]);
const authority = new Set(["admin_key", "agent_token", "bridge_token", "requester_thread_id", "requesterThreadId", "threadId", "thread_id", "_meta"]);
/** This is an authorization boundary, independent of model-facing exposure. */
export function authorizePiControlCall(principal, name, supplied) {
    if (!controlTools.has(name))
        throw denied(`Agent Control tool '${name}' is not available to a Pi worker principal.`);
    if (Object.keys(supplied).some(key => authority.has(key)))
        throw denied("Worker tool arguments cannot supply credentials or conversation authority.");
    const db = new Database(installationPath(principal.db_path), { readonly: true, fileMustExist: true });
    try {
        const owner = db.prepare("select run_id, unregistered_at from agents where agent_id = ?").get(principal.agent_id);
        if (!owner || owner.run_id !== principal.run_id || owner.unregistered_at)
            throw denied("The Pi worker identity is no longer active in this run.");
        if (supplied.run_id !== undefined && supplied.run_id !== principal.run_id)
            throw denied("Worker tools cannot address another run.");
        // The verified user connection owns these operations. Never disclose or
        // forward an agent token to a conversation in another office.
        if (coordinationOperations.has(name))
            return { ...supplied };
        if (name === "question_ask" && supplied.agent_id !== principal.agent_id)
            throw denied("Worker questions must belong to this agent.");
        if (["question_get", "question_wait"].includes(name)) {
            const question = db.prepare("select agent_id, run_id from user_questions where question_id = ?").get(supplied.question_id);
            if (!question || question.agent_id !== principal.agent_id || question.run_id !== principal.run_id)
                throw denied("This question does not belong to the Pi worker.");
        }
        if (name === "flow_evidence" && object(supplied.request).operation !== "read_receipt")
            throw denied(`Pi cannot safely forward flow_evidence.${String(object(supplied.request).operation)} outside its process sandbox. Use a compatible evidence execution harness.`);
        if (name.startsWith("flow_")) {
            if (!principal.flow_instance_id)
                throw denied("This worker has no assigned flow.");
            const flow = db.prepare("select run_id from flow_instances where flow_instance_id = ?").get(principal.flow_instance_id);
            if (!flow || flow.run_id !== principal.run_id || (supplied.flow_instance_id !== undefined && supplied.flow_instance_id !== principal.flow_instance_id))
                throw denied("Worker tools cannot address another flow.");
            const step = principal.step_instance_id ? db.prepare("select agent_id, flow_instance_id from flow_step_instances where step_instance_id = ?").get(principal.step_instance_id) : undefined;
            if (!step || step.agent_id !== principal.agent_id || step.flow_instance_id !== principal.flow_instance_id || (supplied.step_instance_id !== undefined && supplied.step_instance_id !== principal.step_instance_id))
                throw denied("This tool must address the worker's assigned flow step.");
        }
        return { ...supplied, ...(name !== "backend_list" && name !== "flow_get" ? { agent_token: principal.token } : {}) };
    }
    finally {
        db.close();
    }
}
/** Raw app-server MCP calls do not enforce Codex's model-tool approval mode. */
export function assertPiToolApproval(tool) {
    const config = tool.config, annotations = object(tool.definition.annotations);
    if (config.enabled === false)
        throw denied(`Tool '${tool.original_name}' is disabled by its effective configuration.`);
    if (config.destructive_enabled === false && annotations.destructiveHint !== false)
        throw denied(`Tool '${tool.original_name}' is blocked by the destructive-tool policy.`);
    if (config.open_world_enabled === false && annotations.openWorldHint !== false)
        throw denied(`Tool '${tool.original_name}' is blocked by the open-world policy.`);
    const mode = config.approval_mode ?? config.default_tools_approval_mode;
    if (mode !== undefined && !["auto", "writes", "approve", "prompt"].includes(mode))
        throw denied(`Tool '${tool.original_name}' has an unsupported approval policy: ${String(mode)}.`);
    if (mode === "prompt")
        throw denied(`Tool '${tool.original_name}' requires an interactive approval that the Pi bridge cannot provide (${mode}).`);
    const ui = object(tool.definition._meta);
    if (ui.ui || ui["openai/outputTemplate"])
        throw denied(`Tool '${tool.original_name}' requires an MCP App UI that the Pi bridge cannot render.`);
    if ((tool.control || tool.server === REQUIRED_AGENT_CONTROL_MCP) && controlTools.has(tool.original_name))
        return;
    if (mode === "approve")
        return;
    // Auto/writes/missing policy may still require a classifier or a user choice.
    // Only an explicitly read-only non-destructive tool is portable without it.
    if (annotations.readOnlyHint !== true || annotations.destructiveHint === true)
        throw denied(`Tool '${tool.original_name}' needs an approval decision; configure an explicit approve policy or use a compatible interactive harness.`);
}
export function brokerToolName(server, tool) {
    return server.replace(/[^a-zA-Z0-9_]/g, "_") + "__" + tool.replace(/[^a-zA-Z0-9_]/g, "_");
}
export function brokerToolFingerprint(tools) {
    return createHash("sha256").update(canonicalJson([...tools].sort((a, b) => `${a.server}\0${a.original_name}\0${a.app_id ?? ""}`.localeCompare(`${b.server}\0${b.original_name}\0${b.app_id ?? ""}`)).map(tool => ({ name: tool.name, server: tool.server, original_name: tool.original_name,
        app_id: tool.app_id, definition: tool.definition, config: tool.config })))).digest("hex");
}
export async function startPiMcpBroker(options) {
    const token = randomBytes(32).toString("hex"), tools = new Map(options.tools.map(tool => [tool.name, tool]));
    if (tools.size !== options.tools.length)
        throw denied("Selected MCP tool names collide in the Pi bridge.");
    const sessions = new Set();
    let closing = false;
    const server = createServer(async (request, response) => {
        const reply = (code) => { response.writeHead(code); response.end(); };
        try {
            const port = server.address().port;
            const actual = Buffer.from(String(request.headers.authorization ?? "")), expected = Buffer.from(`Bearer ${token}`);
            if (request.headers.origin || ![`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].includes(request.headers.host ?? ""))
                return reply(403);
            if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
                return reply(401);
            if (closing)
                return reply(503);
            if (request.method !== "POST" || request.url !== "/mcp")
                return reply(404);
            const chunks = [];
            let size = 0;
            for await (const chunk of request) {
                size += chunk.length;
                if (size > 2 * 1024 * 1024)
                    return reply(413);
                chunks.push(chunk);
            }
            let body;
            try {
                body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            }
            catch {
                return reply(400);
            }
            const mcp = new Server({ name: "agent-control-worker-bridge", version: "1" }, { capabilities: { tools: {}, resources: {} } });
            sessions.add(mcp);
            mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: options.tools.map(tool => ({ name: tool.name,
                    description: tool.definition.description, inputSchema: tool.definition.inputSchema, annotations: tool.definition.annotations,
                    ...(tool.definition.outputSchema ? { outputSchema: tool.definition.outputSchema } : {}) })) }));
            mcp.setRequestHandler(CallToolRequestSchema, async (call) => {
                try {
                    if (closing)
                        throw denied("The worker bridge is closing.");
                    const tool = tools.get(call.params.name);
                    if (!tool)
                        throw denied("This MCP tool is not selected for the worker.");
                    if (call.params._meta && Object.keys(call.params._meta).some(key => /thread|requester|agent_token|admin|bridge_token/i.test(key)))
                        throw denied("MCP call metadata cannot supply worker authority.");
                    await options.validate?.(tool);
                    assertPiToolApproval(tool);
                    const args = (tool.control || tool.server === REQUIRED_AGENT_CONTROL_MCP)
                        ? authorizePiControlCall(options.principal, tool.original_name, object(call.params.arguments))
                        : object(call.params.arguments);
                    return await options.call(tool, args);
                }
                catch (error) {
                    return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "The worker bridge rejected the tool call." }] };
                }
            });
            mcp.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: (options.resources ?? []).map(resource => ({ ...resource.definition, uri: brokerResourceUri(resource.server, resource.definition.uri) })) }));
            mcp.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: (options.templates ?? []).map(resource => ({ ...resource.definition, uriTemplate: brokerResourceUri(resource.server, resource.definition.uriTemplate, true) })) }));
            mcp.setRequestHandler(ReadResourceRequestSchema, async (call) => {
                const match = /^agent-control-mcp:\/\/([^/]+)\/(.*)$/.exec(call.params.uri);
                if (!match)
                    throw denied("This resource is not selected for the worker.");
                const selectedServer = decodeURIComponent(match[1]), uri = match[2];
                const resource = options.resources?.find(resource => resource.server === selectedServer && resource.definition.uri === uri);
                const template = options.templates?.find(resource => resource.server === selectedServer && templateMatches(resource.definition.uriTemplate, uri));
                if (!resource && !template)
                    throw denied("This resource is not selected for the worker.");
                const definition = resource?.definition ?? template?.definition ?? {};
                if (uri.startsWith("ui://") || /(?:text\/html|mcp-app)/i.test(String(definition.mimeType)))
                    throw denied("This resource requires an MCP App UI that the Pi bridge cannot render.");
                const result = object(await options.readResource?.(selectedServer, uri));
                const contents = Array.isArray(result.contents) ? result.contents : [];
                if (contents.some(part => String(object(part).uri).startsWith("ui://") || /(?:text\/html|mcp-app)/i.test(String(object(part).mimeType))))
                    throw denied("This resource returned an unsupported MCP App UI.");
                return { contents: contents.map(part => ({ ...object(part), uri: brokerResourceUri(selectedServer, object(part).uri ?? uri) })) };
            });
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
            await mcp.connect(transport);
            response.once("close", () => { sessions.delete(mcp); void mcp.close(); });
            await transport.handleRequest(request, response, body);
        }
        catch {
            if (!response.headersSent)
                reply(500);
            else
                response.end();
        }
    });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "localhost", () => { server.off("error", reject); resolve(); }); });
    return { url: `http://localhost:${server.address().port}/mcp`, token,
        async close() { closing = true; await Promise.allSettled([...sessions].map(session => session.close())); server.closeAllConnections(); await new Promise(resolve => server.close(() => resolve())); } };
}
export function brokerResourceUri(server, uri, template = false) {
    // Prefixing leaves the original RFC6570 expression and percent escapes
    // untouched. Re-encoding a template changes query operators and values.
    return `agent-control-mcp://${encodeURIComponent(server)}/${uri}`;
}
function templateMatches(template, uri) {
    try {
        return new UriTemplate(template).match(uri) !== null;
    }
    catch {
        return false;
    }
}
