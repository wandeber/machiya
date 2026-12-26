import { consoleQuestionAnswerSchema, questionAnswersJsonSchema } from "./tools/questions.js";
import { canvasSetSchema } from "./tools/schemas.js";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ControllerError, errorToPayload } from "./core/errors.js";
import { currentCodexThreadId, currentMcpThreadId, withMcpCaller } from "./core/caller-context.js";
import { AGENT_CONTROL_VERSION } from "./core/version.js";
import { loadConsoleSnapshot } from "./console-tools.js";
import { previewFlowCatalog } from "./core/flow-preview.js";
import { readCodexSession } from "./adapters/codex-session.js";
import { ConsoleSessions } from "./console-sessions.js";
import { openBrowserConsole } from "./browser-console.js";
import { dispatchOfficeConsoleCommand } from "./office-console-broker.js";
import { officeDestinationSchema } from "./office-console-destinations.js";
import { mailDestinationSchema } from "./office-mail-destination.js";
import { inboxWidgets, widgetOperations, widgetOperationSchema } from "./office-widget-protocol.js";
import { escapeInlineScript } from "./inline-script.js";
import { handleTool } from "./tools/handlers.js";
import { TOOL_DEFINITIONS } from "./tools/tool-definitions.js";
import { AGENT_DEFINITION_TOOL_DEFINITIONS } from "./tools/agent-definition-tools.js";
import { OFFICE_CONFIGURATION_TOOLS, handleOfficeConfigurationTool } from "./tools/office-configuration-tools.js";
import { CONVERSATION_TOOLS, Conversations } from "./tools/conversation-tools.js";
import { coordinationOperations } from "./core/coordination.js";
import { callCoordination } from "./coordination-client.js";
import { hasServiceConfig } from "./service-config.js";
import { GroupService } from "./groups.js";
import { AgentDefinitionService, managedAgentsForThread } from "./agent-definitions.js";
import { AGENT_CONTROL_TOKEN_ENV, resolveAdminKey } from "./core/identity.js";
let consoleHtml;
/** A client may disconnect after dispatch. The service owns the active chats
 * and assignments, while each MCP connection owns only its pending waits. */
export class OfficeRuntime {
    controller;
    store;
    groups;
    chats;
    constructor(controller, store) {
        this.controller = controller;
        this.store = store;
    }
    get offices() { return this.groups ??= new GroupService(this.store, new AgentDefinitionService(this.controller)); }
    get conversations() { return this.chats ??= new Conversations(this.store, this.controller, this.offices); }
    async close() {
        this.chats?.close();
        await this.groups?.close();
    }
}
/** Client protocol state stays local; the controller and database are shared. */
export function createMcpSession(controller, store, sharedOffice) {
    const MCP_APP_VERSION = AGENT_CONTROL_VERSION;
    const CONSOLE_RESOURCE_URI = `ui://agent-control/${MCP_APP_VERSION}/console.html`;
    const CONSOLE_RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
    const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
    const PLUGIN_ROOT = resolve(MODULE_DIR, "../../..");
    const WEB_RUNTIME_DIR = join(PLUGIN_ROOT, "web-runtime");
    const CONSOLE_RESOURCE_UI_META = {
        csp: { connectDomains: [], resourceDomains: [] },
        prefersBorder: false
    };
    const APP_TOOL_META = { ui: { resourceUri: CONSOLE_RESOURCE_URI, visibility: ["app"] } };
    const MODEL_CONSOLE_META = {
        ui: { resourceUri: CONSOLE_RESOURCE_URI, visibility: ["model"] },
        "ui/resourceUri": CONSOLE_RESOURCE_URI,
        "openai/outputTemplate": CONSOLE_RESOURCE_URI,
        "openai/widgetAccessible": true
    };
    const consoleSessions = new ConsoleSessions();
    const agentDefinitions = new AgentDefinitionService(controller);
    const office = sharedOffice ?? new OfficeRuntime(controller, store);
    const PANEL_ID_PROPERTY = { panel_id: { type: "string", description: "Panel identity returned when this console was opened." } };
    const FLOW_SELECTION_PROPERTIES = {
        screen: { type: "string", enum: ["console", "subagents", "flows", "agents"], description: "Select Flows or Agents without starting a run." },
        flow_id: { type: "string", description: "Catalog flow ID to preview, including a new flow being authored." },
        repo_dir: { type: "string", description: "Absolute task project directory for local flows and model overrides. Inferred from the calling thread when omitted." }
    };
    const APP_TOOL_DEFINITIONS = [
        { name: "agent_control_console_question_answer", description: "App-only. Record the user's submitted answers for an agent question associated with this conversation, independently of the selected room/chat.",
            inputSchema: { type: "object", properties: { ...PANEL_ID_PROPERTY, agent_id: { type: "string" }, question_id: { type: "string" }, answers: questionAnswersJsonSchema }, required: ["panel_id", "agent_id", "question_id", "answers"], additionalProperties: false }, _meta: APP_TOOL_META },
        { name: "agent_control_console_canvas_positions", description: "App-only. Persist a node drag or organize action for a run associated with this panel.",
            inputSchema: { type: "object", properties: { ...PANEL_ID_PROPERTY, run_id: { type: "string" }, expected_revision: { type: "integer" }, positions: { type: "array", items: { type: "object", properties: { agent_id: { type: "string" }, x: { type: "number" }, y: { type: "number" } }, required: ["agent_id", "x", "y"], additionalProperties: false } } }, required: ["panel_id", "run_id", "expected_revision", "positions"], additionalProperties: false }, _meta: APP_TOOL_META },
        { name: "agent_control_console_access_request", description: "App-only. Set this agent's explicit access policy for its next turn; never interrupts work or grants the current pending permission.",
            inputSchema: { type: "object", properties: { ...PANEL_ID_PROPERTY, agent_id: { type: "string" }, revision: { type: "number" }, policy: { type: "object", properties: { sandbox: { type: "string", enum: ["read_only", "workspace", "full_access"] }, approval_policy: { type: "string", enum: ["on-request", "never", "untrusted"] } }, required: ["sandbox", "approval_policy"], additionalProperties: false } }, required: ["panel_id", "agent_id", "revision", "policy"], additionalProperties: false }, _meta: APP_TOOL_META },
        { name: "agent_control_console_permission_decide", description: "App-only. Submit the user's explicit decision for a live backend permission request in this panel's run.",
            inputSchema: { type: "object", properties: { ...PANEL_ID_PROPERTY, agent_id: { type: "string" }, request_id: { type: "string" }, decision: { type: "string", enum: ["approve", "reject"] } }, required: ["panel_id", "agent_id", "request_id", "decision"], additionalProperties: false }, _meta: APP_TOOL_META },
        {
            name: "agent_control_console_flows",
            description: "App-only. Read catalog definitions and prompt files in this panel project; never launches work.",
            inputSchema: { type: "object", properties: { ...PANEL_ID_PROPERTY, flow_id: { type: "string" }, command_id: { type: "string" } }, required: ["panel_id"], additionalProperties: false },
            _meta: APP_TOOL_META
        },
        {
            name: "agent_control_console_snapshot",
            description: "App-only. Return the Machiya dashboard snapshot for the console.",
            inputSchema: {
                type: "object",
                properties: {
                    ...PANEL_ID_PROPERTY,
                    run_id: { type: "string", description: "Optional run id to select." },
                    command_id: {
                        type: "string",
                        description: "Internal app acknowledgement for the last console command. Do not set from the model."
                    }
                },
                required: ["panel_id"],
                additionalProperties: false
            },
            _meta: APP_TOOL_META
        },
        {
            name: "agent_control_console_agent_messages",
            description: "App-only. Return compact latest messages for one registered agent.",
            inputSchema: {
                type: "object",
                properties: {
                    ...PANEL_ID_PROPERTY,
                    agent_id: { type: "string", description: "Agent id." },
                    limit: { type: "number", description: "Maximum messages to return." }
                },
                required: ["panel_id", "agent_id"],
                additionalProperties: false
            },
            _meta: APP_TOOL_META
        },
        {
            name: "agent_control_console_agent_log",
            description: "App-only. Return the controller-owned log tail for one registered agent.",
            inputSchema: {
                type: "object",
                properties: {
                    ...PANEL_ID_PROPERTY,
                    agent_id: { type: "string", description: "Agent id." },
                    max_chars: { type: "number", description: "Maximum characters to return." }
                },
                required: ["panel_id", "agent_id"],
                additionalProperties: false
            },
            _meta: APP_TOOL_META
        },
        {
            name: "agent_control_console_open_browser",
            description: "App-only. Open the global console in the system browser when the user presses Full screen.",
            inputSchema: {
                type: "object",
                properties: {
                    ...PANEL_ID_PROPERTY,
                    run_id: { type: "string" },
                    flow_id: { type: "string" },
                    screen: { type: "string", enum: ["console", "subagents", "flows", "agents", "activity", "office"] }
                },
                required: ["panel_id"],
                additionalProperties: false
            },
            _meta: APP_TOOL_META
        }
    ];
    const APP_AGENT_DEFINITION_TOOL_DEFINITIONS = AGENT_DEFINITION_TOOL_DEFINITIONS.map((definition) => {
        const inputSchema = definition.inputSchema;
        const { admin_key, agent_token, ...properties } = inputSchema.properties ?? {};
        return {
            name: `agent_control_console_${definition.name}`,
            description: `App-only. ${definition.description}`,
            inputSchema: {
                ...inputSchema,
                properties: { ...PANEL_ID_PROPERTY, ...properties },
                required: ["panel_id", ...(inputSchema.required ?? [])]
            },
            _meta: APP_TOOL_META
        };
    });
    const OPEN_CONSOLE_TOOL = {
        name: "open_agent_control_console",
        description: "Show a flow before execution with screen: flows, flow_id and the task repo_dir; the view follows source edits without a run. Open the native Machiya panel for the calling Codex conversation. Only its associated runs are visible, using the host thread identity automatically. Pin run_id when supplied or follow its latest run. Call this once, then reuse the existing panel. The Full screen button opens the global console in the system browser.",
        inputSchema: {
            type: "object",
            properties: {
                ...FLOW_SELECTION_PROPERTIES,
                run_id: { type: "string", description: "Optional run id to select when opening the console." }
            },
            additionalProperties: false
        },
        _meta: MODEL_CONSOLE_META
    };
    const REUSE_CONSOLE_TOOL = {
        name: "reuse_agent_control_console",
        description: "Reuse and update the already-open Machiya panel without opening another tab. Set screen: flows, flow_id and repo_dir to live-preview source definitions while authoring, without starting work. Optionally pin run_id; use this after the first open_agent_control_console call.",
        inputSchema: {
            type: "object",
            properties: {
                ...FLOW_SELECTION_PROPERTIES,
                run_id: { type: "string", description: "Optional run id to select in the existing panel." }
            },
            additionalProperties: false
        }
    };
    const CLOSE_CONSOLE_TOOL = {
        name: "close_agent_control_console",
        description: "Request the currently-open Machiya panel to close. The MCP host may decline the teardown; this command never opens a new panel.",
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false
        }
    };
    const consoleTarget = {
        type: "string", enum: ["desktop", "browser"],
        description: "Select the visible desktop window or browser console. Omit to use the focused or only visible console."
    };
    const BROWSER_OFFICE_TOOLS = [{
            name: "navigate_agent_control_office",
            description: "Show the building, a department, an agent conversation or the company conversation workspace in an open local Machiya console. Use exact names or IDs. Only an applied result confirms the console displayed the view.",
            inputSchema: {
                type: "object",
                properties: {
                    view: { enum: ["building", "department", "agent_chat", "company_chat"], type: "string" },
                    console: consoleTarget,
                    company: { type: "string", description: "Exact company name or ID. Use the ID 'company' for General. Omit for the current workspace in building and company_chat." },
                    department: { type: "string", description: "Exact department name or ID, required for department." },
                    agent: { type: "string", description: "Exact agent conversation name, conversation ID or Machiya agent ID, required for agent_chat." }
                },
                required: ["view"],
                additionalProperties: false
            }
        }, {
            name: "reload_agent_control_console",
            description: "Reload the open local Machiya console from the version currently served and restore its view where available. Does not rebuild, restart or open a console. Only an applied result confirms a new document restored the view.",
            inputSchema: { type: "object", properties: { console: consoleTarget }, additionalProperties: false }
        }, {
            name: "open_agent_control_mail",
            description: "Open one recent Inbox message in the running Machiya desktop Mail reader on the operator's explicit request. Match by subject, sender or received date and optionally narrow by account. Ask the user when multiple candidates are returned, then call again with the exact message_id. Only applied confirms the message is displayed. The tool does not return the body or change the mailbox.",
            inputSchema: {
                type: "object",
                properties: {
                    message_id: { type: "string", description: "Exact opaque message_id from a previous ambiguous_mail result. Use alone." },
                    subject: { type: "string", maxLength: 200, description: "All or part of the subject." },
                    sender: { type: "string", maxLength: 200, description: "All or part of the displayed sender." },
                    account: { type: "string", maxLength: 200, description: "Inbox label or exact account_id to narrow the match." },
                    received_on: { type: "string", format: "date", description: "Local received date, YYYY-MM-DD." }
                },
                additionalProperties: false,
                oneOf: [{ required: ["message_id"], maxProperties: 1 }, {
                        not: { required: ["message_id"] }, anyOf: [{ required: ["subject"] }, { required: ["sender"] }, { required: ["received_on"] }]
                    }]
            }
        }];
    const WIDGET_TOOLS = [{
            name: "widget_actions_list",
            description: "Discover the Machiya desktop inbox widget actions and their scope. Available actions depend on the widget.",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            annotations: { readOnlyHint: true, openWorldHint: false }
        }, {
            name: "widget_action_run",
            description: "List pending widget items or mark them as seen in the visible local Machiya desktop. Seen changes affect only Machiya. Only applied confirms the action. Use exact IDs from list_pending and mark items only on the operator's explicit request.",
            inputSchema: {
                type: "object", additionalProperties: false, required: ["widget", "operation"],
                properties: {
                    widget: { type: "string", enum: inboxWidgets },
                    operation: { type: "string", enum: widgetOperations.map(action => action.operation) },
                    message_id: { type: "string", minLength: 1, maxLength: 160, description: "Exact pending message ID for mark_seen." },
                    offset: { type: "integer", minimum: 0, maximum: 5000, description: "Use next_offset from the preceding list_pending result." }
                },
                oneOf: [
                    { properties: { operation: { const: "list_pending" } }, not: { required: ["message_id"] } },
                    { properties: { operation: { const: "mark_seen" } }, required: ["message_id"], not: { required: ["offset"] } },
                    { properties: { operation: { const: "mark_all_seen" } }, maxProperties: 2 }
                ]
            },
            annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false }
        }];
    const server = new Server({
        name: "agent_control",
        title: "Machiya",
        version: AGENT_CONTROL_VERSION
    }, {
        capabilities: {
            tools: {},
            resources: {}
        }
    });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
            ...[...TOOL_DEFINITIONS, ...OFFICE_CONFIGURATION_TOOLS, ...CONVERSATION_TOOLS].map((tool) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
                ...(tool.annotations ? { annotations: tool.annotations } : {})
            })),
            OPEN_CONSOLE_TOOL,
            REUSE_CONSOLE_TOOL,
            CLOSE_CONSOLE_TOOL,
            ...BROWSER_OFFICE_TOOLS,
            ...WIDGET_TOOLS,
            ...APP_TOOL_DEFINITIONS,
            ...APP_AGENT_DEFINITION_TOOL_DEFINITIONS
        ]
    }));
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
        resources: [
            {
                uri: CONSOLE_RESOURCE_URI,
                name: "Machiya Console",
                description: "Native Codex panel for inspecting Machiya runs, agents, flows, events, goals, and logs.",
                mimeType: CONSOLE_RESOURCE_MIME_TYPE,
                _meta: { ui: CONSOLE_RESOURCE_UI_META }
            }
        ]
    }));
    server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
        if (request.params.uri !== CONSOLE_RESOURCE_URI) {
            throw new Error(`Unknown resource: ${request.params.uri}`);
        }
        return {
            contents: [
                {
                    uri: CONSOLE_RESOURCE_URI,
                    mimeType: CONSOLE_RESOURCE_MIME_TYPE,
                    text: await readConsoleHtml(),
                    _meta: { ui: CONSOLE_RESOURCE_UI_META }
                }
            ]
        };
    });
    const activeCalls = new Set();
    const requestSignals = new Map();
    const shutdownCancellation = new AbortController();
    let shutdownTask;
    server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
        const cancellation = AbortSignal.any([extra.signal, shutdownCancellation.signal, ...(requestSignals.has(extra.requestId) ? [requestSignals.get(extra.requestId)] : [])]);
        const call = (async () => {
            if (cancellation.aborted)
                return jsonResult({ error: "Machiya request was cancelled." }, true);
            const tool = TOOL_DEFINITIONS.find((candidate) => candidate.name === request.params.name);
            try {
                const name = request.params.name;
                if (!sharedOffice && coordinationOperations.has(name) && (hasServiceConfig() || name === "office_assign" || name === "conversation_send")) {
                    return jsonResult(await withMcpCaller(request.params._meta, () => callCoordination(name, request.params.arguments ?? {}, cancellation)));
                }
                if (CONVERSATION_TOOLS.some(tool => tool.name === name)) {
                    const result = await withMcpCaller(request.params._meta, () => {
                        requireLocalClient();
                        return office.conversations.call(name, request.params.arguments ?? {}, cancellation);
                    });
                    return jsonResult(result);
                }
                if (OFFICE_CONFIGURATION_TOOLS.some(tool => tool.name === name)) {
                    const result = await withMcpCaller(request.params._meta, () => {
                        if (name === "office_company_list")
                            requireLocalClient();
                        else
                            requireLocalOperator("Office configuration");
                        return handleOfficeConfigurationTool(office.offices, name, request.params.arguments ?? {});
                    });
                    return jsonResult(result);
                }
                if (name === "widget_actions_list" || name === "widget_action_run") {
                    const result = await withMcpCaller(request.params._meta, () => {
                        requireLocalOperator("Widget actions");
                        const args = request.params.arguments ?? {};
                        if (name === "widget_actions_list") {
                            if (Object.keys(args).length)
                                throw new ControllerError("Widget discovery takes no arguments.", "validation");
                            return { scope: "visible_desktop", provider_writes: false,
                                widgets: inboxWidgets.map(widget => ({ widget, actions: widgetOperations })) };
                        }
                        return dispatchOfficeConsoleCommand({ action: "widget", operation: widgetOperationSchema.parse(args) }, cancellation);
                    });
                    return jsonResult(result);
                }
                if (name === "open_agent_control_mail") {
                    const result = await withMcpCaller(request.params._meta, () => {
                        requireLocalOperator("Opening Mail");
                        return dispatchOfficeConsoleCommand({ action: "open_mail",
                            destination: mailDestinationSchema.parse(request.params.arguments ?? {}) }, cancellation);
                    });
                    return jsonResult(result);
                }
                if (name === "navigate_agent_control_office" || name === "reload_agent_control_console") {
                    const result = await withMcpCaller(request.params._meta, async () => {
                        requireLocalOperator("Browser console commands");
                        const { console: target, ...args } = request.params.arguments ?? {};
                        if (target !== undefined && target !== "desktop" && target !== "browser") {
                            throw new ControllerError("Choose desktop or browser.", "validation");
                        }
                        if (name === "navigate_agent_control_office") {
                            return dispatchOfficeConsoleCommand({ action: "navigate", destination: officeDestinationSchema.parse(args) }, cancellation, target);
                        }
                        if (Object.keys(args).length)
                            throw new ControllerError("Reload only accepts a console selector.", "validation");
                        return dispatchOfficeConsoleCommand({ action: "reload" }, cancellation, target);
                    });
                    return jsonResult(result);
                }
                const appResult = await withMcpCaller(request.params._meta, () => handleConsoleTool(request.params.name, request.params.arguments ?? {}));
                if (appResult) {
                    return appResult;
                }
            }
            catch (error) {
                if (!cancellation.aborted)
                    await controller.drainDeliveries();
                return jsonResult(errorToPayload(error), true);
            }
            if (!tool) {
                return jsonResult({ error: `Unknown tool: ${request.params.name}` }, true);
            }
            try {
                const input = tool.name.startsWith("agent_definition_")
                    ? request.params.arguments ?? {}
                    : tool.schema.parse(request.params.arguments ?? {});
                const result = await withMcpCaller(request.params._meta, () => handleTool(controller, tool.name, input, cancellation));
                if (!cancellation.aborted)
                    await controller.drainDeliveries();
                return jsonResult(result);
            }
            catch (error) {
                if (!cancellation.aborted)
                    await controller.drainDeliveries();
                return jsonResult(errorToPayload(error), true);
            }
        })().finally(() => activeCalls.delete(call));
        activeCalls.add(call);
        return call;
    });
    function requireLocalClient() {
        // HTTP already verified the user's private installation bearer. A worker
        // token by itself is scoped to its run and cannot replace that credential.
        if (!sharedOffice && process.env[AGENT_CONTROL_TOKEN_ENV]?.trim()) {
            throw new ControllerError("Connect through the local Machiya service to coordinate across conversations.", "auth_required");
        }
    }
    function requireLocalOperator(operation) {
        const threadId = currentMcpThreadId();
        if (!threadId || process.env[AGENT_CONTROL_TOKEN_ENV]?.trim() || managedAgentsForThread(controller, threadId).length) {
            throw new ControllerError(`${operation} requires a verified local operator thread.`, "auth_required");
        }
    }
    function jsonResult(value, isError = false) {
        return {
            content: [
                {
                    type: "text",
                    text: JSON.stringify(value, null, 2)
                }
            ],
            isError
        };
    }
    async function handleConsoleTool(name, input) {
        if (name === "open_agent_control_console") {
            const runId = stringField(input, "run_id");
            const threadId = currentCodexThreadId();
            const selection = consoleFlowSelection(input, threadId);
            const snapshot = selection.screen === "flows" || selection.screen === "agents" ? { console: { requested_run_id: runId ?? null, follow_latest: !runId } }
                : await loadConsoleSnapshot(controller, runId, { threadId: threadId ?? null });
            const session = consoleSessions.open(threadId, selection, {
                catalogManagement: managedAgentsForThread(controller, threadId ?? "").length === 0
            });
            const structuredContent = { ...snapshot, console: { ...snapshot.console, ...session.selection, panel_id: session.id } };
            return {
                content: [
                    {
                        type: "text",
                        text: "Opened Machiya console."
                    }
                ],
                structuredContent,
                _meta: { "openai/outputTemplate": CONSOLE_RESOURCE_URI }
            };
        }
        if (name === "reuse_agent_control_console") {
            const runId = stringField(input, "run_id");
            const threadId = currentCodexThreadId();
            const session = consoleSessions.get(threadId);
            const selection = consoleFlowSelection(input, threadId, session.selection.repo_dir);
            const snapshot = selection.screen === "flows" || selection.screen === "agents" ? { console: { requested_run_id: runId ?? null, follow_latest: !runId } }
                : await loadConsoleSnapshot(controller, runId, { threadId: session.threadId });
            const command = consoleSessions.queue(session, "reuse", runId, selection).command;
            return {
                content: [{ type: "text", text: "Reused Machiya console." }],
                structuredContent: {
                    ...snapshot,
                    console: {
                        ...snapshot.console,
                        ...session.selection,
                        panel_id: session.id,
                        action: command.action,
                        command_id: command.command_id
                    }
                }
            };
        }
        if (name === "close_agent_control_console") {
            const session = consoleSessions.queue(consoleSessions.get(currentCodexThreadId()), "close");
            const command = session.command;
            return {
                content: [{ type: "text", text: "Requested Machiya console teardown." }],
                structuredContent: {
                    console: {
                        panel_id: session.id,
                        requested_run_id: null,
                        follow_latest: false,
                        action: command.action,
                        command_id: command.command_id
                    }
                }
            };
        }
        if (name.startsWith("agent_control_console_agent_definition_")) {
            const session = consoleSessions.forApp(currentCodexThreadId(), stringField(input, "panel_id"));
            if (!session.catalogManagement) {
                throw new ControllerError("Managed worker threads cannot access personal configured-agent catalog controls.", "auth_required");
            }
            const { panel_id, ...args } = input;
            let result;
            if (name === "agent_control_console_agent_definition_list") {
                result = agentDefinitions.list(args);
            }
            else if (name === "agent_control_console_agent_definition_get") {
                result = agentDefinitions.get(args);
            }
            else if (name === "agent_control_console_agent_definition_inventory") {
                const parsed = args;
                result = await agentDefinitions.inventory({
                    ...parsed,
                    repo_dir: parsed.repo_dir ?? session.selection.repo_dir
                }, true);
            }
            else if (name === "agent_control_console_agent_definition_configure") {
                result = agentDefinitions.configure(args, {
                    trustedCatalogCapability: true,
                    currentThreadId: session.threadId
                });
            }
            else if (name === "agent_control_console_agent_definition_delete") {
                result = agentDefinitions.delete(args, {
                    trustedCatalogCapability: true,
                    currentThreadId: session.threadId
                });
            }
            else if (name === "agent_control_console_agent_definition_launch") {
                const parsed = {
                    ...args,
                    repo_dir: args.repo_dir ?? session.selection.repo_dir
                };
                result = await agentDefinitions.launch(parsed, {
                    controller,
                    output: () => { },
                    authOptions: () => ({ adminKey: resolveAdminKey() })
                });
            }
            else {
                return null;
            }
            return {
                content: [{ type: "text", text: "Completed configured-agent catalog operation." }],
                structuredContent: result && typeof result === "object"
                    ? result
                    : { result }
            };
        }
        if (name === "agent_control_console_flows") {
            const session = consoleSessions.forApp(currentCodexThreadId(), stringField(input, "panel_id"));
            consoleSessions.acknowledge(session, stringField(input, "command_id"));
            const preview = previewFlowCatalog(session.selection.repo_dir, stringField(input, "flow_id") ?? session.selection.flow_id);
            return { content: [{ type: "text", text: "Loaded flow source preview." }], structuredContent: { preview, console: { ...session.selection, ...session.command, panel_id: session.id } } };
        }
        if (name === "agent_control_console_snapshot") {
            const runId = stringField(input, "run_id");
            const session = consoleSessions.forApp(currentCodexThreadId(), stringField(input, "panel_id"));
            const snapshot = await loadConsoleSnapshot(controller, runId, { threadId: session.threadId });
            consoleSessions.acknowledge(session, stringField(input, "command_id"));
            const structuredContent = { ...snapshot, console: { ...session.selection, ...(session.command ?? snapshot.console), panel_id: session.id } };
            return {
                content: [{ type: "text", text: "Loaded Machiya dashboard snapshot." }],
                structuredContent
            };
        }
        if (name === "agent_control_console_canvas_positions") {
            const session = consoleSessions.forApp(currentCodexThreadId(), stringField(input, "panel_id"));
            const { panel_id, ...args } = input;
            const parsed = canvasSetSchema.parse(args);
            if (!store.listConsoleRuns(session.threadId).some(run => run.run_id === parsed.run_id))
                throw new Error("This run is not associated with this Codex conversation.");
            return { content: [{ type: "text", text: "Saved canvas positions." }], structuredContent: { canvas_positions: controller.setCanvasPositions(parsed.run_id, parsed.expected_revision, parsed.positions) } };
        }
        if (name === "agent_control_console_question_answer") {
            const { panel_id, ...args } = input;
            const parsed = consoleQuestionAnswerSchema.parse(args);
            assertConsoleAgent(input, parsed.agent_id);
            return { content: [{ type: "text", text: "Recorded the user's answer." }], structuredContent: { question: controller.answerConsoleQuestion(parsed.agent_id, parsed.question_id, parsed.answers) } };
        }
        if (name === "agent_control_console_access_request") {
            const agentId = requiredStringField(input, "agent_id");
            assertConsoleAgent(input, agentId);
            return { content: [{ type: "text", text: "Saved requested access for the next turn." }], structuredContent: { access: controller.requestAgentAccess(agentId, input.policy, numberField(input, "revision", -1)) } };
        }
        if (name === "agent_control_console_permission_decide") {
            const agentId = requiredStringField(input, "agent_id");
            assertConsoleAgent(input, agentId);
            const decision = requiredStringField(input, "decision");
            if (decision !== "approve" && decision !== "reject")
                throw new Error("Invalid permission decision.");
            return { content: [{ type: "text", text: "Submitted backend permission decision." }], structuredContent: { permission: controller.decidePermission(agentId, requiredStringField(input, "request_id"), decision) } };
        }
        if (name === "agent_control_console_agent_messages") {
            const agentId = requiredStringField(input, "agent_id");
            assertConsoleAgent(input, agentId);
            const limit = numberField(input, "limit", 12);
            return {
                content: [{ type: "text", text: "Loaded Machiya agent messages." }],
                structuredContent: { messages: await controller.listAgentMessages(agentId, { limit }) }
            };
        }
        if (name === "agent_control_console_agent_log") {
            const agentId = requiredStringField(input, "agent_id");
            assertConsoleAgent(input, agentId);
            const maxChars = numberField(input, "max_chars", 16000);
            return {
                content: [{ type: "text", text: "Loaded Machiya agent log." }],
                structuredContent: { log: controller.readAgentLogTail(agentId, maxChars) }
            };
        }
        if (name === "agent_control_console_open_browser") {
            const session = consoleSessions.forApp(currentCodexThreadId(), stringField(input, "panel_id"));
            const runId = stringField(input, "run_id");
            if (runId)
                controller.getDashboardSnapshot(runId, { threadId: session.threadId });
            const requestedScreen = stringField(input, "screen");
            const screen = requestedScreen === "flows" || requestedScreen === "subagents" || requestedScreen === "agents" || requestedScreen === "activity" || requestedScreen === "office"
                ? requestedScreen
                : "console";
            // The UI sends its current selection. An omitted flow means the catalog,
            // even when this panel was originally opened on a specific flow.
            const result = await openBrowserConsole(runId, screen, { ...session.selection, flow_id: stringField(input, "flow_id") });
            return { content: [{ type: "text", text: "Opened the global console in the system browser." }], structuredContent: result };
        }
        return null;
    }
    function consoleFlowSelection(input, threadId, previousRepo) {
        const screen = stringField(input, "screen");
        const repo = stringField(input, "repo_dir") ?? previousRepo ?? (threadId ? readCodexSession(threadId)?.cwd : undefined);
        return { ...(screen === "flows" || screen === "console" || screen === "subagents" || screen === "agents" ? { screen } : {}),
            ...(stringField(input, "flow_id") ? { flow_id: stringField(input, "flow_id") } : {}),
            ...(repo ? { repo_dir: resolve(repo) } : {}) };
    }
    function assertConsoleAgent(input, agentId) {
        const session = consoleSessions.forApp(currentCodexThreadId(), stringField(input, "panel_id"));
        const agent = controller.getAgent(agentId);
        if (!store.listConsoleRuns(session.threadId).some(run => run.run_id === agent.run_id)) {
            throw new Error("This agent is not associated with this Codex conversation.");
        }
    }
    async function readConsoleHtml() {
        return consoleHtml ??= readFile(join(WEB_RUNTIME_DIR, "index.html"), "utf8").then(inlineWebRuntimeAssets).catch(error => { consoleHtml = undefined; throw error; });
    }
    async function inlineWebRuntimeAssets(html) {
        const withoutPreloads = html.replace(/<link\b[^>]*\brel=["']preload["'][^>]*>/g, "");
        const withStyles = await replaceAsync(withoutPreloads, /<link\b([^>]*?)\brel=["']stylesheet["']([^>]*?)\bhref=["']([^"']+)["']([^>]*?)\/?>/g, async (_match, before, middle, href, after) => {
            const assetPath = runtimeAssetPath(String(href));
            if (!assetPath) {
                return `<link${before} rel="stylesheet"${middle} href="${href}"${after}/>`;
            }
            const css = await readFile(assetPath, "utf8");
            // React's resource hydration looks for the original stylesheet link.
            // Keep a disabled marker to prevent it from fetching the already-inlined
            // CSS from an asset server that does not exist in the MCP host.
            return `<style data-agent-control-inline-asset="${escapeHtml(String(href))}">\n${css}\n</style><link${before} rel="stylesheet"${middle} href="${href}"${after} disabled/>`;
        });
        return await replaceAsync(withStyles, /<script\b([^>]*?)\bsrc=["']([^"']+)["']([^>]*)><\/script>/g, async (_match, before, src, after) => {
            const assetPath = runtimeAssetPath(String(src));
            if (!assetPath) {
                return `<script${before} src="${src}"${after}></script>`;
            }
            const js = escapeInlineScript(await readFile(assetPath, "utf8"));
            return `<script${stripAsyncAttribute(`${before}${after}`)} data-agent-control-inline-asset="${escapeHtml(String(src))}">\n${js}\n</script>`;
        });
    }
    function runtimeAssetPath(href) {
        if (!href.startsWith("/_next/")) {
            return null;
        }
        return join(WEB_RUNTIME_DIR, href.slice(1));
    }
    async function replaceAsync(input, pattern, replacement) {
        const matches = [...input.matchAll(pattern)];
        if (matches.length === 0) {
            return input;
        }
        const replacements = await Promise.all(matches.map((match) => replacement(...match)));
        let output = "";
        let lastIndex = 0;
        matches.forEach((match, index) => {
            output += input.slice(lastIndex, match.index);
            output += replacements[index];
            lastIndex = (match.index ?? 0) + match[0].length;
        });
        output += input.slice(lastIndex);
        return output;
    }
    function stripAsyncAttribute(attributes) {
        return attributes.replace(/\sasync(=["'][^"']*["'])?/g, "").replace(/\sdefer(=["'][^"']*["'])?/g, "");
    }
    function escapeHtml(value) {
        return value
            .replaceAll("&", "&amp;")
            .replaceAll('"', "&quot;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;");
    }
    function stringField(input, key) {
        if (!input || typeof input !== "object" || Array.isArray(input)) {
            return undefined;
        }
        const value = input[key];
        return typeof value === "string" && value.length > 0 ? value : undefined;
    }
    function requiredStringField(input, key) {
        const value = stringField(input, key);
        if (!value) {
            throw new Error(`${key} is required.`);
        }
        return value;
    }
    function numberField(input, key, fallback) {
        if (!input || typeof input !== "object" || Array.isArray(input)) {
            return fallback;
        }
        const value = input[key];
        return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
    }
    return {
        server,
        requestSignals,
        get activeCalls() { return activeCalls.size; },
        close() {
            return shutdownTask ??= (async () => {
                shutdownCancellation.abort();
                await Promise.allSettled([...activeCalls]);
                if (!sharedOffice)
                    await office.close();
                // Let the SDK serialize cancelled-tool replies before closing its pipe.
                await new Promise(resolve => setImmediate(resolve));
                await server.close();
                requestSignals.clear();
            })();
        }
    };
}
